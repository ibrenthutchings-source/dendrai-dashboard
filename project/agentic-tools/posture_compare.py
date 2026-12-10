"""Run-over-run posture comparison that only compares like with like.

The digest banner used to compare whole-run aggregates (average score and RAG counts). That is wrong
whenever the two runs scored different sets of risks: the evidence-scored model withholds categories
with no evidence, so a run can have fewer risks than the one before it, and "-5 RED" then reads as
improvement when the risks were simply not assessed. It is wrong again when the earlier run used the
older ratio-only scoring: its scores came from template baselines, not evidence, so a Red -> Green
move across that boundary says nothing about the company.

This module compares only risks present in BOTH runs, reports risks that appeared or disappeared
separately (never as improvement), and refuses to call a direction when the scoring basis changed.
Pure functions, no database."""
from __future__ import annotations

from typing import Any, Dict, List, Optional

MATERIAL_DELTA = 2.0          # points on the 0-25 scale, same as the change list
UNCHANGED_BAND = 0.25         # |avg delta| below this on matched risks reads as "unchanged"
_RANK = {"R": 2, "A": 1, "G": 0}


def rag_letter(v: Optional[str]) -> Optional[str]:
    return v[0].upper() if v and v[0].upper() in _RANK else None


def evidence_scored(risks: List[dict]) -> bool:
    """True when the run was scored by the evidence model (rows carry an evidence trail)."""
    return any(r.get("evidence") for r in risks or [])


def _keyed(risks: List[dict]) -> Dict[str, dict]:
    return {r["risk_ref"]: r for r in risks or [] if r.get("risk_ref") and r.get("score") is not None}


def compare(from_risks: List[dict], to_risks: List[dict]) -> Dict[str, Any]:
    a, b = _keyed(from_risks), _keyed(to_risks)
    matched = sorted(set(a) & set(b))
    added = sorted(set(b) - set(a))
    dropped = sorted(set(a) - set(b))
    from_ev, to_ev = evidence_scored(from_risks), evidence_scored(to_risks)
    # Moving from the ratio-only baseline to evidence scoring changes what a score means.
    basis_changed = to_ev and not from_ev

    def counts(rows: Dict[str, dict], refs: List[str]) -> Dict[str, int]:
        c = {"R": 0, "A": 0, "G": 0}
        for ref in refs:
            k = rag_letter(rows[ref].get("rag") or rows[ref].get("rag_status"))
            if k:
                c[k] += 1
        return c

    n = len(matched)
    avg_from = sum(a[r]["score"] for r in matched) / n if n else None
    avg_to = sum(b[r]["score"] for r in matched) / n if n else None
    delta = (avg_to - avg_from) if n else None
    cf, ct = counts(a, matched), counts(b, matched)

    if basis_changed:
        direction = "not_comparable"
    elif not n:
        direction = "not_comparable"
    elif abs(delta) < UNCHANGED_BAND and cf == ct:
        direction = "unchanged"
    else:
        direction = "worsened" if delta > 0 else "improved" if delta < 0 else "unchanged"

    moves = []
    for ref in matched:
        f, t = a[ref], b[ref]
        d = t["score"] - f["score"]
        fr, tr = rag_letter(f.get("rag") or f.get("rag_status")), rag_letter(t.get("rag") or t.get("rag_status"))
        crossed = bool(fr and tr and fr != tr)
        if crossed or abs(d) >= MATERIAL_DELTA:
            moves.append({"risk_ref": ref, "name": t.get("name") or t.get("risk_name"), "category": t.get("category"),
                          "from_band": fr, "to_band": tr, "from_score": f["score"], "to_score": t["score"],
                          "delta": d, "crossed": crossed})
    moves.sort(key=lambda m: (not m["crossed"], -abs(m["delta"])))

    return {
        "direction": direction, "basis_changed": basis_changed,
        "from_evidence_scored": from_ev, "to_evidence_scored": to_ev,
        "matched": n, "added": [b[r].get("name") or r for r in added], "dropped": [a[r].get("name") or r for r in dropped],
        "from_total": len(a), "to_total": len(b),
        "avg_from": avg_from, "avg_to": avg_to, "avg_delta": delta,
        "rag_from": cf, "rag_to": ct,
        "rag_delta": {k: ct[k] - cf[k] for k in "RAG"},
        "moves": moves,
    }


def headline(ticker: str, c: Dict[str, Any]) -> str:
    def fmt(x): return "n/a" if x is None else f"{x:.2f}"
    extra = []
    if c["added"]:
        extra.append(f"{len(c['added'])} newly assessed")
    if c["dropped"]:
        extra.append(f"{len(c['dropped'])} no longer assessed")
    tail = f" ({'; '.join(extra)})" if extra else ""
    if c["basis_changed"]:
        return (f"{ticker}: this run is not comparable with the previous one — the previous run used ratio-only scoring "
                f"({c['from_total']} risks) and this run is evidence-scored ({c['to_total']} assessed). "
                f"Run-over-run movement will be reported from the next loop.")
    if not c["matched"]:
        return f"{ticker}: no risks in common with the previous run, so no like-for-like comparison{tail}."
    d = c["avg_delta"]
    if c["direction"] == "unchanged":
        return f"{ticker}: posture unchanged on {c['matched']} like-for-like risks — avg {fmt(c['avg_from'])} -> {fmt(c['avg_to'])}{tail}."
    bits = [f"{v:+d} {lbl}" for v, lbl in ((c["rag_delta"]["R"], "RED"), (c["rag_delta"]["A"], "AMBER"), (c["rag_delta"]["G"], "GREEN")) if v]
    rag = ", ".join(bits) if bits else "no RAG band changes"
    return (f"{ticker}: posture {c['direction']} on {c['matched']} like-for-like risks — avg {fmt(c['avg_from'])} -> "
            f"{fmt(c['avg_to'])} ({d:+.2f}). {rag}{tail}.")
