#!/usr/bin/env python3
"""
When does new information warrant re-assessing a company's risks?

Pure functions (no DB, no network, no clock): a watched ticker is summarised after every check, and two
summaries are compared. The result says WHETHER the change is material and WHY, in words a reviewer can
read. The sweep (risk_watch.py) starts a Gate 1 review when it is. Nothing here changes a register:
the register is rescored only by a normal run, and a human still approves it.

Material, in either direction:

  UP    a new allegation type that carries weight; a status or source-reliability step up
        (alleged -> under investigation -> disclosed -> adjudicated; unverified -> press -> primary);
        a weight increase of 0.2+ (e.g. a second outlet corroborates); the company withdrawing a
        controls conclusion; a category's allegation points rising 0.5+; a new late-filing notice
        (NT 10-Q / NT 10-K / NT 20-F), an amended report (10-K/A, 10-Q/A), a new periodic report, or
        an 8-K carrying an item that bears on risk (4.01, 4.02, 1.03, 1.05, 2.04, 3.01, 5.02, 2.06, 8.01)
  DOWN  a matter closed / cleared; a weight decrease of 0.2+; a company-filing matter that has aged
        out; a category's allegation points falling 0.5+

Deliberately NOT material:
  * a new allegation that only an unverified source reports (it is recorded, scored 0)
  * a headline that merely drops out of the news results (search results vary run to run, so absence
    from a news query is not evidence a matter is resolved; news-sourced matters leave through an
    explicit "closed / cleared" report or by ageing out of the recency window)
  * a change in how many outlets repeat a story, unless it moves the matter's weight
"""
from __future__ import annotations

from datetime import date, datetime
from typing import Optional

STATUS_RANK = {"closed": 0, "alleged": 1, "under_investigation": 2, "disclosed": 3, "adjudicated": 4}
RELIABILITY_RANK = {"low": 0, "press": 1, "primary": 2}
TRIGGER_8K_ITEMS = {"1.03", "1.05", "2.04", "3.01", "4.01", "4.02", "5.02", "2.06", "8.01"}
PERIODIC_FORMS = {"10-K", "10-Q", "20-F"}
MATERIAL_CATEGORY_DELTA = 0.5
MATERIAL_WEIGHT_DELTA = 0.2
RECENT_FILING_DAYS = 45            # a filing older than this is history, not news, when first seen
SUMMARY_VERSION = 1

_STATUS_WORDS = {"closed": "closed / cleared", "alleged": "alleged", "under_investigation": "under investigation",
                 "disclosed": "disclosed by the company", "adjudicated": "adjudicated / resolved"}


def filing_signature(f: dict) -> str:
    return f"{f.get('form', '')}:{f.get('accession_number') or f.get('accession') or ''}"


def recent_filings(sub_filings: dict, today: Optional[date] = None) -> list[dict]:
    """The risk-relevant filings from a parse_filings() result, newest first, trimmed to what the
    watcher compares: {sig, form, date, items}. `sub_filings` is {form: [filing, ...]}."""
    today = today or date.today()
    out = []
    for form, lst in (sub_filings or {}).items():
        for f in lst or []:
            try:
                age = (today - date.fromisoformat((f.get("date") or "")[:10])).days
            except ValueError:
                continue
            if age < 0 or age > 400:
                continue
            out.append({"sig": filing_signature(f), "form": form, "date": f["date"][:10],
                        "items": sorted({x.strip() for x in (f.get("items") or "").split(",") if x.strip()})})
    out.sort(key=lambda x: x["date"], reverse=True)
    return out[:60]


def summarize(analysis: dict, filings: Optional[list[dict]] = None) -> dict:
    """Compact, JSON-safe digest of one allegation_intel.analyze() result."""
    types = {}
    for t in analysis.get("types", []):
        types[t["type"]] = {"label": t["label"], "status": t["status"], "reliability": t["reliability"],
                            "multiplier": t.get("multiplier", 0.0), "corroboration": t.get("corroboration", 0),
                            "from_filing": bool(t.get("from_filing")), "denies": bool(t.get("company_denies")),
                            "lead": (t.get("lead") or {}).get("snippet", "")[:200]}
    cats: dict[str, float] = {}
    for r in analysis.get("impact", []):
        cats[r["tx"]] = round(cats.get(r["tx"], 0.0) + float(r.get("points") or 0.0), 2)
    news_gaps = [g for g in analysis.get("gaps", []) if g.lower().startswith("news")]
    return {"v": SUMMARY_VERSION, "types": types, "cats": cats,
            "withdrawn_controls": bool(analysis.get("supersedes")),
            "news_complete": not news_gaps and bool((analysis.get("news") or {}).get("queries", 0)),
            "filings": filings or []}


def _w(status: str) -> str:
    return _STATUS_WORDS.get(status, status)


def diff(prev: Optional[dict], cur: dict) -> dict:
    """Compare two summaries. Returns {first, material, direction, changes, reasons, cat_delta}.
    `changes` is every difference worth showing; `reasons` is the subset that makes it material."""
    if not prev or prev.get("v") != SUMMARY_VERSION:
        return {"first": True, "material": False, "direction": None, "changes": [], "reasons": [], "cat_delta": {}}
    changes: list[dict] = []

    def add(kind, severity, text, material, direction, **kw):
        changes.append({"kind": kind, "severity": severity, "text": text, "material": material,
                        "direction": direction, **kw})

    pt, ct = prev.get("types", {}), cur.get("types", {})
    for k, c in ct.items():
        p = pt.get(k)
        lbl = c["label"]
        if p is None:
            if c["multiplier"] > 0:
                add("new_matter", "high", f"New: {lbl} — {_w(c['status'])} ({c['reliability']} source)", True, "up", type=k)
            else:
                add("noted", "info", f"Noted, not scored: {lbl} — reported only by an unverified source", False, None, type=k)
            continue
        if c["status"] == "closed" and p["status"] != "closed":
            add("closed", "high", f"Closed / cleared: {lbl}", True, "down", type=k)
            continue
        up = (STATUS_RANK.get(c["status"], 0) > STATUS_RANK.get(p["status"], 0)
              or RELIABILITY_RANK.get(c["reliability"], 0) > RELIABILITY_RANK.get(p["reliability"], 0))
        dw = c["multiplier"] - p["multiplier"]
        if up and c["status"] != "closed" and (dw > 0 or STATUS_RANK.get(c["status"], 0) > STATUS_RANK.get(p["status"], 0)):
            src = "" if c["reliability"] == p["reliability"] else " (%s → %s source)" % (p["reliability"], c["reliability"])
            add("escalated", "high", "Escalated: %s — %s → %s%s" % (lbl, _w(p["status"]), _w(c["status"]), src), True, "up", type=k)
        elif dw >= MATERIAL_WEIGHT_DELTA:
            add("strengthened", "medium", f"Strengthened: {lbl} — weight {p['multiplier']:.2f} → {c['multiplier']:.2f}", True, "up", type=k)
        elif dw <= -MATERIAL_WEIGHT_DELTA:
            add("weakened", "medium", f"Weakened: {lbl} — weight {p['multiplier']:.2f} → {c['multiplier']:.2f}", True, "down", type=k)
        elif c["corroboration"] != p["corroboration"]:
            add("repeated", "info", f"{lbl}: now reported by {c['corroboration']} outlet(s) (was {p['corroboration']})", False, None, type=k)
    for k, p in pt.items():
        if k in ct:
            continue
        # News results vary run to run, so a news-sourced matter that is merely absent is NOT resolved.
        if p.get("from_filing") and p["multiplier"] > 0:
            add("aged_out", "medium", f"No longer in scope: {p['label']} (company-filing matter aged out of the window)", True, "down", type=k)
        else:
            add("absent", "info", f"Not seen this time: {p['label']} (news results vary; not treated as resolved)", False, None, type=k)

    if cur.get("withdrawn_controls") and not prev.get("withdrawn_controls"):
        add("controls_withdrawn", "high", "The company has withdrawn a prior internal-control conclusion (non-reliance)", True, "up")

    cd: dict[str, float] = {}
    for tx in set(prev.get("cats", {})) | set(cur.get("cats", {})):
        d = round(cur.get("cats", {}).get(tx, 0.0) - prev.get("cats", {}).get(tx, 0.0), 2)
        if d:
            cd[tx] = d
        if abs(d) >= MATERIAL_CATEGORY_DELTA:
            add("category_shift", "medium", f"{tx}: allegation-driven points {'+' if d > 0 else ''}{d}", True,
                "up" if d > 0 else "down", tx=tx, delta=d)

    seen = {f["sig"] for f in prev.get("filings", [])}
    new_filings = [f for f in cur.get("filings", []) if f["sig"] not in seen]
    # The first time a filing is seen it is news only if it is recent; a back-filled history is not.
    today = date.today()
    for f in new_filings:
        try:
            if (today - date.fromisoformat(f["date"])).days > RECENT_FILING_DAYS:
                continue
        except ValueError:
            continue
        form, items = f["form"], set(f.get("items") or [])
        if form.startswith("NT "):
            add("late_filing", "high", f"New {form} filed {f['date']} — a periodic report could not be filed on time", True, "up", filing=f["sig"])
        elif form.endswith("/A"):
            add("amended_report", "high", f"New {form} filed {f['date']} — a previously filed report was amended", True, "up", filing=f["sig"])
        elif form in PERIODIC_FORMS:
            add("periodic_report", "medium", f"New {form} filed {f['date']} — fresh controls conclusion and risk factors", True, "up", filing=f["sig"])
        elif form == "8-K" and items & TRIGGER_8K_ITEMS:
            add("current_report", "medium", f"New 8-K filed {f['date']} (Item {', '.join(sorted(items & TRIGGER_8K_ITEMS))})", True, "up", filing=f["sig"])
        else:
            add("other_filing", "info", f"New {form} filed {f['date']}", False, None, filing=f["sig"])

    reasons = [c for c in changes if c["material"]]
    dirs = {c["direction"] for c in reasons}
    direction = "mixed" if dirs == {"up", "down"} else ("up" if "up" in dirs else ("down" if "down" in dirs else None))
    return {"first": False, "material": bool(reasons), "direction": direction, "changes": changes,
            "reasons": reasons, "cat_delta": cd}


def describe(d: dict, limit: int = 4) -> str:
    """One notification-sized sentence for a material diff."""
    rs = d.get("reasons") or []
    head = "; ".join(r["text"] for r in rs[:limit])
    more = f" (+{len(rs) - limit} more)" if len(rs) > limit else ""
    return head + more
