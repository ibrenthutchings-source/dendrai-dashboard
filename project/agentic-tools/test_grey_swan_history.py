"""The grey swan's 12-month chance is recorded each time a run's state is saved, so the
Scenarios screen can show its trend. Recording is best-effort: it must never break the save."""
import api_server
import db


def _capture(monkeypatch):
    calls = []
    monkeypatch.setattr(db, "record_grey_swan_probability", lambda *a: calls.append(a))
    return calls


def test_records_the_chance_with_range_method_and_build_time(monkeypatch):
    calls = _capture(monkeypatch)
    api_server._record_grey_swan_probability("on", {"profile": {"greySwan": {
        "name": "Ransomware", "probability_pct": 6, "probability_range": [3, 10],
        "probability_method": "fitted", "as_of": "2026-12-14T00:00:00Z"}}})
    assert calls == [("on", "Ransomware", 6.0, 3, 10, "fitted", "2026-12-14T00:00:00Z")]


def test_falls_back_to_the_stage_7_output_when_profile_has_none(monkeypatch):
    calls = _capture(monkeypatch)
    api_server._record_grey_swan_probability("on", {"output": {"s7": {"greySwan": {
        "name": "X", "probability_pct": 4, "as_of": "2026-12-14T00:00:00Z"}}}})
    assert len(calls) == 1 and calls[0][2] == 4.0 and calls[0][3] is None


def test_skips_anything_it_cannot_trend(monkeypatch):
    calls = _capture(monkeypatch)
    api_server._record_grey_swan_probability("on", {})                                          # no grey swan
    api_server._record_grey_swan_probability("on", {"profile": {"greySwan": {"name": "x", "as_of": "t"}}})   # no chance
    api_server._record_grey_swan_probability("on", {"profile": {"greySwan": {"name": "x", "probability_pct": 5}}})  # no build time
    api_server._record_grey_swan_probability("", {"profile": {"greySwan": {"name": "x", "probability_pct": 5, "as_of": "t"}}})  # no ticker
    assert calls == []


def test_a_malformed_body_never_raises(monkeypatch):
    _capture(monkeypatch)
    api_server._record_grey_swan_probability(None, {"profile": "garbage"})
    api_server._record_grey_swan_probability("on", {"profile": {"greySwan": {"name": "x", "probability_pct": 5, "as_of": "t"}}})
