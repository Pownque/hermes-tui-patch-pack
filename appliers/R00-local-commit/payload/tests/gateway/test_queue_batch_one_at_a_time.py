"""The owner's model, re-confirmed live 2026-12-29: queued LOCAL viewer messages run ONE AT A TIME.

``ready_batch`` compiles the FIFO prefix at a turn boundary. It used to batch every consecutive
same-key row, so two viewer prompts from one principal/surface became ONE turn's joined text (live
evidence: PROOF-2 seq 4874 + PROOF-3 seq 4875 delivered as one user message, messages.id 126587).
The decision table now:

- LOCAL prompt as head -> runs ALONE (``[]`` batch), whatever waits behind.
- LOCAL prompt as candidate follower -> break; it never joins.
- result-note head + result-note follower (same key) -> still batches (unchanged).
- result head + LOCAL prompt follower -> break; the prompt never joins a result batch.
- Consequence: result notes no longer RIDE a LOCAL viewer-prompt turn (strict one-at-a-time).

Unchanged around it: native platforms keep ``_native_key`` grouping byte-identically, API_SERVER
keeps its early ``[]``, redirect heads keep running alone, held rows keep breaking the batch, and
a single queued message keeps running alone via the ``len < 2`` guard.
"""
import asyncio
import json
from types import SimpleNamespace

import pytest

# Collection-time cache warm: the drain lazily imports its worker chain at runtime
# (session_managed_worker -> agent.managed_worker -> hermes_bootstrap), and bootstrap's PM
# payload probe reads <checkout>/../manifest.json -- inside the REAL Hermes home when the repo
# sits at the default install location ($HERMES_HOME/hermes-agent, exempted for the checkout
# itself by tests/home_io_guard.py but not for the home-level manifest). Under the per-test
# home-I/O guard (tests/conftest.py::_forbid_real_hermes_home_io) that first in-test import is
# fatal; full-suite runs dodge it only because other collected modules import the chain first.
# Pre-importing here -- unguarded, at collection -- makes rig-based tests standalone-runnable.
import gateway.run
import gateway.session_managed_worker

import gateway.session_queue_batch as batch_module
from gateway.config import Platform
from gateway.session_queue_batch import ready_batch


@pytest.fixture
def validate_ok(monkeypatch):
    """Isolate the grouping decision from follower preflight: validation has its own suites
    (``check_local_input``/``check_local_automation`` are unchanged by this contract)."""
    async def _ok(authority, ref, live, row):
        return None
    monkeypatch.setattr(batch_module, '_validate', _ok)


# Only _validate (stubbed above) and _closed_by_user (never reached: every fake live below has a
# subscriber, so the name-change branch short-circuits) could touch these; the grouping decision
# reads only ``live`` and the rows.
AUTHORITY = None
REF = SimpleNamespace(session_id='s')


def _live(platform=Platform.LOCAL):
    return SimpleNamespace(source=SimpleNamespace(platform=platform),
                           subscribers={'viewer': object()}, held_requests=set())


def _prompt(seq, request_id=None, principal='owned', intent='queue'):
    request_id = request_id or f'm{seq}'
    return {'status': 'queued', 'intent': intent, 'seq': seq, 'admission_id': f'adm{seq}',
            'request_id': request_id, 'principal_id': principal, 'payload': {'text': request_id}}


def _note(seq, request_id=None, principal='automation:owned', identity='completion'):
    request_id = request_id or f'n{seq}'
    return {'status': 'queued', 'intent': 'queue', 'seq': seq, 'admission_id': f'adm{seq}',
            'request_id': request_id, 'principal_id': principal,
            'payload': {'text': request_id,
                        'local_automation_v1': {'identity': json.dumps([identity, request_id])}}}


def _native(seq, request_id=None, principal='member', message_id=11):
    request_id = request_id or f'x{seq}'
    return {'status': 'queued', 'intent': 'queue', 'seq': seq, 'admission_id': f'adm{seq}',
            'request_id': request_id, 'principal_id': principal,
            'payload': {'text': request_id, 'native_text_v1': {'event': {'message_id': message_id}}}}


@pytest.mark.asyncio
async def test_two_queued_local_viewer_prompts_never_share_a_batch(validate_ok):
    """Criterion 1: same-key LOCAL prompts behind each other are two turns, never one joined batch."""
    live = _live()
    rows = [_prompt(1, 'm1'), _prompt(2, 'm2')]
    assert await ready_batch(AUTHORITY, REF, live, rows) == [], \
        'the two queued LOCAL prompts were compiled into one batch — they share an execution'


@pytest.mark.asyncio
async def test_local_prompt_head_runs_alone_even_behind_a_result_note(validate_ok):
    """Strict one-at-a-time (owner-confirmed 2026-12-29): a result note does not RIDE the
    viewer prompt's turn; it waits for its own."""
    live = _live()
    rows = [_prompt(1, 'm1'), _note(2, 'n1')]
    assert await ready_batch(AUTHORITY, REF, live, rows) == [], \
        'the result note rode the LOCAL viewer prompt turn'


@pytest.mark.asyncio
async def test_local_prompt_never_joins_a_result_batch(validate_ok):
    """A prompt follower breaks a result batch: the prompt never joins, the note runs alone."""
    live = _live()
    rows = [_note(1, 'n1'), _prompt(2, 'm2')]
    assert await ready_batch(AUTHORITY, REF, live, rows) == [], \
        'the LOCAL prompt joined the result-note batch'


@pytest.mark.asyncio
async def test_result_notes_still_batch_together_on_local(validate_ok):
    """Unchanged: same-key result notes still compile into one batch."""
    live = _live()
    rows = [_note(1, 'n1'), _note(2, 'n2')]
    batch = await ready_batch(AUTHORITY, REF, live, rows)
    assert [r['request_id'] for r in batch] == ['n1', 'n2']


@pytest.mark.asyncio
async def test_local_redirect_head_still_runs_alone(validate_ok):
    """Unchanged: the priority head may be anywhere in sequence order; it runs alone."""
    live = _live()
    rows = [_prompt(1, 'fix', intent='redirect'), _prompt(2, 'm2'), _note(3, 'n1')]
    assert await ready_batch(AUTHORITY, REF, live, rows) == []


@pytest.mark.asyncio
async def test_api_server_fifo_unchanged(validate_ok):
    """Unchanged: API_SERVER input never batches (early ``[]``)."""
    live = _live(platform=Platform.API_SERVER)
    rows = [_prompt(1, 'm1'), _prompt(2, 'm2')]
    assert await ready_batch(AUTHORITY, REF, live, rows) == []


@pytest.mark.asyncio
async def test_single_queued_message_unchanged(validate_ok):
    """Unchanged: one queued message runs alone via the ``len < 2`` guard."""
    live = _live()
    assert await ready_batch(AUTHORITY, REF, live, [_prompt(1, 'm1')]) == []


@pytest.mark.asyncio
async def test_held_local_prompt_still_breaks_a_batch(validate_ok):
    """Unchanged: a Stop-held row keeps its place — held semantics are the person's, not the row
    class's. The note runs alone; the held prompt stays queued for its own turn."""
    live = _live()
    live.held_requests.add('m2')
    rows = [_note(1, 'n1'), _prompt(2, 'm2')]
    assert await ready_batch(AUTHORITY, REF, live, rows) == []


@pytest.mark.asyncio
async def test_native_platform_grouping_unchanged(validate_ok):
    """Criterion 2: messaging platforms keep ``_native_key`` grouping byte-identically — two
    native rows sharing the actual destination (here: anchored on the same trigger message)
    still batch."""
    live = _live(platform=Platform.TELEGRAM)
    rows = [_native(1, 'x1'), _native(2, 'x2')]
    batch = await ready_batch(AUTHORITY, REF, live, rows)
    assert [r['request_id'] for r in batch] == ['x1', 'x2']


@pytest.mark.asyncio
async def test_two_queued_local_prompts_walk_as_two_separate_turns(tmp_path, monkeypatch):
    """Criterion 1, end to end through the pump — the durable path PROOF-2/PROOF-3 ran
    (``session_queue_batch``, not the TUI drain): a running turn, two same-key viewer prompts
    queued behind it, then the walk.

    RED before the fix: the two prompts shared ONE execution — ``['running', 'a\\n\\nb']``,
    the second row claimed as a batch sibling. GREEN: three executions, distinct generations,
    each its own unjoined text (what becomes its own user message row), walked sequentially.
    """
    from gateway import session_finite
    from persistence_assembly import close_stores_under
    from tests.gateway.test_session_end_delegations import _open, _owner

    db, authority = await _owner(tmp_path, monkeypatch)
    executed = []
    claimed, release = asyncio.Event(), asyncio.Event()

    async def execute(auth, ref, row):
        executed.append((row['payload']['text'], row['generation'], tuple(row.get('batch_ids', ()))))
        if row['payload']['text'] == 'running':
            claimed.set()
            await release.wait()
        return f"reply:{row['payload']['text']}"

    monkeypatch.setattr(session_finite, 'execute_finite_admission', execute)
    try:
        conn, _sub = await _open(db, authority, tmp_path, 'chat')
        assert authority.sessions['chat'].source.platform == Platform.LOCAL

        async def submit(submission_id, text):
            reply = await conn.dispatch({'id': 1, 'method': 'prompt.submit',
                                         'params': {'session_id': 'chat', 'submission_id': submission_id,
                                                    'text': text}})
            assert 'error' not in reply, reply

        await submit('running', 'running')
        await asyncio.wait_for(claimed.wait(), 30)
        await submit('a', 'a')
        await submit('b', 'b')
        release.set()
        await asyncio.wait_for(authority.sessions['chat'].task, 30)

        texts = [text for text, _gen, _batch in executed]
        generations = [gen for _text, gen, _batch in executed]
        assert texts == ['running', 'a', 'b'], \
            f'the queued prompts shared an execution or joined text: {texts}'
        assert len(set(generations)) == len(executed), f'executions did not each get a generation: {generations}'
        assert generations == sorted(generations), f'the queue did not walk in order: {generations}'
        assert not any(batch for _text, _gen, batch in executed), 'a prompt was claimed as a batch sibling'
    finally:
        close_stores_under(tmp_path)


@pytest.mark.asyncio
async def test_next_queued_mirrors_claim_side_head_selection(tmp_path, monkeypatch):
    """Addendum A test (f), extended by Addendum B (Option A): ``next_queued`` (hold module)
    and the transactional claim are two halves of one decision -- the head ``next_queued``
    names must be exactly the row the store stamps as started, in every queue configuration.

    Pins the mirror on the TIERED ordering both halves now share: queued redirects first
    regardless of seq, then automation completions (``noted_completion`` in ``queue_order``;
    ``_NOTED_TIER_SQL`` in the store's head SQL), then strict FIFO -- seq within each tier.
    It fails BY DESIGN if either half drifts from the other: the claim re-derives the head and
    refuses the mismatch (``False``), and ``_drain``'s ``if row is False: continue`` re-claims
    the same unclaimed head forever -- a hot livelock (demonstrated in the build report: a
    note-priority tier the store could not see). A priority tier therefore requires both
    halves to move together; Addendum B lifted the ``persistence/`` boundary for exactly that
    claim ordering.
    """
    from gateway.session_authority import admission_row
    from gateway.session_queue_hold import next_queued
    from tests.gateway.test_session_authority_cancel_settlement import _authority

    db, authority = _authority(tmp_path, monkeypatch)
    admitted = (
        ('p1', 'queue', {'text': 'p1'}),
        ('n1', 'queue', {'text': 'n1',
                         'local_automation_v1': {'identity': json.dumps(['completion', 'n1'])}}),
        ('p2', 'queue', {'text': 'p2'}),
        ('r1', 'redirect', {'text': 'fix now'}),
    )
    for request_id, intent, payload in admitted:
        db.admissions.admit(epoch=authority.epoch, principal_id='human', session_id='s',
                            request_id=request_id, payload=payload, intent=intent)

    # The tiered contract (Addendum B): the redirect tops the queue wherever its seq sits, then
    # the automation note ahead of the prompts (seq within tier), then FIFO.
    for expected in ('r1', 'n1', 'p1', 'p2'):
        pending = [admission_row(record) for record in db.admissions.list(session_id='s')]
        sel = next_queued(pending)
        assert sel is not None and sel['request_id'] == expected, (sel, expected)
        claimed = db.admissions.claim(epoch=authority.epoch, session_id='s', head=sel['admission_id'])
        assert claimed is not False and claimed is not None, f'{expected}: claim refused: {claimed!r}'
        assert admission_row(claimed)['request_id'] == expected
        db.admissions.settle(epoch=authority.epoch, admission_id=claimed.admission_id,
                             generation=claimed.generation, outcome='completed')
    assert db.admissions.list(session_id='s') == []
