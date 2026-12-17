#!/usr/bin/env python3
"""
Auditor's report in the 10-K -> critical audit matters (CAMs) and the auditor's ICFR opinion.
Deterministic regex over the filing text; no LLM.

A CAM is a matter the auditor communicated to the audit committee that involved especially
challenging, subjective or complex judgment on a material account. It is the auditor's own view
of where the numbers are hardest to get right, so it is independent evidence, unlike management's
Item 9A statement. Most large filers have one to three, and a CAM is NOT a finding of error, so
it scores lightly:

  each CAM                                  +0.2 on the category it concerns (capped at +0.5 per category)
  Auditor's ICFR opinion ADVERSE (or
    disclaimed) while management says
    ICFR is effective                       TX-AUD +2.5   TX-FRQ +1.0   (the two disagree)
  Auditor's ICFR opinion adverse and
    management agrees                       0.0 (already scored from Item 9A, listed for the record)
  "No critical audit matters"               0.0, an assessed, benign result
  Auditor report not found / not parseable  NO evidence (never a clean bill of health)

These points are judgement, not fitted: no backtest covers CAMs (see MODEL_CARD).
"""
from __future__ import annotations

import re
from typing import Optional

import risk_taxonomy as rt

SOURCE = "10-K auditor's report (critical audit matters)"
SOURCE_ICFR = "10-K auditor's ICFR opinion"
CAM_POINTS = 0.2
CAM_CAP_PER_CATEGORY = 0.5


def _norm(t: str) -> str:
    return re.sub(r"[ \t]+", " ", (t or "").replace("’", "'").replace("“", '"').replace("”", '"')).strip()


# What each kind of CAM is about -> the taxonomy category it touches. First match wins.
_TOPICS: list[tuple[str, str, str]] = [
    (r"going concern|substantial doubt|debt covenant|covenant|liquidity", "TX-LIQ", "Liquidity / going concern"),
    (r"litigation|legal (?:proceeding|matter|contingenc)|loss contingenc|contingenc|regulatory (?:matter|investigation)|"
     r"investigation|settlement", "TX-LIT", "Litigation / contingencies"),
    (r"cyber|information technology|\bit\b general controls|information systems|data (?:breach|security)", "TX-CYB", "Information technology / cyber"),
    (r"uncertain tax|income tax|tax position|tax contingenc|valuation allowance|deferred tax", "TX-REG", "Income taxes"),
    (r"business combination|acquisition|purchase price allocation|merger", "TX-STR", "Acquisitions"),
    (r"inventor|supplier|supply chain|warranty|rebate|vendor", "TX-OPS", "Inventory / operations"),
    (r"revenue|contract with customer|performance obligation|multiple[- ]element|variable consideration", "TX-FRQ", "Revenue recognition"),
    (r"goodwill|intangible|impairment|long-lived|fair value|valuation|allowance for (?:credit|loan|doubtful)|credit loss|"
     r"loan loss|reserve|derivative|pension|insurance", "TX-FRQ", "Estimates and valuation"),
]

_LABELS = re.compile(
    r"^(?:description of the matter|how we addressed the matter in our audit|how the critical audit matter was addressed in the audit|"
    r"critical audit matter description|why the matter is a critical audit matter|principal considerations for our determination.*|"
    r"how we addressed the matter|description|basis for opinion|table of contents|\d{1,3})$", re.I)
_DEFN = re.compile(r"critical audit matters? (?:communicated below )?(?:is|are) a matter|communicated or required to be communicated to the audit committee", re.I)
_NOISE = re.compile(r"^(?:part\s+[ivx]+\.?|item\s*\d+[a-c]?\.?.*|.*\bform\s+10-k\b.*|table of contents|page \d+|\d{1,4}|.*\bllp$|/s/.*)$", re.I)
_REFER = re.compile(r"\s*[-–—�:]*\s*\(?refer(?:ence)? to (?:notes?|note)\b.*$", re.I)


def _clean_title(ln: str) -> tuple[str, Optional[str]]:
    """Title without the trailing 'Refer to Notes 2 and 7 ...' (returned separately as the note reference)."""
    note = None
    m = _REFER.search(ln)
    if m:
        nm = re.search(r"notes?\s+(\d+[A-Za-z]?(?:\s*(?:and|,|&)\s*\d+[A-Za-z]?)*)", ln[m.start():], re.I)
        note = ("Note " if "," not in nm.group(1) and " and " not in nm.group(1) else "Notes ") + nm.group(1) if nm else None
        ln = ln[:m.start()]
    ln = re.sub(r"[\s�\-–—:]+$", "", ln).strip()
    return ln, note


_END = re.compile(r"^/s/|we have served as (?:the|our)[^.\n]{0,40}auditor since|^report of independent registered public accounting firm|"
                  r"^opinion on internal control over financial reporting|^basis for opinion on internal control", re.I | re.M)
_DETAIL_START = re.compile(r"^(?:description of the matter|critical audit matter description|why the matter is a critical audit matter|"
                           r"as (?:described|discussed|disclosed|noted) in note|as (?:described|discussed) in the (?:consolidated )?financial statements)", re.I)


def extract_report(text: str) -> str:
    """The critical-audit-matters part of the auditor's report on the financial statements: from the
    'Critical Audit Matter(s)' heading to the auditor's signature. '' when there is no such report."""
    if not text:
        return ""
    best = ""
    for m in re.finditer(r"^[ \t]*critical\s+audit\s+matters?\s*$", text, re.I | re.M):
        window = text[m.end(): m.end() + 1200]
        if not _DEFN.search(window) and not re.search(r"no critical audit matters?|not (?:identify|identified)", window, re.I):
            continue
        e = _END.search(text, m.end() + 20)
        sec = text[m.start(): e.start() if e else m.end() + 20_000]
        if len(sec) > len(best):
            best = sec
    return best[:60_000]


def _topic(blob: str) -> tuple[str, str]:
    b = blob.lower()
    for rx, tx, label in _TOPICS:
        if re.search(rx, b):
            return tx, label
    return "TX-FRQ", "Accounting estimate"


def parse_cams(section: str) -> list[dict]:
    """[{title, note, summary, tx, topic}] for each CAM in the report section."""
    if not section:
        return []
    lines = [_norm(l) for l in section.split("\n")]
    lines = [l for l in lines if l]
    # drop the heading and the standard definition paragraph
    while lines and (re.match(r"(?i)^critical audit matters?$", lines[0]) or _DEFN.search(lines[0])):
        lines.pop(0)
    cams: list[dict] = []
    cur: Optional[dict] = None
    openers = re.compile(r"^(?:description of the matter|critical audit matter description|why the matter is a critical audit matter)", re.I)
    for i, ln in enumerate(lines):
        if _LABELS.match(ln) or _NOISE.match(ln):
            continue
        nxt = lines[i + 1] if i + 1 < len(lines) else ""
        # A title is a short line that the description label (or an "As described in Note..." paragraph) follows. A title may
        # end in a period when it carries a note reference ("... - Refer to Notes 2 and 7 to the financial statements.").
        short = len(ln) <= (220 if _REFER.search(ln) else 140)
        looks_like_title = short and not ln.endswith((";", ":", ",")) and (_REFER.search(ln) or not ln.endswith("."))
        if looks_like_title and not _DETAIL_START.match(ln) and (openers.match(nxt) or _DETAIL_START.match(nxt) or cur is None) \
                and (cur is None or cur.get("summary")):
            title, note = _clean_title(ln)
            if title:
                cur = {"title": title, "note": note, "summary": ""}
                cams.append(cur)
            continue
        if cur is not None and not cur["summary"] and len(ln) > 60:
            cur["summary"] = ln[:420]
            if not cur["note"]:
                nm = re.search(r"\bNotes?\s+(\d+[A-Za-z]?)", ln)
                if nm:
                    cur["note"] = "Note " + nm.group(1)
    out = []
    for c in cams:
        tx, topic = _topic(f"{c['title']} {c['summary']}")
        out.append({**c, "tx": tx, "topic": topic})
    return out


_ICFR_ADVERSE = re.compile(r"adverse opinion on internal control|has not maintained,? in all material respects,? effective internal control|"
                           r"did not maintain,? in all material respects,? effective internal control|"
                           r"internal control over financial reporting (?:was|is) not effective", re.I)
_ICFR_DISCLAIMER = re.compile(r"do not express an opinion on (?:the company'?s )?internal control|disclaimer of opinion on internal control", re.I)
_ICFR_CLEAN = re.compile(r"maintained,? in all material respects,? effective internal control over financial reporting", re.I)


_OPINION_CLAUSE = re.compile(r"in our opinion.{0,400}?internal control over financial reporting", re.I)


def icfr_opinion(text: str) -> str:
    """'unqualified' | 'adverse' | 'disclaimer' | 'none' (no auditor ICFR opinion found: exempt filer, or not parseable).
    Looks for the opinion sentence anywhere in the filing (it sits under different headings, or inside a combined
    report on the financial statements and ICFR), not only under one heading."""
    t = _norm(text or "")
    if _ICFR_DISCLAIMER.search(t):
        return "disclaimer"
    for m in _OPINION_CLAUSE.finditer(t):
        seg = t[max(0, m.start() - 250): m.end() + 80]
        if _ICFR_ADVERSE.search(seg):
            return "adverse"
    if _ICFR_ADVERSE.search(t) and re.search(r"adverse opinion on internal control", t, re.I):
        return "adverse"
    for m in _OPINION_CLAUSE.finditer(t):
        if _ICFR_CLEAN.search(t[m.start(): m.end() + 80]):
            return "unqualified"
    return "none"


def analyze(text: str, filing_date: str = "", accession: str = "", mgmt_icfr_effective: Optional[bool] = None) -> dict:
    out: dict = {"cams": {"found": False, "items": []}, "icfr_opinion": "none", "evidence": {}, "flags": []}
    ev = out["evidence"]

    def add(tx, label, pts, obs=None, source=SOURCE):
        ev.setdefault(tx, []).append(rt.ev(source, label, pts, observed={"accession": accession, "value": obs}))

    sec = extract_report(text)
    if sec:
        cams = parse_cams(sec)
        none_stated = bool(re.search(r"no critical audit matters?|(?:did not|do not) (?:identify|determine)[^.]{0,60}critical audit matters?|"
                                    r"determined that there (?:are|were) no critical audit matters?", _norm(sec), re.I))
        out["cams"] = {"found": True, "none_communicated": none_stated and not cams, "items": cams, "chars": len(sec)}
        if cams:
            per: dict[str, float] = {}
            for c in cams:
                give = min(CAM_POINTS, CAM_CAP_PER_CATEGORY - per.get(c["tx"], 0.0))
                per[c["tx"]] = per.get(c["tx"], 0.0) + max(give, 0.0)
                add(c["tx"], f"Critical audit matter: {c['title']}" + (f" ({c['note']})" if c.get("note") else ""),
                    max(give, 0.0), c["title"])
        elif none_stated:
            add("TX-FRQ", "Auditor communicated no critical audit matters", 0.0, "none")
    op = icfr_opinion(text)
    out["icfr_opinion"] = op
    if op in ("adverse", "disclaimer"):
        word = "ADVERSE" if op == "adverse" else "disclaimed"
        if mgmt_icfr_effective is False:
            add("TX-AUD", f"Auditor's ICFR opinion is {word} (management agrees; scored from Item 9A)", 0.0, op, SOURCE_ICFR)
        else:
            add("TX-AUD", f"Auditor's ICFR opinion is {word}, which contradicts management's conclusion", 2.5, op, SOURCE_ICFR)
            add("TX-FRQ", f"Auditor's ICFR opinion is {word}: reported numbers rest on weak controls", 1.0, op, SOURCE_ICFR)
        out["flags"].append("auditor_icfr_adverse")
    elif op == "unqualified":
        add("TX-AUD", "Auditor's ICFR opinion is unqualified", 0.0, op, SOURCE_ICFR)
    return out
