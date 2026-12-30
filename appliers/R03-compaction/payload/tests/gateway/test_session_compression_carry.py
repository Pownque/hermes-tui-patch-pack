"""Lifetime-per-session compaction carry: persist, restore, and reconstruct.

Covers the owner's Reconstruction mandate (2026-12-23) and the lifetime-carry fix for the gateway
compaction count, which was carried IN-MEMORY on ``LiveSession.compression_count`` and lost on a
gateway restart:

* a session compacted BEFORE the fix landed has no persisted value, yet must resume at its true
  count -- reconstructed from the durable handoff-marker rows (``messages._compressed_summary = 1``),
  not 0 (the owner's "Reconstruction mandate");
* the required carry simulation -- increment -> persist -> rebuild live/agent (a simulated gateway
  restart) -> ``carried_compression_count`` is the lifetime value;
* a genuinely new session starts at 0 with no explicit reset;
* the carry across agent eviction (the pre-existing live/seed logic) still works;
* the transition guard's ``session.stats`` read returns the restored lifetime count.

The live-gateway fixes of 2026-12-23 (compaction-carry-fix) add the coverage the fixture store alone
could not exercise -- the hooks were inert in the LIVE gateway because of where they were wired:

* the TURN-END sync (``sync_compression_carry``): an in-turn agent-side compaction only moves the
  agent's compressor count, which ``note_compression``'s two call sites never see -- the sync folds
  it into the live entry and persists the absolute value where every owned turn ends;
* READ-time self-heal (``healed_compression_count``): boot recovery pre-populates
  ``authority.sessions``, so a restored session takes the WARM path and the cold-branch restore hook
  never runs -- the stats/footer read path consults the durable floor instead, without another
  restart (the owner's field failure: footer cmp 0 and guard under-count after a restart);
* hook failures (no storage handle / broken store) log once per session at WARNING -- visible in
  ``gateway.log`` at INFO -- instead of degrading silently at DEBUG;
* monotonicity and idempotence: the sync/heal only ever RAISE the carry, an exact retry re-writes the
  same absolute value, and a missing row is repaired on the next turn.

Every store here is a throwaway ``HERMES_HOME`` (``tmp_path``); the live ``state.db`` is never read
or written. The ``compression_summary_count`` read the reconstruction uses is the same one the
persistence-layer test exercises, and the guard-path test drives the real ``session.stats`` verb.
"""
from types import SimpleNamespace

import pytest

from tests.fixtures.storage_seed import seed_messages, seed_session


async def _authority(tmp_path, monkeypatch):
    """A served authority over a throwaway store, exactly as the gateway tests build one."""
    from gateway.config import GatewayConfig
    from gateway.session import SessionStore
    from gateway.session_authority import initialize_session_authority

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    store = SessionStore(tmp_path / 'sessions', GatewayConfig())
    runner = SimpleNamespace(_session_db=store.persistence, session_store=store, _draining=False,
                             _handle_message=None, _adapter_for_source=lambda source: None,
                             _cached_agent_for=lambda key: None)
    return await initialize_session_authority(runner, profile_id='p', instance_id='owner')


def _seed_compactions(store, session_id, n):
    """``n`` committed compactions, each the durable handoff-marker row a committed compaction leaves
    (``_compressed_summary = 1``). This is the transcript the reconstruction counts -- the source that
    does not rotate, unlike ``agent.log``."""
    for i in range(n):
        seed_messages(store, session_id,
                      {"role": "user", "content": f"[CONTEXT COMPACTION] marker {i}",
                       "_compressed_summary": True})


def _live(authority, session_id, chat_id='c'):
    from gateway.config import Platform
    from gateway.session import SessionSource
    from gateway.session_authority import LiveSession
    live = LiveSession(SessionSource(platform=Platform.TELEGRAM, chat_id=chat_id), session_id)
    authority.sessions[session_id] = live
    return live


@pytest.fixture(autouse=True)
def _isolate_carry_module_state():
    """The carry module's per-session floor cache and once-per-session warn set are process-global;
    these tests share session ids, so isolate them per test (stale cache entries would leak floors
    and a leaked warn would suppress the WARNING this suite asserts on)."""
    from gateway import session_compression_carry as carry
    carry._FLOOR_CACHE.clear()
    carry._WARNED_SESSIONS.clear()
    yield
    carry._FLOOR_CACHE.clear()
    carry._WARNED_SESSIONS.clear()


class _BrokenStore:
    """A store whose every carry surface raises: the hooks must degrade to "no carry" and make the
    failure visible at WARNING -- the field-inert diagnostic the owner asked for (2026-12-23)."""

    class state_meta:
        @staticmethod
        def get(key):
            raise RuntimeError('state_meta read failed')

        @staticmethod
        def set(key, value):
            raise RuntimeError('state_meta write failed')

    class messages:
        @staticmethod
        def compression_summary_count(session_id):
            raise RuntimeError('messages read failed')


@pytest.mark.asyncio
async def test_a_pre_fix_session_reconstructs_its_lifetime_count(tmp_path, monkeypatch):
    """The Reconstruction mandate: N past compactions in history, NO persisted value -> the resume
    floor is N, not 0. This is the session the owner will manually transition after the build."""
    from gateway.session_compression_carry import (compression_carry_floor,
                                                   load_persisted_compression_count,
                                                   reconstruct_compression_count)
    authority = await _authority(tmp_path, monkeypatch)
    store = authority.persistence
    seed_session(store, 's', 'telegram')
    _seed_compactions(store, 's', 4)
    assert load_persisted_compression_count(store, 's') == 0, 'no persisted value before the fix lands'
    assert reconstruct_compression_count(store, 's') == 4
    assert compression_carry_floor(store, 's') == 4


@pytest.mark.asyncio
async def test_restart_simulation_restores_the_lifetime_count(tmp_path, monkeypatch):
    """THE required carry simulation: increment -> persist -> rebuild live/agent (a gateway restart)
    -> ``carried_compression_count`` is the lifetime value, not the 0 a rebuilt live starts at."""
    from gateway.session_compression_carry import seed_live_compression_carry
    from gateway.session_contract import SessionRef
    from gateway.session_usage import carried_compression_count, note_compression

    authority = await _authority(tmp_path, monkeypatch)
    store = authority.persistence
    seed_session(store, 's', 'telegram')
    live = _live(authority, 's')
    ref = SessionRef(authority.profile_id, 's')

    for _ in range(3):  # three committed compactions, each persisted by the write hook
        note_compression(authority, ref, live, agent=None)
    assert live.compression_count == 3

    # A gateway restart: the live entry is gone and a freshly rebuilt one starts its count at 0.
    del authority.sessions['s']
    rebuilt = _live(authority, 's')
    assert getattr(rebuilt, 'compression_count', 0) == 0

    # The restore hook (what SessionAuthority.authorize's cold branch calls) rebuilds the lifetime count.
    seed_live_compression_carry(authority, 's')
    assert carried_compression_count(rebuilt, agent=None) == 3


@pytest.mark.asyncio
async def test_a_new_session_starts_at_zero(tmp_path, monkeypatch):
    """Per-session-id keying makes "reset only on a genuinely new session" automatic: no row, no
    markers, count 0 -- no explicit reset."""
    from gateway.session_compression_carry import compression_carry_floor, seed_live_compression_carry
    from gateway.session_usage import carried_compression_count

    authority = await _authority(tmp_path, monkeypatch)
    store = authority.persistence
    seed_session(store, 'brand-new', 'telegram')
    live = _live(authority, 'brand-new', chat_id='c2')
    seed_live_compression_carry(authority, 'brand-new')
    assert compression_carry_floor(store, 'brand-new') == 0
    assert carried_compression_count(live, agent=None) == 0


@pytest.mark.asyncio
async def test_the_carry_still_survives_agent_eviction(tmp_path, monkeypatch):
    """The pre-existing carry-across-eviction logic (live/seed) must keep working: a committed
    compaction rides the live session and seeds a successor agent built after the eviction."""
    from gateway.session_contract import SessionRef
    from gateway.session_usage import carried_compression_count, note_compression, seed_compression_count

    authority = await _authority(tmp_path, monkeypatch)
    store = authority.persistence
    seed_session(store, 's', 'telegram')
    live = _live(authority, 's')
    ref = SessionRef(authority.profile_id, 's')
    note_compression(authority, ref, live, agent=None)
    note_compression(authority, ref, live, agent=None)
    successor = SimpleNamespace(context_compressor=SimpleNamespace(compression_count=0))
    seed_compression_count(live, successor)
    assert successor.context_compressor.compression_count == 2
    assert carried_compression_count(live, successor) == 2


@pytest.mark.asyncio
async def test_the_guard_session_stats_read_returns_the_restored_lifetime_count(tmp_path, monkeypatch):
    """The transition guard reads ``compression_count`` off the ``session.stats`` verb. After a restart
    the live entry is gone; the read must rebuild it and answer the LIFETIME count. Driven through the
    real verb (``resolve`` -> ``authorize`` cold branch -> seed), the same path the guard's RPC takes."""
    from gateway.session_controls import AuthorityConnection
    from gateway.session_contract import SessionRef
    from gateway.session_usage import note_compression, stats

    authority = await _authority(tmp_path, monkeypatch)
    store = authority.persistence
    seed_session(store, 's', 'telegram')
    live = _live(authority, 's')
    ref = SessionRef(authority.profile_id, 's')
    for _ in range(3):
        note_compression(authority, ref, live, agent=None)
    assert live.compression_count == 3

    # A gateway restart: the live entry is gone, nothing in memory carries the count. The read
    # rebuilds it through the authorize cold branch; an operator grant lets that branch mount the
    # stored row read-only (mount_history) when no route, receipt or binding restores it.
    del authority.sessions['s']
    connection = AuthorityConnection(authority, object(), {'user_id': 'owner'}, operator=True)
    result = await stats(connection, SessionRef(authority.profile_id, 's'), {'session_id': 's'})
    assert result['compression_count'] == 3, result


@pytest.mark.asyncio
async def test_the_guard_session_stats_read_reconstructs_a_pre_fix_session(tmp_path, monkeypatch):
    """The mandate end-to-end through the guard's read: a session compacted before the fix landed (no
    persisted value, N markers in the durable transcript) resumes -- and answers ``session.stats`` --
    at N, after a simulated restart."""
    from gateway.session_controls import AuthorityConnection
    from gateway.session_contract import SessionRef
    from gateway.session_usage import stats

    authority = await _authority(tmp_path, monkeypatch)
    store = authority.persistence
    seed_session(store, 's', 'telegram')
    _seed_compactions(store, 's', 4)  # compacted before the fix: no persisted value

    # No live entry at all: the read must rebuild it (an operator grant lets the cold branch's
    # mount_history mount the stored row) and reconstruct the count from the transcript.
    connection = AuthorityConnection(authority, object(), {'user_id': 'owner'}, operator=True)
    result = await stats(connection, SessionRef(authority.profile_id, 's'), {'session_id': 's'})
    assert result['compression_count'] == 4, result


# ── compaction-carry-fix (2026-12-23): the hooks were inert in the LIVE gateway ──────────────


@pytest.mark.asyncio
async def test_turn_end_sync_persists_an_in_turn_compaction(tmp_path, monkeypatch):
    """(d)(i) THE field failure at the function level: an in-turn agent-side compaction
    (``trigger_source: post_tool``) moved only the agent's compressor count -- ``note_compression``'s
    call sites never see it, so the persist hook wrote zero rows across two real compactions. The
    turn-end sync folds the count into the live entry and writes the ``state_meta`` row."""
    from gateway.session_compression_carry import compression_carry_key, sync_compression_carry
    authority = await _authority(tmp_path, monkeypatch)
    store = authority.persistence
    seed_session(store, 's', 'telegram')
    live = _live(authority, 's')
    agent = SimpleNamespace(context_compressor=SimpleNamespace(compression_count=2))
    assert store.state_meta.get(compression_carry_key('s')) is None  # the field state: no row

    count = sync_compression_carry(authority, 's', agent)
    assert count == 2
    assert live.compression_count == 2
    assert store.state_meta.get(compression_carry_key('s')) == '2'


@pytest.mark.asyncio
async def test_turn_end_sync_quiet_turn_never_touches_the_store(tmp_path, monkeypatch):
    """The spec's guard: nothing to fold (agent and live both at 0, no floor cached) -> the sync does
    not write a row for a session that has never compacted."""
    from gateway.session_compression_carry import compression_carry_key, sync_compression_carry
    authority = await _authority(tmp_path, monkeypatch)
    store = authority.persistence
    seed_session(store, 'quiet', 'telegram')
    live = _live(authority, 'quiet')
    agent = SimpleNamespace(context_compressor=SimpleNamespace(compression_count=0))
    assert sync_compression_carry(authority, 'quiet', agent) == 0
    assert store.state_meta.get(compression_carry_key('quiet')) is None


@pytest.mark.asyncio
async def test_turn_end_sync_repairs_a_missing_row(tmp_path, monkeypatch):
    """A persist that failed once (WARNING logged) left ``live`` correct but the row missing; the next
    turn's sync re-writes it -- the write decision is ``count > persisted``, not ``count > live``."""
    from gateway.session_compression_carry import compression_carry_key, sync_compression_carry
    authority = await _authority(tmp_path, monkeypatch)
    store = authority.persistence
    seed_session(store, 's', 'telegram')
    live = _live(authority, 's')
    live.compression_count = 3  # live correct; the row went missing after a failed persist
    agent = SimpleNamespace(context_compressor=SimpleNamespace(compression_count=3))
    sync_compression_carry(authority, 's', agent)
    assert store.state_meta.get(compression_carry_key('s')) == '3'


@pytest.mark.asyncio
async def test_boot_recovery_warm_path_self_heals_without_the_cold_branch(tmp_path, monkeypatch):
    """(d)(ii)+(iii) THE restore-side field failure: boot recovery pre-populates ``authority.sessions``
    (the WARM path), so ``authorize()``'s cold-branch restore hook never runs. The ``session.stats``
    read must still answer the lifetime count from the durable floor -- and raise ``live`` to it --
    without another restart."""
    from gateway.session_compression_carry import compression_carry_key
    from gateway.session_controls import AuthorityConnection
    from gateway.session_contract import SessionRef
    from gateway.session_usage import stats

    authority = await _authority(tmp_path, monkeypatch)
    store = authority.persistence
    seed_session(store, 's', 'telegram')
    _seed_compactions(store, 's', 3)  # compacted before the fix: markers, no persisted value
    # Boot-recovery shape: the live entry EXISTS (warm path), freshly rebuilt, count at 0.
    live = _live(authority, 's')
    assert getattr(live, 'compression_count', 0) == 0
    assert store.state_meta.get(compression_carry_key('s')) is None

    connection = AuthorityConnection(authority, object(), {'user_id': 'owner'}, operator=True)
    result = await stats(connection, SessionRef(authority.profile_id, 's'), {'session_id': 's'})
    assert result['compression_count'] == 3, result
    assert live.compression_count == 3  # the read healed the live entry (monotonic raise)


@pytest.mark.asyncio
async def test_read_time_heal_raises_live_to_the_floor_and_never_lowers(tmp_path, monkeypatch):
    """(d)(iii) The heal's monotonicity: a one-shot miss (live at 0, floor 2) answers 2 and raises
    ``live``; a higher in-memory carry survives a lower floor; a persist moves the floor and the next
    read must not answer from the stale cache."""
    from gateway.session_compression_carry import (healed_compression_count,
                                                    persist_compression_carry)
    authority = await _authority(tmp_path, monkeypatch)
    store = authority.persistence
    seed_session(store, 's', 'telegram')
    _seed_compactions(store, 's', 2)
    live = _live(authority, 's')

    assert healed_compression_count(authority, 's', live, agent=None) == 2
    assert live.compression_count == 2

    live.compression_count = 5  # a higher carry survives a lower floor: never lowers
    assert healed_compression_count(authority, 's', live, agent=None) == 5
    live.compression_count = 2

    persist_compression_carry(authority, 's', 4)  # invalidates the cached floor
    assert healed_compression_count(authority, 's', live, agent=None) == 4
    assert live.compression_count == 4


@pytest.mark.asyncio
async def test_heal_caches_the_floor_per_session(tmp_path, monkeypatch):
    """(d)(iii) Per-session caching so polling readers (the footer, the guard) do not hit the store
    on every call: repeat reads within the TTL answer from the cache."""
    from gateway import session_compression_carry as carry
    authority = await _authority(tmp_path, monkeypatch)
    store = authority.persistence
    seed_session(store, 'cached', 'telegram')
    _seed_compactions(store, 'cached', 2)
    live = _live(authority, 'cached')

    calls = []
    real_floor = carry.compression_carry_floor

    def counting_floor(st, sid):
        calls.append(sid)
        return real_floor(st, sid)

    monkeypatch.setattr(carry, 'compression_carry_floor', counting_floor)
    for _ in range(3):
        assert carry.healed_compression_count(authority, 'cached', live, agent=None) == 2
    assert calls == ['cached'], 'repeat reads within the TTL must answer from the cache'


@pytest.mark.asyncio
async def test_hook_failures_log_once_per_session_at_warning(tmp_path, monkeypatch, caplog):
    """(d)(c) An inert hook must be VISIBLE: a store-None failure logs once per session at WARNING
    (``gateway.log`` runs at INFO), never at DEBUG and never per call."""
    import logging
    from gateway.session_compression_carry import (healed_compression_count, persist_compression_carry,
                                                    sync_compression_carry)
    authority = await _authority(tmp_path, monkeypatch)
    live = _live(authority, 'warned')
    authority.persistence = None  # the store handle went missing -- the field's silent failure

    caplog.set_level(logging.WARNING, logger='gateway.session_compression_carry')
    healed_compression_count(authority, 'warned', live, agent=None)
    first = [r for r in caplog.records if r.name == 'gateway.session_compression_carry']
    assert len(first) == 1 and first[0].levelno == logging.WARNING, first

    caplog.clear()  # later failures, SAME session: silent (once per session, not per call)
    persist_compression_carry(authority, 'warned', 3)
    sync_compression_carry(authority, 'warned',
                           SimpleNamespace(context_compressor=SimpleNamespace(compression_count=2)))
    assert not [r for r in caplog.records if r.name == 'gateway.session_compression_carry']

    caplog.clear()  # a DIFFERENT session still warns: the once-key is the session id
    other = _live(authority, 'other')
    healed_compression_count(authority, 'other', other, agent=None)
    second = [r for r in caplog.records if r.name == 'gateway.session_compression_carry']
    assert len(second) == 1 and second[0].levelno == logging.WARNING, second


@pytest.mark.asyncio
async def test_broken_store_degrades_to_no_carry_and_warns(tmp_path, monkeypatch, caplog):
    """(d)(c)+(d)(v) A store whose surfaces raise: the floor reads degrade to 0 and the write is
    skipped -- never raising into the turn -- and the failure is visible at WARNING."""
    import logging
    from gateway.session_compression_carry import (compression_carry_floor, healed_compression_count,
                                                    persist_compression_carry, sync_compression_carry)
    authority = await _authority(tmp_path, monkeypatch)
    live = _live(authority, 'broken')
    authority.persistence = _BrokenStore()

    caplog.set_level(logging.WARNING, logger='gateway.session_compression_carry')
    assert compression_carry_floor(authority.persistence, 'broken') == 0  # never raises
    assert healed_compression_count(authority, 'broken', live, agent=None) == 0
    assert getattr(live, 'compression_count', 0) == 0  # the heal never touched the carry
    persist_compression_carry(authority, 'broken', 3)  # skipped, not fatal
    assert sync_compression_carry(
        authority, 'broken', SimpleNamespace(context_compressor=SimpleNamespace(compression_count=2))) == 2
    warns = [r for r in caplog.records if r.name == 'gateway.session_compression_carry'
             and r.levelno >= logging.WARNING]
    assert warns, 'a broken store must be visible at WARNING, not DEBUG'


@pytest.mark.asyncio
async def test_sync_is_monotonic_and_idempotent_on_exact_retry(tmp_path, monkeypatch):
    """(d)(v) The absolute-value write: an exact retry re-writes the same count (never +1); a fresh
    agent's 0 never clobbers a carried count; a higher ``live`` survives a lower agent count."""
    from gateway.session_compression_carry import compression_carry_key, sync_compression_carry
    authority = await _authority(tmp_path, monkeypatch)
    store = authority.persistence
    seed_session(store, 's', 'telegram')
    live = _live(authority, 's')
    agent = SimpleNamespace(context_compressor=SimpleNamespace(compression_count=2))

    sync_compression_carry(authority, 's', agent)  # exact retry: same inputs fold twice
    sync_compression_carry(authority, 's', agent)
    assert store.state_meta.get(compression_carry_key('s')) == '2'

    fresh = SimpleNamespace(context_compressor=SimpleNamespace(compression_count=0))
    assert sync_compression_carry(authority, 's', fresh) == 2  # a fresh agent's 0 never lowers
    assert live.compression_count == 2

    live.compression_count = 7  # carried from earlier canonical compresses
    assert sync_compression_carry(authority, 's', agent) == 7  # max(agent=2, live=7, floor=2)
    assert live.compression_count == 7
    assert store.state_meta.get(compression_carry_key('s')) == '7'


@pytest.mark.asyncio
async def test_note_compression_composes_with_the_healed_floor(tmp_path, monkeypatch):
    """(d)(v) After a heal raises ``live`` to the floor, the next canonical /compress lands ON TOP of
    the healed count: ``note_compression`` builds on ``carried_compression_count``, which now includes
    the floor, so the persisted value and the markers stay consistent."""
    from gateway.session_compression_carry import compression_carry_key, healed_compression_count
    from gateway.session_contract import SessionRef
    from gateway.session_usage import note_compression

    authority = await _authority(tmp_path, monkeypatch)
    store = authority.persistence
    seed_session(store, 's', 'telegram')
    _seed_compactions(store, 's', 3)  # pre-fix history: 3 markers, no persisted value
    live = _live(authority, 's')
    ref = SessionRef(authority.profile_id, 's')

    assert healed_compression_count(authority, 's', live, agent=None) == 3  # the read heals live
    note_compression(authority, ref, live, agent=None)  # the 4th compaction builds on the healed 3
    assert live.compression_count == 4
    assert store.state_meta.get(compression_carry_key('s')) == '4'