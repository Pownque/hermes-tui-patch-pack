"""Cycle 2 (Option A): the completion-note priority tier — RED before the store/hold change.

Addendum B contract: a completion-note row (child return / automation result — membership =
exactly what ``session_completion_notes._noted_descriptor`` recognizes, both payload paths)
claims AHEAD of the owner's queued viewer prompts; redirects stay the top tier; seq within
each tier; a held note still holds whatever head it is. The queue-side mirror
(``session_queue_hold.queue_order``) and the store-side claim ordering (``claim_session_input``)
move in lockstep: test (f) in test_queue_batch_one_at_a_time.py pins the mirror, and test (g)
below pins the SQL-vs-Python classification drift.

Note rows carry the full production shape the claim path validates (check_local_automation,
session_authority.py:1564): principal ``automation:<route>``, descriptor owner/route/target,
and ``identity == request_id`` (the route_wake_identity construction).
"""
import asyncio
import json

# Collection-time cache warm (same reason as tests/gateway/test_queue_batch_one_at_a_time.py):
# the drain's lazy worker chain and the _owner rig's `from gateway import run` pull in
# hermes_bootstrap, whose PM payload probe reads <checkout>/../manifest.json -- inside the real
# Hermes home in a default install, fatal under the per-test home-I/O guard on first in-test
# import. Pre-importing at collection keeps these rig tests standalone-runnable.
import gateway.run
import gateway.session_managed_worker

import pytest


def _note_request_id(route, name, producer='completion'):
    """The admission identity of a wake/note row: a JSON array whose head is the producer."""
    return json.dumps([producer, route, name], separators=(',', ':'))


def _admit_note(db, authority, session_id, route, name, producer='completion'):
    """Admit a completion-note row in the shape the claim path's check_local_automation validates."""
    request_id = _note_request_id(route, name, producer)
    db.admissions.admit(epoch=authority.epoch, principal_id='automation:' + route,
                        session_id=session_id, request_id=request_id,
                        payload={'text': name, 'local_automation_v1': {
                            'identity': request_id, 'owner': session_id,
                            'route': route, 'target': session_id}})
    return request_id


class _Recorder:
    """Executor stub: records (text, batch_ids, generation); optionally blocks the row named by
    ``block_on`` on a gate so later admissions queue behind a running turn."""

    def __init__(self, block_on=None):
        self.ran = []
        self.block_on = block_on
        self.started = asyncio.Event()
        self.release = asyncio.Event()

    async def __call__(self, auth, ref, row):
        text = row['payload']['text']
        self.ran.append((text, tuple(row.get('batch_ids') or ()), row['generation']))
        if text == self.block_on:
            self.started.set()
            await self.release.wait()
        return f'reply:{text}'


@pytest.mark.asyncio
async def test_completion_note_claims_ahead_of_queued_prompts_and_runs_alone(tmp_path, monkeypatch):
    """Addendum B (a)+(b): a note queued behind the owner's prompts claims first, alone, and the
    prompts keep FIFO among themselves after it."""
    from gateway import session_finite
    from persistence_assembly import close_stores_under
    from tests.gateway.test_session_end_delegations import _open, _owner

    db, authority = await _owner(tmp_path, monkeypatch)
    rec = _Recorder(block_on='p1')
    monkeypatch.setattr(session_finite, 'execute_finite_admission', rec)
    try:
        conn, _sub = await _open(db, authority, tmp_path, 'chat')
        live = authority.sessions['chat']
        reply = await conn.dispatch({'id': 1, 'method': 'prompt.submit',
                                     'params': {'session_id': 'chat', 'submission_id': 'p1', 'text': 'p1'}})
        assert 'error' not in reply, reply
        await asyncio.wait_for(rec.started.wait(), 10)  # p1 claimed; its turn blocks the drain
        for ident, name in ((2, 'p2'), (3, 'p3')):
            reply = await conn.dispatch({'id': ident, 'method': 'prompt.submit',
                                         'params': {'session_id': 'chat', 'submission_id': name, 'text': name}})
            assert 'error' not in reply, reply
        _admit_note(db, authority, 'chat', live.route, 'n1')  # behind p2 and p3 in the queue
        rec.release.set()
        await asyncio.wait_for(authority.sessions['chat'].task, 30)
        texts = [t for t, _batch, _gen in rec.ran]
        assert texts == ['p1', 'n1', 'p2', 'p3'], (
            f'the completion note did not claim ahead of the queued prompts, or the prompts lost '
            f'their FIFO order: {texts}')
        note = next(entry for entry in rec.ran if entry[0] == 'n1')
        assert note[1] == (), f'the note ran batched with another row -- it must run alone: {note!r}'
        generations = [g for _t, _batch, g in rec.ran]
        assert generations == sorted(generations) and len(set(generations)) == len(generations), generations
    finally:
        close_stores_under(tmp_path)


@pytest.mark.asyncio
async def test_notes_keep_seq_within_their_tier_ahead_of_interleaved_prompts(tmp_path, monkeypatch):
    """Addendum B (c): two notes keep seq order within the tier, ahead of an interleaved prompt."""
    from gateway import session_finite
    from persistence_assembly import close_stores_under
    from tests.gateway.test_session_end_delegations import _open, _owner

    db, authority = await _owner(tmp_path, monkeypatch)
    rec = _Recorder(block_on='p1')
    monkeypatch.setattr(session_finite, 'execute_finite_admission', rec)
    try:
        conn, _sub = await _open(db, authority, tmp_path, 'chat')
        live = authority.sessions['chat']
        reply = await conn.dispatch({'id': 1, 'method': 'prompt.submit',
                                     'params': {'session_id': 'chat', 'submission_id': 'p1', 'text': 'p1'}})
        assert 'error' not in reply, reply
        await asyncio.wait_for(rec.started.wait(), 10)
        _admit_note(db, authority, 'chat', live.route, 'n1')
        reply = await conn.dispatch({'id': 2, 'method': 'prompt.submit',
                                     'params': {'session_id': 'chat', 'submission_id': 'p2', 'text': 'p2'}})
        assert 'error' not in reply, reply
        _admit_note(db, authority, 'chat', live.route, 'n2')
        rec.release.set()
        await asyncio.wait_for(authority.sessions['chat'].task, 30)
        texts = [t for t, _batch, _gen in rec.ran]
        assert texts == ['p1', 'n1', 'n2', 'p2'], (
            f'notes lost seq order within their tier, or the tier fell behind the interleaved '
            f'prompt: {texts}')
    finally:
        close_stores_under(tmp_path)


@pytest.mark.asyncio
async def test_redirect_still_tops_the_tier(tmp_path, monkeypatch):
    """Addendum B (d): a redirect claims ahead of notes and prompts; the note follows, alone."""
    from gateway import session_finite
    from persistence_assembly import close_stores_under
    from tests.gateway.test_session_end_delegations import _open, _owner

    db, authority = await _owner(tmp_path, monkeypatch)
    rec = _Recorder(block_on='p1')
    monkeypatch.setattr(session_finite, 'execute_finite_admission', rec)
    try:
        conn, _sub = await _open(db, authority, tmp_path, 'chat')
        live = authority.sessions['chat']
        reply = await conn.dispatch({'id': 1, 'method': 'prompt.submit',
                                     'params': {'session_id': 'chat', 'submission_id': 'p1', 'text': 'p1'}})
        assert 'error' not in reply, reply
        await asyncio.wait_for(rec.started.wait(), 10)
        _admit_note(db, authority, 'chat', live.route, 'n1')
        db.admissions.admit(epoch=authority.epoch, principal_id=conn.actor.subject,
                            session_id='chat', request_id='r1', payload={'text': 'r1'},
                            intent='redirect')
        rec.release.set()
        await asyncio.wait_for(authority.sessions['chat'].task, 30)
        texts = [t for t, _batch, _gen in rec.ran]
        assert texts == ['p1', 'r1', 'n1'], (
            f'the redirect did not top the tier, or the note did not follow it: {texts}')
        redirect = next(entry for entry in rec.ran if entry[0] == 'r1')
        assert redirect[1] == (), f'the redirect ran batched -- a priority head runs alone: {redirect!r}'
    finally:
        close_stores_under(tmp_path)


@pytest.mark.asyncio
async def test_held_note_still_holds_whatever_head_it_is(tmp_path, monkeypatch):
    """Addendum B (e): a held completion note is the tiered head -- the hold gates the whole
    queue behind it, exactly as a held head does today."""
    from gateway import session_finite
    from persistence_assembly import close_stores_under
    from tests.gateway.test_session_end_delegations import _open, _owner

    db, authority = await _owner(tmp_path, monkeypatch)
    rec = _Recorder()
    monkeypatch.setattr(session_finite, 'execute_finite_admission', rec)
    try:
        conn, _sub = await _open(db, authority, tmp_path, 'chat')
        live = authority.sessions['chat']
        db.admissions.admit(epoch=authority.epoch, principal_id=conn.actor.subject,
                            session_id='chat', request_id='p1', payload={'text': 'p1'})
        held_note = _admit_note(db, authority, 'chat', live.route, 'n1')
        live.held_requests.add(held_note)
        db.admissions.admit(epoch=authority.epoch, principal_id=conn.actor.subject,
                            session_id='chat', request_id='w1', payload={'text': 'w1'})
        # The wake must not be person input: a new commit lifts the hold by design
        # (``session_busy_controls.accept_person_input``), so schedule the drain directly --
        # the same wake ``session_queue_hold.release`` uses after Resume.
        from gateway.session_contract import SessionRef
        authority._schedule(SessionRef(authority.profile_id, 'chat'))
        task = authority.sessions['chat'].task
        assert task is not None, 'the queued rows did not wake the drain'
        await asyncio.wait_for(task, 10)  # the drain pauses on the held head
        assert [t for t, _batch, _gen in rec.ran] == [], (
            'a held completion note is the tiered head: it must hold the queue, nothing runs')
        assert len(db.admissions.list(session_id='chat')) == 3, 'the held rows stayed queued'
    finally:
        close_stores_under(tmp_path)


def test_sql_tier_classification_mirrors_the_python_classifier():
    """Addendum B (g): drift guard. The store's SQL tier expression and the gateway's Python
    classifier (``noted_completion``) must agree on every admissible row shape: membership is
    ``payload.local_automation_v1`` decided first (its producer alone), else
    ``payload.native_text_v1.automation`` (plugin-card only). persistence/ cannot import the
    gateway, so the producer sets are literals in ``_NOTED_TIER_SQL`` -- this test pins the
    literals AND the behavior, on the real construction shapes (a JSON-encoded array whose head
    is the producer) plus the edge shapes ``_producer``'s except clauses tolerate. Shapes where
    the Python classifier itself raises (an unhashable producer element) are unreachable at
    admission -- identity always equals a request_id built as a string array -- and are asserted
    to degrade gracefully in SQL (0, never an error)."""
    import re
    import sqlite3

    from gateway.session_completion_notes import (_ALWAYS_NOTED, _NATIVE_NOTED, _NOTED_PRODUCERS,
                                                  noted_completion)
    from persistence.sqlite.authority import _admission_store as store

    literals = set(re.findall(r"'([a-z_-]+)'", store._NOTED_TIER_SQL))
    assert literals == _NOTED_PRODUCERS | _ALWAYS_NOTED | _NATIVE_NOTED, (
        f'the SQL producer literals drifted from the Python sets: {literals}')

    def local(identity):
        return {'text': 'x', 'local_automation_v1': {'identity': identity}}

    def native(identity):
        return {'text': 'x', 'native_text_v1': {'automation': {'identity': identity}}}

    j = lambda *parts: json.dumps(list(parts), separators=(',', ':'))
    fixtures = [
        ({}, False),
        ({'text': 'hi'}, False),
        (local(j('completion', 'chat-key', 'req-1')), True),     # real wake/note shape
        (local(j('watch_match', 'chat-key', 'req-2')), True),
        (local(j('plugin-card', 'k', 'r')), True),
        (local(j('async_delegation', 'k', 'r')), True),
        (local(j('cron', 'k', 'r')), True),
        (local(j('watch_disabled', 'k', 'r')), True),
        (local('["completion","n1"]'), True),
        (local(j('heartbeat', 's1', 'ts', 3)), False),           # producer outside the sets
        (local('completion'), False),                            # invalid JSON text
        (local('[]'), False),                                    # empty array -> IndexError -> None
        (local('[123]'), False),                                 # int producer not in the str-set
        (local('{"a":1}'), False),                               # dict[0] -> KeyError -> None
        (local(5), False),                                       # json.loads(5) -> TypeError -> None
        (local(None), False),                                    # json.loads(None) -> TypeError
        (local('"completion"'), False),                          # str[0] == 'c'
        (local('[true]'), False),                                # True[0] -> TypeError
        (local('[null]'), False),                                # None in the set -> False
        (local('["Completion","x"]'), False),                    # case-sensitive
        (local(' ["completion","x"]'), True),                    # leading whitespace parses
        (local('["completion"]'), True),                         # single-element array
        (local('[["completion"]]'), False),                      # unhashable producer element:
                                                                 # the Python classifier itself
                                                                 # raises (TypeError outside
                                                                 # _producer's try); exercises
                                                                 # the graceful-SQL branch below
        (native(j('plugin-card', 'k', 'r')), True),
        (native('["plugin-card","x"]'), True),
        (native(j('completion', 'k', 'r')), False),              # native set is plugin-card only
        ({'text': 'x', 'native_text_v1': {}}, False),
        ({'text': 'x', 'native_text_v1': None}, False),
        ({'text': 'x', 'local_automation_v1': None,
          'native_text_v1': {'automation': {'identity': '["plugin-card","x"]'}}}, True),  # null local
        # local present wins outright: the native path is consulted only when local is missing/null
        ({'text': 'x', 'local_automation_v1': {'identity': j('completion', 'k')},
          'native_text_v1': {'automation': {'identity': '["plugin-card","y"]'}}}, True),
        ({'text': 'x', 'local_automation_v1': {'identity': j('heartbeat', 'k')},
          'native_text_v1': {'automation': {'identity': '["plugin-card","y"]'}}}, False),
    ]
    con = sqlite3.connect(':memory:')
    con.execute('CREATE TABLE session_admissions (payload_json TEXT NOT NULL)')
    for payload, expected in fixtures:
        con.execute('DELETE FROM session_admissions')
        con.execute('INSERT INTO session_admissions VALUES (?)', (json.dumps(payload),))
        sql = bool(con.execute(f'SELECT {store._NOTED_TIER_SQL} FROM session_admissions').fetchone()[0])
        try:
            py = noted_completion({'payload': payload, 'status': 'queued'})
        except TypeError:
            # Unhashable producer element (e.g. '[["completion"]]' -> a list reaches ``in
            # frozenset`` outside _producer's try): the Python classifier itself raises, so exact
            # mirroring is undefined there; SQL must answer gracefully (ordinary tier, 0 -- never
            # an error). The conservative answer keeps the row in FIFO order.
            con.execute('DELETE FROM session_admissions')
            con.execute('INSERT INTO session_admissions VALUES (?)',
                        (json.dumps({'text': 'x', 'local_automation_v1': {'identity': '[["completion"]]'}}),))
            assert not con.execute(f'SELECT {store._NOTED_TIER_SQL} FROM session_admissions').fetchone()[0]
            continue
        assert py == sql == expected, (payload, py, sql, expected)
