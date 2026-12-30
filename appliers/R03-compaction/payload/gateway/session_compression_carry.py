"""Lifetime-per-session compaction carry: persist the carried compression count and reconstruct it.

The gateway's compaction count was carried IN-MEMORY on ``LiveSession.compression_count``. That
survived an agent eviction (``session_usage.seed_compression_count`` re-seeds a successor from the
live session) but NOT a gateway restart: ``live`` is rebuilt fresh from the store and nothing had
been persisted, so a session that had compacted N times resumed showing ``cmp 0``/``cmp 1`` and the
transition guard's "compactions of cap 3" condition under-counted (owner observation, 2026-12-23).

This module makes the carry LIFETIME-PER-SESSION with two gateway-owned hooks -- the agent-side
compressor never touches the database (``gateway owns persistence``):

* WRITE hook -- ``session_usage.note_compression`` calls :func:`persist_compression_carry` right
  after it increments ``live.compression_count``, so every committed compaction writes the carried
  count to ``state_meta`` (the same per-scope key/value surface ``record_chat_labels`` uses). The
  value is ABSOLUTE, never an increment: ``_project_result``'s projections are idempotent reads
  repeated on an exact retry, so re-writing the same count is a no-op while a DB-side increment
  would double-count.
* RESTORE hook -- ``SessionAuthority.authorize``'s cold branch (the one place every handler passes
  through when a ``live`` entry is missing -- a restart, a resume, an eviction rebuild -- and the
  path ``session.stats`` takes via ``resolve``) calls :func:`seed_live_compression_carry` to rebuild
  ``live.compression_count`` before any reader sees it.

The cold branch alone proved INERT in the live gateway (owner field evidence, 2026-12-23), because
boot recovery (:func:`gateway.session_local_recovery.publish_local_session`) pre-populates
``authority.sessions`` -- a restored session then takes the WARM path and the cold-branch hook never
runs. Two further hooks close that gap and the persist side's:

* TURN-END sync -- :func:`sync_compression_carry`, called where every owned turn ends
  (``run_turn_runner``'s turn-end seam). An in-turn agent-side compaction (``trigger_source:
  post_tool``, committed in place) only moves ``agent.context_compressor.compression_count``;
  ``note_compression``'s two call sites (the ``/compress`` projection and the off-turn
  ``publish_compacted_context``) never see it, so the live entry and ``state_meta`` both stayed at
  the old count. The sync folds ``max(agent, live, floor)`` into the live session and persists the
  absolute value -- monotonic (never lowers), idempotent, and it never touches the store on a quiet
  turn (nothing to fold when both the agent and the live entry are at 0).
* READ-time self-heal -- :func:`healed_compression_count`, on the stats/footer read path
  (``session_usage``'s ``stats`` verb and both ``snapshot_usage`` branches). A one-shot cold-branch
  miss must not stick: when the carried count is below the durable floor, the read raises ``live``
  to the floor (monotonic, never raises) so the TUI footer's ``cmp`` badge and the transition
  guard's ``session.stats`` answer the lifetime count without another restart. Per-session caching
  (``_FLOOR_CACHE``, invalidated on every persist) keeps the store out of the hot read path.

Hook failures (no storage handle, failed reads/writes) log once per session at WARNING -- visible in
``gateway.log`` at its INFO level -- instead of degrading silently: an inert hook that only logs at
DEBUG is indistinguishable from a healthy one in the field.

RECONSTRUCTION (owner mandate, 2026-12-23 "Reconstruction mandate"): a session compacted BEFORE this
fix lands has no persisted value, so resuming it would resume at 0 and under-report. The true
lifetime count is therefore reconstructed from the session's durable compaction history: every
committed compaction commits exactly one handoff-marker row (``messages._compressed_summary = 1``).
That source is durable -- state.db does not rotate, unlike ``agent.log`` -- indexed
(``idx_messages_session``), and structured; ALL marker rows are counted, not just the active one (a
marker can be superseded by a later turn). The carried value is a FLOOR: ``max(persisted,
reconstructed)``, so a transcript that lags a just-committed count never lowers what the gateway
already committed, and a pre-fix session with N past compactions resumes at N.

A genuinely new session has neither a persisted row nor marker rows, so it starts at 0 with no
explicit reset -- per-session-id keying makes "reset only on a new session" automatic.
"""

from __future__ import annotations

import logging
import time

log = logging.getLogger(__name__)

# Per-session ``state_meta`` key for the persisted carried compression count. Mirrors the existing
# per-session key convention (``gateway.api.settings.v1.<session_id>`` in ``session_api_turn.py``);
# a genuinely new session has no row, so its count starts at 0 without any explicit reset.
COMPRESSION_CARRY_META_PREFIX = 'gateway.session.compression_carry.v1.'

# Per-session cache of the last durable floor seen by a reader (``session_id`` -> (floor, monotonic
# ts)), so the stats/footer read path consults the store at most once per TTL instead of on every
# poll. Every persist invalidates the entry (the floor only rises via a committed compaction, and
# each of those writes through here), and the TTL bounds staleness for any path that could miss an
# invalidation.
_FLOOR_CACHE: dict = {}
_FLOOR_CACHE_TTL_S = 300.0

# Sessions already warned about: a hook failure logs once per session at WARNING (visible in
# ``gateway.log`` at INFO), never per call -- an inert hook that only logs at DEBUG is
# indistinguishable from a healthy one in the field (owner diagnosis, 2026-12-23).
_WARNED_SESSIONS: set = set()
_WARNED_SESSIONS_CAP = 1024


def _warn_once(session_id: str, message: str) -> None:
    if len(_WARNED_SESSIONS) >= _WARNED_SESSIONS_CAP:
        _WARNED_SESSIONS.clear()
    if session_id in _WARNED_SESSIONS:
        return
    _WARNED_SESSIONS.add(session_id)
    log.warning('compression carry: %s (session %s)', message, session_id)


def _floor_cache_invalidate(session_id: str) -> None:
    _FLOOR_CACHE.pop(session_id, None)


def compression_carry_key(session_id: str) -> str:
    """The ``state_meta`` key holding *session_id*'s last persisted carried compression count."""
    return f'{COMPRESSION_CARRY_META_PREFIX}{session_id}'


def _store_of(authority):
    """The authority's storage handle, or None when it has none right now (a bare test instance, a
    failed open in backoff). Every entry point here degrades to "no carry" rather than raise: the
    compaction and the resume must not fail because the count could not be recorded or restored."""
    if authority is None:
        return None
    try:
        from gateway.session_persistence import authority_persistence
        return authority_persistence(authority)
    except Exception:
        return None


def reconstruct_compression_count(store, session_id: str) -> int:
    """The session's true lifetime compaction count from its durable transcript: the number of
    committed compactions, each of which left one ``_compressed_summary = 1`` handoff-marker row.
    Best-effort -- a store without the read (or a failed read) answers 0 and the persisted floor,
    if any, still governs. Never raises."""
    read = getattr(store, 'messages', None)
    count = getattr(read, 'compression_summary_count', None) if read is not None else None
    if count is None:
        return 0
    try:
        return max(0, int(count(session_id)))
    except Exception:
        _warn_once(session_id, 'transcript reconstruction failed; resuming from the persisted floor only')
        return 0


def load_persisted_compression_count(store, session_id: str) -> int:
    """The count ``note_compression`` last committed for this session, or 0 when none was persisted.
    Never raises: an unreadable or malformed value degrades to "no persisted floor"."""
    try:
        raw = store.state_meta.get(compression_carry_key(session_id))
    except Exception:
        _warn_once(session_id, 'persisted carry read failed; resuming from the transcript floor only')
        return 0
    if raw is None:
        return 0
    try:
        return max(0, int(raw))
    except (TypeError, ValueError):
        return 0


def compression_carry_floor(store, session_id: str) -> int:
    """The lifetime count to resume at: the greater of what the gateway last persisted and what the
    durable transcript shows. Reconstruction is the mandate's floor for sessions compacted before
    the fix landed; the persisted value guards against a transcript that lags a just-committed count.
    Never raises."""
    return max(load_persisted_compression_count(store, session_id),
               reconstruct_compression_count(store, session_id))


def persist_compression_carry(authority, session_id: str, count: int) -> None:
    """WRITE hook (called from ``note_compression`` and the turn-end sync): the gateway-owned
    persistence write of the carried count alongside a committed compaction. Idempotent for a given
    *count*, so an exact retry's repeated projection re-writes the same value. Never raises: a
    persistence failure must not fail the compaction, and the transcript reconstruction is the
    backstop on the next resume."""
    store = _store_of(authority)
    if store is None:
        _warn_once(session_id, 'no storage handle; carried count NOT persisted for this compaction')
        return
    try:
        store.state_meta.set(compression_carry_key(session_id), str(int(count)))
    except Exception:
        _warn_once(session_id, 'carry persist failed; the transcript reconstruction is the backstop')
        return
    _floor_cache_invalidate(session_id)  # the floor just moved: readers must not answer from a stale cache


def healed_compression_count(authority, session_id: str, live, agent=None) -> int:
    """READ-time self-heal (stats/footer read path): the carried compression count, raised to the
    durable floor when the in-memory carry lags it. A one-shot restore miss (the cold branch never
    ran because boot recovery pre-populated ``authority.sessions``, or the store was unreadable for
    one read) must not stick -- this is what makes the footer's ``cmp`` badge and the transition
    guard's ``session.stats`` answer the lifetime count without another restart. Monotonic (only
    ever raises ``live.compression_count``, so a later ``note_compression`` and the eviction seed
    both compose with it) and never raises: a failed floor read answers the in-memory carry.
    Per-session cached (``_FLOOR_CACHE``, invalidated on every persist) so polling readers do not
    hit the store on every call."""
    from gateway.session_usage import carried_compression_count
    carried = carried_compression_count(live, agent)
    store = _store_of(authority)
    if store is None:
        _warn_once(session_id, 'no storage handle; compaction carry floor unavailable (answering in-memory carry)')
        return carried
    now = time.monotonic()
    cached = _FLOOR_CACHE.get(session_id)
    if cached is not None and now - cached[1] < _FLOOR_CACHE_TTL_S:
        floor = cached[0]
    else:
        try:
            floor = compression_carry_floor(store, session_id)
        except Exception:
            _warn_once(session_id, 'carry floor read failed; answering the in-memory carry')
            return carried
        _FLOOR_CACHE[session_id] = (floor, now)
    if floor <= carried:
        return carried
    if live is not None:
        live.compression_count = floor  # monotonic: the read path only ever raises the carry
    return floor


def sync_compression_carry(authority, session_id: str, agent) -> int:
    """TURN-END sync (called from the turn runner's end-of-turn seam, next to ``publish_usage``):
    an in-turn agent-side compaction (``trigger_source: post_tool``, committed in place) only moves
    ``agent.context_compressor.compression_count`` -- ``note_compression``'s two call sites (the
    ``/compress`` projection and the off-turn ``publish_compacted_context``) never see it, which is
    why the live gateway's persist hook wrote zero rows across two real compactions. This folds
    ``max(agent, live, floor)`` into ``live.compression_count`` and persists the ABSOLUTE value, so
    every owned turn that ended with a compaction -- or with a compaction committed before this
    process started -- records the lifetime count where a restart can restore it. Monotonic (never
    lowers: a fresh agent's 0 never clobbers a carried count), idempotent for a given count, and
    never touches the store on a quiet turn (nothing to fold when the agent and the live entry are
    both at 0 and no floor is cached). Never raises."""
    from gateway.session_usage import carried_compression_count
    live = authority.sessions.get(session_id) if authority is not None else None
    if live is None:
        return 0
    carried = carried_compression_count(live, agent)
    now = time.monotonic()
    cached = _FLOOR_CACHE.get(session_id)
    cached_floor = cached[0] if cached is not None and now - cached[1] < _FLOOR_CACHE_TTL_S else 0
    if carried == 0 and cached_floor == 0:
        # Quiet turn: neither the agent's compressor nor the live entry has ever seen a compaction,
        # and no reader has surfaced a durable floor for this session. There is nothing to fold --
        # do NOT touch the store (reconstruction of pre-fix history is the read path's self-heal).
        return getattr(live, 'compression_count', 0) or 0
    store = _store_of(authority)
    if store is None:
        _warn_once(session_id, 'no storage handle; turn-end carry sync cannot persist (in-memory carry kept)')
        return carried
    # Read the two floor sources directly (the sync runs once per owned turn, not on the hot read
    # path): ``persisted`` decides whether a write is needed at all, so a row that went missing after
    # a failed persist is repaired on the next turn even when ``live`` is already correct.
    persisted = load_persisted_compression_count(store, session_id)
    floor = max(persisted, reconstruct_compression_count(store, session_id))
    count = max(carried, floor)
    current = getattr(live, 'compression_count', 0)
    if not isinstance(current, int) or count > current:
        live.compression_count = count  # monotonic: the sync only ever raises the carry
    if count > persisted:
        persist_compression_carry(authority, session_id, count)
        _FLOOR_CACHE[session_id] = (count, now)  # the floor just moved to count; re-seed post-invalidation
    else:
        _FLOOR_CACHE[session_id] = (floor, now)
    return count


def seed_live_compression_carry(authority, session_id: str) -> None:
    """RESTORE hook (called from ``SessionAuthority.authorize``'s cold branch): rebuild
    ``live.compression_count`` for a session whose ``live`` entry was just reconstructed from the
    store, so every reader -- the TUI footer, ``session.stats``/the transition guard,
    ``snapshot_usage`` -- sees the lifetime count. Monotonic (it only ever raises the carried value,
    so a later ``note_compression`` and the eviction seed both compose with it) and idempotent.
    Never raises."""
    live = authority.sessions.get(session_id) if authority is not None else None
    if live is None:
        return
    store = _store_of(authority)
    if store is None:
        return
    try:
        floor = compression_carry_floor(store, session_id)
    except Exception:
        return
    if floor <= 0:
        return  # nothing to restore: a new session, or a store that could not be read
    carried = getattr(live, 'compression_count', 0)
    if not isinstance(carried, int) or carried < floor:
        live.compression_count = floor