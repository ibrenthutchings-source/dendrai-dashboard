#!/usr/bin/env python3
"""
10-K text passes that turn three disclosures into taxonomy evidence. Deterministic
regex over the filing text (no LLM); every point traces to a sentence and a number.

    Customer / supplier concentration   TX-STR (customers), TX-OPS (suppliers)
        A customer that accounts for a large share of revenue is disclosed with a
        percentage (ASC 280 requires it at >=10%). The share, not the mere
        existence of a major customer, carries the signal. "No customer accounted
        for 10%" is assessed and benign. Supplier dependence is only scored when a
        percentage is stated: sole-source boilerplate is already counted by the
        Item 1A pass (risk_factor_intel), so unquantified mentions are listed for
        the reviewer, never scored twice.

    Item 7A market risk                 TX-MAC
        The company's OWN sensitivity to rates / FX / commodity prices ("a
        hypothetical 10% change would reduce pre-tax income by $X"), scaled to
        operating income so a $50M exposure reads differently at a $200M and a
        $20B earner. Smaller reporting companies may omit 7A: that is reported as
        "not_required", never as a clean result. If a sentence gives several
        dollar amounts the SMALLEST is taken as the effect (the larger is usually
        the portfolio the % applies to). An unquantified 7A yields no evidence.

    Debt covenants                      TX-CAP (+ TX-LIQ)
        A stated breach / non-compliance or a covenant waiver. Hypothetical risk
        language ("a breach could result in...") and "we were in compliance" are
        not evidence of a breach.

    Litigation & contingent liabilities  TX-LIT
        Legal proceedings the 10-K actually describes (class actions, subpoenas,
        complaints) and the exposure it states in dollars (accrued, "reasonably possible"
        loss; damages SOUGHT count at half weight because plaintiffs' demands are
        inflated), scaled to book equity. "Not a party to any material legal
        proceedings" is assessed and benign. Generic "we may be sued from time to time"
        language is ignored. Securities-fraud / bribery / antitrust matters are scored
        for the regulatory categories by allegation_intel; this pass adds the
        contingent-LIABILITY view of the same filing.

Honest limits are returned in the result (status / flags), not hidden.
"""
from __future__ import annotations

import re
from typing import Optional

import risk_taxonomy as rt

SRC_CONC = "10-K customer/supplier concentration"
SRC_7A = "10-K Item 7A"
SRC_COV = "10-K debt covenants"
SRC_LIT = "10-K legal proceedings"

_UNIT = {"billion": 1e9, "million": 1e6, "thousand": 1e3}


def _norm(t: str) -> str:
    return re.sub(r"\s+", " ", (t or "").replace("’", "'").replace("“", '"').replace("”", '"'))


def _sentences(text: str) -> list[str]:
    return re.split(r"(?<=[.;])\s+", _norm(text))


# ── Concentration ───────────────────────────────────────────────────────────
_PCT = re.compile(r"(\d{1,3}(?:\.\d+)?)\s*%")
_ACCOUNT = re.compile(r"accounted for|represented|comprised|constituted|made up|\bwere\b|\bwas\b|\bcontributed\b", re.I)
_REV = re.compile(r"revenue|net sales|\bsales\b|receivable", re.I)
_NO_CUST = re.compile(r"\bno\s+(?:single\s+|individual\s+|one\s+)?(?:end\s+)?customers?\b[^.]{0,100}(?:10|ten)\s*(?:%|percent)|"
                      r"(?:did|do|does) not have any (?:single\s+)?customers?|no customers? (?:accounted|represent)", re.I)
_TOPN = re.compile(r"\b(?:top|largest)\s+(?:(?:two|three|four|five|ten|\d{1,2})\s+)?(?:\w+\s+){0,2}customers", re.I)
_SUPPLIER = re.compile(r"supplier|vendor|foundr|contract manufacturer|manufacturing partner", re.I)
_PURCHASE = re.compile(r"purchas|cost of (?:revenue|sales|goods)|inventory|supply|procure|manufactur", re.I)
_UNQUANT_SUPPLY = re.compile(r"\b(?:sole|single)[- ](?:source|supplier|vendor|manufacturer|foundry)|"
                             r"limited number of (?:suppliers|vendors|manufacturers|foundries)|"
                             r"(?:rely|relies|depend|depends)\s+(?:solely\s+)?(?:on|upon)\s+(?:a\s+)?(?:single|sole|one)\b", re.I)


# A single named/numbered customer, not a customer GROUP ("automotive customers
# were 20% of revenue" is an end market, "customers in China" is a geography).
_SINGLE = re.compile(r"\b(?:one|two|three|four|five|single|largest|top|major|significant|direct|indirect|distributor)\b|"
                     r"(?-i:\bcustomers?\s+(?:[A-Z]|[1-5])\b)", re.I)
_GEOGRAPHIC = re.compile(r"customers?\s+(?:located|based|domiciled|headquartered|in|outside)\b|"
                         r"\b(?:united states|u\.s\.|china|europe|asia|international|domestic|region)\b", re.I)


# The percentage must sit close to "customer ... accounted for" — a sentence that merely
# mentions customers somewhere and a % somewhere else (an Executive Overview) is not a disclosure.
_CUST_PCT = re.compile(r"(?:customers?|distributors?)\b[^.%]{0,100}?"
                       r"(?:accounted for|represent(?:ed|s)|comprised|constituted|made up|contributed)\b[^.%]{0,80}?"
                       r"\d{1,3}(?:\.\d+)?\s*%", re.I)
_COUNT = {"two": 2, "three": 3, "four": 4, "five": 5}
_N_CUSTOMERS = re.compile(r"\b(two|three|four|five)\s+(?:\w+\s+){0,2}customers", re.I)


def _pcts(s: str) -> list[float]:
    return [float(x) for x in _PCT.findall(s) if 0 < float(x) <= 100]


def concentration(text: str) -> dict:
    cust_single: list[dict] = []
    cust_combined: list[dict] = []
    supp: list[dict] = []
    unquant = 0
    none_over_10 = False
    for s in _sentences(text):
        low = s.lower()
        if "customer" in low and _NO_CUST.search(s):
            none_over_10 = True
            continue
        if _UNQUANT_SUPPLY.search(s):
            unquant += 1
        pcts = _pcts(s)
        if not pcts or not _ACCOUNT.search(s) or len(s) > 700:
            continue
        cm = _CUST_PCT.search(s) if "customer" in low or "distributor" in low else None
        if cm and _REV.search(s) and _SINGLE.search(s) and not _GEOGRAPHIC.search(s):
            tail = _pcts(s[cm.start():])
            if not tail:
                continue
            n = _N_CUSTOMERS.search(s)
            if _TOPN.search(s):
                cust_combined.append({"pct": max(tail), "sentence": s[:300]})
            else:
                cust_single.append({"pct": max(tail), "sentence": s[:300]})
                if n and len(tail) >= _COUNT[n.group(1).lower()]:
                    # "Three direct customers accounted for 25%, 18% and 13%": the group is the dependence.
                    cust_combined.append({"pct": round(sum(tail[:_COUNT[n.group(1).lower()]]), 1), "sentence": s[:300]})
        elif "customer" not in low and _SUPPLIER.search(s) and _PURCHASE.search(s):
            supp.append({"pct": max(pcts), "sentence": s[:300]})
    top = lambda xs: max(xs, key=lambda d: d["pct"]) if xs else None
    return {"customer_max": top(cust_single), "customer_topn": top(cust_combined),
            "supplier_max": top(supp), "no_customer_over_10": none_over_10,
            "unquantified_supply_mentions": unquant}


def _conc_evidence(c: dict, accession: str) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    obs = lambda v: {"accession": accession, "value": v}
    cm, tn, sm = c["customer_max"], c["customer_topn"], c["supplier_max"]
    cands = []
    if cm:
        p = cm["pct"]
        cands.append((1.5 if p >= 40 else 1.0 if p >= 25 else 0.6 if p >= 15 else 0.3,
                      f"Largest customer is {p:g}% of revenue/receivables", cm))
    if tn:
        p = tn["pct"]
        cands.append((1.0 if p >= 50 else 0.5 if p >= 35 else 0.2,
                      f"Top customers combined are {p:g}% of revenue/receivables", tn))
    if cands:
        pts, label, d = max(cands, key=lambda x: x[0])   # one item: never stack the same dependence twice
        out.setdefault("TX-STR", []).append(rt.ev(SRC_CONC, label, pts, observed=obs(d["sentence"])))
    elif c["no_customer_over_10"]:
        out.setdefault("TX-STR", []).append(rt.ev(SRC_CONC, "No customer disclosed at or above 10% of revenue", 0.0, observed=obs(True)))
    if sm:
        p = sm["pct"]
        out.setdefault("TX-OPS", []).append(rt.ev(
            SRC_CONC, f"A single supplier is {p:g}% of purchases/cost",
            1.2 if p >= 30 else 0.8 if p >= 15 else 0.3, observed=obs(sm["sentence"])))
    return out


# ── Item 7A ─────────────────────────────────────────────────────────────────
_7A_TITLE = r"quantitative\s+and\s+qualitative\s+disclosures?\s+about\s+market\s+risks?"
# A real heading starts its line, optionally as "Item 7A." / "ITEM 7A -". A cross-reference ('see the section
# titled "Quantitative and Qualitative Disclosures About Market Risk"') does not, and used to be taken as the
# section start, which made the "section" run for tens of thousands of characters of unrelated text.
_7A_HEAD = re.compile(r"^[ \t]*(?:part\s+ii[\.,]?\s*)?(?:item\s*7a[\.\s:—\-–]*)?" + _7A_TITLE, re.I | re.M)
_7A_STOP = re.compile(r"^[ \t]*item\s*8\b|^[ \t]*(?:consolidated\s+)?financial\s+statements\s+and\s+supplementa(?:ry|l)\s+data|"
                      r"item\s*8[\.\s:—\-–]*(?:consolidated\s+)?financial\s+statements|^[ \t]*report\s+of\s+independent\s+registered", re.I | re.M)
_7A_NO_STOP_CHARS = 8_000   # no closing heading found: do not guess a long section
_NOT_REQ = re.compile(r"smaller\s+reporting\s+compan[^.]{0,120}(?:not\s+required|not\s+applicable)|"
                      r"(?:not\s+required|not\s+applicable)[^.]{0,120}smaller\s+reporting", re.I)
_SENS_TRIGGER = re.compile(r"hypothetical|basis[- ]point|\bbps\b|\d+(?:\.\d+)?\s*%\s+(?:change|increase|decrease|adverse|"
                           r"movement|move|strengthen|weaken|appreciat|depreciat|fluctuat)", re.I)
_MONEY = re.compile(r"\$\s?([\d,]+(?:\.\d+)?)\s*(billion|million|thousand)\b", re.I)
_EXPOSURES = {
    "interest rate": re.compile(r"interest rate", re.I),
    "foreign currency": re.compile(r"foreign (?:currency|exchange)|exchange rate", re.I),
    "commodity": re.compile(r"commodit|raw material price", re.I),
    "equity price": re.compile(r"equity (?:price|securities)|stock price|marketable equity", re.I),
}


def extract_item_7a(text: str) -> str:
    """The Item 7A section: each heading-like start is tried (a table-of-contents row is skipped because the
    next heading follows within a few hundred characters) and the longest properly closed section wins.
    A section with no closing heading is kept only to a short length."""
    if not text:
        return ""
    best, loose = "", ""
    for m in _7A_HEAD.finditer(text):
        st = m.start()
        stop = _7A_STOP.search(text, m.end() + 200)
        if stop:
            sec = text[st: stop.start()]
            if len(sec) > len(best):
                best = sec
        else:
            sec = text[st: st + _7A_NO_STOP_CHARS]
            if len(sec) > len(loose):
                loose = sec
    return (best or loose)[:60_000]


def _amount(s: str) -> Optional[float]:
    vals = []
    for num, unit in _MONEY.findall(s):
        try:
            vals.append(float(num.replace(",", "")) * _UNIT[unit.lower()])
        except ValueError:
            pass
    vals = [v for v in vals if v > 0]
    return min(vals) if vals else None


def market_risk(text: str) -> dict:
    sec = extract_item_7a(text)
    if not sec:
        return {"status": "not_found", "exposures": [], "sensitivities": []}
    n = _norm(sec)
    if _NOT_REQ.search(n[:1500]):
        return {"status": "not_required", "exposures": [], "sensitivities": []}
    exposures = [k for k, rx in _EXPOSURES.items() if rx.search(n)]
    sens = []
    for s in _sentences(sec):
        if _SENS_TRIGGER.search(s) and len(s) < 900:
            a = _amount(s)
            if a is not None:
                sens.append({"amount": a, "sentence": s[:300]})
    return {"status": "quantified" if sens else "unquantified", "exposures": exposures, "sensitivities": sens,
            "chars": len(sec)}


def market_risk_evidence(mr: dict, operating_income: Optional[float], accession: str = "") -> dict[str, list[dict]]:
    """Scale the largest stated sensitivity to operating income. Run per request
    (not cached) because the base comes from the caller's XBRL ratios."""
    if not mr or mr.get("status") != "quantified":
        return {}
    top = max(mr["sensitivities"], key=lambda d: d["amount"])
    try:
        base = float(operating_income) if operating_income is not None else None
    except (TypeError, ValueError):
        base = None
    if not base or base <= 0:
        return {}   # no positive earnings base to scale against: listed for the reviewer, not scored
    r = top["amount"] / base
    pts = 1.0 if r >= 0.25 else 0.6 if r >= 0.10 else 0.3 if r >= 0.03 else 0.0
    label = (f"Stated market-risk sensitivity ${top['amount'] / 1e6:,.0f}M = {r:.0%} of operating income"
             if pts else f"Stated market-risk sensitivity ${top['amount'] / 1e6:,.0f}M is {r:.1%} of operating income")
    return {"TX-MAC": [rt.ev(SRC_7A, label, pts, observed={"accession": accession, "value": top["sentence"]})]}


# ── Covenants ───────────────────────────────────────────────────────────────
_COV_BREACH = re.compile(r"(?:were|was|are|is)\s+not\s+in\s+compliance\s+with[^.]{0,100}covenant|"
                         r"(?:breach(?:ed)?|violat(?:ed|ion)s?\s+of|default(?:ed)?\s+(?:on|under))[^.]{0,60}(?:financial\s+)?covenants?|"
                         r"covenants?[^.]{0,60}(?:was|were|has been|have been)\s+(?:breached|violated)|"
                         r"event(?:s)? of default (?:has|have) occurred", re.I)
_COV_WAIVER = re.compile(r"(?:obtained|received|entered into|executed)[^.]{0,80}(?:waiver|amendment)[^.]{0,100}covenant|"
                         r"covenant[^.]{0,80}(?:waiver|waived)", re.I)
_COV_HYP = re.compile(r"\b(?:could|may|might|would|if|in the event|failure to|failing to|risk of|subject to|requires? us to|"
                      r"contain[s]?|include[s]?)\b", re.I)
_COV_NEG = re.compile(r"\b(?:were|was|are|is|remain(?:ed)?)\s+in\s+compliance|no\s+(?:event of default|breach|violation)|"
                      r"not\s+(?:in\s+)?(?:breach|default|violation)|complied with", re.I)


def covenants(text: str) -> dict:
    breach: list[str] = []
    waiver: list[str] = []
    for s in _sentences(text):
        if "covenant" not in s.lower() and "event of default" not in s.lower():
            continue
        if len(s) > 700 or _COV_NEG.search(s) or _COV_HYP.search(s):
            continue
        if _COV_BREACH.search(s):
            breach.append(s[:300])
        elif _COV_WAIVER.search(s):
            waiver.append(s[:300])
    return {"breach": breach[:3], "waiver": waiver[:3]}


def _cov_evidence(c: dict, accession: str) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    obs = lambda v: {"accession": accession, "value": v}
    if c["breach"]:
        out.setdefault("TX-CAP", []).append(rt.ev(SRC_COV, "10-K states a debt covenant breach / non-compliance", 2.0, observed=obs(c["breach"][0])))
        out.setdefault("TX-LIQ", []).append(rt.ev(SRC_COV, "Debt covenant breach can accelerate repayment", 0.5, observed=obs(c["breach"][0])))
    elif c["waiver"]:
        out.setdefault("TX-CAP", []).append(rt.ev(SRC_COV, "A covenant waiver / amendment was needed (headroom was insufficient)", 1.0, observed=obs(c["waiver"][0])))
    return out


# ── Litigation ──────────────────────────────────────────────────────────────
_NO_PROC = re.compile(r"(?:not|no longer)\s+(?:currently\s+|presently\s+)?(?:a\s+)?party\s+to\s+any\s+(?:material\s+)?(?:pending\s+)?legal\s+proceedings?|"
                      r"no\s+(?:material\s+)?(?:pending\s+)?legal\s+proceedings?|"
                      r"not\s+(?:currently\s+|presently\s+)?(?:involved|subject)\s+(?:in|to)\s+any\s+(?:material\s+)?(?:pending\s+)?(?:legal|litigation)", re.I)
_MATTER = re.compile(r"class action|putative class|derivative (?:action|suit|complaint|lawsuit)|"
                     r"(?:filed|served|received)\s+(?:a|an)\s+(?:complaint|lawsuit|subpoena|civil investigative demand|demand letter|arbitration)|"
                     r"\bsubpoena|civil investigative demand|wells notice|"
                     r"(?:lawsuit|complaint|suit|action)\s+(?:was|were|has been|have been)\s+filed|"
                     r"arbitration (?:demand|proceeding)|(?:jury|court) (?:verdict|awarded|ordered)", re.I)
# Dollar amounts count only in sentences that are about a legal matter. Tax interest and penalties,
# inventory / warranty reserves, leases and restructuring accruals are NOT litigation.
_LIT_CTX = re.compile(r"litigation|lawsuit|legal (?:matter|proceeding|claim|action|settlement)|class action|settlement (?:of|with|agreement)|"
                      r"\binvestigation|damages|arbitration|verdict|loss contingenc", re.I)
_NOT_LIT = re.compile(r"\btax(?:es|ation)?\b|inventory|warranty|purchase (?:obligation|commitment)|\blease|restructuring|"
                      r"product return|insurance claims?|unrecognized", re.I)
# MD&A sentences about a CHANGE in a legal accrual / income line are not the exposure itself.
_CHANGE = re.compile(r"\b(?:increase[sd]?|decrease[sd]?|reduction|reduced|lapping|compared (?:to|with)|as compared|higher|lower|"
                     r"favorable|unfavorable|income|gains?)\b", re.I)
# A described matter has a procedural fact in it; a risk-factor bullet ("litigation, including class
# action lawsuits;") does not.
_PROCEDURAL = re.compile(r"pending|\bfiled\b|\bserved\b|\breceived\b|alleg|captioned|\bcourt\b|dismiss|appeal|certif|plaintiff|"
                         r"defendant|named as|\bv\.|jury|settle", re.I)
_POSSIBLE = re.compile(r"reasonably possible|possible loss|range of (?:reasonably )?possible|loss in excess of", re.I)
_SOUGHT = re.compile(r"\bseek(?:s|ing)?\b|\bdemand(?:s|ed|ing)?\b|damages of|in excess of", re.I)
_ACCRUAL = re.compile(r"accru|\breserve[sd]?\b|recorded (?:a |an )?(?:charge|liability|provision)", re.I)
_BOILER = re.compile(r"from time to time|ordinary course", re.I)
_LIT_HYP = re.compile(r"\b(?:could|may|might|would|if|whether|potential(?:ly)?)\b", re.I)


def litigation(text: str) -> dict:
    matters: list[str] = []
    no_proc = False
    exp = {"possible": None, "accrual": None, "sought": None}
    for s in _sentences(text):
        if len(s) > 900:
            continue
        if _NO_PROC.search(s) and "legal" in s.lower():
            no_proc = True
            continue
        if _BOILER.search(s) and not _MONEY.search(s):
            continue
        hyp = bool(_LIT_HYP.search(s))
        if not hyp and _MATTER.search(s) and _PROCEDURAL.search(s) and len(s) >= 45 and not s.lstrip().startswith(("•", "-", "·")) \
                and len(matters) < 40:
            matters.append(s[:300])
        # "range of reasonably possible loss ... $X" is a contingency by itself, even with no
        # litigation word in the sentence; "reasonably possible" without a LOSS is not.
        ctx = _LIT_CTX.search(s) or (_POSSIBLE.search(s) and re.search(r"\bloss", s, re.I))
        if ctx and not _NOT_LIT.search(s) and _MONEY.search(s) and not (hyp and not _POSSIBLE.search(s)) \
                and (_POSSIBLE.search(s) or not _CHANGE.search(s)):
            amt = max((float(n.replace(",", "")) * _UNIT[u.lower()] for n, u in _MONEY.findall(s)), default=None)
            kind = "possible" if _POSSIBLE.search(s) else "accrual" if _ACCRUAL.search(s) else "sought" if _SOUGHT.search(s) else None
            if kind and amt and (exp[kind] is None or amt > exp[kind]["amount"]):
                exp[kind] = {"amount": amt, "sentence": s[:300]}
    status = "matters" if matters else "no_proceedings" if no_proc else "none_found"
    return {"status": status, "n_matters": len(matters), "matters": matters[:5], "exposure": exp}


def litigation_evidence(lit: dict, equity: Optional[float], accession: str = "") -> dict[str, list[dict]]:
    """Scale the stated exposure to book equity (per request: equity is the caller's)."""
    exp = (lit or {}).get("exposure") or {}
    cands = [(v["amount"] * (0.5 if k == "sought" else 1.0), k, v) for k, v in exp.items() if v]
    try:
        eq = float(equity) if equity is not None else None
    except (TypeError, ValueError):
        eq = None
    if not cands or not eq or eq <= 0:
        return {}
    amt, kind, v = max(cands, key=lambda c: c[0])
    pts, share = rt.lit_scale_points(amt / eq)
    word = {"possible": "reasonably-possible loss", "accrual": "accrued liability", "sought": "damages sought (half weight)"}[kind]
    return {"TX-LIT": [rt.ev(SRC_LIT, f"Stated litigation {word} ${v['amount'] / 1e6:,.0f}M = {share} of equity", pts,
                             observed={"accession": accession, "value": v["sentence"]})]}


def _lit_evidence(lit: dict, accession: str) -> dict[str, list[dict]]:
    obs = lambda v: {"accession": accession, "value": v}
    out: dict[str, list[dict]] = {}
    n = lit["n_matters"]
    if n:
        pts = 1.0 if n >= 25 else 0.6 if n >= 8 else 0.3 if n >= 4 else 0.0
        out["TX-LIT"] = [rt.ev(SRC_LIT, f"{n} litigation / investigation matter(s) described in the 10-K", pts, observed=obs(lit["matters"][:2]))]
    elif lit["status"] == "no_proceedings":
        out["TX-LIT"] = [rt.ev(SRC_LIT, "10-K states no material legal proceedings", 0.0, observed=obs(True))]
    return out


def analyze(text: str, filing_date: str = "", accession: str = "") -> dict:
    """Cacheable part: everything that depends only on the filing. Market-risk
    scoring needs the caller's operating income, so it is added separately via
    market_risk_evidence()."""
    out: dict = {"evidence": {}, "flags": []}
    conc = concentration(text)
    out["concentration"] = conc
    cov = covenants(text)
    out["covenants"] = cov
    out["market_risk"] = market_risk(text)
    lit = litigation(text)
    out["litigation"] = lit
    for part in (_conc_evidence(conc, accession), _cov_evidence(cov, accession), _lit_evidence(lit, accession)):
        for tx, items in part.items():
            out["evidence"].setdefault(tx, []).extend(items)
    if cov["breach"]:
        out["flags"].append("covenant_breach")
    elif cov["waiver"]:
        out["flags"].append("covenant_waiver")
    if out["market_risk"]["status"] == "not_found":
        out["flags"].append("item_7a_not_found")
    return out
