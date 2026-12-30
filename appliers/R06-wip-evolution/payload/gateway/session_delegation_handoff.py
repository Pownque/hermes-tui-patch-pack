"""Coordinator transition: hand a retiring session's QUEUED async delegations to its successor.

``session.delegation.handoff`` is served headless only (the transition script
``coordinator-transition.py`` calls it at fire time; the TUI sidecar never registers it). It
re-points the in-memory queue records (``agent.subagents.background.handoff_queued_delegations``)
so the runtime-owned, session-agnostic drain (``_drain_queue``) launches them under the successor
and ``completion_event`` routes results back there — the queued units continue automatically, with
no re-dispatch and no owner intervention. The caller repoints the durable ledger rows with its own
guarded write; this handler owns only the in-memory half.

Declared in ``CANONICAL_METHODS`` (a headless-only verb). The gateway must be restarted with this
build for the RPC to be served; until then the dispatcher answers -32601 (unknown method) and the
transition script falls back to settle+stage (the staging-file path), so a fire is never blocked.
"""
from functools import partial


def handlers(connection):
    return {'session.delegation.handoff': partial(handoff_queued, connection)}


async def handoff_queued(connection, ref, params):
    """Re-point the retiring session's queued delegations at the successor.

    ``retiring_origin`` / ``successor_origin`` are the full origin session keys the caller computed
    (``agent:main:local:dm:<session_id>``); the bare ids match records whose dispatcher recorded the
    parent rather than the origin key. ``ref`` is unused: the handoff spans two sessions and is not
    scoped to one. Returns ``{moved, delegation_ids}``."""
    from agent.subagents import background
    result = background.handoff_queued_delegations(
        params.get('retiring_origin') or '',
        params.get('retiring_session_id') or '',
        params.get('successor_origin') or '',
        params.get('successor_session_id') or '',
    )
    return {'moved': result['moved'], 'delegation_ids': result['delegation_ids']}