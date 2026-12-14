#!/usr/bin/env python3
"""
Async submit-and-poll for the long Claude calls.

Why: audit-report (10k tokens), the council investigation (3 tool loops in
parallel) and Markdown->Rego drafting can each run for minutes. As a plain HTTP
request they hit browser/proxy timeouts, and the natural reaction to a spinner
that dies is to click again — which pays for the whole call twice. Here the work
runs in the background and the browser polls a cheap status endpoint.

    POST /ai/jobs/{kind}   body = the same body the synchronous endpoint takes
                           -> {"job_id", "status", "deduped"}
    GET  /ai/jobs/{id}     -> {"status": running|done|error, "result"?, "error"?}

Polling costs no tokens: it reads a row from the database, never Claude.

Identical submissions while one is still running attach to that job instead of
starting another (deduped=true), so a double-click or a second tab is free.
Results of finished jobs are NOT re-served from here; repeat work is already
absorbed by each endpoint's own result cache (ai_endpoints._cache_probe).
"""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import logging
import uuid
from typing import Any, Callable, Dict, Tuple

from fastapi import APIRouter, Depends, HTTPException

import ai_endpoints
import db
from auth_endpoints import get_current_user

logger = logging.getLogger(__name__)
router = APIRouter()

# kind -> (request model, endpoint function). The endpoint functions are called
# exactly as FastAPI would call them, so every check and cache they do still applies.
JOB_KINDS: Dict[str, Tuple[type, Callable[..., Any]]] = {
    "audit-report":        (ai_endpoints.ReportRequest, ai_endpoints.audit_report),
    "investigate-council": (ai_endpoints.InvestigateRequest, ai_endpoints.investigate_council),
    "pac-draft-rego":      (ai_endpoints.DraftRegoRequest, ai_endpoints.draft_rego),
}

# A 'running' row this old whose worker never reported back is treated as dead
# (and a new identical submission may start a fresh job).
_RUNNING_MAX_AGE_S = 30 * 60

_tasks: set = set()   # strong refs so a fire-and-forget task isn't garbage-collected mid-run


def _dedupe_key(kind: str, body: dict) -> str:
    canon = json.dumps(body, sort_keys=True, default=str)
    return hashlib.sha256(f"{kind}\n{canon}".encode("utf-8")).hexdigest()[:40]


async def _run_job(job_id: str, fn: Callable[..., Any], req_obj: Any, user: dict) -> None:
    try:
        if inspect.iscoroutinefunction(fn):
            result = await fn(req_obj, user)
        else:
            result = await asyncio.to_thread(fn, req_obj, user)   # keep the event loop free
        await asyncio.to_thread(db.finish_ai_job, job_id, "done", result)
    except HTTPException as exc:
        await asyncio.to_thread(db.finish_ai_job, job_id, "error", None, str(exc.detail), exc.status_code)
    except Exception as exc:
        logger.warning("ai job %s failed: %s", job_id, exc)
        await asyncio.to_thread(db.finish_ai_job, job_id, "error", None, str(exc), 500)


@router.post("/ai/jobs/{kind}")
async def submit_job(kind: str, body: dict, current_user: dict = Depends(get_current_user)):
    spec = JOB_KINDS.get(kind)
    if spec is None:
        raise HTTPException(status_code=404, detail=f"Unknown job kind '{kind}'. Valid: {sorted(JOB_KINDS)}")
    if not db.is_available():
        raise HTTPException(status_code=503, detail="Database not configured (async jobs need it)")
    model_cls, fn = spec
    try:
        req_obj = model_cls(**body)
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"Invalid request for '{kind}': {exc}")

    key = _dedupe_key(kind, body)
    existing = await asyncio.to_thread(db.find_running_ai_job, key, _RUNNING_MAX_AGE_S)
    if existing:
        return {"job_id": existing, "status": "running", "deduped": True}

    job_id = uuid.uuid4().hex
    if not await asyncio.to_thread(db.create_ai_job, job_id, kind, key, current_user.get("id")):
        raise HTTPException(status_code=503, detail="Could not create the job")
    # create_task copies the current context, so the request's tenant binding follows the task.
    task = asyncio.create_task(_run_job(job_id, fn, req_obj, current_user))
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)
    return {"job_id": job_id, "status": "running", "deduped": False}


@router.get("/ai/jobs/{job_id}")
async def get_job(job_id: str, current_user: dict = Depends(get_current_user)):
    job = await asyncio.to_thread(db.get_ai_job, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    if job.get("user_id") not in (None, current_user.get("id")):
        raise HTTPException(status_code=403, detail="This job belongs to another user")
    out = {"job_id": job["id"], "kind": job["kind"], "status": job["status"]}
    if job["status"] == "done":
        out["result"] = job["result"]
    elif job["status"] == "error":
        out["error"] = job["error"]
        out["error_status"] = job["error_status"]
    return out
