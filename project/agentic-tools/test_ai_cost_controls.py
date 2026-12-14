#!/usr/bin/env python3
"""Tests for the token-saving controls: cache-marker policy, tool-result capping and
de-duplication, the daily budget guard, Message Batch submit/collect, the async job
endpoints, and the result-cache probe. No network and no database: Anthropic's
client and the db functions are replaced with in-memory fakes."""
from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import ai_batch
import ai_endpoints
import ai_jobs
import claude_client
import db


# ── cache markers / tool results / budget ────────────────────────────────────

def test_short_single_shot_prompt_gets_no_cache_marker():
    assert "cache_control" not in claude_client._system_blocks("short prompt")[0]


def test_long_prompt_and_tool_loops_get_a_cache_marker():
    assert "cache_control" in claude_client._system_blocks("x" * (claude_client._CACHE_MIN_CHARS + 1))[0]
    assert "cache_control" in claude_client._system_blocks("short", always=True)[0]


def test_tool_result_is_capped_and_marked():
    big = {"rows": "x" * (claude_client._TOOL_RESULT_MAX_CHARS * 2)}
    text = claude_client._tool_result_text(big, "t", {"a": 1}, {})
    assert len(text) < claude_client._TOOL_RESULT_MAX_CHARS + 300
    assert "truncated" in text


def test_identical_tool_call_in_one_loop_is_not_paid_for_twice():
    seen: dict = {}
    first = claude_client._tool_result_text({"v": "x" * 500}, "fin", {"t": "ON"}, seen)
    again = claude_client._tool_result_text({"v": "x" * 500}, "fin", {"t": "ON"}, seen)
    other = claude_client._tool_result_text({"v": "y"}, "fin", {"t": "AMD"}, seen)
    assert "Identical call" in again and len(again) < len(first)
    assert "Identical call" not in other


def test_budget_guard_blocks_only_when_over_limit(monkeypatch):
    claude_client._budget_memo.clear()
    monkeypatch.setenv("DENDRAI_DAILY_USER_BUDGET_USD", "5")
    monkeypatch.setattr(claude_client, "_HAS_COST", True)
    monkeypatch.setattr(db, "is_available", lambda: True)
    monkeypatch.setattr(db, "get_user_spend_today", lambda uid: 4.0)
    claude_client._check_budget({"id": 1})                      # under limit: fine
    claude_client._budget_memo.clear()
    monkeypatch.setattr(db, "get_user_spend_today", lambda uid: 5.5)
    with pytest.raises(claude_client.BudgetExceeded):
        claude_client._check_budget({"id": 1})
    claude_client._check_budget(None)                            # unattributed calls are never blocked
    monkeypatch.delenv("DENDRAI_DAILY_USER_BUDGET_USD")
    claude_client._budget_memo.clear()
    claude_client._check_budget({"id": 1})                      # unset = off


def test_budget_exceeded_maps_to_429():
    assert ai_endpoints._ai_exc(claude_client.BudgetExceeded("over")).status_code == 429


# ── result-cache probe ────────────────────────────────────────────────────────

def test_cache_probe_hash_depends_on_model_and_inputs(monkeypatch):
    monkeypatch.setattr(db, "is_available", lambda: True)
    monkeypatch.setattr(db, "get_cached_ai_analysis", lambda *a: None)
    h1, _ = ai_endpoints._cache_probe("k", 1, None, "sys", "user", "sonnet")
    h2, _ = ai_endpoints._cache_probe("k", 1, None, "sys", "user", "haiku")
    h3, _ = ai_endpoints._cache_probe("k", 1, None, "sys", "user2", "sonnet")
    assert len({h1, h2, h3}) == 3
    assert ai_endpoints._cache_probe("k", 1, None, "sys", "user", "sonnet")[0] == h1


def test_cache_probe_survives_a_db_error(monkeypatch):
    monkeypatch.setattr(db, "is_available", lambda: True)
    def boom(*a): raise RuntimeError("db down")
    monkeypatch.setattr(db, "get_cached_ai_analysis", boom)
    assert ai_endpoints._cache_probe("k", 1, None, "s", "u")[1] is None


# ── Message Batches ───────────────────────────────────────────────────────────

class _FakeBatches:
    def __init__(self, entries, status="ended"):
        self.entries, self.status, self.created = entries, status, None
    def create(self, requests):
        self.created = requests
        return SimpleNamespace(id="msgbatch_1")
    def retrieve(self, _id):
        return SimpleNamespace(processing_status=self.status)
    def results(self, _id):
        return iter(self.entries)


def _fake_client(batches):
    return SimpleNamespace(messages=SimpleNamespace(batches=batches))


def _ok(custom_id, text):
    msg = SimpleNamespace(content=[SimpleNamespace(type="text", text=text)], model="claude-haiku-4-5",
                          usage=SimpleNamespace(input_tokens=100, output_tokens=50,
                                                cache_read_input_tokens=0, cache_creation_input_tokens=0))
    return SimpleNamespace(custom_id=custom_id, result=SimpleNamespace(type="succeeded", message=msg))


class _FakeDb:
    """Just enough of db's batch tables, in memory."""
    def __init__(self, monkeypatch):
        self.batches, self.items = {}, {}
        monkeypatch.setattr(db, "is_available", lambda: True)
        monkeypatch.setattr(db, "create_ai_batch", self.create)
        monkeypatch.setattr(db, "list_open_ai_batches", lambda: [b for b in self.batches.values() if b["status"] == "in_progress"])
        monkeypatch.setattr(db, "get_ai_batch_items", lambda bid: [i for i in self.items.values() if i["batch_id"] == bid])
        monkeypatch.setattr(db, "mark_ai_batch_item", lambda iid, st, err=None: self.items[iid].update(status=st, error=err))
        monkeypatch.setattr(db, "end_ai_batch", lambda bid: self.batches[bid].update(status="ended"))
        monkeypatch.setattr(db, "pending_ai_batch_item_keys",
                            lambda kind: {i["item_key"] for i in self.items.values() if i["status"] == "pending"})
    def create(self, anth_id, kind, label, model, rows):
        bid = len(self.batches) + 1
        self.batches[bid] = {"id": bid, "anthropic_batch_id": anth_id, "kind": kind, "label": label,
                             "model": model, "created_at": None, "status": "in_progress"}
        for r in rows:
            self.items[len(self.items) + 1] = {"id": len(self.items) + 1, "batch_id": bid, "custom_id": r["custom_id"],
                                               "item_key": r["item_key"], "context": r["context"], "status": "pending"}
        return bid


def test_batch_submit_then_collect_calls_handler_and_bills_half(monkeypatch):
    fdb = _FakeDb(monkeypatch)
    batches = _FakeBatches([])
    monkeypatch.setattr(claude_client, "get_client", lambda: _fake_client(batches))
    got, usage = [], []
    ai_batch.register("t", lambda key, ctx, text, err: got.append((key, ctx, text, err)))
    monkeypatch.setattr(claude_client, "record_usage", lambda *a, **kw: usage.append((a, kw)))

    bid = ai_batch.submit("t", "sys", [{"item_key": "C1", "context": {"n": 1}, "user": "hi"}],
                          label="lbl", model="claude-haiku-4-5")
    assert bid == 1 and len(batches.created) == 1
    assert ai_batch.pending_keys("t") == {"C1"}                 # in flight -> don't resubmit

    cid = batches.created[0]["custom_id"]
    batches.entries = [_ok(cid, "drafted text")]
    assert ai_batch.poll_once() == 1
    assert got == [("C1", {"n": 1}, "drafted text", None)]
    assert usage[0][1]["cost_multiplier"] == 0.5 and usage[0][0][4] == "lbl:batch"
    assert ai_batch.pending_keys("t") == set()
    assert ai_batch.poll_once() == 0                            # nothing open: idle


def test_batch_errored_request_still_reaches_handler_as_an_error(monkeypatch):
    fdb = _FakeDb(monkeypatch)
    batches = _FakeBatches([])
    monkeypatch.setattr(claude_client, "get_client", lambda: _fake_client(batches))
    got = []
    ai_batch.register("t2", lambda key, ctx, text, err: got.append((key, text, err)))
    ai_batch.submit("t2", "s", [{"item_key": "C9", "context": {}, "user": "u"}], label="l")
    cid = batches.created[0]["custom_id"]
    batches.entries = [SimpleNamespace(custom_id=cid, result=SimpleNamespace(type="expired"))]
    ai_batch.poll_once()
    assert got and got[0][0] == "C9" and got[0][1] is None and "expired" in got[0][2]


def test_batch_not_ended_is_left_alone(monkeypatch):
    fdb = _FakeDb(monkeypatch)
    batches = _FakeBatches([], status="in_progress")
    monkeypatch.setattr(claude_client, "get_client", lambda: _fake_client(batches))
    ai_batch.register("t3", lambda *a: None)
    ai_batch.submit("t3", "s", [{"item_key": "x", "context": {}, "user": "u"}], label="l")
    assert ai_batch.poll_once() == 0 and ai_batch.pending_keys("t3") == {"x"}


def test_map_batch_handler_creates_the_map_even_when_the_request_failed(monkeypatch):
    import map_detection_sweep as mds
    created = []
    monkeypatch.setattr(db, "create_map", lambda *a: created.append(a) or {"map_ref": "MAP-1"})
    ctx = {"candidate": {"control_id": "CTRL-1", "system_source": "sap", "occurrence_count": 4}, "window_days": 30}
    mds._on_batch_result("CTRL-1", ctx, None, "batch request expired")          # error -> templated draft
    good = "RATING: R\nROOT_CAUSE: rc\nACTION: act\nSUCCESS_CRITERIA: ok"
    mds._on_batch_result("CTRL-1", ctx, good, None)
    assert len(created) == 2 and created[1][4] == "R" and created[0][4] in ("A", "R")


# ── async jobs ────────────────────────────────────────────────────────────────

@pytest.fixture
def job_client(monkeypatch):
    rows: dict = {}
    monkeypatch.setattr(db, "is_available", lambda: True)
    monkeypatch.setattr(db, "create_ai_job", lambda jid, kind, key, uid: rows.setdefault(jid, {
        "id": jid, "kind": kind, "key": key, "user_id": uid, "status": "running",
        "result": None, "error": None, "error_status": None}) is not None)
    monkeypatch.setattr(db, "find_running_ai_job",
                        lambda key, age: next((r["id"] for r in rows.values() if r["key"] == key and r["status"] == "running"), None))
    def finish(jid, status, result=None, error=None, error_status=None):
        rows[jid].update(status=status, result=result, error=error, error_status=error_status)
    monkeypatch.setattr(db, "finish_ai_job", finish)
    monkeypatch.setattr(db, "get_ai_job", lambda jid, stale=1800: rows.get(jid))
    gate = {"release": None}
    calls = []
    async def slow(req, user):
        calls.append(req.ticker)
        await gate["release"].wait()
        return {"ok": True, "ticker": req.ticker}
    monkeypatch.setitem(ai_jobs.JOB_KINDS, "investigate-council", (ai_endpoints.InvestigateRequest, slow))
    app = FastAPI()
    app.include_router(ai_jobs.router)
    app.dependency_overrides[ai_jobs.get_current_user] = lambda: {"id": 7, "username": "u"}
    # Entering the client keeps ONE event loop alive across requests, as a real
    # server does; otherwise each request's loop (and the job task) dies with it.
    with TestClient(app) as client:
        yield client, rows, gate, calls


def test_job_runs_in_background_and_is_pollable(job_client):
    client, rows, gate, calls = job_client
    import threading
    class _E:  # minimal awaitable event that works across loops
        def __init__(self): self.t = threading.Event()
        async def wait(self):
            while not self.t.is_set(): await asyncio.sleep(0.01)
        def set(self): self.t.set()
    gate["release"] = _E()
    body = {"ticker": "ON"}
    r1 = client.post("/ai/jobs/investigate-council", json=body).json()
    r2 = client.post("/ai/jobs/investigate-council", json=body).json()       # same inputs, still running
    assert r1["status"] == "running" and r2["deduped"] is True and r2["job_id"] == r1["job_id"]
    assert client.get(f"/ai/jobs/{r1['job_id']}").json()["status"] == "running"
    gate["release"].set()
    for _ in range(100):
        out = client.get(f"/ai/jobs/{r1['job_id']}").json()
        if out["status"] != "running":
            break
        time.sleep(0.05)
    assert out["status"] == "done" and out["result"]["ticker"] == "ON"
    assert calls == ["ON"]                                                   # the model ran once


def test_job_errors_are_reported_and_other_users_are_refused(job_client, monkeypatch):
    client, rows, gate, calls = job_client
    from fastapi import HTTPException
    async def bad(req, user): raise HTTPException(status_code=402, detail="credits exhausted")
    monkeypatch.setitem(ai_jobs.JOB_KINDS, "investigate-council", (ai_endpoints.InvestigateRequest, bad))
    jid = client.post("/ai/jobs/investigate-council", json={"ticker": "X"}).json()["job_id"]
    for _ in range(100):
        out = client.get(f"/ai/jobs/{jid}").json()
        if out["status"] != "running": break
        time.sleep(0.05)
    assert out["status"] == "error" and out["error_status"] == 402 and "credits" in out["error"]
    rows[jid]["user_id"] = 99
    assert client.get(f"/ai/jobs/{jid}").status_code == 403
    assert client.post("/ai/jobs/nope", json={}).status_code == 404
    assert client.post("/ai/jobs/investigate-council", json={}).status_code == 422
