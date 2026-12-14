#!/usr/bin/env python3
"""
Shared Claude API client for the Dendrai Intelligenza agentic layer.

This is the single place where the app actually calls a language model. Every
AI-augmented endpoint (HITL gate recommendations, narrative analysis, persona
briefs, the tool-use investigation agent) goes through here so that model
selection, adaptive thinking, prompt caching, structured-output handling,
error handling, and token-cost accounting are consistent.

Activation:
    Set ANTHROPIC_API_KEY in the environment (or project/agentic-tools/.env).
    Without it, is_available() returns False and callers degrade gracefully.

Model policy:
    Defaults to claude-sonnet-4-6. Escalate to opus only when truly necessary.
    Override per call via `model`/`effort`.
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

# Lazy: importing the SDK costs ~35 MB of resident memory per worker, which every
# request path pays even when no AI call is ever made. find_spec() answers "is it
# installed" without importing; the module is loaded on first real use.
import importlib.util as _ilu
anthropic = None   # populated by _sdk() on first use
_HAS_SDK = _ilu.find_spec("anthropic") is not None


def _sdk():
    global anthropic
    if anthropic is None:
        import anthropic as _a
        anthropic = _a
    return anthropic

# Configured default; escalate to Sonnet or Opus per call as needed via `model=`.
MODEL = os.environ.get("DENDRAI_CLAUDE_MODEL", "claude-sonnet-4-6")

# Retried against once, and only once, if MODEL comes back 404 NotFoundError
# (Anthropic's signal for a retired/unrecognized model id) — see _create_message.
# Deliberately a different snapshot than MODEL's own default so a stale
# DENDRAI_CLAUDE_MODEL degrades to "slower to update" rather than "every
# AI-augmented endpoint breaks at once." Override independently in case this
# one is eventually retired too.
FALLBACK_MODEL = os.environ.get("DENDRAI_CLAUDE_FALLBACK_MODEL", "claude-sonnet-4-5")

# Cheaper tier for narrow classification / extraction / short-drafting calls whose
# output is small and structured (about 1/3 the per-token price of Sonnet). Callers opt
# in with model=claude_client.FAST_MODEL. Set DENDRAI_CLAUDE_FAST_MODEL to the same value
# as DENDRAI_CLAUDE_MODEL to turn the tiering off without a code change.
FAST_MODEL = os.environ.get("DENDRAI_CLAUDE_FAST_MODEL", "claude-haiku-4-5")

_client: Optional["anthropic.Anthropic"] = None
_checked = False

# Visibility for GET /admin/model-config — set the moment a retired-model
# fallback actually fires, so the config screen can surface it rather than
# this only showing up as a line in the server log.
_fallback_state: dict = {"active": False, "from_model": None, "at": None, "count": 0}

# Optional token-cost accounting — wired to the existing token_cost_tool + db.
try:
    import token_cost_tool
    _HAS_COST = True
except Exception:  # pragma: no cover
    _HAS_COST = False


# ─────────────────────────────────────────────────────────────────────────────
# Client lifecycle
# ─────────────────────────────────────────────────────────────────────────────

def get_client() -> Optional["anthropic.Anthropic"]:
    """Return a cached Anthropic client, or None when unavailable."""
    global _client, _checked
    if _checked:
        return _client
    _checked = True
    if not _HAS_SDK:
        logger.info("anthropic SDK not installed — AI features disabled")
        return None
    if not os.environ.get("ANTHROPIC_API_KEY"):
        logger.info("ANTHROPIC_API_KEY not set — AI features disabled")
        return None
    try:
        _client = _sdk().Anthropic()
    except Exception as exc:  # pragma: no cover
        logger.error("Anthropic client init failed: %s", exc)
        _client = None
    return _client


def is_available() -> bool:
    """True when a model call can actually be made."""
    return get_client() is not None


def get_model_status() -> dict:
    """Snapshot for GET /admin/model-config: what's configured, and whether the
    retired-model fallback has actually fired since this process started."""
    return {
        "configured_model": MODEL,
        "fallback_model": FALLBACK_MODEL,
        "client_available": is_available(),
        "fallback_active": _fallback_state["active"],
        "fallback_from_model": _fallback_state["from_model"],
        "fallback_last_at": _fallback_state["at"],
        "fallback_trigger_count": _fallback_state["count"],
    }


# ─────────────────────────────────────────────────────────────────────────────
# Internal helpers
# ─────────────────────────────────────────────────────────────────────────────

# Below roughly 1-4k tokens (the minimum differs by model) the API silently ignores
# a cache breakpoint, so on a short single-shot prompt the marker is dead weight.
# Above it, the marker costs a 25% write premium that only pays off if the same
# prefix is re-sent within the 5-minute TTL. Override with DENDRAI_CACHE_MIN_CHARS.
_CACHE_MIN_CHARS = int(os.environ.get("DENDRAI_CACHE_MIN_CHARS", "5000"))


def _system_blocks(system: str, *, always: bool = False) -> list:
    """System prompt as content blocks, with a cache breakpoint when it can help.

    always=True is for tool loops: there the breakpoint also covers the (large)
    tool definitions that precede the system prompt in the cached prefix, so it
    pays off even when the system text itself is short."""
    block = {"type": "text", "text": system}
    if always or len(system) >= _CACHE_MIN_CHARS:
        block["cache_control"] = {"type": "ephemeral"}
    return [block]


def _create_message(client: "anthropic.Anthropic", **kwargs) -> Any:
    """client.messages.create wrapper that fails soft on a retired model.

    Anthropic signals a retired/unrecognized model id with a 404
    NotFoundError — a distinct, identifiable error class, unlike auth or
    billing failures (which must propagate immediately; retrying those wastes
    a paid call for nothing). On that specific error, log loudly and retry
    once against FALLBACK_MODEL, so a stale DENDRAI_CLAUDE_MODEL degrades to
    "one log line and a slightly different model" instead of every
    AI-augmented endpoint in the app erroring simultaneously until someone
    notices and edits the environment.

    Uses client.messages.stream(...).get_final_message() rather than a plain
    (non-streaming) messages.create() call: the SDK itself refuses a
    non-streaming request once max_tokens is large enough that it estimates
    the call could run past 10 minutes (adaptive thinking at effort="high"
    with a large max_tokens, e.g. pac_endpoints.py's Markdown->Rego
    conversion, hits exactly this — "Streaming is required for operations
    that may take longer than 10 minutes"). get_final_message() still
    returns the same accumulated Message object every caller here already
    expects (.content, .usage, .model, .stop_reason) — only the transport
    underneath changes.
    """
    model = kwargs.get("model")
    try:
        with client.messages.stream(**kwargs) as stream:
            return stream.get_final_message()
    except _sdk().NotFoundError:
        if model == FALLBACK_MODEL:
            raise  # the fallback itself is retired too — nothing left to try
        logger.error(
            "Model '%s' was rejected as not found (likely retired by Anthropic) — "
            "retrying this call against fallback model '%s'. Update "
            "DENDRAI_CLAUDE_MODEL to a current snapshot.",
            model, FALLBACK_MODEL,
        )
        _fallback_state["active"] = True
        _fallback_state["from_model"] = model
        _fallback_state["at"] = time.time()
        _fallback_state["count"] += 1
        kwargs["model"] = FALLBACK_MODEL
        with client.messages.stream(**kwargs) as stream:
            return stream.get_final_message()


# Every tool result is re-sent on every later iteration of a loop (at the cached
# read rate if caching works, full price if not), so one oversized result is paid
# for ~N times. 12k chars is ~3k tokens: enough for a ratio table or a filing
# excerpt, not enough for a raw filing dump. Override: DENDRAI_TOOL_RESULT_MAX_CHARS.
_TOOL_RESULT_MAX_CHARS = int(os.environ.get("DENDRAI_TOOL_RESULT_MAX_CHARS", "12000"))


def _tool_result_text(output: Any, name: str, tool_input: dict, seen: dict) -> str:
    """Serialize a tool output for the model: capped, and de-duplicated within one
    loop (an identical repeat call returns a short pointer instead of paying for
    the same payload again)."""
    key = (name, json.dumps(tool_input, sort_keys=True, default=str))
    if key in seen:
        return json.dumps({"note": "Identical call already made earlier in this "
                                   "investigation; reuse that earlier result."})
    text = json.dumps(output, default=str)
    seen[key] = True
    if len(text) > _TOOL_RESULT_MAX_CHARS:
        text = (text[:_TOOL_RESULT_MAX_CHARS]
                + f"… [truncated {len(text) - _TOOL_RESULT_MAX_CHARS} of {len(text)} chars to save tokens; "
                  "call again with narrower inputs if you need the rest]")
    return text



class BudgetExceeded(RuntimeError):
    """The calling user has used up their daily AI budget (DENDRAI_DAILY_USER_BUDGET_USD)."""


_budget_memo: dict = {}   # user_id -> (checked_at, spend_usd); keeps this off the hot path


def _check_budget(caller: Optional[dict]) -> None:
    """Optional guardrail: refuse a new call once the authenticated user has spent
    DENDRAI_DAILY_USER_BUDGET_USD today. Off by default (unset/0). Fails open -
    an accounting problem must never block the product."""
    try:
        limit = float(os.environ.get("DENDRAI_DAILY_USER_BUDGET_USD", "0") or 0)
    except ValueError:
        return
    uid = (caller or {}).get("id")
    if limit <= 0 or uid is None or not _HAS_COST:
        return
    now = time.time()
    hit = _budget_memo.get(uid)
    if hit is None or now - hit[0] > 60:
        try:
            import db
            if not db.is_available():
                return
            hit = (now, db.get_user_spend_today(uid))
            _budget_memo[uid] = hit
        except Exception as exc:
            logger.debug("budget check skipped: %s", exc)
            return
    if hit[1] >= limit:
        raise BudgetExceeded(
            f"Daily AI budget of ${limit:.2f} reached (${hit[1]:.2f} used today). "
            "It resets at 00:00 UTC; an administrator can raise DENDRAI_DAILY_USER_BUDGET_USD."
        )


def _thinking_kwargs(model: str, effort: str) -> dict:
    """Return thinking/output_config kwargs only for models that support adaptive thinking.

    Haiku (4.5 and earlier) does not support thinking — passing it returns a 400.
    Sonnet (4.x), Opus (4.x), and Fable (5) do support it.
    """
    if any(name in model for name in ("sonnet", "opus", "fable")):
        return {"thinking": {"type": "adaptive"}, "output_config": {"effort": effort}}
    return {}


def _text_of(message: Any) -> str:
    """Concatenate text blocks from a Messages response."""
    out = []
    for block in getattr(message, "content", []) or []:
        if getattr(block, "type", None) == "text":
            out.append(block.text)
    return "".join(out)


_JSON_FENCE = re.compile(r"```(?:json)?\s*(.*?)\s*```", re.DOTALL)


def _extract_json(text: str) -> Any:
    """Best-effort JSON extraction from a model response."""
    text = (text or "").strip()
    if not text:
        raise ValueError("empty model response")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    m = _JSON_FENCE.search(text)
    if m:
        return json.loads(m.group(1))
    # Fall back to the first balanced {...} / [...] span.
    start = min((i for i in (text.find("{"), text.find("[")) if i >= 0), default=-1)
    if start >= 0:
        depth, opener = 0, text[start]
        closer = "}" if opener == "{" else "]"
        for i in range(start, len(text)):
            if text[i] == opener:
                depth += 1
            elif text[i] == closer:
                depth -= 1
                if depth == 0:
                    return json.loads(text[start:i + 1])
    raise ValueError("no JSON object found in model response")


def record_usage(in_tok: int, out_tok: int, cache_read: int, cache_write: int,
                  label: str, model: str, caller: Optional[dict] = None,
                  cost_multiplier: float = 1.0) -> None:
    """
    Best-effort token-cost accounting into the token_usage_* tables, from
    already-extracted usage numbers. Public so callers that don't go through
    complete_json/complete_text/run_tool_loop — e.g. chat_endpoint.py, which
    accumulates usage across a manual streaming tool-use loop — can still
    record what they spent.

    `caller`, when given (the authenticated session user — {"id", "username"}),
    attributes the call for the Token Usage screen; omitted/unknown callers
    are recorded with user_id/username left NULL ("Unknown" in the UI).
    """
    if not _HAS_COST:
        return
    try:
        import db
        if not db.is_available():
            return
        cost_usd = None
        try:
            cost_usd = token_cost_tool.calculate_cost(
                model, in_tok, out_tok, cache_read, cache_write,
            ).total_cost_usd * cost_multiplier   # 0.5 for Message Batches
        except Exception:
            pass  # unknown model in pricing catalog — record tokens without cost
        session_id = db.upsert_token_session("dendrai-agentic")
        if session_id:
            from datetime import datetime, timezone
            db.save_token_call(
                session_id,
                {
                    "timestamp": datetime.now(timezone.utc),
                    "model": model, "label": label,
                    "input_tokens": in_tok, "output_tokens": out_tok,
                    "cache_read_tokens": cache_read, "cache_write_tokens": cache_write,
                    "cost_usd": cost_usd,
                    "user_id": (caller or {}).get("id"),
                    "username": (caller or {}).get("username"),
                },
                {},  # running totals are recomputed elsewhere; per-call row is enough
            )
    except Exception as exc:  # never let accounting break a request
        logger.debug("cost accounting skipped: %s", exc)


def _record_cost(message: Any, label: str, model: str, caller: Optional[dict] = None) -> None:
    """Extracts usage from an SDK message object, then defers to record_usage().

    Prefers message.model (what the API actually served) over the requested
    `model` — the two diverge when _create_message silently retried against
    FALLBACK_MODEL, and cost/token accounting should reflect what really ran.
    """
    usage = getattr(message, "usage", None)
    if not usage:
        return
    actual_model = getattr(message, "model", None) or model
    record_usage(
        getattr(usage, "input_tokens", 0) or 0,
        getattr(usage, "output_tokens", 0) or 0,
        getattr(usage, "cache_read_input_tokens", 0) or 0,
        getattr(usage, "cache_creation_input_tokens", 0) or 0,
        label, actual_model, caller,
    )


# ─────────────────────────────────────────────────────────────────────────────
# Public: structured + free-form completions
# ─────────────────────────────────────────────────────────────────────────────

def complete_json(
    system: str,
    user: str,
    schema: Optional[dict] = None,
    *,
    label: str = "json",
    effort: str = "high",
    max_tokens: int = 8000,
    model: Optional[str] = None,
    caller: Optional[dict] = None,
) -> dict:
    """
    Run a single structured-output completion and return parsed JSON.

    Uses adaptive thinking + prompt caching. When `schema` is provided we ask the
    API to constrain the output to it; if the running SDK/model rejects the
    constraint we fall back to instructing JSON in the prompt and parsing it out.
    """
    _check_budget(caller)
    client = get_client()
    if client is None:
        raise RuntimeError("Claude client unavailable (set ANTHROPIC_API_KEY)")
    model = model or MODEL

    base = dict(
        model=model,
        max_tokens=max_tokens,
        **_thinking_kwargs(model, effort),
        system=_system_blocks(system),
        messages=[{"role": "user", "content": user}],
    )

    def _call(extra: dict) -> Any:
        kwargs = dict(base)
        oc = dict(kwargs.get("output_config") or {})  # absent for models without thinking (Haiku)
        oc.update(extra)
        kwargs["output_config"] = oc
        return _create_message(client, **kwargs)

    message = None
    if schema is not None:
        try:
            message = _call({"format": {"type": "json_schema", "schema": schema}})
        except Exception as exc:
            # Re-raise billing / auth errors immediately — retrying wastes a credit call.
            exc_str = str(exc)
            if "credit balance" in exc_str or "insufficient_quota" in exc_str or "invalid_api_key" in exc_str:
                raise
            logger.info("structured-output constraint unavailable (%s); using prompt-guided JSON", exc)
    if message is None:
        guided = dict(base)
        guided["messages"] = [{
            "role": "user",
            "content": user + "\n\nRespond with a single valid JSON object only. No prose, no code fences.",
        }]
        message = _create_message(client, **guided)

    _record_cost(message, label, model, caller)
    return _extract_json(_text_of(message))


def complete_text(
    system: str,
    user: str,
    *,
    label: str = "text",
    effort: str = "high",
    max_tokens: int = 8000,
    model: Optional[str] = None,
    caller: Optional[dict] = None,
) -> str:
    """Run a single free-form completion and return the response text."""
    return complete_text_meta(
        system, user, label=label, effort=effort, max_tokens=max_tokens,
        model=model, caller=caller,
    )[0]


def complete_text_meta(
    system: str,
    user: str,
    *,
    label: str = "text",
    effort: str = "high",
    max_tokens: int = 8000,
    model: Optional[str] = None,
    caller: Optional[dict] = None,
) -> tuple[str, str]:
    """complete_text, but also returning the response's stop_reason.

    Callers that parse the completion as structured text (Rego, YAML, code)
    need to distinguish "the model produced this" from "the model was cut off
    mid-sentence". Adaptive thinking spends the SAME max_tokens budget as the
    visible answer, so a large input can consume the whole budget on reasoning
    and return a truncated body — or no text at all. complete_text swallowed
    that, and the truncation then resurfaced downstream as a nonsense parse
    error ("Unbalanced braces") that pointed at the wrong problem entirely.

    Returns (text, stop_reason). stop_reason == "max_tokens" means truncated.
    """
    _check_budget(caller)
    client = get_client()
    if client is None:
        raise RuntimeError("Claude client unavailable (set ANTHROPIC_API_KEY)")
    model = model or MODEL
    message = _create_message(
        client,
        model=model,
        max_tokens=max_tokens,
        **_thinking_kwargs(model, effort),
        system=_system_blocks(system),
        messages=[{"role": "user", "content": user}],
    )
    _record_cost(message, label, model, caller)
    return _text_of(message), (getattr(message, "stop_reason", None) or "")


# ─────────────────────────────────────────────────────────────────────────────
# Public: manual tool-use loop (the investigation agent)
# ─────────────────────────────────────────────────────────────────────────────

def run_tool_loop(
    system: str,
    user: str,
    tools: list[dict],
    tool_impls: dict[str, Callable[[dict], Any]],
    *,
    label: str = "agent",
    effort: str = "high",
    max_tokens: int = 8000,
    max_iterations: int = 12,
    model: Optional[str] = None,
    caller: Optional[dict] = None,
) -> dict:
    """
    Drive a manual agentic loop. Claude decides which of `tools` to call; we
    execute the matching `tool_impls` and feed results back until it stops.

    Returns: {"final_text", "tool_calls": [...], "iterations", "stopped"}.
    `tools` schemas are stable and cached alongside the system prompt.
    """
    _check_budget(caller)
    client = get_client()
    if client is None:
        raise RuntimeError("Claude client unavailable (set ANTHROPIC_API_KEY)")
    model = model or MODEL

    # Cache the (stable) tool list by marking the last tool definition.
    cached_tools = [dict(t) for t in tools]
    if cached_tools:
        cached_tools[-1] = {**cached_tools[-1], "cache_control": {"type": "ephemeral"}}

    messages: list[dict] = [{"role": "user", "content": user}]
    tool_calls: list[dict] = []
    iterations = 0
    stopped = "max_iterations"
    seen_calls: dict = {}

    while iterations < max_iterations:
        iterations += 1
        message = _create_message(
            client,
            model=model,
            max_tokens=max_tokens,
            **_thinking_kwargs(model, effort),
            system=_system_blocks(system, always=True),
            tools=cached_tools,
            messages=messages,
        )
        _record_cost(message, f"{label}:{iterations}", model, caller)

        if message.stop_reason == "pause_turn":
            messages.append({"role": "assistant", "content": message.content})
            continue
        if message.stop_reason != "tool_use":
            stopped = message.stop_reason or "end_turn"
            messages.append({"role": "assistant", "content": message.content})
            break

        messages.append({"role": "assistant", "content": message.content})
        results = []
        for block in message.content:
            if getattr(block, "type", None) != "tool_use":
                continue
            name, tool_input = block.name, block.input or {}
            impl = tool_impls.get(name)
            try:
                if impl is None:
                    raise KeyError(f"unknown tool {name}")
                output = impl(tool_input)
                is_error = False
            except Exception as exc:
                output = {"error": str(exc)}
                is_error = True
            tool_calls.append({"tool": name, "input": tool_input, "is_error": is_error})
            results.append({
                "type": "tool_result",
                "tool_use_id": block.id,
                "content": _tool_result_text(output, name, tool_input, seen_calls),
                "is_error": is_error,
            })
        # Cache the conversation history up to this point so the next iteration
        # does not re-pay for the full transcript prefix.
        if results:
            results[-1] = {**results[-1], "cache_control": {"type": "ephemeral"}}
        messages.append({"role": "user", "content": results})

    # Recover the final assistant text from the transcript.
    final_text = ""
    for m in reversed(messages):
        if m["role"] == "assistant":
            content = m["content"]
            if isinstance(content, list):
                final_text = "".join(
                    getattr(b, "text", "") for b in content if getattr(b, "type", None) == "text"
                )
            elif isinstance(content, str):
                final_text = content
            if final_text:
                break

    return {
        "final_text": final_text,
        "tool_calls": tool_calls,
        "iterations": iterations,
        "stopped": stopped,
    }


def run_tool_loop_streaming(
    system: str,
    user: str,
    tools: list[dict],
    tool_impls: dict[str, Callable[[dict], Any]],
    *,
    label: str = "agent",
    effort: str = "high",
    max_tokens: int = 8000,
    max_iterations: int = 12,
    model: Optional[str] = None,
    caller: Optional[dict] = None,
):
    """
    Like run_tool_loop but yields SSE-style JSON events as the agent progresses.

    Yield types:
      {"type": "tool_call",   "tool": name, "input": {...}, "iteration": n}
      {"type": "tool_result", "tool": name, "result_preview": str, "is_error": bool, "iteration": n}
      {"type": "done",        "final_text": str, "iterations": n, "stopped": str}
      {"type": "error",       "message": str}
    """
    import json as _json
    try:
        _check_budget(caller)
    except BudgetExceeded as exc:
        yield {"type": "error", "message": str(exc)}
        return
    client = get_client()
    if client is None:
        yield {"type": "error", "message": "Claude client unavailable (set ANTHROPIC_API_KEY)"}
        return
    model = model or MODEL

    cached_tools = [dict(t) for t in tools]
    if cached_tools:
        cached_tools[-1] = {**cached_tools[-1], "cache_control": {"type": "ephemeral"}}

    messages: list[dict] = [{"role": "user", "content": user}]
    tool_calls: list[dict] = []
    iterations = 0
    stopped = "max_iterations"
    seen_calls: dict = {}

    while iterations < max_iterations:
        iterations += 1
        try:
            message = _create_message(
                client,
                model=model,
                max_tokens=max_tokens,
                **_thinking_kwargs(model, effort),
                system=_system_blocks(system, always=True),
                tools=cached_tools,
                messages=messages,
            )
        except Exception as exc:
            yield {"type": "error", "message": str(exc)}
            return
        _record_cost(message, f"{label}:{iterations}", model, caller)

        if message.stop_reason == "pause_turn":
            messages.append({"role": "assistant", "content": message.content})
            continue
        if message.stop_reason != "tool_use":
            stopped = message.stop_reason or "end_turn"
            messages.append({"role": "assistant", "content": message.content})
            break

        messages.append({"role": "assistant", "content": message.content})
        results = []
        for block in message.content:
            if getattr(block, "type", None) != "tool_use":
                continue
            name, tool_input = block.name, block.input or {}
            yield {"type": "tool_call", "tool": name, "input": tool_input, "iteration": iterations}
            impl = tool_impls.get(name)
            try:
                if impl is None:
                    raise KeyError(f"unknown tool {name}")
                output = impl(tool_input)
                is_error = False
            except Exception as exc:
                output = {"error": str(exc)}
                is_error = True
            tool_calls.append({"tool": name, "input": tool_input, "is_error": is_error})
            preview = _json.dumps(output, default=str)[:300]
            yield {"type": "tool_result", "tool": name, "result_preview": preview,
                   "is_error": is_error, "iteration": iterations}
            results.append({
                "type": "tool_result",
                "tool_use_id": block.id,
                "content": _tool_result_text(output, name, tool_input, seen_calls),
                "is_error": is_error,
            })
        # Cache the conversation history up to this point so the next iteration
        # does not re-pay for the full transcript prefix.
        if results:
            results[-1] = {**results[-1], "cache_control": {"type": "ephemeral"}}
        messages.append({"role": "user", "content": results})

    # Recover final text
    final_text = ""
    for m in reversed(messages):
        if m["role"] == "assistant":
            content = m["content"]
            if isinstance(content, list):
                final_text = "".join(
                    getattr(b, "text", "") for b in content if getattr(b, "type", None) == "text"
                )
            elif isinstance(content, str):
                final_text = content
            if final_text:
                break

    yield {"type": "done", "final_text": final_text, "iterations": iterations, "stopped": stopped}
