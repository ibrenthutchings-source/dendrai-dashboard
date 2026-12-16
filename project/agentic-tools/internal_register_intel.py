"""
Internal-register evidence — turns the auditor-maintained vendor (SOC 2) and AI-system registers into
taxonomy evidence for the audited company's own loop run.

These registers describe ONE company (the tenant's) and carry no ticker, so nothing here may attach to
an arbitrary ticker: the caller opts in explicitly (the "Internal registers" signal, default off), and
every item says it came from the internal register. Pure functions only — rows in, evidence out — so it is
testable offline; api_server reads the tables and enforces the screen permissions.

Design rules (same as the public-source passes):
  * Adverse-only where a clean reading could give false assurance. An empty or tiny register is a GAP,
    never "all vendors covered".
  * One finding is counted once per category.
  * 'Could not test' (INSUFFICIENT_DATA) is a gap, not a pass.

Routing:
  vendor register      -> TX-3PR  critical vendor with lapsed / absent SOC 2; SOC 2 lapsing soon;
                                  all critical vendors current (small mitigation, 3+ critical only)
  AI register          -> TX-GOV  oversight required but not defined; behavioural audit ESCALATE/MONITOR;
                                  in-house AI with lapsed assessment
                       -> TX-3PR  third-party AI with lapsed assessment; unregistered ("shadow") AI detected
"""
from __future__ import annotations

from datetime import date, datetime
from typing import Any, Optional

import risk_taxonomy as rt

SRC_VENDOR = "Internal vendor register"
SRC_AI = "Internal AI register"

SOON_DAYS = 60
MIN_CRITICAL_FOR_ASSURANCE = 3


def _d(v: Any) -> Optional[date]:
    if isinstance(v, datetime):
        return v.date()
    if isinstance(v, date):
        return v
    if isinstance(v, str) and v[:10]:
        try:
            return date.fromisoformat(v[:10])
        except ValueError:
            return None
    return None


def _lapsed(row: dict, key: str, today: date) -> bool:
    if str(row.get("status") or "").upper() == "EXPIRED":
        return True
    d = _d(row.get(key))
    return d is not None and d < today


def _names(rows: list[dict], key: str, n: int = 4) -> str:
    out = [str(r.get(key) or "?") for r in rows[:n]]
    more = len(rows) - n
    return ", ".join(out) + (f" and {more} more" if more > 0 else "")


def vendor_evidence(vendors: list[dict], today: date) -> dict:
    ev: dict[str, list[dict]] = {}
    gaps: list[str] = []
    if not vendors:
        return {"evidence": ev, "gaps": ["Vendor register is empty — third-party exposure from the register was not assessed"]}
    crit = [v for v in vendors if v.get("critical")]
    if not crit:
        gaps.append(f"{len(vendors)} vendor(s) on the register but none flagged critical — nothing scored")
        return {"evidence": ev, "gaps": gaps}

    lapsed = [v for v in crit if _lapsed(v, "soc2_expires_at", today)]
    missing = [v for v in crit if v not in lapsed and _d(v.get("soc2_expires_at")) is None]
    soon = [v for v in crit if v not in lapsed and (_d(v.get("soc2_expires_at")) is not None)
            and 0 <= (_d(v["soc2_expires_at"]) - today).days <= SOON_DAYS]
    items: list[dict] = []
    obs = {"critical_vendors": len(crit), "registered_vendors": len(vendors)}
    if lapsed:
        pts = min(2.0, 0.8 + 0.4 * (len(lapsed) - 1))
        items.append(rt.ev(SRC_VENDOR, f"{len(lapsed)} of {len(crit)} critical vendor(s) have a lapsed SOC 2 report: {_names(lapsed, 'vendor_name')}",
                           pts, observed={**obs, "lapsed": [v.get("vendor_name") for v in lapsed]}))
    if missing:
        pts = min(1.0, 0.4 * len(missing))
        items.append(rt.ev(SRC_VENDOR, f"{len(missing)} critical vendor(s) have no SOC 2 coverage date on record: {_names(missing, 'vendor_name')}",
                           pts, observed={**obs, "no_soc2": [v.get("vendor_name") for v in missing]}))
    if soon:
        items.append(rt.ev(SRC_VENDOR, f"{len(soon)} critical vendor(s) have SOC 2 coverage ending within {SOON_DAYS} days: {_names(soon, 'vendor_name')}",
                           0.2, trend=True, observed={**obs, "expiring": [v.get("vendor_name") for v in soon]}))
    if not items:
        if len(crit) >= MIN_CRITICAL_FOR_ASSURANCE:
            items.append(rt.ev(SRC_VENDOR, f"All {len(crit)} critical vendors have current SOC 2 coverage (register as maintained)",
                               -0.2, observed=obs))
        else:
            gaps.append(f"Only {len(crit)} critical vendor(s) registered — too few to treat as assurance")
    if items:
        ev["TX-3PR"] = items
    return {"evidence": ev, "gaps": gaps}


def ai_evidence(systems: list[dict], shadow: list[dict], today: date) -> dict:
    ev: dict[str, list[dict]] = {}
    gaps: list[str] = []

    def add(tx: str, item: dict) -> None:
        ev.setdefault(tx, []).append(item)

    if not systems and not shadow:
        return {"evidence": ev, "gaps": ["AI-system register is empty — AI governance from the register was not assessed"]}

    obs = {"registered_systems": len(systems)}
    # Oversight required but not defined
    noov = [s for s in systems if s.get("requires_human_oversight") and not s.get("human_oversight_defined")]
    if noov:
        high = [s for s in noov if str(s.get("risk_tier") or "").upper() == "HIGH"]
        pts = min(2.0, 1.0 + 0.4 * (len(high) - 1)) if high else min(1.0, 0.5 + 0.2 * (len(noov) - 1))
        add("TX-GOV", rt.ev(SRC_AI, f"{len(noov)} AI system(s) require human oversight but none is defined"
                                   f"{f' ({len(high)} high-risk)' if high else ''}: {_names(noov, 'system_name')}",
                            pts, observed={**obs, "systems": [s.get("system_name") for s in noov]}))

    # Behavioural audit outcomes
    esc = [s for s in systems if str(s.get("last_audit_verdict") or "").upper() == "ESCALATE"]
    mon = [s for s in systems if str(s.get("last_audit_verdict") or "").upper() == "MONITOR"]
    if esc:
        add("TX-GOV", rt.ev(SRC_AI, f"Behavioural audit contradicts the attested oversight on {len(esc)} AI system(s): {_names(esc, 'system_name')}",
                            min(2.0, 1.2 + 0.4 * (len(esc) - 1)), observed={**obs, "systems": [s.get("system_name") for s in esc]}))
    if mon:
        add("TX-GOV", rt.ev(SRC_AI, f"Behavioural audit flagged {len(mon)} AI system(s) for monitoring: {_names(mon, 'system_name')}",
                            0.5, trend=True, observed={**obs, "systems": [s.get("system_name") for s in mon]}))
    untested = [s for s in systems if s.get("requires_human_oversight")
                and str(s.get("last_audit_verdict") or "").upper() in ("", "INSUFFICIENT_DATA", "NONE")]
    if untested:
        gaps.append(f"{len(untested)} AI system(s) that require oversight have no usable behavioural audit "
                    f"({_names(untested, 'system_name')}) — whether oversight actually works is untested")

    # Lapsed assessments: third-party AI -> 3PR, in-house -> governance (high-risk only; low tiers are noise)
    lapsed = [s for s in systems if str(s.get("risk_tier") or "").upper() == "HIGH" and _lapsed(s, "assessment_expires_at", today)]
    tp = [s for s in lapsed if s.get("vendor")]
    ih = [s for s in lapsed if not s.get("vendor")]
    if tp:
        add("TX-3PR", rt.ev(SRC_AI, f"{len(tp)} high-risk third-party AI system(s) have a lapsed assessment: {_names(tp, 'system_name')}",
                            min(1.5, 0.6 + 0.3 * (len(tp) - 1)), observed={**obs, "systems": [s.get("system_name") for s in tp]}))
    if ih:
        add("TX-GOV", rt.ev(SRC_AI, f"{len(ih)} high-risk in-house AI system(s) have a lapsed assessment: {_names(ih, 'system_name')}",
                            min(1.0, 0.5 + 0.25 * (len(ih) - 1)), observed={**obs, "systems": [s.get("system_name") for s in ih]}))

    # Shadow AI: detected in connector data but never registered
    sh = [c for c in shadow if str(c.get("status") or "pending") == "pending"]
    if sh:
        add("TX-3PR", rt.ev(SRC_AI, f"{len(sh)} unregistered AI tool(s) detected in use and not yet assessed: {_names(sh, 'detected_name')}",
                            0.6 if len(sh) < 3 else 1.0, trend=True, observed={**obs, "detected": [c.get("detected_name") for c in sh]}))
    return {"evidence": ev, "gaps": gaps}


def analyze(vendors: Optional[list[dict]], systems: Optional[list[dict]], shadow: Optional[list[dict]],
            today: Optional[date] = None, *, vendors_visible: bool = True, ai_visible: bool = True) -> dict:
    """A half the caller may not read is reported as a gap and contributes nothing — never as clean."""
    today = today or date.today()
    gaps: list[str] = []
    merged: dict[str, list[dict]] = {}
    summary: dict[str, Any] = {}
    if vendors_visible:
        v = vendor_evidence(vendors or [], today)
        gaps += v["gaps"]
        for k, lst in v["evidence"].items():
            merged.setdefault(k, []).extend(lst)
        summary["vendors"] = len(vendors or [])
    else:
        gaps.append("Vendor register not readable with the current permissions — not assessed")
    if ai_visible:
        a = ai_evidence(systems or [], shadow or [], today)
        gaps += a["gaps"]
        for k, lst in a["evidence"].items():
            merged.setdefault(k, []).extend(lst)
        summary["ai_systems"] = len(systems or [])
        summary["shadow_candidates"] = len([c for c in (shadow or []) if str(c.get("status") or "pending") == "pending"])
    else:
        gaps.append("AI-system register not readable with the current permissions — not assessed")
    return {"evidence": merged, "gaps": gaps, "summary": summary, "as_of": today.isoformat(),
            "scope": "Tenant's own registers — apply only to the audited company"}
