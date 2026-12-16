#!/usr/bin/env python3
"""
Dendrai RSS Ingest Service

Server-side fetch + grading of the compliance/regulatory RSS feeds registered
in rss-engine.js. Mirrors the JS grading algorithm so scores are consistent
whether the dashboard calls the Vite proxy or the MCP server.

Key advantages over the browser-side path:
  - Persistent TTL cache — warm signals on every pipeline run
  - Deduplication across sessions via content hash
  - Full article body available for future NLP grading
  - Production-ready (no Vite dev-server dependency)

Grading algorithm:
  relevance = min(1, keyword_hits / 3)          -- domain vocab density
  severity  = min(1, 0.3 + Σ urgency_word * 0.15)
  velocity  = round(relevance * severity * 5 * feed_weight)  → [0, 5]
"""

import hashlib
import re
import time
from datetime import datetime, timezone
from typing import Optional

import feedparser
import requests

# ── Feed Registry (mirrors rss-engine.js FEEDS) ───────────────────────────────
_FR_API = "https://www.federalregister.gov/api/v1/documents.rss?"

FEEDS: list[dict] = [
    # bis, epa, and nis2 were removed 2026-09-19 — all three source sites now
    # block non-browser requests (EPA and ENISA return an AWS WAF/bot-protection
    # challenge; BIS moved to bis.gov, which dropped RSS entirely). None of
    # these are fixable by swapping the URL; they'd need real headless-browser
    # fetching, which this proxy doesn't do. See git history for the removed
    # entries if that capability is ever added.
    {
        "id": "cisa",
        "name": "CISA ICS Advisories",
        "url": "https://www.cisa.gov/cybersecurity-advisories/ics-advisories.xml",
        "domains": ["Cybersecurity"],
        "weight": 1.3,
        "companyGated": True,  # Only surface advisories mentioning the company/its products
    },
    {
        "id": "sec",
        "name": "SEC EDGAR Peer Filings",
        # URL is the fallback used only when no ticker is supplied.
        "url": "https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=10-K&dateb=&owner=include&count=8&output=atom",
        "type": "edgar-peers",
        "domains": ["Financial Reporting"],
        "weight": 1.0,
    },
    {
        "id": "fed",
        "name": "Federal Reserve Press",
        "url": "https://www.federalreserve.gov/feeds/press_all.xml",
        "domains": ["Macro"],
        "weight": 0.9,
    },
    # Three feeds for regulatory_change_tool.py's horizon-scanning path
    # (regulatory_change_endpoints.py) — not company-gated, since a new EU AI
    # Act obligation or a DORA supervisory update applies regardless of which
    # company is the active ticker, same reasoning as cisa/fed above.
    {
        "id": "eu_ai_act",
        "name": "EU AI Act",
        "url": "https://digital-strategy.ec.europa.eu/en/rss.xml",
        "domains": ["Regulatory"],
        "weight": 1.3,
    },
    {
        "id": "dora",
        "name": "EU DORA (Digital Operational Resilience Act)",
        "url": "https://www.esma.europa.eu/rss.xml",
        "domains": ["Regulatory", "Cybersecurity"],
        "weight": 1.2,
    },
    {
        "id": "state_privacy",
        "name": "US State Privacy Enforcement",
        # oag.ca.gov redesigned their site; /news/rss.xml 404s now. Verified
        # working 2026-09-19: /news/feed (application/rss+xml, real entries).
        "url": "https://oag.ca.gov/news/feed",
        "domains": ["Regulatory", "Privacy"],
        "weight": 1.0,
    },
    # Regulator feeds added 2026-09-24 so the Disclosure Risk layer
    # (disclosure-risk.js) has signal for the domains it tracks — SEC
    # enforcement/rulemaking, AI, privacy and climate disclosure. Each URL was
    # verified to return real RSS entries with this proxy's User-Agent.
    # Not company-gated (same reasoning as eu_ai_act/dora above): a new SEC
    # rule or DPA fine matters regardless of which ticker is active. Not in
    # regulatory_change_endpoints._SCAN_FEED_IDS, so the text-diff scanner is
    # unaffected. Feeds that still don't work and were tried: EFRAG, IFRS/ISSB,
    # GRI, ICO, PCAOB (404) and CDP/SASB (unreachable) — no dedicated ESG
    # standard-setter feed exists, hence SEC statements + CARB for ESG.
    {
        "id": "sec_press",
        "name": "SEC Press Releases",
        "url": "https://www.sec.gov/news/pressreleases.rss",
        "domains": ["Regulatory", "AI", "ESG", "Cybersecurity", "Financial Reporting"],
        "weight": 1.2,
    },
    {
        "id": "sec_statements",
        "name": "SEC Statements",
        "url": "https://www.sec.gov/news/statements.rss",
        "domains": ["Regulatory", "AI", "ESG", "Cybersecurity", "Financial Reporting"],
        "weight": 1.1,
    },
    {
        "id": "ftc",
        "name": "FTC Consumer Protection",
        "url": "https://www.ftc.gov/feeds/press-release-consumer-protection.xml",
        # No "Regulatory": generic enforcement wording (fine/penalty/guidance)
        # made every consumer-fraud release score Red. Only AI/privacy items
        # are disclosure signals here.
        "domains": ["AI", "Privacy"],
        "weight": 1.0,
    },
    {
        "id": "edpb",
        "name": "EDPB / EU Data Protection Authorities",
        "url": "https://www.edpb.europa.eu/feed/news_en",
        "domains": ["Privacy"],
        "weight": 1.1,
    },
    {
        "id": "ai_act_tracker",
        "name": "EU AI Act Tracker",
        # Independent implementation tracker (Future of Life Institute), not an
        # official EU source — used because the official digital-strategy feed
        # above is a general site feed dominated by non-AI-Act items.
        "url": "https://artificialintelligenceact.eu/feed/",
        "domains": ["AI", "Regulatory"],
        "weight": 1.1,
    },
    # Federal Register API feeds (api/v1/documents.rss — NOT the site's feed
    # builder, which sits behind a WAF bot-challenge; the API endpoint returns
    # real RSS to this proxy's User-Agent, verified 2026-09-24). Full-text
    # queries over final and proposed rules, so these are the official
    # rulemaking pipeline for the domains no standard-setter RSS covers.
    # Full-text matching is broad (an "artificial intelligence" hit can be a
    # Medicare notice), which is why the vocabulary scoring — not the query —
    # decides what surfaces.
    {
        "id": "fr_sec_rules",
        "name": "SEC Rulemaking (Federal Register)",
        "url": _FR_API + "conditions%5Bagencies%5D%5B%5D=securities-and-exchange-commission&conditions%5Btype%5D%5B%5D=RULE&conditions%5Btype%5D%5B%5D=PRORULE&order=newest&per_page=20",
        "domains": ["Regulatory", "Financial Reporting", "ESG", "Cybersecurity", "AI"],
        "weight": 1.2,
    },
    {
        "id": "fr_ai_rules",
        "name": "AI Rulemaking (Federal Register)",
        "url": _FR_API + "conditions%5Bterm%5D=%22artificial+intelligence%22&conditions%5Btype%5D%5B%5D=RULE&conditions%5Btype%5D%5B%5D=PRORULE&order=newest&per_page=20",
        "domains": ["AI"],
        "weight": 1.1,
    },
    {
        "id": "fr_climate_rules",
        "name": "Greenhouse-Gas Rulemaking (Federal Register)",
        "url": _FR_API + "conditions%5Bterm%5D=%22greenhouse+gas%22&conditions%5Btype%5D%5B%5D=RULE&conditions%5Btype%5D%5B%5D=PRORULE&order=newest&per_page=20",
        "domains": ["ESG"],
        # Below 1.0: EPA state air-plan approvals match "greenhouse gas" too.
        "weight": 0.8,
    },
    {
        "id": "carb",
        "name": "California Air Resources Board (SB 253/261 climate disclosure)",
        "url": "https://ww2.arb.ca.gov/rss.xml",
        "domains": ["ESG"],
        # Low weight: CARB's feed is mostly air-quality/programme news; only
        # climate-disclosure items (SB 253/261) are signals.
        "weight": 0.5,
    },
]

FEEDS_BY_ID: dict[str, dict] = {f["id"]: f for f in FEEDS}

# ── Domain keyword vocabularies (mirrors rss-engine.js DOMAIN_VOCAB) ──────────
DOMAIN_VOCAB: dict[str, list[str]] = {
    "Trade Compliance": [
        "export control", "eccn", "bis", "entity list", "end-user", "license",
        "deemed export", "sanction", "ofac", "itar", "ear", "china", "huawei",
        "advanced node", "chip", "semiconductor export", "tariff", "customs",
        "restricted party", "denied party", "foreign direct product",
    ],
    "Financial Reporting": [
        "revenue recognition", "asc 606", "restatement", "write-down", "write-off",
        "goodwill impairment", "inventory reserve", "channel stuffing", "bill-and-hold",
        "10-k", "10-q", "earnings", "guidance", "sec comment letter", "going concern",
        "internal control", "sox", "material weakness", "accounts receivable",
    ],
    "Cybersecurity": [
        "cisa", "vulnerability", "cve", "patch", "zero-day", "ransomware", "breach",
        "ics", "scada", "ot security", "supply chain attack", "privileged access",
        "authentication", "mfa", "endpoint", "threat actor", "apt",
    ],
    "Macro": [
        "pmi", "gdp", "recession", "manufacturing", "semiconductor demand",
        "inventory correction", "destocking", "lead time", "capacity utilization",
        "fed funds", "interest rate", "inflation", "consumer sentiment", "capex",
    ],
    "Operational": [
        "fab", "wafer", "yield", "capacity", "sic", "silicon carbide",
        "auto demand", "ev", "electric vehicle", "production ramp",
        "supply disruption", "shortage", "inventory write-down",
    ],
    "ESG": [
        "climate", "esg", "water stress", "sec disclosure", "scope 3",
        "carbon", "emission", "sustainability", "drought", "physical risk",
        "transition risk", "tcfd", "arizona", "fab water",
        "climate-related disclosure", "climate disclosure", "sb 253", "sb 261",
        "csrd", "esrs", "issb", "greenwashing", "sustainability reporting",
        "greenhouse gas", "ghg",
    ],
    # Substring matching (see score_relevance), so no short tokens like "ai"
    # — they'd match inside "said"/"maintain". Multi-word terms only.
    "AI": [
        "artificial intelligence", "machine learning", "generative ai", "ai washing",
        "ai act", "high-risk ai", "foundation model", "large language model",
        "algorithmic", "automated decision", "ai system", "chatbot", "deepfake",
    ],
    "Privacy": [
        "gdpr", "ccpa", "cpra", "hipaa", "privacy", "data protection",
        "personal data", "data subject", "biometric", "breach notification",
        "children's data",
    ],
    "Supply": [
        "conflict minerals", "rmap", "dodd-frank", "cobalt", "tantalum",
        "tin", "tungsten", "smelter", "supply chain due diligence",
        "xinjiang", "forced labor",
    ],
    "Legal": [
        "patent", "litigation", "lawsuit", "ip", "intellectual property",
        "injunction", "royalty", "cross-license", "settlement", "verdict",
    ],
    # eu_ai_act / dora / nis2 / state_privacy feeds above.
    "Regulatory": [
        "regulation", "directive", "compliance deadline", "enforcement action",
        "supervisory", "obligation", "high-risk system", "conformity assessment",
        "operational resilience", "incident reporting", "third-party risk",
        "critical entity", "data protection", "privacy law", "consumer protection",
        "penalty", "fine", "guidance", "technical standard", "implementing act",
        "sec charges", "cybersecurity disclosure", "material cybersecurity incident",
        "disclosure controls", "misleading statements", "proposes rescission",
    ],
}

SEVERITY_WORDS: dict[str, float] = {
    "critical": 3.0, "urgent": 2.5, "mandatory": 2.0, "violation": 2.5,
    "penalty": 2.5, "enforcement": 2.5, "warning": 1.5, "significant": 1.5,
    "material": 1.5, "expanded": 1.2, "escalated": 1.5, "immediate": 2.0,
    "ban": 2.5, "sanction": 2.5, "restricted": 1.5, "updated": 0.8,
    "revised": 0.7, "announced": 0.5, "proposed": 0.6, "monitoring": 0.6,
    "review": 0.5,
}

# ── Domain → risk category matching ──────────────────────────────────────────
# Maps RSS feed domain labels to substrings searched in risk.category + risk.name.
# Authoritative source — mirrors DOMAIN_RISK_CATS in rss-engine.js (JS loads from /scoring/config).
DOMAIN_RISK_CATS: dict[str, list[str]] = {
    "Financial Reporting": ["financial", "revenue", "reporting", "accounting"],
    "Cybersecurity":       ["cybersecurity", "data protection", "technology", "digital", "information"],
    "Trade Compliance":    ["compliance", "trade", "legal", "regulatory"],
    "Supply Chain":        ["supply", "operations", "procurement", "sourcing"],
    "Macro":               ["macro", "economic", "market", "operational"],
    "Regulatory":          ["compliance", "legal", "regulatory", "esg"],
    "Environmental":       ["esg", "environmental", "climate", "sustainability"],
    "ESG":                 ["esg", "environmental", "climate", "sustainability"],
    "AI":                  ["ai ", "artificial", "algorithm", "regulatory", "compliance", "technology"],
    "Privacy":             ["privacy", "data protection", "cybersecurity", "compliance", "regulatory"],
    "Competitive":         ["competitive", "market", "commercial", "operational"],
    "Operational":         ["operational", "operations"],
}

# Audit Oversight & Internal Control (TX-AUD) can never be reached through
# DOMAIN_RISK_CATS: its words ("audit", "internal control") are in no domain's
# fragments, and the 3-id cap fills with the Financial Reporting / Revenue
# categories first. So audit-specific articles are routed by their own text,
# on top of the domain match. Mirrors AUDIT_SIGNAL_PATTERN in rss-engine.js
# (the JS loads this value from /scoring/config).
AUDIT_SIGNAL_PATTERN = (r"\bauditors?\b|audit committee|audit firm|\bpcaob\b|internal controls?\b|"
                        r"material weakness|restate(?:d|ment|ments)?\b|non-reliance|\bicfr\b|"
                        r"accounting (?:irregularit|fraud|scandal|misconduct)|sarbanes|going concern")
_AUDIT_RX = re.compile(AUDIT_SIGNAL_PATTERN, re.I)


def route_audit(ids: list[str], text: str) -> list[str]:
    """Append TX-AUD when the article text is about auditors / internal control /
    restatements. Added AFTER the domain match's 3-id cap so it is never crowded out."""
    if "TX-AUD" not in ids and _AUDIT_RX.search(text or ""):
        return list(ids) + ["TX-AUD"]
    return ids


def domain_taxonomy_ids(domains: list[str], limit: int = 3) -> list[str]:
    """Risk-taxonomy ids (risk_taxonomy.TAXONOMY) a feed's domains bear on.

    Replaces the old hard-coded per-feed template ids ("R-04", "R-05" ...),
    which meant a different risk in every industry template and dangle once
    the templates are gone. Same fragment matching the front end uses
    (rss-engine.js resolveDomainRisks) so server- and client-side RSS signals
    attach to the same categories."""
    import risk_taxonomy
    matched: list[str] = []
    for domain in domains or []:
        fragments = DOMAIN_RISK_CATS.get(domain, [])
        for t in risk_taxonomy.TAXONOMY:
            hay = (t["category"] + " " + t["name"]).lower()
            if any(f in hay for f in fragments) and t["id"] not in matched:
                matched.append(t["id"])
    return matched[:limit]


# ── Item 1A risk factor keyword matching ──────────────────────────────────────
# Maps risk categories to filing keywords; used for enrichRisksFromFactors().
# Authoritative source — mirrors _RISK_KW in mcp-data.js (JS loads from /scoring/config).
RISK_KW: dict[str, list[str]] = {
    "Financial Reporting": ["revenue recognition","accrual","restatement","gaap","icfr","material weakness","audit","financial statement"],
    "Supply Chain":        ["supply chain","supplier","component","inventory","procurement","lead time","single source"],
    "Cybersecurity":       ["cyber","information security","data breach","ransomware","it system","unauthorized access"],
    "Trade Compliance":    ["export control","tariff","sanction","trade restriction","itar","ear","embargo"],
    "Macro":               ["macro","interest rate","inflation","recession","economic","gdp","monetary"],
    "Operational":         ["operational","execution","talent","retention","key personnel","workforce"],
    "Regulatory":          ["regulatory","compliance","enforcement","epa","fda","sec","legal","litigation"],
    "ESG":                 ["esg","climate","emission","sustainability","environmental"],
    "R&D":                 ["research","r&d","technology","innovation","sic","silicon carbide","product development"],
    "Revenue":             ["revenue","customer concentration","end market","automotive","industrial","pricing"],
    "Gross Margin":        ["gross margin","margin","pricing pressure","average selling price","asp","competition"],
    "CapEx":               ["capital expenditure","capex","capacity","fab","manufacturing","facility"],
}

# ── Grading functions ─────────────────────────────────────────────────────────

def _tokenize(text: str) -> str:
    return re.sub(r"[^\w\s-]", " ", (text or "").lower())


def score_relevance(text: str, domains: list[str]) -> float:
    t = _tokenize(text)
    hits = 0
    for domain in domains:
        for kw in DOMAIN_VOCAB.get(domain, []):
            if kw in t:
                hits += 1
    return min(1.0, hits / 3)


def score_severity(text: str) -> float:
    t = _tokenize(text)
    score = 0.3
    for word, weight in SEVERITY_WORDS.items():
        if word in t:
            score += weight * 0.15
    return min(1.0, score)


def velocity_from_scores(relevance: float, severity: float, feed_weight: float) -> int:
    raw = relevance * severity * 5 * feed_weight
    return int(round(max(0.0, min(5.0, raw))))


def _article_id(feed_id: str, title: str) -> str:
    h = hashlib.md5(title.encode("utf-8", errors="ignore")).hexdigest()[:6]
    return f"{feed_id}-{h}"


# Corporate-suffix words too generic to use as a company-name match term
# (matching on "group" or "inc" alone would defeat the gate entirely).
# Mirrors rss-engine.js's _COMPANY_NAME_STOPWORDS exactly — keep in sync.
_COMPANY_NAME_STOPWORDS = {"corp", "inc", "ltd", "llc", "group", "holdings"}


def _company_name_terms(company_name: str) -> list[str]:
    words = re.split(r"\W+", (company_name or "").lower())
    return [w for w in words if len(w) >= 4 and w not in _COMPANY_NAME_STOPWORDS]


def grade_article(entry: dict, feed: dict, company_name: str = "") -> Optional[dict]:
    """
    Returns None (not just velocity=0) when a company-gated feed's article
    doesn't actually mention the subject company — e.g. an EPA enforcement
    release about Nike or Conagra has nothing to do with an unrelated
    company's risk profile and shouldn't appear in that company's feed at
    all. Mirrors rss-engine.js's gradeArticle exactly — keep both in sync.
    """
    title = (entry.get("title") or "").strip()
    description = (entry.get("summary") or entry.get("description") or "").strip()
    text = f"{title} {description}"

    if feed.get("companyGated") and company_name:
        terms = _company_name_terms(company_name)
        t = _tokenize(text)
        if terms and not any(term in t for term in terms):
            return None

    relevance = score_relevance(text, feed["domains"])
    severity = score_severity(text)
    velocity = velocity_from_scores(relevance, severity, feed["weight"])
    rag = "R" if velocity >= 3 else "A" if velocity >= 2 else "G"

    pub_date = entry.get("published") or entry.get("updated") or datetime.now(timezone.utc).isoformat()

    return {
        "id": _article_id(feed["id"], title or pub_date),
        "feedId": feed["id"],
        "feedName": feed["name"],
        "title": title or "(No title)",
        "url": entry.get("link") or None,
        "pubDate": pub_date,
        "relevance": round(relevance, 2),
        "severity": round(severity, 2),
        "velocity": velocity,
        "rag": rag,
        "affectedRisks": route_audit(domain_taxonomy_ids(feed["domains"]), text),
        "domains": list(feed["domains"]),
        "src": "Industry RSS",
        "delta": f"v={'+' if velocity >= 0 else ''}{velocity}",
        "label": title or "(No title)",
        "cat": "RSS",
        "gradedAt": datetime.now(timezone.utc).isoformat(),
    }


# ── Feed fetching (uses feedparser — already a project dependency) ─────────────

_HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; DendraiBot/1.0; +https://dendrai.ai)",
    "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
}


def _fetch_raw(url: str, timeout: int = 12) -> Optional[bytes]:
    try:
        resp = requests.get(url, headers=_HEADERS, timeout=timeout)
        resp.raise_for_status()
        return resp.content
    except Exception:
        return None


def _fetch_peer_ciks(ticker: str) -> list[dict]:
    """Return up to 5 peer companies for ticker via edgar_tool / peer_intel."""
    try:
        from edgar_tool import get_company_info, fetch_sic_peers
        import peer_intel as _pi

        meta, sub = get_company_info(ticker)
        sic = meta.get("sic", "")

        peers: list = []
        try:
            named = _pi.extract_competitor_names(ticker, meta, sub)
            if named:
                peers = _pi.resolve_names_to_edgar(
                    named, exclude_cik=meta.get("cik_plain", "")
                )
        except Exception:
            pass

        if not peers and sic:
            peers = fetch_sic_peers(sic, max_peers=10)

        return peers[:5]
    except Exception:
        return []


def fetch_and_grade_peer_filings(ticker: str, feed: dict) -> dict:
    """Fetch recent filings for each peer company and grade as a single feed result."""
    peers = _fetch_peer_ciks(ticker)
    if not peers:
        return fetch_and_grade(feed)

    graded = []
    for peer in peers:
        cik = (peer.get("cik_plain") or peer.get("cik") or "").lstrip("0")
        if not cik:
            continue
        peer_url = (
            f"https://www.sec.gov/cgi-bin/browse-edgar"
            f"?action=getcompany&CIK={cik}&type=&dateb=&owner=include&count=3&output=atom"
        )
        raw = _fetch_raw(peer_url)
        if raw is None:
            continue
        parsed = feedparser.parse(raw)
        label = peer.get("ticker") or peer.get("company_name") or ""
        for entry in parsed.entries[:3]:
            title = (getattr(entry, "title", "") or "").strip()
            article = {
                "title": f"[{label}] {title}" if label else title,
                "summary": getattr(entry, "summary", "") or "",
                "description": getattr(entry, "description", "") or "",
                "published": _parse_date(entry),
                "link": getattr(entry, "link", "") or "",
            }
            graded_article = grade_article(article, feed)
            if graded_article is not None:
                graded.append(graded_article)

    if not graded:
        return fetch_and_grade(feed)

    return {"feed": feed, "articles": graded, "fetchStatus": "ok"}


def fetch_and_grade(feed: dict, company_name: str = "") -> dict:
    """Fetch a single feed via feedparser, grade all entries, return result dict."""
    raw = _fetch_raw(feed["url"])
    if raw is None:
        return {"feed": feed, "articles": [], "fetchStatus": "failed"}

    parsed = feedparser.parse(raw)
    if parsed.get("bozo") and not parsed.entries:
        return {"feed": feed, "articles": [], "fetchStatus": "failed"}

    graded = []
    for entry in parsed.entries[:8]:
        article = {
            "title":       getattr(entry, "title",   "") or "",
            "summary":     getattr(entry, "summary",  "") or "",
            "description": getattr(entry, "description", "") or "",
            "published":   _parse_date(entry),
            "link":        getattr(entry, "link",    "") or "",
        }
        graded_article = grade_article(article, feed, company_name)
        if graded_article is not None:
            graded.append(graded_article)

    return {"feed": feed, "articles": graded, "fetchStatus": "ok"}


def _parse_date(entry) -> str:
    for field in ("published_parsed", "updated_parsed"):
        val = getattr(entry, field, None)
        if val:
            try:
                return datetime(*val[:6], tzinfo=timezone.utc).isoformat()
            except Exception:
                pass
    return datetime.now(timezone.utc).isoformat()


# ── In-memory TTL cache ───────────────────────────────────────────────────────
# Keyed by feed_id. Persists for the lifetime of the api_server.py process.
# DB persistence for cross-restart history is a future enhancement.

_cache: dict[tuple, dict] = {}  # (tenant, feed_id) → {"result": dict, "fetched_at": float}


def _ck(feed_id) -> tuple:
    """Cache key scoped to the current tenant. Feed ids are a static registry
    shared by everyone, but results are graded against the requesting
    tenant's company, so one tenant's cached result must never be served to
    another."""
    import db as _db
    return (_db._current_tenant.get(), feed_id)


def _get_cached(feed_id: str, ttl_seconds: int) -> Optional[dict]:
    entry = _cache.get(_ck(feed_id))
    if entry and (time.monotonic() - entry["fetched_at"]) < ttl_seconds:
        return entry["result"]
    return None


def _set_cached(feed_id: str, result: dict) -> None:
    _cache[_ck(feed_id)] = {"result": result, "fetched_at": time.monotonic()}


def _cache_age_seconds(feed_id: str) -> Optional[float]:
    entry = _cache.get(_ck(feed_id))
    return time.monotonic() - entry["fetched_at"] if entry else None


# ── Public API ────────────────────────────────────────────────────────────────

def ingest_feeds(
    feed_ids: Optional[list[str]] = None,
    force_refresh: bool = False,
    ttl_minutes: int = 30,
    ticker: Optional[str] = None,
    company_name: Optional[str] = None,
) -> dict:
    """
    Fetch and grade the requested feeds. Returns results shaped identically to
    RSS_ENGINE.ingestAll() on the frontend so the same mapping code applies.

    Args:
        feed_ids:       Feed IDs to process (default: all registered feeds).
        force_refresh:  Bypass cache and re-fetch even within TTL.
        ttl_minutes:    Cache TTL in minutes (default: 30).
        ticker:         Active ticker; enables peer-aware EDGAR filing fetch.
        company_name:   Resolved automatically from ticker if not supplied —
                         required for company-gated feeds (CISA, EPA) to
                         suppress articles about unrelated companies.
    """
    ttl_seconds = ttl_minutes * 60
    ticker_key = ticker.upper() if ticker else ""

    if not company_name and ticker:
        try:
            from edgar_tool import get_company_info
            meta, _sub = get_company_info(ticker)
            company_name = meta.get("company_name", "")
        except Exception:
            company_name = ""
    company_name = company_name or ""

    feeds = (
        [FEEDS_BY_ID[fid] for fid in feed_ids if fid in FEEDS_BY_ID]
        if feed_ids
        else FEEDS
    )

    results = []
    for feed in feeds:
        # Peer-aware and company-gated feeds are keyed by ticker so each
        # company gets its own cache slot — without this, company A's
        # already-gated CISA/EPA results would get served back for company B
        # within the TTL window.
        ticker_scoped = feed.get("type") == "edgar-peers" or feed.get("companyGated")
        cache_key = f"{feed['id']}:{ticker_key}" if (ticker_scoped and ticker_key) else feed["id"]
        cached = None if force_refresh else _get_cached(cache_key, ttl_seconds)
        if cached is not None:
            results.append({**cached, "cached": True})
        else:
            if feed.get("type") == "edgar-peers" and ticker:
                result = fetch_and_grade_peer_filings(ticker, feed)
            else:
                result = fetch_and_grade(feed, company_name)
            _set_cached(cache_key, result)
            results.append({**result, "cached": False})

    total_articles = sum(len(r["articles"]) for r in results)
    total_signals = sum(
        sum(1 for a in r["articles"] if a["velocity"] > 0) for r in results
    )

    return {
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "feeds": results,
        "total_articles": total_articles,
        "total_signals": total_signals,
        "live_feeds": sum(1 for r in results if r["fetchStatus"] == "ok"),
        "failed_feeds": sum(1 for r in results if r["fetchStatus"] == "failed"),
    }


def get_feed_status() -> list[dict]:
    """Return cache + health status for every registered feed."""
    status = []
    for feed in FEEDS:
        age = _cache_age_seconds(feed["id"])
        cached_entry = _cache.get(_ck(feed["id"]))
        cached_result = cached_entry["result"] if cached_entry else None
        status.append({
            "id": feed["id"],
            "name": feed["name"],
            "url": feed["url"],
            "domains": feed["domains"],
            "last_fetched": (
                datetime.fromtimestamp(
                    time.time() - (time.monotonic() - cached_entry["fetched_at"]),
                    timezone.utc,
                ).isoformat()
                if cached_entry else None
            ),
            "age_seconds": round(age) if age is not None else None,
            "fetch_status": cached_result["fetchStatus"] if cached_result else "not_fetched",
            "article_count": len(cached_result["articles"]) if cached_result else 0,
            "signal_count": (
                sum(1 for a in cached_result["articles"] if a["velocity"] > 0)
                if cached_result else 0
            ),
        })
    return status
