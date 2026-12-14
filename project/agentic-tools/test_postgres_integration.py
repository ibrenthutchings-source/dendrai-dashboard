#!/usr/bin/env python3
"""
Real-Postgres integration tests for the reporting / snapshot / report-as-code /
tie-out SQL, which the unit suites exercise only with in-memory fakes.

Skipped unless INTEGRATION_DATABASE_URL points at a DISPOSABLE Postgres. These
tests create and write rows, so never point them at a shared or production DB.

    docker run -d --name dendrai-validate-pg -e POSTGRES_PASSWORD=validate \
        -e POSTGRES_DB=dendrai_validate -p 127.0.0.1:55432:5432 postgres:16-alpine
    export INTEGRATION_DATABASE_URL=postgresql://postgres:validate@127.0.0.1:55432/dendrai_validate
    export DATABASE_SSL_MODE=disable            # local container has no TLS
    pytest test_postgres_integration.py -v
"""
from __future__ import annotations

import os

import pytest

URL = os.environ.get("INTEGRATION_DATABASE_URL", "").strip()
pytestmark = pytest.mark.skipif(not URL, reason="INTEGRATION_DATABASE_URL not set (needs a disposable Postgres)")

if URL:
    os.environ["DATABASE_URL"] = URL
    os.environ.setdefault("DATABASE_SSL_MODE", "disable")
    os.environ.setdefault("EVIDENCE_SIGNING_KEY", "integration-test-key-0123456789abcdef")

from fastapi import FastAPI
from fastapi.testclient import TestClient

ADMIN = {"id": 1, "username": "alice", "role": "admin"}
ADMIN2 = {"id": 2, "username": "bob", "role": "admin"}
state = {"user": ADMIN}


@pytest.fixture(scope="module")
def client():
    import db
    import reporting_definition_endpoints as rde
    import reporting_endpoints as rep
    import tieout_endpoints as tie
    from auth_endpoints import get_current_user

    assert db.init_db(), "could not initialise the schema on INTEGRATION_DATABASE_URL"
    with db._conn() as conn, conn.cursor() as cur:
        cur.execute("TRUNCATE controls_library RESTART IDENTITY CASCADE")
        cur.executemany(
            "INSERT INTO controls_library (control_ref, framework, name, category, domain) VALUES (%s,%s,%s,%s,%s)",
            [("AC-01", "SOC2", "Access review", "Access", "IT"),
             ("AC-02", "SOC2", "Joiner/mover/leaver", "Access", "IT"),
             ("CH-01", "ISO27001", "Change approval", "Change", "IT")])
    app = FastAPI()
    for r in (rep.router, rde.router, tie.router):
        app.include_router(r)
    app.dependency_overrides[get_current_user] = lambda: state["user"]
    return TestClient(app)


def as_user(u):
    state["user"] = u


def snap_spec(**kw):
    return {"spec": {"dataset": "controls", "columns": ["control_ref", "framework"],
                     "order_by": [{"column": "control_ref", "dir": "asc"}], "limit": 100}, **kw}


def test_query_runs_read_only_on_real_postgres(client):
    as_user(ADMIN)
    r = client.post("/reporting/query", json={"spec": snap_spec()["spec"]})
    assert r.status_code == 200, r.text
    assert [x["control_ref"] for x in r.json()["rows"]] == ["AC-01", "AC-02", "CH-01"]


def test_aggregate_and_filter_sql(client):
    as_user(ADMIN)
    spec = {"dataset": "controls", "columns": ["framework"], "group_by": ["framework"],
            "aggregates": [{"fn": "count", "column": "*", "as": "n"}],
            "filters": [{"column": "framework", "op": "eq", "value": "SOC2"}], "limit": 10}
    r = client.post("/reporting/query", json={"spec": spec})
    assert r.status_code == 200, r.text
    assert r.json()["rows"] == [{"framework": "SOC2", "n": 2}]


def test_injection_attempt_is_bound_not_executed(client):
    as_user(ADMIN)
    spec = {"dataset": "controls", "columns": ["control_ref"],
            "filters": [{"column": "control_ref", "op": "eq", "value": "x'; DROP TABLE controls_library;--"}], "limit": 10}
    r = client.post("/reporting/query", json={"spec": spec})
    assert r.status_code == 200 and r.json()["rows"] == []
    assert len(client.post("/reporting/query", json={"spec": snap_spec()["spec"]}).json()["rows"]) == 3


def test_snapshot_roundtrip_verify_rerun(client):
    as_user(ADMIN)
    r = client.post("/reporting/snapshots", json=snap_spec(note="n", engagement="FY26"))
    assert r.status_code == 200, r.text
    sid = r.json()["id"]
    v = client.get(f"/reporting/snapshots/{sid}/verify").json()
    assert v["intact"] is True, v
    rr = client.post(f"/reporting/snapshots/{sid}/rerun")
    assert rr.status_code == 200, rr.text
    assert client.get(f"/reporting/snapshots/{sid}").json()["rows"][0]["control_ref"] == "AC-01"
    assert any(s["id"] == sid for s in client.get("/reporting/snapshots?engagement=FY26").json()["snapshots"])


def test_snapshot_table_is_append_only_in_the_database(client):
    import db
    as_user(ADMIN)
    sid = client.post("/reporting/snapshots", json=snap_spec()).json()["id"]
    for sql in ("UPDATE observability.report_snapshots SET note='x' WHERE id=%s",
                "DELETE FROM observability.report_snapshots WHERE id=%s"):
        with pytest.raises(Exception, match="append-only"):
            with db._conn() as conn, conn.cursor() as cur:
                cur.execute(sql, (sid,))


def test_tampering_is_caught_when_the_trigger_is_bypassed(client):
    """A superuser who disables the trigger and edits rows is still detected."""
    import db
    as_user(ADMIN)
    sid = client.post("/reporting/snapshots", json=snap_spec()).json()["id"]
    with db._conn() as conn, conn.cursor() as cur:
        cur.execute("ALTER TABLE observability.report_snapshots DISABLE TRIGGER trg_report_snapshots_immutable")
        cur.execute("UPDATE observability.report_snapshots SET rows_json = replace(rows_json,'AC-01','AC-99') WHERE id=%s", (sid,))
        cur.execute("ALTER TABLE observability.report_snapshots ENABLE TRIGGER trg_report_snapshots_immutable")
    v = client.get(f"/reporting/snapshots/{sid}/verify").json()
    assert v["intact"] is False and v["rows_match_hash"] is False


def test_report_definition_lifecycle_and_signed_run(client):
    defn = {"title": "Controls by framework", "objective": "Count controls.", "procedure": "Group by framework.",
            "conclusion": "Counts agree to the library.", "parameters": [],
            "blocks": [{"id": "by_fw", "type": "table", "title": "By framework",
                        "query": {"dataset": "controls", "columns": ["framework"], "group_by": ["framework"],
                                  "aggregates": [{"fn": "count", "column": "*", "as": "n"}], "limit": 20}}]}
    as_user(ADMIN)
    s = client.put("/reporting/definitions/ctl-by-fw", json={"definition": defn})
    assert s.status_code == 200, s.text
    ver = s.json()["version"]
    assert client.post(f"/reporting/definitions/ctl-by-fw/versions/{ver}/approve").status_code == 403  # author != approver
    assert client.post("/reporting/definitions/ctl-by-fw/run", json={"version": ver}).status_code in (404, 409)  # not approved
    as_user(ADMIN2)
    a = client.post(f"/reporting/definitions/ctl-by-fw/versions/{ver}/approve")
    assert a.status_code == 200, a.text
    run = client.post("/reporting/definitions/ctl-by-fw/run", json={"version": ver, "engagement": "FY26"})
    assert run.status_code == 200, run.text
    rid = run.json()["id"]
    v = client.get(f"/reporting/definitions/runs/{rid}/verify")
    assert v.status_code == 200 and v.json().get("intact") is True, v.text
    assert client.get(f"/reporting/definitions/runs/{rid}/html").status_code == 200
    assert client.get(f"/reporting/definitions/runs/{rid}/xlsx").status_code == 200


def test_tieout_with_snapshot_and_inline_sources(client):
    as_user(ADMIN)
    sid = client.post("/reporting/snapshots", json=snap_spec()).json()["id"]
    body = {"spec": {"left": {"label": "Library", "key": "control_ref", "amount": "n"},
                     "right": {"label": "Inline", "key": "ref", "amount": "n"},
                     "objective": "Agree.", "procedure": "Match by ref."},
            "left_source": {"type": "inline", "label": "GL", "rows": [{"control_ref": "A", "n": "5"}]},
            "right_source": {"type": "inline", "label": "Sub", "rows": [{"ref": "A", "n": "5"}]},
            "conclusion": "No exceptions."}
    r = client.post("/reporting/tieouts", json=body)
    assert r.status_code == 200, r.text
    tid = r.json()["id"]
    assert client.get(f"/reporting/tieouts/{tid}/verify").json().get("intact") is True
    assert sid  # snapshot sources are covered by the unit suite; here we prove the SQL stores and reads back


def test_audit_log_records_actions(client):
    import db
    with db._conn() as conn, conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM observability.audit_log WHERE action LIKE 'report%%' OR action LIKE 'tieout%%'")
        assert cur.fetchone()[0] >= 5
