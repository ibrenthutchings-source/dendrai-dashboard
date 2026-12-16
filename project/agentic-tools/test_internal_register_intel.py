"""Internal vendor / AI register -> taxonomy evidence (internal_register_intel)."""
from datetime import date

import internal_register_intel as iri
import risk_taxonomy as rt

TODAY = date(2026, 12, 16)


def V(name, critical=True, expires="2027-06-01", status="CURRENT"):
    return {"vendor_name": name, "critical": critical, "soc2_expires_at": expires, "status": status}


def S(name, tier="HIGH", vendor=None, req=False, defined=False, exp="2027-06-01", status="CURRENT", verdict=None):
    return {"system_name": name, "risk_tier": tier, "vendor": vendor, "requires_human_oversight": req,
            "human_oversight_defined": defined, "assessment_expires_at": exp, "status": status,
            "last_audit_verdict": verdict}


def pts(res, tx):
    return [round(e["points"], 2) for e in res["evidence"].get(tx, [])]


def test_empty_registers_are_gaps_not_assurance():
    r = iri.analyze([], [], [], TODAY)
    assert r["evidence"] == {}
    assert len(r["gaps"]) == 2


def test_no_critical_vendor_scores_nothing():
    r = iri.analyze([V("A", critical=False)], [], [], TODAY)
    assert "TX-3PR" not in r["evidence"] and any("none flagged critical" in g for g in r["gaps"])


def test_lapsed_critical_vendor_scores_and_scales():
    one = iri.analyze([V("A", expires="2026-01-01")], [], [], TODAY)
    two = iri.analyze([V("A", expires="2026-01-01"), V("B", status="EXPIRED")], [], [], TODAY)
    assert pts(one, "TX-3PR") == [0.8] and pts(two, "TX-3PR") == [1.2]
    assert "A" in one["evidence"]["TX-3PR"][0]["label"]


def test_non_critical_lapsed_vendor_ignored():
    r = iri.analyze([V("A", critical=False, expires="2020-01-01"), V("B"), V("C"), V("D")], [], [], TODAY)
    assert pts(r, "TX-3PR") == [-0.2]          # only the critical ones are judged


def test_missing_soc2_date_on_critical_vendor_is_adverse():
    r = iri.analyze([V("A", expires=None)], [], [], TODAY)
    assert pts(r, "TX-3PR") == [0.4]


def test_expiring_soon_is_small_trend_item():
    r = iri.analyze([V("A", expires="2027-01-20")], [], [], TODAY)
    e = r["evidence"]["TX-3PR"][0]
    assert e["points"] == 0.2 and e["trend"] is True


def test_all_current_mitigates_only_with_enough_critical_vendors():
    few = iri.analyze([V("A"), V("B")], [], [], TODAY)
    assert "TX-3PR" not in few["evidence"] and any("too few" in g for g in few["gaps"])
    many = iri.analyze([V("A"), V("B"), V("C")], [], [], TODAY)
    assert pts(many, "TX-3PR") == [-0.2]


def test_oversight_missing_scoring():
    hi = iri.analyze([], [S("Credit model", req=True)], [], TODAY)
    lo = iri.analyze([], [S("Chat bot", tier="LOW", req=True)], [], TODAY)
    assert pts(hi, "TX-GOV") == [1.0] and pts(lo, "TX-GOV") == [0.5]
    ok = iri.analyze([], [S("Credit model", req=True, defined=True, verdict="CLEAR")], [], TODAY)
    assert "TX-GOV" not in ok["evidence"]


def test_behavioural_audit_escalate_and_untested_gap():
    r = iri.analyze([], [S("A", req=True, defined=True, verdict="ESCALATE")], [], TODAY)
    assert pts(r, "TX-GOV") == [1.2]
    g = iri.analyze([], [S("B", req=True, defined=True, verdict="INSUFFICIENT_DATA")], [], TODAY)
    assert "TX-GOV" not in g["evidence"] and any("untested" in x for x in g["gaps"])
    m = iri.analyze([], [S("C", req=True, defined=True, verdict="MONITOR")], [], TODAY)
    assert pts(m, "TX-GOV") == [0.5]


def test_lapsed_assessment_routes_by_vendor_and_ignores_low_tier():
    r = iri.analyze([], [S("Ext", vendor="OpenAI", exp="2026-01-01"), S("Own", exp="2026-01-01"),
                         S("Tiny", tier="LOW", vendor="X", exp="2020-01-01")], [], TODAY)
    assert pts(r, "TX-3PR") == [0.6] and pts(r, "TX-GOV") == [0.5]


def test_shadow_ai_candidates():
    one = iri.analyze([], [S("A", defined=True)], [{"detected_name": "OpenAI", "status": "pending"}], TODAY)
    three = iri.analyze([], [S("A")], [{"detected_name": n, "status": "pending"} for n in ("X", "Y", "Z")], TODAY)
    dismissed = iri.analyze([], [S("A")], [{"detected_name": "X", "status": "dismissed"}], TODAY)
    assert pts(one, "TX-3PR") == [0.6] and pts(three, "TX-3PR") == [1.0]
    assert "TX-3PR" not in dismissed["evidence"]


def test_unreadable_register_is_a_gap_and_contributes_nothing():
    r = iri.analyze([V("A", expires="2020-01-01")], [S("B", req=True)], [], TODAY, vendors_visible=False)
    assert "TX-3PR" not in r["evidence"] and pts(r, "TX-GOV") == [1.0]
    assert any("Vendor register not readable" in g for g in r["gaps"])
    r2 = iri.analyze([V("A")], [S("B", req=True)], [], TODAY, vendors_visible=False, ai_visible=False)
    assert r2["evidence"] == {} and len(r2["gaps"]) == 2


def test_evidence_scores_through_taxonomy_and_is_labelled_internal():
    r = iri.analyze([V("A", expires="2026-01-01")], [S("B", req=True)], [], TODAY)
    for lst in r["evidence"].values():
        for e in lst:
            assert e["source"].startswith("Internal ")
    out = rt.score_taxonomy({}, extra_evidence=r["evidence"])
    byid = {x["id"]: x for x in out["risks"]}
    assert byid["TX-3PR"]["likelihood"] > 1.0 and byid["TX-GOV"]["likelihood"] > 1.0


def test_endpoint_respects_screen_permissions(monkeypatch):
    import api_server as a
    monkeypatch.setattr(a.db, "is_available", lambda: True)
    monkeypatch.setattr(a.db, "list_vendor_risk_profiles", lambda: [V("A", expires="2020-01-01")])
    monkeypatch.setattr(a.db, "list_ai_systems", lambda: [S("B", req=True)])
    monkeypatch.setattr(a.db, "list_ai_shadow_candidates", lambda status="pending": [])
    monkeypatch.setattr(a.auth_db, "get_effective_screen_permissions",
                        lambda uid, role: {"vendor_risk": {"can_read": False}})
    user = {"id": 7, "role": "user"}
    r = a.internal_register_evidence(user)
    assert "TX-3PR" not in r["evidence"] and "TX-GOV" in r["evidence"]
    assert any("Vendor register not readable" in g for g in r["gaps"])
    admin = a.internal_register_evidence({"id": 1, "role": "admin"})
    assert "TX-3PR" in admin["evidence"]


# ── point-in-time persistence with the run ───────────────────────────────────
def test_persist_endpoint_saves_register_snapshot_only_when_present(monkeypatch):
    import api_server as a
    saved = {}
    monkeypatch.setattr(a.db, "is_available", lambda: True)
    for fn in ("save_loop_log", "save_audit_objectives", "save_manual_audits", "save_cem_event_risk_links"):
        monkeypatch.setattr(a.db, fn, lambda *x, **k: None)
    monkeypatch.setattr(a.db, "save_cem_events", lambda *x, **k: [])
    monkeypatch.setattr(a, "_embed_new_cem_root_causes", lambda *x, **k: None)
    monkeypatch.setattr(a.db, "save_run_register_snapshot", lambda rid, p: saved.update({rid: p}) or True)

    snap = iri.analyze([V("A", expires="2026-01-01")], [], [], TODAY)
    out = a.persist_loop_completion(a.LoopPersistRequest(run_id=5, internal_registers=snap))
    assert out["internal_registers"] is True and saved[5]["evidence"]["TX-3PR"]
    saved.clear()
    out = a.persist_loop_completion(a.LoopPersistRequest(run_id=6))
    assert out["internal_registers"] is False and saved == {}


def test_save_snapshot_ignores_empty_payload_and_upserts(monkeypatch):
    import db
    calls = []

    class Cur:
        def execute(self, sql, args=None): calls.append((sql, args))
        def __enter__(self): return self
        def __exit__(self, *a): return False

    class Conn(Cur):
        def cursor(self): return Cur()

    monkeypatch.setattr(db, "_conn", lambda: Conn())
    monkeypatch.setattr(db, "_run", lambda fn: fn())
    assert db.save_run_register_snapshot(1, None) is False and calls == []
    assert db.save_run_register_snapshot(1, {"evidence": {}, "gaps": ["x"]}) is True
    sql, args = calls[0]
    assert "ON CONFLICT (run_id) DO UPDATE" in sql and args[0] == 1 and '"gaps"' in args[1]
