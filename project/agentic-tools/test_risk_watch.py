"""risk_watch: the sweep that re-reads a watched company's risk sources and starts a Gate 1 review when
something material changed. DB, network and the full collection run are all replaced by fakes."""
from datetime import datetime, timedelta, timezone

import pytest

import risk_watch as rw
import risk_watch_logic as lg

NOW = datetime(2026, 12, 9, 12, 0, tzinfo=timezone.utc)


class FakeDB:
    def __init__(self, state=None, claim=True):
        self.state = state
        self.claim = claim
        self.puts = []
        self.finished = []

    def get_risk_watch_state(self, t): return self.state
    def put_risk_watch_state(self, t, **kw): self.puts.append(kw)
    def claim_loop_schedule(self, i): return self.claim
    def finish_loop_schedule(self, i, **kw): self.finished.append(kw)
    def is_available(self): return True
    def list_watch_candidates(self, m, n): return [SCHED]


SCHED = {"id": 7, "ticker": "ACME", "owner_id": 1, "options": {}, "next_run_at": None}


def analysis(types=(), impact=(), supersedes=False):
    return {"types": list(types), "impact": list(impact), "supersedes": [1] if supersedes else [], "gaps": [], "news": {"queries": 8}}


def atype(t="export_violation", status="alleged", rel="press", mult=0.25, filing=False):
    return {"type": t, "label": "Export-control / sanctions violation", "status": status, "reliability": rel,
            "multiplier": mult, "corroboration": 1, "from_filing": filing, "company_denies": False, "lead": {"snippet": "x"}}


@pytest.fixture
def fake(monkeypatch):
    f = FakeDB()
    monkeypatch.setattr(rw, "db", f)
    return f


def baseline_state(**kw):
    summ = lg.summarize(analysis(), [])
    return {"summary": summ, "last_trigger_at": None, **kw}


def run(fake, *, state, an, filings=(), runner=None, dry_run=False):
    fake.state = state
    return rw.check_ticker(SCHED, analyzer=lambda t: (an, list(filings)), now=NOW, dry_run=dry_run,
                           runner=runner or (lambda s, trigger=None: {"review_id": 42}))


def test_first_check_records_a_baseline_and_never_triggers(fake):
    r = run(fake, state=None, an=analysis([atype()]))
    assert r["status"] == "baseline" and fake.puts and "summary" in fake.puts[0]


def test_nothing_new_leaves_the_baseline_alone(fake):
    an = analysis([atype()])
    r = run(fake, state={"summary": lg.summarize(an, []), "last_trigger_at": None}, an=an)
    assert r["status"] == "unchanged"


def test_material_change_starts_a_review_with_the_reason(fake):
    seen = {}
    def runner(sched, trigger=None):
        seen.update(trigger=trigger, sched=sched)
        return {"review_id": 99}
    r = run(fake, state=baseline_state(), an=analysis([atype("whistleblower_fraud", "disclosed", "primary", 1.0, True)]), runner=runner)
    assert r["status"] == "triggered" and r["review_id"] == 99
    assert "New:" in seen["trigger"]["summary"] and seen["trigger"]["direction"] == "up"
    last = fake.puts[-1]
    assert last["trigger"]["review_id"] == 99 and last["changed"] is True and last["summary"]["types"]


def test_a_risk_that_falls_also_triggers_a_review(fake):
    prev = lg.summarize(analysis([atype(status="under_investigation", rel="primary", mult=1.0)]), [])
    cur = analysis([atype(status="closed", rel="primary", mult=0.3)])
    r = run(fake, state={"summary": prev, "last_trigger_at": None}, an=cur)
    assert r["status"] == "triggered" and r["diff"]["direction"] == "down"


def test_cooldown_defers_without_absorbing_the_change(fake):
    called = []
    recent = NOW - timedelta(hours=1)
    r = run(fake, state=baseline_state(last_trigger_at=recent),
            an=analysis([atype("whistleblower_fraud", "disclosed", "primary", 1.0, True)]),
            runner=lambda s, trigger=None: called.append(1))
    assert r["status"] == "cooldown" and not called
    assert all("summary" not in p for p in fake.puts)               # baseline not advanced -> reported after the cool-down
    ok = run(fake, state=baseline_state(last_trigger_at=NOW - timedelta(hours=7)),
             an=analysis([atype("whistleblower_fraud", "disclosed", "primary", 1.0, True)]))
    assert ok["status"] == "triggered"


def test_busy_schedule_is_retried_next_tick(fake):
    fake.claim = False
    r = run(fake, state=baseline_state(), an=analysis([atype("whistleblower_fraud", "disclosed", "primary", 1.0, True)]))
    assert r["status"] == "busy" and not fake.puts


def test_failed_read_keeps_the_baseline_and_is_not_treated_as_quiet(fake):
    fake.state = baseline_state()
    def boom(t): raise RuntimeError("EDGAR down")
    r = rw.check_ticker(SCHED, analyzer=boom, now=NOW, runner=lambda s, trigger=None: {})
    assert r["status"] == "error" and fake.puts == [{"error": "RuntimeError: EDGAR down"}]


def test_failed_triggered_run_is_recorded_and_releases_the_claim(fake):
    def bad(sched, trigger=None): raise RuntimeError("collector blew up")
    r = run(fake, state=baseline_state(), an=analysis([atype("whistleblower_fraud", "disclosed", "primary", 1.0, True)]), runner=bad)
    assert r["status"] == "error" and fake.finished and fake.finished[0]["status"] == "failed"
    assert all("summary" not in p for p in fake.puts)               # change will be re-detected


def test_dry_run_reports_without_side_effects(fake):
    r = run(fake, state=baseline_state(), an=analysis([atype("whistleblower_fraud", "disclosed", "primary", 1.0, True)]), dry_run=True,
            runner=lambda s, trigger=None: pytest.fail("must not run"))
    assert r["status"] == "would_trigger" and not fake.puts and not fake.finished


def test_private_company_is_skipped(fake):
    r = rw.check_ticker({"id": 1, "ticker": "PVT-ACME"}, analyzer=lambda t: pytest.fail("no read"), now=NOW)
    assert r["status"] == "skipped"


def test_watch_once_checks_the_watchlist_and_counts_triggers(fake, monkeypatch):
    fake.state = baseline_state()
    r = rw.watch_once(analyzer=lambda t: (analysis([atype("whistleblower_fraud", "disclosed", "primary", 1.0, True)]), []),
                      runner=lambda s, trigger=None: {"review_id": 5}, now=NOW)
    assert r == {"checked": 1, "triggered": 1, "errors": 0}


def test_watch_once_is_inert_when_disabled_or_without_a_database(fake, monkeypatch):
    monkeypatch.setattr(rw, "ENABLED", False)
    assert rw.watch_once()["checked"] == 0
    monkeypatch.setattr(rw, "ENABLED", True)
    monkeypatch.setattr(fake, "is_available", lambda: False)
    assert rw.watch_once()["checked"] == 0


def test_a_new_late_filing_notice_alone_triggers(fake):
    f = [{"sig": "NT 10-Q:1", "form": "NT 10-Q", "date": NOW.date().isoformat(), "items": []}]
    prev = lg.summarize(analysis(), [])
    r = run(fake, state={"summary": prev, "last_trigger_at": None}, an=analysis(), filings=f)
    assert r["status"] == "triggered" and "NT 10-Q" in r["summary"]
