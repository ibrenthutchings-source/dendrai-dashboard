#!/usr/bin/env python3
"""
Anthropic Message Batches for work nobody is waiting on.

A batch costs 50% less than the same calls made one at a time, and completes
within 24 hours (usually well under one). That trade is right for background
sweeps and wrong for anything a person is watching, so this module is only
used by the former (see map_detection_sweep.py).

Flow:
    submit()      build one request per item, create the batch, remember it in
                  ai_batches / ai_batch_items (survives restarts; any worker can
                  collect the results)
    poll_once()   ask Anthropic which of our open batches have ended; for each
                  finished item, record (half-price) cost and hand the output to
                  the handler registered for that batch kind
    start_polling()  poll_once() on a timer. A tick with no open batches is one
                  cheap DB query and no API call.

Polling never costs tokens: it reads batch *status*; tokens are only billed for
the batch's own requests.

Handlers are `fn(item_key, context, text, error)`: exactly one of text/error is
set. A handler must do something sensible on error (e.g. fall back to a templated
draft) so a failed or expired request never silently drops the unit of work.
"""

from __future__ import annotations

import asyncio
import logging
import os
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional

import claude_client
import db

logger = logging.getLogger(__name__)

_TICK_S = float(os.environ.get("DENDRAI_BATCH_POLL_INTERVAL_S", "120"))
# Anthropic expires a batch's unprocessed requests after 24h; give it a little
# longer, then give up so item keys are freed and the work can be resubmitted.
_GIVE_UP_AFTER = timedelta(hours=26)

Handler = Callable[[Optional[str], Any, Optional[str], Optional[str]], None]
_HANDLERS: dict[str, Handler] = {}


def enabled() -> bool:
    """Batching is on by default whenever the Claude client is available;
    DENDRAI_USE_BATCH_API=0 makes every caller use its inline path instead."""
    return os.environ.get("DENDRAI_USE_BATCH_API", "1") != "0" and claude_client.is_available()


def register(kind: str, handler: Handler) -> None:
    _HANDLERS[kind] = handler


def pending_keys(kind: str) -> set:
    """Item keys already queued in an unfinished batch (don't submit them again)."""
    return db.pending_ai_batch_item_keys(kind) if db.is_available() else set()


def submit(
    kind: str,
    system: str,
    items: list[dict],
    *,
    label: str,
    model: Optional[str] = None,
    effort: str = "medium",
    max_tokens: int = 2000,
    schema: Optional[dict] = None,
) -> Optional[int]:
    """Create one batch from `items` = [{item_key, context, user}]. Returns the
    ai_batches id, or None if nothing was submitted (caller should then fall back
    to its inline path)."""
    client = claude_client.get_client()
    if client is None or not items or not db.is_available():
        return None
    model = model or claude_client.MODEL
    requests, rows = [], []
    for i, it in enumerate(items):
        custom_id = f"i{i}-{uuid.uuid4().hex[:8]}"
        params: dict[str, Any] = dict(
            model=model,
            max_tokens=max_tokens,
            system=claude_client._system_blocks(system),
            messages=[{"role": "user", "content": it["user"]}],
            **claude_client._thinking_kwargs(model, effort),
        )
        if schema is not None:
            oc = dict(params.get("output_config") or {})
            oc["format"] = {"type": "json_schema", "schema": schema}
            params["output_config"] = oc
        requests.append({"custom_id": custom_id, "params": params})
        rows.append({"custom_id": custom_id, "item_key": it.get("item_key"), "context": it.get("context")})
    batch = client.messages.batches.create(requests=requests)
    bid = db.create_ai_batch(batch.id, kind, label, model, rows)
    logger.info("ai_batch: submitted %d request(s) as batch %s (%s)", len(rows), batch.id, kind)
    return bid


def _text_of(message: Any) -> str:
    return claude_client._text_of(message)


def _collect(batch_row: dict, client: Any) -> None:
    """Process the results of one ended batch."""
    items = {i["custom_id"]: i for i in db.get_ai_batch_items(batch_row["id"]) if i["status"] == "pending"}
    handler = _HANDLERS.get(batch_row["kind"])
    for entry in client.messages.batches.results(batch_row["anthropic_batch_id"]):
        item = items.pop(entry.custom_id, None)
        if item is None:
            continue
        text, error = None, None
        res = entry.result
        if getattr(res, "type", None) == "succeeded":
            msg = res.message
            text = _text_of(msg)
            usage = getattr(msg, "usage", None)
            if usage:
                claude_client.record_usage(
                    getattr(usage, "input_tokens", 0) or 0, getattr(usage, "output_tokens", 0) or 0,
                    getattr(usage, "cache_read_input_tokens", 0) or 0,
                    getattr(usage, "cache_creation_input_tokens", 0) or 0,
                    f"{batch_row.get('label') or batch_row['kind']}:batch",
                    getattr(msg, "model", None) or batch_row.get("model") or claude_client.MODEL,
                    None, cost_multiplier=0.5,
                )
            if not text.strip():
                text, error = None, "empty response"
        else:
            error = f"batch request {getattr(res, 'type', 'failed')}"
        _deliver(handler, item, text, error)
    # Anything the batch never reported on (should not happen) is not left pending forever.
    for item in items.values():
        _deliver(handler, item, None, "no result returned for this request")
    db.end_ai_batch(batch_row["id"])


def _deliver(handler: Optional[Handler], item: dict, text: Optional[str], error: Optional[str]) -> None:
    try:
        if handler is None:
            raise RuntimeError("no handler registered for this batch kind")
        handler(item["item_key"], item["context"], text, error)
        db.mark_ai_batch_item(item["id"], "done" if error is None else "failed", error)
    except Exception as exc:
        logger.warning("ai_batch: handler failed for %s: %s", item.get("item_key"), exc)
        db.mark_ai_batch_item(item["id"], "failed", f"handler error: {exc}")


def poll_once() -> int:
    """Collect every open batch that has ended. Returns how many were collected."""
    if not db.is_available():
        return 0
    open_batches = db.list_open_ai_batches()
    if not open_batches:
        return 0                         # idle: no API call at all
    client = claude_client.get_client()
    if client is None:
        return 0
    collected = 0
    now = datetime.now(timezone.utc)
    for b in open_batches:
        try:
            status = client.messages.batches.retrieve(b["anthropic_batch_id"]).processing_status
            if status == "ended":
                _collect(b, client)
                collected += 1
            elif b["created_at"] and now - b["created_at"] > _GIVE_UP_AFTER:
                handler = _HANDLERS.get(b["kind"])
                for item in db.get_ai_batch_items(b["id"]):
                    if item["status"] == "pending":
                        _deliver(handler, item, None, "batch did not finish in time")
                db.end_ai_batch(b["id"])
        except Exception as exc:
            logger.warning("ai_batch: poll of batch %s failed: %s", b.get("anthropic_batch_id"), exc)
    return collected


async def sweep_once() -> int:
    return await asyncio.to_thread(poll_once)


async def start_polling() -> None:
    logger.info("AI batch poller started (tick=%.0fs)", _TICK_S)
    while True:
        try:
            await asyncio.sleep(_TICK_S)
            await sweep_once()
        except asyncio.CancelledError:
            logger.info("AI batch poller stopped")
            break
        except Exception as exc:
            logger.warning("ai_batch tick error: %s", exc)
