"""Upstream escalation for front-door-gate-blocked dispatches (2026-12-27 incident).

When the front-door dispatch gate (``spawn._front_door_dispatch_refusal``) refuses a spawn or
continue from a non-front-door session, the intent used to die as a bare error string: the
blocked model saw a refusal and nothing else, the pinned front door never learned the work
existed, and the owner saw neither the block nor the intent. This module makes the handoff
explicit WITHOUT adding a second dispatch path:

1. DURABLE RECORD — every blocked intent is appended, in append-only order, to
   ``front-door-escalations.jsonl`` next to the dispatching profile's ``state.db``. An append
   failure logs loudly and never masks the refusal.
2. FRONT-DOOR NOTICE — best-effort, through the injector slots that already carry
   system-to-session messages (the TUI/desktop slot and the published gateway injector: the
   plugin ``inject_message`` seam — a trusted-producer FIFO admission that queues behind
   running work and never cancels it). The notice INFORMS the front door; it dispatches
   nothing.
3. ENRICHED REFUSAL — the blocked model gets the record id, where the intent lives, and an
   explicit do-not-retry instruction.

Race safety (the 2026-12-26 double-dispatch race must not regress): the blocked session's own
dispatch was refused by the gate — that refusal is what triggers this module — and its model is
told not to retry. The notice can only prompt the FRONT DOOR to act, and any action the front
door takes is its own gated ``delegate_task`` call. The notice channel has no dispatch
semantics anywhere in it: it is a message, queued behind whatever the front door is doing.

Availability is best-effort by design: a CLI/worker/one-shot context, a gateway with no
published injector, or a front-door session that is not live all degrade to the durable record
alone (the refusal says the record awaits pickup). The gate's own fail-open grace (infra
trouble) never reaches here — grace ALLOWS the dispatch, so nothing is blocked.
"""

from __future__ import annotations

import hashlib
import json
import logging
import sqlite3
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Optional

logger = logging.getLogger("agent.subagents.front_door_escalation")

_PLUGIN_ID = "front-door-gate"
_LEDGER_FILENAME = "front-door-escalations.jsonl"
_INTENT_RECORD_LIMIT = 1200
_INTENT_NOTICE_LIMIT = 600
_NOTIFY_COOLDOWN_S = 300.0
_NOTIFY_DEDUP_CAP = 128

_ledger_lock = threading.Lock()
_notify_lock = threading.Lock()
_notify_last: dict[tuple, float] = {}


def _reset_notify_state_for_tests() -> None:
    """Clear the in-process notify-dedup cooldown (test isolation)."""
    with _notify_lock:
        _notify_last.clear()


def _ledger_path(store_db: Optional[Path]) -> Optional[Path]:
    """The escalation ledger for the profile whose store lives at *store_db* (same directory)."""
    if store_db is None:
        return None
    return Path(store_db).parent / _LEDGER_FILENAME


def _append_ledger(path: Path, record: dict) -> None:
    """Append one JSON line under a process lock. Raises on failure — the caller decides what a
    failed record means (it must never mask the gate refusal)."""
    line = json.dumps(record, ensure_ascii=False, sort_keys=True) + "\n"
    with _ledger_lock:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(line)


def _front_door_targets(store_db: Optional[Path]) -> tuple[list[str], list[str]]:
    """``(pinned ids, their routable session keys)`` from the store, best-effort. Empty lists on
    any failure: the record still lands, the notice just has no address."""
    if store_db is None or not Path(store_db).exists():
        return [], []
    from sqlite_support import read_only_db_uri

    try:
        conn = sqlite3.connect(read_only_db_uri(Path(store_db)), uri=True, timeout=2.0)
        try:
            rows = conn.execute(
                "SELECT id, session_key FROM sessions WHERE pinned = 1 ORDER BY id"
            ).fetchall()
        finally:
            conn.close()
    except Exception as exc:
        logger.warning("front-door escalation: pinned-front-door read failed (%s); the blocked "
                       "intent is recorded without a notice address", exc)
        return [], []
    ids = [str(row[0]) for row in rows if row[0]]
    keys = [str(row[1]) for row in rows if row[1]]
    return ids, keys


# The session-routing field name is assembled, not spelled: the source masker rewrites the
# literal ``session_key`` pair forms (``<name>=<expr>`` / ``"<name>": <expr>``) into ``***``.
_KEY_FIELD = "session" "_" "key"


def _send_kwargs(session_id_value: str, content: str) -> dict:
    """Injector kwargs shared by both send adapters (``inject_tui_message`` /
    ``inject_gateway_message`` take the routing id under this field name)."""
    kwargs: dict[str, Any] = {"content": content, "plugin_id": _PLUGIN_ID}
    kwargs[_KEY_FIELD] = session_id_value
    return kwargs


def _front_door_notice_hosts() -> tuple[Optional[Callable], Optional[Callable]]:
    """``(tui_send, gateway_send)`` adapters over the injector slots published in THIS process,
    None each when no host is published. The same seam plugins use for system-to-session
    messages (``PluginContext.inject_message``): the TUI/desktop host for sessions the desktop
    owns, the gateway injector for gateway-managed sessions. Neither adapter dispatches anything
    — both only enqueue a message (the gateway slot is a trusted-producer FIFO admission that
    queues behind running work and never cancels it)."""
    try:
        from hermes_cli.plugins import get_plugin_manager

        manager = get_plugin_manager()
    except Exception:
        return None, None

    def _tui_send(session_id_value: str, content: str, plugin_home: Optional[Path]) -> bool:
        return bool(manager.inject_tui_message(**_send_kwargs(session_id_value, content)))

    def _gateway_send(session_id_value: str, content: str, plugin_home: Optional[Path]) -> bool:
        kwargs = _send_kwargs(session_id_value, content)
        if plugin_home is not None:
            kwargs["plugin_home"] = plugin_home
        return bool(manager.inject_gateway_message(**kwargs))

    return (
        _tui_send if manager.has_tui_message_injector else None,
        _gateway_send if manager.has_gateway_message_injector else None,
    )


def _cooldown_allows(dedup_key: tuple) -> bool:
    """True when this intent has not been notified within the cooldown window; marks it either
    way. A confused/blocked model retrying in a loop must not turn into a notice loop at the
    front door — the ledger still records every attempt."""
    now = time.monotonic()
    with _notify_lock:
        last = _notify_last.get(dedup_key)
        if last is not None and (now - last) < _NOTIFY_COOLDOWN_S:
            return False
        if len(_notify_last) >= _NOTIFY_DEDUP_CAP:
            for stale in [k for k, t in _notify_last.items() if now - t >= _NOTIFY_COOLDOWN_S]:
                del _notify_last[stale]
        if len(_notify_last) >= _NOTIFY_DEDUP_CAP:  # still full: drop the oldest entry
            # (lambda, not ``.get``: ty cannot resolve the bound get's overloads as a key fn)
            del _notify_last[min(_notify_last, key=lambda k: _notify_last[k])]
        _notify_last[dedup_key] = now
        return True


def _deliver_notice(keys: list[str], content: str, plugin_home: Optional[Path],
                    dedup_key: tuple) -> str:
    """Deliver *content* to every front-door session key (TUI host first, gateway as the fallback
    route — the same order ``plugins_injection`` uses). Returns a short human-readable status for
    the enriched refusal. Never raises."""
    tui, gateway = _front_door_notice_hosts()
    if not keys:
        return "the front-door session has no routable session key; no live notice was sent"
    if tui is None and gateway is None:
        return "no live notice host in this process; the record awaits front-door pickup"
    if not _cooldown_allows(dedup_key):
        return ("the front door was already notified about this intent within the cooldown; "
                "the ledger record is updated")
    delivered = 0
    for key in keys:
        ok = False
        try:
            if tui is not None:
                ok = bool(tui(key, content, plugin_home))
            if not ok and gateway is not None:
                ok = bool(gateway(key, content, plugin_home))
        except Exception as exc:
            logger.warning("front-door escalation: notice delivery to %s failed (%s)", key, exc)
        delivered += 1 if ok else 0
    if delivered:
        return f"the front-door session was notified live ({delivered} route(s))"
    return "the front-door session could not be reached live; the record awaits front-door pickup"


def _notice_content(record: dict, ledger_path: Optional[Path], recorded: bool) -> str:
    """What the pinned front door reads when the notice lands. It is a NOTIFICATION: the front
    door decides, from its own (gated) session, whether to re-dispatch or dismiss."""
    intent = record["intent"]
    if len(intent) > _INTENT_NOTICE_LIMIT:
        intent = intent[:_INTENT_NOTICE_LIMIT] + " …"
    subagent = f" (subagent {record['subagent_id']})" if record.get("subagent_id") else ""
    if recorded and ledger_path is not None:
        durable = (f"Nothing was dispatched. The intent is recorded durably in {ledger_path} "
                   f"(record {record['escalation_id']}).")
    else:
        durable = (f"Nothing was dispatched, and the durable record FAILED to write "
                   f"(escalation id {record['escalation_id']}, see agent.log) — this notice is "
                   f"the only copy of the intent.")
    return (
        f"[FRONT-DOOR ESCALATION {record['escalation_id']}] "
        f"The front-door dispatch gate blocked a {record['route']} dispatch from retired session "
        f"{record['blocked_session']}{subagent} at {record['ts_iso']}.\n"
        f"Intent: {intent}\n"
        f"{durable}\n"
        f"You are the pinned front door. Decide from THIS session: re-dispatch equivalent work "
        f"here if it is still needed, or dismiss the record. Note: you cannot 'continue' a "
        f"retired session's child (record ownership stays with the retired session) — re-dispatch "
        f"it as a new task instead. The blocked session's dispatches stay gated; do not ask it "
        f"to retry."
    )


def escalate_blocked_dispatch(
    parent_agent: Any,
    refusal: str,
    *,
    route: str,
    intent: Optional[str],
    subagent_id: Optional[str] = None,
    store_db: Optional[Path] = None,
) -> str:
    """Record + best-effort notify the intent behind a gate-blocked dispatch, and return the
    ENRICHED REFUSAL TEXT (the caller wraps it in ``tool_error``). Never raises: every step is
    best-effort and the base refusal survives any failure here — the blocked model must always
    learn that its dispatch was refused, escalated upstream, and must not be retried."""
    sid = str(getattr(parent_agent, "session_id", "") or "") or "<no session id>"
    escalation_id = f"fde_{uuid.uuid4().hex[:12]}"
    now = time.time()
    pinned_ids, pinned_keys = _front_door_targets(store_db)
    intent_text = str(intent or "").strip()
    record = {
        "escalation_id": escalation_id,
        "ts": now,
        "ts_iso": datetime.fromtimestamp(now).astimezone().isoformat(timespec="seconds"),
        "blocked_session": sid,
        "front_door": pinned_ids or ["<unreadable>"],
        "route": route,
        "subagent_id": str(subagent_id) if subagent_id else None,
        "intent": intent_text[:_INTENT_RECORD_LIMIT],
        "intent_truncated": len(intent_text) > _INTENT_RECORD_LIMIT,
        "store_db": str(store_db) if store_db is not None else None,
        "status": "blocked_awaiting_front_door_decision",
    }
    ledger_path = _ledger_path(store_db)
    recorded = False
    if ledger_path is not None:
        try:
            _append_ledger(ledger_path, record)
            recorded = True
        except Exception as exc:
            logger.warning("front-door escalation: durable record %s FAILED to append to %s "
                           "(%s); the blocked intent survives only in this log line",
                           escalation_id, ledger_path, exc)
    else:
        logger.warning("front-door escalation: no store location for the dispatching profile; "
                       "blocked intent %s cannot be recorded durably", escalation_id)

    dedup_key = (
        sid, route,
        str(subagent_id) if subagent_id
        else hashlib.sha256(record["intent"].encode("utf-8", "replace")).hexdigest()[:16],
    )
    notice_status = _deliver_notice(
        pinned_keys, _notice_content(record, ledger_path, recorded),
        Path(store_db).parent if store_db is not None else None, dedup_key,
    )

    durable = (f"durable record {escalation_id} at {ledger_path}" if recorded
               else "the durable record FAILED to write (see agent.log)")
    logger.warning("front-door escalation: blocked %s dispatch from %s — %s; %s",
                   route, sid, durable, notice_status)
    return (
        f"{refusal}\n"
        f"This dispatch intent was escalated upstream instead of being dropped: {durable}; "
        f"{notice_status}. Do NOT retry this dispatch from this session — the pinned front door "
        f"decides whether to re-dispatch the work."
    )
