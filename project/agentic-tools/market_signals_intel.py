#!/usr/bin/env python3
"""
Market-behaviour signals from free SEC filings -> taxonomy evidence.

    Form 4 insider trades     TX-GOV
        What insiders do with their OWN shares: a cluster of officers / directors selling
        outside a Rule 10b5-1 plan, a CEO / CFO selling a large part of their holding, or
        (mitigating) several insiders buying in the open market. Weak, noisy signals, so
        the weights are small and every item is a recent change (trend). Sales under a
        10b5-1 plan, tax withholding (F), awards (A), exercises (M) and gifts (G) are not
        discretionary and are never scored. Benign activity emits NO evidence: ordinary
        insider selling says nothing about governance and must not make the category
        look assessed.

    Schedule 13D              TX-STR, TX-GOV
        A 13D (not the passive 13G) is filed by a >=5% holder with an intent to influence.
        A new 13D, and above all one whose Item 4 talks about board seats, a proxy contest or
        strategic alternatives, is an activism signal.

NOT covered (no free company-level source; listed so a gap is never read as a clean result):
short interest (FINRA, licensed / delayed) and issuer credit spreads (CDS / bond OAS are
vendor data; FRED publishes rating-bucket indices only, and the issuer's rating is not known).
"""
from __future__ import annotations

import re
import threading
import time
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta
from typing import Callable, Optional

import risk_taxonomy as rt

SRC_F4 = "SEC Form 4"
SRC_13D = "SEC Schedule 13D"
WINDOW_DAYS = 90
MAX_FORM4 = 25
MAX_FORM4_BYTES = 200_000
FORM_13D = ("SCHEDULE 13D", "SC 13D")
FORM_13D_A = ("SCHEDULE 13D/A", "SC 13D/A")

NOT_COVERED = ["short interest (no free company-level feed)", "issuer credit spreads / CDS (vendor data)"]

_ACTIVIST = re.compile(
    r"nominat\w*|board (?:seat|representation)|seats? on the board|proxy (?:contest|solicitation|fight)|"
    r"strategic alternatives|sale of the (?:company|issuer)|spin-?off|break-?up|"
    r"change[s]? in (?:the )?(?:board|management|control|composition)|"
    r"(?:replace|remov\w+)[^.]{0,30}(?:director|ceo|chief executive|management)|"
    r"engag\w+[^.]{0,60}(?:board|management)[^.]{0,80}(?:strategy|capital allocation|operations|governance|valuation)|"
    r"unsolicited (?:proposal|offer)|extraordinary corporate transaction", re.I)
_PASSIVE = re.compile(r"for investment purposes|no (?:present )?plans? or proposals?|does not (?:have|currently have) any plans", re.I)


def _ts(d: str) -> Optional[date]:
    try:
        return datetime.strptime((d or "")[:10], "%Y-%m-%d").date()
    except ValueError:
        return None


def _days_ago(d: str, today: date) -> Optional[int]:
    x = _ts(d)
    return None if x is None else (today - x).days


# ── Form 4 ──────────────────────────────────────────────────────────────────

def _txt(node: Optional[ET.Element], path: str) -> str:
    n = node.find(path) if node is not None else None
    return (n.text or "").strip() if n is not None and n.text else ""


def _num(s: str) -> Optional[float]:
    try:
        return float(s.replace(",", ""))
    except (ValueError, AttributeError):
        return None


def parse_form4(xml_text: str) -> Optional[list[dict]]:
    """Non-derivative transactions from one Form 4 XML. None when the document is missing /
    oversized / unparseable (a failure), [] when it was read but has no non-derivative trades."""
    if not xml_text or len(xml_text) > MAX_FORM4_BYTES:
        return None
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return None
    owner = root.find("reportingOwner")
    rel = owner.find("reportingOwnerRelationship") if owner is not None else None
    name = _txt(owner, "reportingOwnerId/rptOwnerName")
    is_dir = _txt(rel, "isDirector") in ("1", "true")
    is_off = _txt(rel, "isOfficer") in ("1", "true")
    title = _txt(rel, "officerTitle")
    plan = _txt(root, "aff10b5One") in ("1", "true") or bool(re.search(r"10b5-?1", ET.tostring(root, encoding="unicode"), re.I))
    out = []
    for t in root.findall("nonDerivativeTable/nonDerivativeTransaction"):
        shares = _num(_txt(t, "transactionAmounts/transactionShares/value"))
        if not shares:
            continue
        out.append({
            "owner": name, "director": is_dir, "officer": is_off, "title": title,
            "code": _txt(t, "transactionCoding/transactionCode"),
            "shares": shares,
            "price": _num(_txt(t, "transactionAmounts/transactionPricePerShare/value")) or 0.0,
            "disposed": _txt(t, "transactionAmounts/transactionAcquiredDisposedCode/value") == "D",
            "owned_after": _num(_txt(t, "postTransactionAmounts/sharesOwnedFollowingTransaction/value")),
            "date": _txt(t, "transactionDate/value"),
            "plan_10b5_1": plan,
        })
    return out


def _is_ceo_cfo(title: str) -> bool:
    return bool(re.search(r"chief executive|\bceo\b|chief financial|\bcfo\b|principal (?:executive|financial)", title or "", re.I))


def summarise_form4(txs: list[dict]) -> dict:
    """Discretionary open-market activity by officers / directors only."""
    sells, buys = {}, {}
    big_exec = []
    for t in txs:
        if not (t["officer"] or t["director"]):
            continue                       # a 10% owner's trades are not insider-confidence evidence
        if t["code"] == "S" and t["disposed"] and not t["plan_10b5_1"]:
            val = t["shares"] * t["price"]
            sells[t["owner"]] = sells.get(t["owner"], 0.0) + val
            before = t["shares"] + (t["owned_after"] or 0.0)
            frac = t["shares"] / before if before else 0.0
            if _is_ceo_cfo(t["title"]) and frac >= 0.25 and val >= 250_000:
                big_exec.append({"owner": t["owner"], "title": t["title"], "fraction": round(frac, 3), "value": round(val)})
        elif t["code"] == "P" and not t["disposed"]:
            buys[t["owner"]] = buys.get(t["owner"], 0.0) + t["shares"] * t["price"]
    return {"sellers": len(sells), "sell_value": round(sum(sells.values())),
            "buyers": len(buys), "buy_value": round(sum(buys.values())), "large_exec_sales": big_exec}


def form4_evidence(sm: dict, n_forms: int, accession: str = "") -> dict[str, list[dict]]:
    obs = {"accession": accession, "value": {k: sm[k] for k in ("sellers", "sell_value", "buyers", "buy_value")}}
    out: list[dict] = []
    if sm["sellers"] >= 3 and sm["sell_value"] >= 1_000_000 and sm["buyers"] == 0:
        out.append(rt.ev(SRC_F4, f"{sm['sellers']} officers/directors sold ${sm['sell_value'] / 1e6:,.1f}M outside a 10b5-1 plan "
                                  f"in {WINDOW_DAYS} days, with no insider buying", 0.4, trend=True, observed=obs))
    for b in sm["large_exec_sales"][:1]:
        out.append(rt.ev(SRC_F4, f"{b['title'] or 'CEO/CFO'} {b['owner']} sold {b['fraction']:.0%} of their holding "
                                  f"(${b['value'] / 1e6:,.1f}M) outside a 10b5-1 plan", 0.3, trend=True, observed=obs))
    if sm["buyers"] >= 2:
        out.append(rt.ev(SRC_F4, f"{sm['buyers']} insiders bought ${sm['buy_value'] / 1e6:,.1f}M in the open market in "
                                  f"{WINDOW_DAYS} days (mitigating)", -0.3, trend=True, observed=obs))
    return {"TX-GOV": out} if out else {}


# ── Schedule 13D ────────────────────────────────────────────────────────────

def classify_13d_intent(text: str) -> str:
    """activist | passive | unknown, from Item 4 (Purpose of Transaction) wording."""
    t = re.sub(r"\s+", " ", text or "")
    m = re.search(r"item\s*4[\.\s:—\-–]*purpose of transaction(.{0,6000}?)(?:item\s*5|$)", t, re.I)
    body = m.group(1) if m else t[:8000]
    if not body.strip():
        return "unknown"
    if _ACTIVIST.search(body):
        return "activist"
    return "passive" if _PASSIVE.search(body) else "unknown"


def thirteen_d_evidence(filings: list[dict], intent: str, today: date) -> dict[str, list[dict]]:
    recent = [f for f in filings if (_days_ago(f["date"], today) or 9999) <= 180]
    if not recent:
        return {}
    initial = [f for f in recent if f["form"] in FORM_13D]
    obs = {"accession": recent[0]["accession_number"], "date": recent[0]["date"], "intent": intent}
    if initial:
        gov = {"activist": 0.6, "passive": 0.1}.get(intent, 0.3)
        what = {"activist": "with stated intent to influence the board / strategy", "passive": "stating investment purposes",
                "unknown": "(intent not parsed)"}[intent]
        return {"TX-STR": [rt.ev(SRC_13D, f"New Schedule 13D filed {initial[0]['date']} by a >=5% holder {what}", 0.5, trend=True, observed=obs)],
                "TX-GOV": [rt.ev(SRC_13D, f"Schedule 13D holder {what}", gov, trend=True, observed=obs)]}
    return {"TX-STR": [rt.ev(SRC_13D, f"Schedule 13D amended {recent[0]['date']} — a >=5% holder is still engaged", 0.2, trend=True, observed=obs)]}


# ── orchestration ───────────────────────────────────────────────────────────
_CACHE: dict[tuple, dict] = {}
_LOCK = threading.Lock()
_TTL_S = 6 * 3600


def analyze(ticker: str, cik: str, sub: dict, *, fetch_xml: Callable[[str, dict], str],
            fetch_text: Callable[[str, dict], str], today: Optional[date] = None) -> dict:
    """fetch_xml / fetch_text are injected (edgar_tool in production) so this is testable offline."""
    today = today or date.today()
    key = (str(cik), today.isoformat())
    with _LOCK:
        hit = _CACHE.get(key)
        if hit and time.time() - hit["_t"] < _TTL_S:
            return {k: v for k, v in hit.items() if k != "_t"}
    import edgar_tool as et
    f4 = [f for f in et.parse_filings(sub, {"4"})["4"] if (_days_ago(f["date"], today) or 9999) <= WINDOW_DAYS]
    f13 = et.parse_filings(sub, set(FORM_13D + FORM_13D_A))
    f13_all = sorted([f for lst in f13.values() for f in lst], key=lambda f: f["date"], reverse=True)

    gaps: list[str] = []
    txs: list[dict] = []
    read = 0
    for f in f4[:MAX_FORM4]:
        try:
            parsed = parse_form4(fetch_xml(cik, f))
        except Exception:
            parsed = None
        if parsed is None:
            continue            # unreadable: NOT counted as read, so it can never pass for "nothing notable"
        txs.extend(parsed)
        read += 1
    if f4 and not read:
        gaps.append("Form 4 filings exist but none could be read — insider activity not scored")
    if len(f4) > MAX_FORM4:
        gaps.append(f"{len(f4)} Form 4 filings in {WINDOW_DAYS} days; the newest {MAX_FORM4} were read")
    sm = summarise_form4(txs)
    evidence: dict[str, list[dict]] = {}

    def merge(part):
        for tx, items in part.items():
            evidence.setdefault(tx, []).extend(items)

    merge(form4_evidence(sm, read, f4[0]["accession_number"] if f4 else ""))

    intent = "unknown"
    if any((_days_ago(f["date"], today) or 9999) <= 180 for f in f13_all):
        latest_initial = next((f for f in f13_all if f["form"] in FORM_13D), None) or f13_all[0]
        try:
            intent = classify_13d_intent(fetch_text(cik, latest_initial))
        except Exception:
            intent = "unknown"
        merge(thirteen_d_evidence(f13_all, intent, today))

    out = {"ticker": ticker.upper(), "window_days": WINDOW_DAYS, "form4": {**sm, "filings_in_window": len(f4), "filings_read": read},
           "schedule_13d": {"filings_180d": [f for f in f13_all if (_days_ago(f["date"], today) or 9999) <= 180][:5], "intent": intent},
           "evidence": evidence, "gaps": gaps, "not_covered": NOT_COVERED}
    with _LOCK:
        _CACHE[key] = {**out, "_t": time.time()}
        while len(_CACHE) > 32:
            _CACHE.pop(next(iter(_CACHE)))
    return out
