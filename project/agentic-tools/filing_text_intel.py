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

Honest limits are returned in the result (status / flags), not hidden.
"""
from __future__ import annotations

import re
from typing import Optional

import risk_taxonomy as rt

SRC_CONC = "10-K customer/supplier concentration"
SRC_7A = "10-K Item 7A"
SRC_COV = "10-K debt covenants"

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
_7A_HEAD = re.compile(r"quantitative\s+and\s+qualitative\s+disclosures?\s+about\s+market\s+risk", re.I)
_7A_STOP = re.compile(r"item\s*8[\.\s:—\-–]*(?:consolidated\s+)?financial\s+statements", re.I)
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
    """Longest 'Quantitative and Qualitative Disclosures About Market Risk' block
    (the first hit is normally the table of contents). Also finds a 7A that
    points to an MD&A sub-heading of the same name."""
    if not text:
        return ""
    best = ""
    for m in _7A_HEAD.finditer(text):
        st = m.start()
        stop = _7A_STOP.search(text, st + 200)
        sec = text[st: stop.start() if stop else min(len(text), st + 30_000)]
        if len(sec) > len(best):
            best = sec
    return best[:60_000]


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
    for part in (_conc_evidence(conc, accession), _cov_evidence(cov, accession)):
        for tx, items in part.items():
            out["evidence"].setdefault(tx, []).extend(items)
    if cov["breach"]:
        out["flags"].append("covenant_breach")
    elif cov["waiver"]:
        out["flags"].append("covenant_waiver")
    if out["market_risk"]["status"] == "not_found":
        out["flags"].append("item_7a_not_found")
    return out
