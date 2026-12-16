#!/usr/bin/env python3
"""
Allegations, investigations and disclosed enforcement matters -> taxonomy evidence
WITH a stated impact on each risk it bears on.

Why this exists: the rest of the evidence pipeline reads *structured* disclosures
(XBRL, 10-K Item 9A / 1A, 8-K item numbers). An allegation — "material weakness",
"export-control violations", "secret contracts with China" — is usually first
reported by a regulator, a legislator or the press, and in a filing only as prose
(Notes / Legal Proceedings / 8-K Item 8.01). None of those paths read it.

Design (deterministic, like the rest of the evidence layer — no LLM):

  * Each item carries a STATUS and a SOURCE RELIABILITY, not just points:
        status       alleged | under_investigation | disclosed | adjudicated
        reliability  primary (SEC filing, DOJ / BIS / OFAC / SEC / Congress)
                     | press (major outlet) | low (anything else)
        corroboration  distinct press-or-better outlets reporting the same type
  * Every item states its IMPACT: the taxonomy categories it bears on, whether the
    link is `direct` or `contingent`, and why. That is the point of the layer —
    an allegation about export controls is a direct TX-TRD matter, but it also
    bears (contingently) on China revenue (TX-REV), SEC exposure (TX-REG), the
    contingency accrual (TX-FRQ).
  * Points are gated by status x reliability (see _multiplier). An uncorroborated
    allegation from a low-reliability source is shown with 0 points ("recorded, not
    scored") so the reviewer sees it without it moving a score on hearsay; the
    same allegation confirmed by a primary source scores in full.
  * Hypothetical filing language ("could", "may", "if we") is not an allegation.
    Boilerplate risk-factor text is therefore ignored; only sentences that state
    something has happened / is being alleged are used.
"""
from __future__ import annotations

import re
from datetime import date
from typing import Optional
from urllib.parse import urlparse

import risk_taxonomy as rt
import event_risk_map as erm
import icfr_intel

SOURCE_PREFIX = "Allegation intel"
MAX_POINTS_PER_CATEGORY = 4.0   # same ceiling as event_risk_map.MAX_EVENT_POINTS_PER_CATEGORY

# ── Allegation types ────────────────────────────────────────────────────
# routes: (taxonomy id, points if fully confirmed, direct|contingent, why)
ALLEGATION_TYPES: dict[str, dict] = {
    "control_weakness": {
        "label": "Material weakness / internal-control failure",
        "routes": [
            ("TX-AUD", 2.0, "direct", "Internal control over financial reporting is alleged to be deficient"),
            ("TX-FRQ", 1.5, "direct", "Reported numbers may rest on weak controls (misstatement risk)"),
            ("TX-REG", 0.6, "contingent", "SEC comment / enforcement exposure if a weakness is confirmed or was not disclosed"),
            ("TX-GOV", 0.4, "contingent", "Audit Committee oversight and CEO/CFO certification (SOX 302/404) are implicated"),
        ],
    },
    "export_violation": {
        "label": "Export-control / sanctions violation",
        "routes": [
            ("TX-TRD", 2.5, "direct", "Alleged breach of export-control or sanctions rules"),
            ("TX-REG", 1.0, "contingent", "BIS / DOJ / OFAC enforcement, penalties and licence consequences"),
            ("TX-REV", 0.8, "contingent", "Licence limits or revocation could constrain restricted-market sales"),
            ("TX-FRQ", 0.4, "contingent", "A loss contingency (ASC 450) may need to be accrued or disclosed"),
            ("TX-LIT", 0.4, "contingent", "Fines, penalties and counterparty claims are a contingent liability"),
            ("TX-OPS", 0.4, "contingent", "Distributor / channel-partner diligence and shipment holds"),
            ("TX-STR", 0.4, "contingent", "Customer and geographic concentration in the affected market"),
        ],
    },
    "undisclosed_arrangement": {
        "label": "Undisclosed / secret arrangements with high-risk-jurisdiction counterparties",
        "routes": [
            ("TX-REG", 1.2, "direct", "Possible disclosure-adequacy failure (Reg S-K, Rule 10b-5, Reg FD)"),
            ("TX-GOV", 0.8, "direct", "Board / management knowledge and approval of undisclosed arrangements"),
            ("TX-TRD", 1.0, "contingent", "Arrangement may touch controlled items or restricted parties"),
            ("TX-REV", 0.6, "contingent", "Revenue or customer concentration not fully visible to investors"),
            ("TX-STR", 0.5, "contingent", "Related-party / strategic exposure in the counterparty"),
            ("TX-FRQ", 0.5, "contingent", "Completeness of revenue, related-party and concentration disclosures"),
        ],
    },
    "icfr_non_reliance": {
        "label": "Prior ICFR / controls conclusions withdrawn (non-reliance)",
        "routes": [
            ("TX-AUD", 3.0, "direct", "Management and the auditor's ICFR conclusions can no longer be relied upon"),
            ("TX-FRQ", 2.0, "direct", "Previously issued reports were issued on controls now known to be deficient"),
            ("TX-REG", 1.0, "contingent", "SEC scrutiny of prior certifications, and possible amended filings"),
            ("TX-GOV", 0.8, "contingent", "CEO/CFO SOX 302/906 certifications and Audit Committee oversight"),
        ],
    },
    "internal_investigation": {
        "label": "Board / Audit Committee internal investigation",
        "routes": [
            ("TX-GOV", 1.5, "direct", "Independent investigation of senior management conduct / tone at the top"),
            ("TX-REG", 0.8, "contingent", "Findings may have to be self-reported to the SEC / DOJ / BIS"),
            ("TX-AUD", 0.6, "contingent", "Scope may widen to controls over financial reporting"),
            ("TX-FRQ", 0.4, "contingent", "Related-party and disclosure implications of what the investigation finds"),
            ("TX-KEY", 0.5, "contingent", "Findings can force the departure of the executives under review"),
        ],
    },
    "late_filing": {
        "label": "Late periodic report (Form 12b-25 / NT 10-Q, NT 10-K)",
        "routes": [
            ("TX-REG", 1.0, "direct", "Missed SEC deadline: listing-rule and filing-eligibility consequences"),
            ("TX-AUD", 0.8, "contingent", "Close or audit could not be completed — usually a controls or accounting issue"),
            ("TX-FRQ", 0.6, "contingent", "Reported results for the period are delayed and may change"),
        ],
    },
    "corruption": {
        "label": "Bribery / corruption (FCPA, UK Bribery Act) matter",
        "routes": [
            ("TX-REG", 1.5, "direct", "DOJ / SEC / foreign anti-corruption enforcement exposure"),
            ("TX-GOV", 0.8, "direct", "Tone at the top and board oversight of third-party intermediaries"),
            ("TX-FRQ", 0.6, "contingent", "Books-and-records and internal-accounting-controls provisions apply, and improper payments may be mis-recorded"),
            ("TX-AUD", 0.5, "contingent", "Auditor illegal-acts (AS 2405 / Section 10A) procedures may be triggered"),
            ("TX-LIT", 0.5, "contingent", "Penalties, disgorgement and monitor costs are a contingent liability"),
        ],
    },
    "antitrust": {
        "label": "Antitrust / competition-law matter",
        "routes": [
            ("TX-REG", 1.2, "direct", "Competition-authority investigation, fines or conduct remedies"),
            ("TX-STR", 0.6, "contingent", "Remedies can constrain M&A, bundling or pricing strategy"),
            ("TX-REV", 0.4, "contingent", "Behavioural remedies or damages claims may affect revenue"),
            ("TX-FRQ", 0.3, "contingent", "Loss-contingency accrual and disclosure judgement"),
            ("TX-LIT", 0.5, "contingent", "Fines and private damages claims are a contingent liability"),
        ],
    },
    "securities_litigation": {
        "label": "Securities class action / shareholder or derivative suit / short-seller report",
        "routes": [
            ("TX-REG", 0.8, "direct", "Litigation alleging misleading disclosure; often follows or precedes SEC interest"),
            ("TX-GOV", 0.6, "contingent", "Derivative suits target directors and officers (D&O exposure, board turnover)"),
            ("TX-FRQ", 0.5, "contingent", "Alleged misstatement; contingency accrual and disclosure judgement"),
            ("TX-LIT", 0.7, "direct", "Damages, settlement and defence costs are a contingent liability"),
        ],
    },
    "whistleblower_fraud": {
        "label": "Whistleblower / accounting-fraud allegation",
        "routes": [
            ("TX-FRQ", 1.5, "direct", "Allegation that reported results are misstated"),
            ("TX-AUD", 1.0, "direct", "Audit Committee and auditor must evaluate the allegation (SOX 301 complaint procedures)"),
            ("TX-GOV", 0.8, "direct", "Management integrity and speak-up channel effectiveness"),
            ("TX-REG", 0.8, "contingent", "SEC whistleblower-programme referral risk"),
        ],
    },
    "government_investigation": {
        "label": "Government investigation / subpoena",
        "routes": [
            ("TX-REG", 1.5, "direct", "Regulator or prosecutor inquiry into the company"),
            ("TX-FRQ", 0.3, "contingent", "Contingency accrual and disclosure judgement"),
            ("TX-LIT", 0.5, "contingent", "Fines, settlements and costs of responding are a contingent liability"),
        ],
    },
    "third_party_incident": {
        "label": "Vendor / service-provider / supply-chain technology incident",
        "routes": [
            ("TX-3PR", 1.5, "direct", "A critical third party or shared platform failed or was compromised"),
            ("TX-CYB", 0.8, "contingent", "Data or systems may be exposed through the provider"),
            ("TX-OPS", 0.6, "contingent", "Service disruption from a dependency the company does not control"),
        ],
    },
    "transaction": {
        "label": "Material transaction (8-K Item 8.01)",
        "routes": [
            ("TX-STR", 0.8, "direct", "Large acquisition: integration, valuation and concentration risk"),
            ("TX-REG", 0.4, "contingent", "Regulatory / antitrust approvals are a closing condition"),
            ("TX-CAP", 0.3, "contingent", "Funding and capital-structure effect of the consideration"),
        ],
    },
}

# ── Source reliability ───────────────────────────────────────────────────
PRIMARY_DOMAINS = (
    "sec.gov", "justice.gov", "bis.gov", "bis.doc.gov", "commerce.gov", "treasury.gov", "state.gov",
    "ftc.gov", "pcaobus.org", "congress.gov", "house.gov", "senate.gov", "sec.report",
)
PRESS_DOMAINS = (
    "reuters.com", "bloomberg.com", "wsj.com", "ft.com", "nytimes.com", "apnews.com", "cnbc.com",
    "washingtonpost.com", "economist.com", "barrons.com", "theinformation.com", "politico.com",
    "axios.com", "nikkei.com", "cbsnews.com", "nbcnews.com", "abcnews.go.com", "cnn.com", "pbs.org", "npr.org",
    "usatoday.com", "foxbusiness.com", "fortune.com", "businessinsider.com", "techcrunch.com", "theverge.com",
    "arstechnica.com", "wired.com", "finance.yahoo.com", "haaretz.com", "timesofisrael.com", "jpost.com",
    "semafor.com", "latimes.com", "japantimes.co.jp", "taipeitimes.com", "focustaiwan.tw", "marketwatch.com", "bbc.com", "bbc.co.uk", "scmp.com", "theguardian.com",
)


def _domain(url: str) -> str:
    try:
        host = (urlparse(url or "").hostname or "").lower()
    except ValueError:
        return ""
    return host[4:] if host.startswith("www.") else host


def reliability_of(domain: str) -> str:
    d = (domain or "").lower()
    if any(d == p or d.endswith("." + p) for p in PRIMARY_DOMAINS):
        return "primary"
    if any(d == p or d.endswith("." + p) for p in PRESS_DOMAINS):
        return "press"
    return "low"


# ── Sentence classification ──────────────────────────────────────────────
_HYPO = re.compile(r"\b(could|may|might|would|if (?:we|our|the)|potential(?:ly)?|likely|can result|"
                   r"in the event|there can be no assurance|no assurance|from time to time)\b", re.I)
_REALISED_CUE = re.compile(r"\b(received|has received|have received|was served|were served|is (?:the )?subject of|"
                           r"are (?:the )?subject of|we are (?:defending|cooperating)|has been|have been|"
                           r"was|were|announced|disclosed|reported|alleg\w+|charged)\b", re.I)

_TRADE = re.compile(r"controlled (?:products?|items?|chips?|technology)|export[- ]control|export (?:violation|licen[sc]e|law|rule|restriction)s?|\bentity list\b|"
                    r"bureau of industry and security|\bBIS\b|\bOFAC\b|sanctions? (?:evasion|violation|regime|law)s?|"
                    r"smuggl\w*|transship\w*|diver(?:t|ted|sion|ting)\w*\b[^.]{0,40}\b(?:chips?|gpus?|processors?|semiconductors?|ai (?:chips|accelerators)|servers?|equipment|technology|products|goods|components|aircraft|software)|"
                    r"unlicensed|embargo", re.I)
_ENFORCE = re.compile(r"re-?evaluat\w*|alleg\w*|accus\w*|violat\w*|breach\w*|illegal\w*|unlawful\w*|smuggl\w*|evad\w*|circumvent\w*|"
                      r"probe[ds]?\b|probing|investigat\w*|subpoena\w*|inquir\w*|charged|indict\w*|fine[ds]?\b|penalt\w*|"
                      r"lawmakers?|senators?|whistleblow\w*|complaint|lawsuit|sued|seiz\w*|arrest\w*", re.I)

_CONTROL = re.compile(r"material weakness(?:es)?|ineffective (?:internal )?controls?|"
                      r"internal controls? (?:over financial reporting )?(?:was|were|is|are) not effective|"
                      r"deficienc(?:y|ies) in (?:its |our |the )?internal control|accounting (?:irregularit\w+|fraud|misconduct)|"
                      r"improper(?:ly)? (?:recogni\w+|account\w+)", re.I)

_SECRET = re.compile(r"secret(?:ive|ly)?(?! (?:sauce|recipe))|undisclosed|non-?public|clandestine|concealed|"
                     r"behind closed doors|failed to disclose|did not disclose|not (?:been )?disclosed|hidden", re.I)
# Counterparty jurisdictions / entities whose undisclosed dealings are a sanctions, export-control or
# disclosure concern for most issuers (not specific to any one industry).
_JURISDICTION = re.compile(r"\bchina\b|\bchinese\b|beijing|\bprc\b|huawei|tencent|alibaba|bytedance|baidu|\bsmic\b|"
                           r"\brussia\w*|moscow|kremlin|\biran\w*|tehran|north korea\w*|pyongyang|\bsyria\w*|"
                           r"\bcuba\w*|venezuela\w*|belarus\w*|myanmar|state[- ]owned|\bccp\b", re.I)
_DEAL = re.compile(r"contract|deal|agreement|arrangement|supply|partnership|order|shipments?|licen[sc]e|customer|sales", re.I)
_TRADE_SECRET = re.compile(r"trade secrets?", re.I)

_ANTITRUST = re.compile(r"antitrust|anti-?monopoly|\bSAMR\b|competition (?:authority|regulator)", re.I)
# Words that say a matter is real (not merely a described law) — required for the issuer-agnostic types,
# whose subject-matter words ("FCPA", "antitrust") also appear in plain compliance-programme boilerplate.
_ENFORCE_STRONG = re.compile(r"alleg\w*|subpoena\w*|investigat\w*|probe[ds]?\b|probing|inquir\w*|charged|indict\w*|"
                             r"settle[sd]?\b|settlement|fine[ds]?\b|penalt\w*|pleaded|complaint|lawsuit|sued|"
                             r"wells notice|preliminary finding|found that|violated|ruled|raid(?:ed|s)?\b|"
                             r"whistleblow\w*|class action|filed (?:suit|a suit)", re.I)
_POLICY_BOILER = re.compile(r"policies|procedures|designed to|training|prevent\w*|prohibit\w*|our (?:code|program)|"
                            r"compliance program", re.I)
_CORRUPT = re.compile(r"\bFCPA\b|foreign corrupt practices|brib\w+|kickback\w*|improper payments?|"
                      r"corrupt(?:ion)? (?:probe|scheme|charges)|bribery act|anti-?corruption (?:probe|investigation)", re.I)
_ANTITRUST_ACT = re.compile(r"antitrust|anti-?competitive|price[- ]fixing|monopoli[sz]\w*|anti-?monopoly|\bSAMR\b|"
                            r"competition (?:authority|commission|regulator)|dawn raid|\bCMA\b|abuse of (?:a )?dominan\w+", re.I)
_SECLIT = re.compile(r"securities (?:class action|fraud (?:suit|lawsuit|class)|litigation)|shareholder (?:lawsuit|suit|class action|derivative)|"
                     r"derivative (?:suit|action|lawsuit|complaint)|short[- ]seller (?:report|attack)|class[- ]action (?:lawsuit|complaint|suit)|"
                     r"investors? (?:sued|filed suit)|stockholder (?:class action|derivative|lawsuit)", re.I)
_WHISTLE = re.compile(r"whistleblow\w*|accounting fraud|financial fraud|securities fraud|fraudulent (?:accounting|financial|reporting|revenue)|"
                      r"forensic (?:accounting|audit|review)|falsif\w+|cooked the books|inflated (?:revenue|sales|earnings)|channel stuffing|"
                      r"improperly recogni[sz]ed", re.I)
# Auditor's-report boilerplate ("assessing the risk that a material weakness exists") is not a finding.
_AUDIT_BOILER = re.compile(r"assessing the risk that a material weakness exists|our audits? (?:of|included)|"
                           r"we conducted our audit|a material weakness is a deficiency, or a combination", re.I)

_THIRD_PARTY = re.compile(r"(?:outage|breach|compromis\w+|cyber-?attack|ransomware|incident|disruption|failure|hack\w*)[^.]{0,90}"
                          r"(?:third[- ]party|vendor|service provider|supplier|cloud provider|managed service|software provider)|"
                          r"(?:third[- ]party|vendor|service provider|supplier|cloud provider|managed service|software provider)[^.]{0,90}"
                          r"(?:outage|breach|compromis\w+|cyber-?attack|ransomware|incident|disruption|failure|hack\w*)", re.I)

_NON_RELIANCE = re.compile(r"(?:should|can|could)? ?no longer be relied (?:up)?on|non-?reliance", re.I)
_INTERNAL_INV = re.compile(r"independent (?:members of the board|investigation|directors)|investigation overseen by|"
                           r"special committee|retained outside counsel|tone at the top|"
                           r"conflicts? of interest policy|code of conduct", re.I)

_GOVINV = re.compile(r"hearings? before (?:the )?(?:u\.s\. )?congress\w*|congressional (?:committees?|hearings?|inquir\w+)|"
                     r"subpoena\w*|wells notice|formal order of investigation|grand jury|civil investigative demand|"
                     r"department of justice|\bDOJ\b|\bSEC\b[^.]{0,30}(?:investigat|probe|inquir)|"
                     r"(?:formal|informal) (?:inquiry|investigation)", re.I)

_ACQ = re.compile(r"definitive agreement to (?:acquire|merge)|agreed to acquire|merger agreement|tender offer|"
                  r"to acquire [A-Z][\w.& ,-]{2,60}(?:, Inc\.|, Ltd\.|Corporation|Inc\.)", re.I)

_DENIES = re.compile(r"\b(den(?:y|ies|ied)|disput\w+|reject\w+|baseless|without merit|no evidence)\b", re.I)
_ADJUDICATED = re.compile(r"pleaded guilty|pled guilty|settle[sd]?\b|settlement with|consent (?:order|decree|agreement)|"
                          r"agreed to pay|ordered to pay|\bfined\b|civil penalty|convicted|sentenced", re.I)
_UNDER_INV = re.compile(r"investigat\w*|probe[ds]?\b|probing|subpoena\w*|inquir\w*|wells notice|charged|indict\w*|"
                        r"grand jury|examin\w*|under review|reviewing", re.I)

_FLS = re.compile(r"forward-looking|statements as to|important factors that could cause|safe harbor", re.I)
_ASSERTIVE = re.compile(r"\b(identified|determined|concluded|commenced|disclosed|received|announced|re-?evaluat\w+|"
                        r"indict\w+|charged|alleges?|reported)\b", re.I)

_SENT_SPLIT = re.compile(r"(?<=[.;!?])\s+(?=[A-Z“\"(])")


_ABBREV_ALWAYS = re.compile(r"\b(U\.S|U\.K|Mr|Ms|Mrs|Dr|vs|Jr|Sr|Pte|L\.P|Rep|Sen|St)\.|(?<=\s)([A-Z])\.(?=\s[A-Z])", re.I)
_ABBREV_CORP = re.compile(r"\b(Inc|Corp|Ltd|Co)\.(?=\s*[(“\"])", re.I)   # "Hugging Face, Inc. (“…”)" is not a sentence end


def _sentences(text: str) -> list[str]:
    t = re.sub(r"\s+", " ", (text or "").replace("’", "'"))
    t = re.sub(r"\s*[•●▪◦]\s*", ". ", t)                           # bullet lists carry no full stops
    t = re.sub(r"([.;!?])\s*\.(?=\s|$)", r"\1", t)                  # ...and don't double an existing one
    t = _ABBREV_ALWAYS.sub(lambda m: m.group(0)[:-1] + "\u2024", t)
    t = _ABBREV_CORP.sub(lambda m: m.group(0)[:-1] + "\u2024", t)
    return [s.strip().replace("\u2024", ".") for s in _SENT_SPLIT.split(t) if 25 <= len(s.strip()) <= 1200]


_TRIGGER = {"control_weakness": _CONTROL, "export_violation": _TRADE, "undisclosed_arrangement": _SECRET,
            "corruption": _CORRUPT, "antitrust": _ANTITRUST_ACT, "securities_litigation": _SECLIT, "whistleblower_fraud": _WHISTLE,
            "government_investigation": _GOVINV, "icfr_non_reliance": _NON_RELIANCE,
            "internal_investigation": _INTERNAL_INV, "third_party_incident": _THIRD_PARTY, "transaction": _ACQ}


def focus(sentence: str, atype: str, width: int = 300) -> str:
    """Long filing sentences carry several clauses; show the one that triggered the type."""
    if len(sentence) <= width:
        return sentence
    m = _TRIGGER[atype].search(sentence) if atype in _TRIGGER else None
    c = m.start() if m else 0
    a = max(0, c - width // 3)
    b = min(len(sentence), a + width)
    a = sentence.rfind(" ", 0, a) + 1 if a else 0
    return ("…" if a else "") + sentence[a:b].strip() + ("…" if b < len(sentence) else "")


def classify_sentence(s: str, *, allow_hypothetical: bool = False) -> list[str]:
    """Allegation type ids a single sentence evidences. Hypothetical filing
    language is skipped unless it also states a realised event."""
    if _FLS.search(s):
        return []
    if not allow_hypothetical and _HYPO.search(s) and not _REALISED_CUE.search(s):
        return []
    if not allow_hypothetical and _HYPO.search(s) and re.search(r"\b(could|may|might|would)\b", s, re.I):
        # "could" outweighs a stray "was"/"has been" — the clause describing a
        # possibility is not an event.
        if not re.search(r"\b(received|was served|were served|alleg\w+|charged|announced)\b", s, re.I):
            return []
    out: list[str] = []
    if _CONTROL.search(s) and not icfr_intel._MW_NEG.search(s) and not _AUDIT_BOILER.search(s):
        out.append("control_weakness")
    # A foreign antitrust finding about export-control *compliance* is a regulator
    # action (government_investigation), not itself an alleged export violation.
    if _TRADE.search(s) and _ENFORCE.search(s) and not _ANTITRUST.search(s):
        out.append("export_violation")
    if (_SECRET.search(s) and _JURISDICTION.search(s) and _DEAL.search(s)
            and not _TRADE_SECRET.search(s)):
        out.append("undisclosed_arrangement")
    if _GOVINV.search(s):
        out.append("government_investigation")
    if _CORRUPT.search(s) and _ENFORCE_STRONG.search(s):
        # "policies designed to prevent FCPA violations" is a programme description, not a matter;
        # it only counts when the sentence also reports something that happened.
        if not _POLICY_BOILER.search(s) or re.search(r"received|alleg\w+|subpoena|charged|settle\w*|agreed to pay|pleaded", s, re.I):
            out.append("corruption")
    if _ANTITRUST_ACT.search(s) and _ENFORCE_STRONG.search(s):
        out.append("antitrust")
    if _SECLIT.search(s):
        out.append("securities_litigation")
    if _WHISTLE.search(s) and not _AUDIT_BOILER.search(s):
        out.append("whistleblower_fraud")
    if _NON_RELIANCE.search(s) and re.search(r"internal control|\bICFR\b|disclosure controls|auditor|accounting firm|financial statements", s, re.I):
        out.append("icfr_non_reliance")
    if _THIRD_PARTY.search(s) and re.search(r"\b(affected|impacted|disrupted|experienced|occurred|suffered|caused|compromised|notified|reported|resulted)\b", s, re.I):
        out.append("third_party_incident")
    if _INTERNAL_INV.search(s) and re.search(r"investigat|review|retained|oversight|violat|failed", s, re.I):
        out.append("internal_investigation")
    return out


_CLOSED = re.compile(r"\b(?:dismissed|dropped|closed (?:its|the|an?) (?:investigation|probe|inquiry|case)|"
                     r"(?:investigation|probe|inquiry) (?:was |has been )?closed|no (?:further |enforcement )?action|"
                     r"cleared (?:of|by)|exonerat\w+|declined to (?:pursue|prosecute|bring)|withdr[ae]w (?:the )?(?:complaint|charges|case)|"
                     r"acquitted|concluded (?:its|the) (?:investigation|review)[^.]{0,60}(?:no|did not)|found no (?:evidence|wrongdoing|violation))", re.I)


def _status(text: str, *, company_filing: bool) -> str:
    if _ADJUDICATED.search(text):
        return "adjudicated"
    if _CLOSED.search(text):
        return "closed"
    if company_filing:
        return "disclosed"
    if _UNDER_INV.search(text):
        return "under_investigation"
    return "alleged"


def _multiplier(status: str, reliability: str, corroboration: int) -> float:
    """Fraction of an item's full points that is scored. Hearsay is recorded, not scored."""
    if status in ("adjudicated", "disclosed"):
        return 1.0
    if status == "closed":
        return 0.3 if reliability in ("primary", "press") else 0.0   # a closed matter keeps a residual weight
    if status == "under_investigation":
        return {"primary": 1.0, "press": 0.6 if corroboration >= 2 else 0.4}.get(reliability, 0.0)
    # alleged
    if reliability == "primary":
        return 0.6
    if reliability == "press":
        return 0.5 if corroboration >= 2 else 0.25
    return 0.0


STATUS_LABEL = {"alleged": "Alleged", "under_investigation": "Under investigation",
                "disclosed": "Disclosed by company", "adjudicated": "Adjudicated / resolved",
                "closed": "Closed / cleared"}
RELIABILITY_LABEL = {"primary": "primary source", "press": "major press", "low": "unverified source"}


# ── Item construction ────────────────────────────────────────────────────

def _mk_item(atype: str, snippet: str, *, source: str, when: str, url: str = "",
             reliability: str, company_filing: bool, domain: str = "") -> dict:
    return {"type": atype, "snippet": snippet[:320], "source": source, "date": (when or "")[:10],
            "url": url, "reliability": reliability, "domain": domain,
            "status": _status(snippet, company_filing=company_filing),
            "company_denies": bool(_DENIES.search(snippet)), "company_filing": company_filing,
            "assertive": 1 if _ASSERTIVE.search(snippet) else 0}


def scan_filing_text(text: str, *, source: str, when: str, url: str = "", max_items: int = 12) -> list[dict]:
    """Sentence-level scan of a company filing (10-K / 10-Q notes, 8-K body)."""
    items, seen = [], set()
    for s in _sentences(text):
        for tid in classify_sentence(s):
            key = (tid, s[:80])
            if key in seen:
                continue
            seen.add(key)
            items.append(_mk_item(tid, focus(s, tid), source=source, when=when, url=url,
                                  reliability="primary", company_filing=True, domain="sec.gov"))
    return items[:max_items]


def classify_8k_other_event(text: str, *, when: str, url: str = "", source: str = "8-K Item 8.01") -> list[dict]:
    """8-K Item 8.01 / 7.01 (or 6-K) body: allegation types plus transactions."""
    items = scan_filing_text(text, source=source, when=when, url=url)
    for s in _sentences(text)[:40]:
        if _ACQ.search(s):
            items.append(_mk_item("transaction", focus(s, "transaction"), source=source, when=when, url=url,
                                  reliability="primary", company_filing=True, domain="sec.gov"))
            break
    return items


def classify_article(title: str, summary: str, *, url: str, source_domain: str, published: str,
                     company_terms: list[str]) -> list[dict]:
    """A news / press-release headline (+summary). Must name the company."""
    text = f"{title}. {summary}" if summary and summary.strip() and summary.strip() != title.strip() else title
    low = text.lower()
    if not _mentions(low, company_terms):
        return []
    dom = source_domain or _domain(url)
    rel = reliability_of(dom)
    out = []
    # headlines routinely use hedged verbs ("faces", "reportedly"); allow them
    for tid in classify_sentence(title, allow_hypothetical=True) or classify_sentence(text, allow_hypothetical=True):
        out.append(_mk_item(tid, title, source=f"News ({dom or 'unknown'})", when=published, url=url,
                            reliability=rel, company_filing=False, domain=dom))
    return out


def analyze_10q_controls(text: str, when: str = "", accession: str = "") -> dict:
    """10-Q Part I Item 4 (Controls and Procedures) — the interim equivalent of 10-K
    Item 9A. icfr_intel only reads the 10-K, so a weakness reported between annual
    filings never reached the register. Only adverse conclusions score."""
    starts = [m.start() for m in re.finditer(r"item\s*4\.?[\s:—\-–]*controls\s+and\s+procedures", text or "", re.I)]
    stop = re.compile(r"part\s+ii\b|item\s*1\.?[\s:—\-–]*legal\s+proceedings", re.I)
    sec = ""
    for st in starts:
        m = stop.search(text, st + 200)
        cand = text[st: m.start() if m else st + 20_000]
        if len(cand) > len(sec):
            sec = cand
    out = {"found": bool(sec), "flags": [], "evidence": {}}
    if not sec:
        return out
    p = icfr_intel.parse_9a(sec)
    out.update(p)
    obs = {"accession": accession}
    add = lambda tx, label, pts: out["evidence"].setdefault(tx, []).append(
        rt.ev("10-Q Item 4", label, pts, trend=True, observed=obs))
    if p["disclosure_controls_effective"] is False:
        add("TX-AUD", "Disclosure controls and procedures concluded NOT effective (latest 10-Q)", 1.0)
        add("TX-FRQ", "Disclosure controls and procedures concluded NOT effective (latest 10-Q)", 0.5)
        out["flags"].append("10q_disclosure_controls_not_effective")
    if p["icfr_effective"] is False:
        add("TX-AUD", "ICFR concluded NOT effective (latest 10-Q)", 2.0)
        add("TX-FRQ", "ICFR concluded NOT effective (latest 10-Q)", 1.5)
        out["flags"].append("10q_icfr_not_effective")
    if p["material_weakness"] and "10q_icfr_not_effective" not in out["flags"]:
        add("TX-AUD", "Material weakness identified (latest 10-Q)", 1.0)
        out["flags"].append("10q_material_weakness")
    if not out["flags"]:
        add("TX-AUD", "Latest 10-Q Item 4: disclosure controls effective, no material weakness reported", 0.0)
    return out


# ── Aggregation, impact and evidence ─────────────────────────────────────

def _group_corroboration(items: list[dict]) -> dict[str, int]:
    """type -> number of distinct press-or-better outlets (company filings count as one)."""
    seen: dict[str, set] = {}
    for it in items:
        if it["reliability"] in ("primary", "press") and not it.get("company_filing"):
            seen.setdefault(it["type"], set()).add(it["domain"] or it["source"])
    return {t: len(v) for t, v in seen.items()}


def build_evidence(items: list[dict], today: Optional[date] = None) -> dict:
    """Items -> {evidence: {tx: [ev]}, impact: [...], patterns: [...], review: [...]}.

    One evidence entry per (allegation type, category), built from the strongest item
    of that type; the other items are listed in `observed.also`."""
    today = today or date.today()
    corr = _group_corroboration(items)
    by_type: dict[str, list[dict]] = {}
    for it in items:
        it["corroboration"] = corr.get(it["type"], 0)
        it["multiplier"] = _multiplier(it["status"], it["reliability"], it["corroboration"])
        it["recency"] = erm.recency_weight(it["date"], today) if it["date"] else 0.5
        by_type.setdefault(it["type"], []).append(it)

    evidence: dict[str, list[dict]] = {}
    totals: dict[str, float] = {}
    impact, review, cands, types = [], [], [], []
    for atype, group in by_type.items():
        spec = ALLEGATION_TYPES[atype]
        group.sort(key=lambda i: (i["multiplier"], i["recency"], i.get("assertive", 0), i["date"]), reverse=True)
        best = group[0]
        closed = [g for g in group if g["status"] == "closed"]
        if closed and best["status"] != "closed":
            newest_closed = max(closed, key=lambda g: g["date"])
            newest_open = max((g for g in group if g["status"] != "closed"), key=lambda g: g["date"])
            if newest_closed["date"] > newest_open["date"]:
                best = newest_closed               # the matter was closed after it was last reported open
        if best["recency"] <= 0:
            continue                               # too old to bear on today's risk
        denies = any(g["company_denies"] for g in group)
        also = [{"source": g["source"], "date": g["date"], "url": g["url"]} for g in group[1:6]]
        types.append({"type": atype, "label": spec["label"], "status": best["status"],
                      "reliability": best["reliability"], "corroboration": best["corroboration"],
                      "company_denies": denies, "multiplier": best["multiplier"], "from_filing": bool(best["company_filing"]),
                      "lead": {"snippet": best["snippet"], "source": best["source"], "date": best["date"], "url": best["url"]}})
        if best["status"] in ("alleged", "under_investigation") and best["multiplier"] < 1.0:
            review.append({"type": atype, "label": spec["label"], "status": best["status"],
                           "reliability": best["reliability"], "snippet": best["snippet"], "url": best["url"],
                           "company_denies": denies,
                           "why": "Not yet confirmed by a primary source — scored at reduced weight"
                                  if best["multiplier"] else "Unverified source — recorded, not scored"})
        for tx, full_pts, kind, why in spec["routes"]:
            cands.append((full_pts * best["multiplier"] * best["recency"], atype, spec, best, denies, also, tx, full_pts, kind, why))

    # Strongest effects get the per-category budget first, so the cap trims the weakest
    # contribution rather than whichever allegation type happened to be iterated first.
    cands.sort(key=lambda c: -c[0])
    for raw, atype, spec, best, denies, also, tx, full_pts, kind, why in cands:
        pts = round(raw, 2)
        room = max(0.0, MAX_POINTS_PER_CATEGORY - totals.get(tx, 0.0))
        capped = pts > room
        pts = round(min(pts, room), 2)
        totals[tx] = totals.get(tx, 0.0) + pts
        note = ("category cap reached" if capped and pts == 0 else
                "scored" if pts > 0 else "recorded, not scored")
        outlets = best["corroboration"]
        if best["company_filing"]:
            who = f"{STATUS_LABEL[best['status']]} ({RELIABILITY_LABEL[best['reliability']]})"
            tail = f"; also reported by {outlets} outlet(s)" if outlets else ""
        else:
            who = (f"{STATUS_LABEL[best['status']]} ({RELIABILITY_LABEL[best['reliability']]}"
                   f"{', ' + str(outlets) + ' outlets' if outlets > 1 else ''})")
            tail = ""
        label = (f"{who} — {spec['label']} [{kind}]: {best['snippet'][:140]}{tail}"
                 f"{' — company denies' if denies else ''} — {note}")
        e = rt.ev(f"{SOURCE_PREFIX} · {best['source']}", label, pts, trend=True, observed={
            "allegation_type": atype, "status": best["status"], "reliability": best["reliability"],
            "corroboration": outlets, "link_kind": kind, "impact": why,
            "company_denies": denies, "url": best["url"], "date": best["date"],
            "multiplier": best["multiplier"], "full_points": full_pts, "also": also})
        evidence.setdefault(tx, []).append(e)
        impact.append({"type": atype, "label": spec["label"], "tx": tx, "kind": kind, "why": why, "points": pts,
                       "full_points": full_pts, "status": best["status"], "reliability": best["reliability"],
                       "capped": capped})
    for lst in evidence.values():
        lst.sort(key=lambda e: -e["points"])

    # Related allegations converging on the same issuer are a stronger signal than the sum of parts.
    present = {t for t, g in by_type.items() if g and g[0]["recency"] > 0}
    patterns = []
    core = {"export_violation", "undisclosed_arrangement", "control_weakness", "government_investigation",
            "internal_investigation", "icfr_non_reliance", "corruption", "whistleblower_fraud", "securities_litigation"}
    if len(present & core) >= 2:
        names = sorted(ALLEGATION_TYPES[t]["label"] for t in present if t in core)
        patterns.append({
            "label": "Converging allegations",
            "detail": "; ".join(names),
            "why": "Trade-compliance, disclosure and internal-control matters that appear together suggest a "
                   "common root cause (compliance culture / oversight) and raise the likelihood of a regulator "
                   "taking an interest in all of them. Review as one matter, not separately.",
            "tx": ["TX-REG", "TX-GOV", "TX-AUD", "TX-TRD"]})
    return {"evidence": evidence, "impact": impact, "patterns": patterns, "review": review, "types": types}


_NAME_SUFFIX = {"inc", "corp", "corporation", "co", "company", "ltd", "limited", "plc", "llc", "lp", "holdings",
                "holding", "group", "the", "sa", "nv", "ag", "se", "adr", "de", "new"}
# One-word brand names that are also everyday words or other organisations: a bare mention proves nothing.
_AMBIGUOUS_NAMES = {"target", "visa", "gap", "shell", "block", "square", "snap", "match", "carrier", "best", "dollar",
                    "general", "national", "united", "american", "global", "first", "universal", "ally", "unity",
                    "paramount", "live", "sun", "air", "royal", "citizens", "discover", "chase", "domino"}
_GENERIC_FIRST = {"united", "american", "first", "general", "national", "global", "international", "bank", "new", "advanced",
                  "western", "southern", "northern", "eastern", "central", "pacific", "atlantic", "great", "standard",
                  "royal", "star", "blue", "red", "green", "north", "south", "east", "west", "capital", "digital"}


def clean_name(name: str) -> str:
    """'NVIDIA CORP' -> 'nvidia'; 'United Airlines Holdings, Inc.' -> 'united airlines'."""
    toks = re.findall(r"[a-z0-9&]+", (name or "").lower().replace("/de/", " "))
    while toks and toks[-1] in _NAME_SUFFIX:
        toks.pop()
    return " ".join(toks)


def is_ambiguous(name: str) -> bool:
    n = clean_name(name)
    return " " not in n and n in _AMBIGUOUS_NAMES


def company_terms(ticker: str, company_name: str) -> list[str]:
    """Phrases that identify THIS company in a headline (matched on word boundaries). A multi-word
    name must appear in full ('United Airlines', not 'United'); an ambiguous one-word name needs a
    corporate qualifier or the ticker."""
    n = clean_name(company_name)
    terms: set[str] = set()
    if n:
        if is_ambiguous(company_name):
            terms.update(f"{n} {q}" for q in ("corp", "corporation", "inc", "stock", "shares", "ceo", "earnings"))
        else:
            terms.add(n)
            toks = n.split()
            if len(toks) > 1 and len(toks[0]) >= 4 and toks[0] not in _GENERIC_FIRST:
                terms.add(toks[0])                    # "Meta Platforms" is reported as "Meta"
    t = (ticker or "").strip().lower()
    if t.isalpha() and 3 <= len(t) <= 5 and not t.startswith("pvt"):
        terms.add(t)
    return sorted(terms)


def _mentions(text: str, terms: list[str]) -> bool:
    if not terms:
        return True
    return bool(re.search(r"\b(?:" + "|".join(re.escape(t) for t in terms) + r")\b", text.lower()))


# ── Live collection ──────────────────────────────────────────────────────
import time
import threading
from urllib.parse import quote_plus

NEWS_TTL_SECONDS = 1800
_NEWS_CACHE: dict[str, tuple[float, list[dict]]] = {}
_NEWS_LOCK = threading.Lock()
MAX_ENTRIES_PER_QUERY = 15
NEWS_WINDOW = "when:365d"


def _subject(name: str, ticker: str = "") -> str:
    """The quoted subject of a news query. Ambiguous one-word names are qualified so 'Target' does not
    return every story about a target."""
    base = (name or ticker or "").strip()
    t = (ticker or "").upper()
    if is_ambiguous(name):
        return f'("{base} Corporation" OR "{base} Corp" OR "{base} Inc"' + (f' OR "{t} stock")' if 2 <= len(t) <= 5 else ")")
    return f'("{base}"' + (f' OR "{t}")' if t.isalpha() and 3 <= len(t) <= 5 and t.lower() != base.lower() else ")")


def news_queries(name: str, ticker: str = "") -> list[tuple[str, str]]:
    """(topic, query) pairs. The site: query is how primary sources (DOJ / BIS / SEC /
    Treasury) are reached without depending on each agency still publishing an RSS feed."""
    n = _subject(name, ticker)
    primary = "(site:justice.gov OR site:bis.gov OR site:sec.gov OR site:treasury.gov OR site:house.gov OR site:senate.gov OR site:ftc.gov)"
    return [
        ("trade", f'{n} ("export controls" OR smuggling OR "export violation" OR "entity list" OR sanctions OR diversion)'),
        ("controls", f'{n} ("material weakness" OR "internal controls" OR restatement OR "accounting irregularities" OR "delays filing")'),
        ("undisclosed", f'{n} (secret OR undisclosed OR "non-public") (contract OR deal OR agreement OR arrangement)'),
        ("investigation", f'{n} (subpoena OR investigation OR probe OR "Justice Department" OR "Wells notice" OR "SEC charges")'),
        ("corruption", f'{n} (bribery OR FCPA OR corruption OR kickbacks)'),
        ("litigation", f'{n} ("class action" OR "short seller" OR whistleblower OR antitrust OR "securities fraud" OR "accounting fraud")'),
        ("resolution", f'{n} (settlement OR "investigation closed" OR dismissed OR cleared OR "no action")'),
        ("primary", f'{n} {primary}'),
    ]


def fetch_news(name: str, terms: list[str], *, ticker: str = "", now: Optional[float] = None) -> dict:
    """Google News RSS per topic -> classified items. Network failures are reported in
    `gaps`, never turned into 'no allegations'."""
    import feedparser
    import rss_ingest_service as rss

    key = f"{name.lower()}|{ticker.lower()}"
    now = now if now is not None else time.time()
    with _NEWS_LOCK:
        hit = _NEWS_CACHE.get(key)
        if hit and now - hit[0] < NEWS_TTL_SECONDS:
            return {"items": hit[1], "gaps": [], "cached": True, "queries": len(news_queries(name, ticker))}
    items, gaps, seen = [], [], set()
    for topic, q in news_queries(name, ticker):
        url = f"https://news.google.com/rss/search?q={quote_plus(q + ' ' + NEWS_WINDOW)}&hl=en-US&gl=US&ceid=US:en"
        raw = rss._fetch_raw(url)
        if raw is None:
            gaps.append(f"News query '{topic}' could not be fetched")
            continue
        parsed = feedparser.parse(raw)
        for e in parsed.entries[:MAX_ENTRIES_PER_QUERY]:
            title = (getattr(e, "title", "") or "").strip()
            src = getattr(e, "source", None) or {}
            href = src.get("href", "") if hasattr(src, "get") else ""
            outlet = src.get("title", "") if hasattr(src, "get") else ""
            # Google appends " - Outlet" to every headline
            if outlet and title.endswith(" - " + outlet):
                title = title[: -(len(outlet) + 3)]
            sig = re.sub(r"\W+", " ", title.lower())[:90]
            if not title or sig in seen:
                continue
            seen.add(sig)
            pub = ""
            if getattr(e, "published_parsed", None):
                pub = time.strftime("%Y-%m-%d", e.published_parsed)
            items.extend(classify_article(title, "", url=getattr(e, "link", "") or "",
                                          source_domain=_domain(href), published=pub, company_terms=terms))
    with _NEWS_LOCK:
        if not gaps or items:
            _NEWS_CACHE[key] = (now, items)
    return {"items": items, "gaps": gaps, "cached": False, "queries": len(news_queries(name, ticker))}


# ── Filing collection ────────────────────────────────────────────────────
import collections

_FILING_CACHE: "collections.OrderedDict[str, list[dict]]" = collections.OrderedDict()
_FILING_CACHE_MAX = 512        # small (scanned items, not filing text); sized for a multi-ticker watchlist
_FILING_LOCK = threading.Lock()
LOOKBACK_8K_DAYS = 365
NT_FORMS = ("NT 10-Q", "NT 10-K", "NT 20-F")
MAX_6K = 8


def _edgar_url(cik: str, filing: dict) -> str:
    return (f"https://www.sec.gov/Archives/edgar/data/{int(filing.get('cik') or cik)}/"
            f"{filing['accession_number'].replace('-', '')}/{filing['primary_document']}")


def _scan_cached(key: str, build) -> list[dict]:
    with _FILING_LOCK:
        hit = _FILING_CACHE.get(key)
        if hit is not None:
            _FILING_CACHE.move_to_end(key)
            return [dict(i) for i in hit]
    items = build()
    with _FILING_LOCK:
        _FILING_CACHE[key] = items
        while len(_FILING_CACHE) > _FILING_CACHE_MAX:
            _FILING_CACHE.popitem(last=False)
    return [dict(i) for i in items]


def collect_filing_items(cik: str, sub: dict, today: Optional[date] = None) -> dict:
    """Read the filings that can state an allegation / enforcement matter in prose:
    NT 10-Q / NT 10-K (the only place a delayed report's reason is given), the latest
    10-Q (Item 4 + notes), the latest 10-K (notes), and 8-K Items 8.01 / 7.01."""
    import edgar_tool as et
    today = today or date.today()
    gaps: list[str] = []
    checked: list[dict] = []
    items: list[dict] = []
    fm = et.parse_filings(sub, {"10-K", "10-Q", "8-K", "20-F", "6-K", *NT_FORMS})
    controls: dict = {}

    def read(f: dict, label: str, builder):
        key = f"{cik}:{f['accession_number']}:{label}"
        try:
            got = _scan_cached(key, lambda: builder(et.fetch_filing_text(cik, f) or "", f))
        except Exception as e:                       # one bad filing must not hide the rest
            gaps.append(f"{label} {f['date']} could not be read ({type(e).__name__})")
            return
        checked.append({"form": f["form"], "date": f["date"], "accession": f["accession_number"], "items": len(got)})
        items.extend(got)

    for form in NT_FORMS:
        for f in fm[form]:
            if erm.recency_weight(f["date"], today) <= 0:
                continue
            def b(text, f=f, form=form):
                src = f"{form} (Form 12b-25)"
                out = scan_filing_text(text, source=src, when=f["date"], url=_edgar_url(cik, f))
                out.append(_mk_item("late_filing", f"{form} filed {f['date']}: notification that the periodic report could not be filed on time (Rule 12b-25)",
                                    source=src, when=f["date"], url=_edgar_url(cik, f), reliability="primary",
                                    company_filing=True, domain="sec.gov"))
                return out
            read(f, form, b)

    if fm["10-Q"]:
        f = fm["10-Q"][0]
        def bq(text, f=f):
            out = scan_filing_text(text, source="10-Q notes", when=f["date"], url=_edgar_url(cik, f))
            c = analyze_10q_controls(text, f["date"], f["accession_number"])
            controls.update(c)
            return out + [{"__controls__": c}]
        key = f"{cik}:{f['accession_number']}:10-Q"
        try:
            got = _scan_cached(key, lambda: bq(et.fetch_filing_text(cik, f) or "", f))
            for g in got:
                if "__controls__" in g:
                    controls.update(g["__controls__"])
                else:
                    items.append(g)
            checked.append({"form": "10-Q", "date": f["date"], "accession": f["accession_number"], "items": len(got) - 1})
        except Exception as e:
            gaps.append(f"10-Q {f['date']} could not be read ({type(e).__name__})")
    elif fm["10-K"]:
        gaps.append("No 10-Q on file — interim controls conclusion not checked")

    if fm["10-K"]:
        f = fm["10-K"][0]
        read(f, "10-K", lambda text, f=f: scan_filing_text(text, source="10-K notes", when=f["date"], url=_edgar_url(cik, f)))

    # Foreign private issuers file 20-F annually and 6-K for current events (no item numbers).
    if fm["20-F"]:
        f = fm["20-F"][0]
        read(f, "20-F", lambda text, f=f: scan_filing_text(text, source="20-F notes", when=f["date"], url=_edgar_url(cik, f)))
    n6 = 0
    for f in fm["6-K"]:
        if n6 >= MAX_6K or erm.recency_weight(f["date"], today) <= 0:
            continue
        n6 += 1
        read(f, "6-K", lambda text, f=f: classify_8k_other_event(text, when=f["date"], url=_edgar_url(cik, f), source="6-K"))
    if not (fm["10-K"] or fm["20-F"]):
        gaps.append("No 10-K or 20-F on file — annual-report notes not checked")

    for f in fm["8-K"]:
        its = {x.strip() for x in (f.get("items") or "").split(",")}
        if not its & {"8.01", "7.01"}:
            continue
        try:
            age = (today - date.fromisoformat(f["date"][:10])).days
        except ValueError:
            continue
        if age > LOOKBACK_8K_DAYS:
            continue
        read(f, "8-K", lambda text, f=f: classify_8k_other_event(text, when=f["date"], url=_edgar_url(cik, f)))
    return {"items": items, "gaps": gaps, "checked": checked, "controls": controls}


def analyze(ticker: str, company_name: str, cik: str, sub: dict,
            include_news: bool = True, today: Optional[date] = None) -> dict:
    terms = company_terms(ticker, company_name)
    fil = collect_filing_items(cik, sub, today)
    items = list(fil["items"])
    gaps = list(fil["gaps"])
    news_info = {"queries": 0, "cached": False}
    if include_news:
        display = " ".join(w.capitalize() if w.isupper() and len(w) > 3 else w
                           for w in (clean_name(company_name) or ticker).split())
        display = display.title() if display.islower() else display
        n = fetch_news(display, terms, ticker=ticker)
        items.extend(n["items"])
        gaps.extend(n["gaps"])
        news_info = {"queries": n["queries"], "cached": n["cached"]}
    built = build_evidence(items, today)
    ev = built["evidence"]
    for tx, lst in (fil["controls"].get("evidence") or {}).items():
        ev.setdefault(tx, []).extend(lst)
    flags = sorted({*fil["controls"].get("flags", []), *(i["type"] for i in items)})
    # Stale benign evidence the reviewer must not rely on: the 10-K's "ICFR effective"
    # conclusion once the company has withdrawn it.
    supersedes = []
    if any(i["type"] == "icfr_non_reliance" for i in items):
        supersedes = [{"source": "10-K Item 9A", "match": "ICFR concluded effective",
                       "reason": "Company states the 10-K ICFR / disclosure-controls conclusions should no longer be relied upon"}]
    return {
        "ticker": ticker.upper(), "status": "ok", "evidence": ev, "impact": built["impact"],
        "patterns": built["patterns"], "review": built["review"], "types": built["types"], "supersedes": supersedes,
        "flags": flags, "gaps": gaps, "filings_checked": fil["checked"], "news": news_info,
        "items": sorted(items, key=lambda i: i["date"], reverse=True)[:60],
    }
