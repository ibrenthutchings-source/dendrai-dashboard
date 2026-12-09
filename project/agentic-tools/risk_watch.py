#!/usr/bin/env python3
"""
risk_watch.py — keep every watched company's risks current.

The recurring Run Loop re-assesses a ticker on a calendar. That is too slow for the events that
matter most (a late-filing notice, a disclosed investigation, a withdrawn controls conclusion), and
it is pointless when nothing changed. This sweep adds the missing half: between scheduled runs it
re-reads the sources that can change a company's risk picture and, when the change is MATERIAL
(see risk_watch_logic), starts the same collection + Gate 1 review a scheduled run does, and tells
the schedule's owner and manager what changed and why.

  * The watchlist is the set of enabled schedules — no second list to maintain.
  * Cheap by design: SEC filings are cached per accession and news per ticker, so a check costs one
    submissions-index read, the news queries (30-min cache) and any filing not yet seen.
  * Nothing is rescored or approved here. A trigger produces a pending review; a person decides.
  * A baseline is recorded on first sight and never triggers. After a trigger there is a cool-down;
    a change suppressed by it is kept as "still to report" (the baseline is not advanced) and fires
    when the cool-down ends, so nothing is silently absorbed.
  * Works for any ticker with SEC filings; private companies (PVT-…) are skipped.

Environment: RISK_WATCH_ENABLED (1), RISK_WATCH_INTERVAL_MIN (60), RISK_WATCH_BATCH (3),
RISK_WATCH_COOLDOWN_H (6).
"""
from __future__ import annotations

import logging
import os
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional

import db
import risk_watch_logic as logic

logger = logging.getLogger("ubo.risk_watch")

ENABLED = os.environ.get("RISK_WATCH_ENABLED", "1") not in ("0", "false", "False", "")
INTERVAL_MIN = int(os.environ.get("RISK_WATCH_INTERVAL_MIN", "60"))
BATCH = int(os.environ.get("RISK_WATCH_BATCH", "3"))
COOLDOWN_H = float(os.environ.get("RISK_WATCH_COOLDOWN_H", "6"))
WATCH_FORMS = {"8-K", "NT 10-Q", "NT 10-K", "NT 20-F", "10-K", "10-Q", "20-F", "10-K/A", "10-Q/A", "20-F/A"}


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def default_analyzer(ticker: str) -> tuple[dict, list[dict]]:
    """(allegation_intel analysis, recent filings) for one ticker, using the same code the endpoint uses."""
    import edgar_tool as et
    import allegation_intel as ai
    meta, sub = et.get_company_info(ticker)
    analysis = ai.analyze(ticker, meta.get("company_name") or ticker, meta["cik"], sub)
    return analysis, logic.recent_filings(et.parse_filings(sub, WATCH_FORMS))


def _in_cooldown(state: Optional[dict], now: datetime) -> bool:
    t = (state or {}).get("last_trigger_at")
    return bool(t) and now - t < timedelta(hours=COOLDOWN_H)


def _trigger_payload(d: dict, now: datetime) -> dict:
    return {"at": now.isoformat(), "direction": d["direction"], "summary": logic.describe(d),
            "reasons": [{"kind": r["kind"], "text": r["text"], "direction": r["direction"]} for r in d["reasons"]],
            "cat_delta": d["cat_delta"]}


def check_ticker(schedule: dict, *, analyzer: Optional[Callable] = None, now: Optional[datetime] = None,
                 runner: Optional[Callable] = None, dry_run: bool = False) -> dict:
    """Check one watched ticker. Returns {status, ...} where status is one of
    baseline | unchanged | updated | triggered | cooldown | busy | skipped | error | would_trigger."""
    ticker = schedule["ticker"].upper()
    now = now or _utcnow()
    if ticker.startswith("PVT-"):
        return {"ticker": ticker, "status": "skipped", "reason": "private company — no SEC filings to watch"}
    state = db.get_risk_watch_state(ticker)
    try:
        analysis, filings = (analyzer or default_analyzer)(ticker)
    except Exception as exc:           # a failed read is not "nothing changed": keep the baseline, record why
        logger.warning("risk watch %s: analysis failed: %s", ticker, exc)
        if not dry_run:
            db.put_risk_watch_state(ticker, error=f"{type(exc).__name__}: {exc}")
        return {"ticker": ticker, "status": "error", "error": str(exc)[:300]}

    cur = logic.summarize(analysis, filings)
    d = logic.diff((state or {}).get("summary"), cur)
    out = {"ticker": ticker, "diff": {k: d[k] for k in ("material", "direction", "reasons", "changes", "cat_delta")}}

    if d["first"]:
        if not dry_run:
            db.put_risk_watch_state(ticker, summary=cur)
        return {**out, "status": "baseline"}
    if not d["material"]:
        if not dry_run:
            db.put_risk_watch_state(ticker, summary=cur, changed=bool(d["changes"]))
        return {**out, "status": "unchanged" if not d["changes"] else "updated"}

    if dry_run:
        return {**out, "status": "would_trigger", "cooldown": _in_cooldown(state, now), "summary": logic.describe(d)}
    if _in_cooldown(state, now):
        # Keep the old baseline: the change must be reported once the cool-down ends, not absorbed.
        db.put_risk_watch_state(ticker, error=None)
        return {**out, "status": "cooldown"}
    if not db.claim_loop_schedule(schedule["id"]):
        return {**out, "status": "busy"}              # a collection is already running; try next tick

    trig = _trigger_payload(d, now)
    try:
        if runner is None:
            import loop_schedule_runner as lsr
            runner = lsr.run_schedule
        res = runner(schedule, trigger=trig)
    except Exception as exc:
        logger.exception("risk watch %s: triggered run failed", ticker)
        db.finish_loop_schedule(schedule["id"], status="failed", error=f"triggered run failed: {exc}",
                                review_id=None, next_run_at=schedule.get("next_run_at"))
        db.put_risk_watch_state(ticker, error=f"triggered run failed: {exc}")
        return {**out, "status": "error", "error": str(exc)[:300]}
    trig["review_id"] = (res or {}).get("review_id")
    db.put_risk_watch_state(ticker, summary=cur, changed=True, trigger=trig)
    logger.info("risk watch %s: triggered (%s) -> review %s", ticker, trig["summary"][:160], trig["review_id"])
    return {**out, "status": "triggered", "review_id": trig["review_id"], "summary": trig["summary"]}


def watch_once(*, analyzer: Optional[Callable] = None, runner: Optional[Callable] = None,
               now: Optional[datetime] = None) -> dict:
    """One pass over the watchlist. Never raises; one ticker's failure does not stop the others."""
    res = {"checked": 0, "triggered": 0, "errors": 0}
    if not ENABLED or not db.is_available():
        return res
    for sched in db.list_watch_candidates(INTERVAL_MIN, BATCH):
        try:
            r = check_ticker(sched, analyzer=analyzer, runner=runner, now=now)
        except Exception:
            logger.exception("risk watch %s failed", sched.get("ticker"))
            res["errors"] += 1
            continue
        res["checked"] += 1
        res["triggered"] += r["status"] == "triggered"
        res["errors"] += r["status"] == "error"
    return res


def status(ticker: str) -> dict:
    """What the watcher knows about a ticker, for the UI / an API caller."""
    st = db.get_risk_watch_state(ticker) or {}
    summ = st.get("summary") or {}
    return {"ticker": ticker.upper(), "watching": bool(db.get_loop_schedule(ticker)),
            "baseline": bool(summ), "last_checked_at": st.get("last_checked_at"),
            "last_changed_at": st.get("last_changed_at"), "last_trigger_at": st.get("last_trigger_at"),
            "last_trigger": st.get("last_trigger"), "last_error": st.get("last_error"),
            "active_matters": [{"type": k, "label": v["label"], "status": v["status"], "reliability": v["reliability"]}
                               for k, v in (summ.get("types") or {}).items()],
            "interval_minutes": INTERVAL_MIN, "cooldown_hours": COOLDOWN_H}
