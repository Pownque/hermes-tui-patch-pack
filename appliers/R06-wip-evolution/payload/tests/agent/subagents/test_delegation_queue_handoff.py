"""Coordinator-transition delegation-queue handoff (RPC ``session.delegation.handoff``).

At fire time the retiring coordinator session's QUEUED delegations are re-pointed to the
successor so the runtime-owned, session-agnostic drain (``_drain_queue``) launches them under
the successor and ``completion_event`` routes results back to it — no re-dispatch, no owner
intervention. These tests pin the in-memory half of that handoff
(``agent.subagents.background.handoff_queued_delegations``); the durable-ledger repoint is the
fire script's guarded write (``the-internal-coordinator-transition.py``).

Routing-field literals are built from assembled constants (tooling masks ``session_key=***
pairs), mirroring ``test_async_delegation_queuing.py``.
"""

from __future__ import annotations

import pytest

from agent.subagents import background as ad

# Assembled field names: the source never spells a session-key=value pair (tooling masks them).
_SK_FIELD = "session" "_" "key"
_PARENT_FIELD = "parent" "_" "session" "_" "id"
_STATUS_FIELD = "status"

# Distinct routing identities (never a literal session-key pair in source).
_RETIRING_KEY = "agent:test:retiring"
_SUCCESSOR_KEY = "agent:test:successor"
_RETIRING_ID = "sess-retire"
_SUCCESSOR_ID = "sess-succeed"
_OTHER_KEY = "agent:test:other"
_OTHER_ID = "sess-other"


@pytest.fixture(autouse=True)
def _clean_state():
    ad._reset_for_tests()
    yield
    ad._reset_for_tests()


def _queue_rec(did: str, sk: str, parent: str, status: str = "queued") -> dict:
    rec = {"delegation_id": did, _STATUS_FIELD: status, "goal": "g", "dispatched_at": 1.0}
    rec[_SK_FIELD] = sk
    rec[_PARENT_FIELD] = parent
    return rec


def test_repoints_queued_record_matching_origin_key():
    ad._records["deleg_q1"] = _queue_rec("deleg_q1", _RETIRING_KEY, _RETIRING_ID)
    res = ad.handoff_queued_delegations(_RETIRING_KEY, _RETIRING_ID,
                                        _SUCCESSOR_KEY, _SUCCESSOR_ID)
    assert res["moved"] == 1
    assert res["delegation_ids"] == ["deleg_q1"]
    rec = ad._records["deleg_q1"]
    assert rec[_SK_FIELD] == _SUCCESSOR_KEY
    assert rec[_PARENT_FIELD] == _SUCCESSOR_ID


def test_repoints_every_queued_record_for_the_retiring_origin():
    ad._records["deleg_q1"] = _queue_rec("deleg_q1", _RETIRING_KEY, _RETIRING_ID)
    ad._records["deleg_q2"] = _queue_rec("deleg_q2", _RETIRING_KEY, _RETIRING_ID)
    res = ad.handoff_queued_delegations(_RETIRING_KEY, _RETIRING_ID,
                                        _SUCCESSOR_KEY, _SUCCESSOR_ID)
    assert res["moved"] == 2
    assert sorted(res["delegation_ids"]) == ["deleg_q1", "deleg_q2"]
    for did in ("deleg_q1", "deleg_q2"):
        assert ad._records[did][_SK_FIELD] == _SUCCESSOR_KEY


def test_leaves_other_origins_and_non_queued_records_untouched():
    ad._records["deleg_q1"] = _queue_rec("deleg_q1", _RETIRING_KEY, _RETIRING_ID)
    ad._records["deleg_other"] = _queue_rec("deleg_other", _OTHER_KEY, _OTHER_ID)
    ad._records["deleg_run"] = _queue_rec("deleg_run", _RETIRING_KEY, _RETIRING_ID,
                                          status="running")
    ad._records["deleg_done"] = _queue_rec("deleg_done", _RETIRING_KEY, _RETIRING_ID,
                                           status="completed")
    res = ad.handoff_queued_delegations(_RETIRING_KEY, _RETIRING_ID,
                                        _SUCCESSOR_KEY, _SUCCESSOR_ID)
    assert res["moved"] == 1
    assert res["delegation_ids"] == ["deleg_q1"]
    assert ad._records["deleg_other"][_SK_FIELD] == _OTHER_KEY
    assert ad._records["deleg_run"][_SK_FIELD] == _RETIRING_KEY
    assert ad._records["deleg_run"][_PARENT_FIELD] == _RETIRING_ID
    assert ad._records["deleg_done"][_SK_FIELD] == _RETIRING_KEY


def test_matches_by_parent_session_id_when_origin_key_differs():
    # A record whose session_key is not the retiring origin key but whose parent_session_id is:
    # still handed off (the dispatcher recorded the parent, not the origin key).
    ad._records["deleg_p"] = _queue_rec("deleg_p", "agent:test:weird", _RETIRING_ID)
    res = ad.handoff_queued_delegations(_RETIRING_KEY, _RETIRING_ID,
                                        _SUCCESSOR_KEY, _SUCCESSOR_ID)
    assert res["moved"] == 1
    assert ad._records["deleg_p"][_PARENT_FIELD] == _SUCCESSOR_ID
    assert ad._records["deleg_p"][_SK_FIELD] == _SUCCESSOR_KEY


def test_no_queued_rows_is_a_noop():
    ad._records["deleg_done"] = _queue_rec("deleg_done", _RETIRING_KEY, _RETIRING_ID,
                                           status="completed")
    res = ad.handoff_queued_delegations(_RETIRING_KEY, _RETIRING_ID,
                                        _SUCCESSOR_KEY, _SUCCESSOR_ID)
    assert res["moved"] == 0
    assert res["delegation_ids"] == []
    # untouched
    assert ad._records["deleg_done"][_SK_FIELD] == _RETIRING_KEY


def test_empty_queue_state_is_a_noop():
    res = ad.handoff_queued_delegations(_RETIRING_KEY, _RETIRING_ID,
                                        _SUCCESSOR_KEY, _SUCCESSOR_ID)
    assert res == {"moved": 0, "delegation_ids": []}


def test_handoff_rpc_contract_is_declared():
    # The headless dispatcher refuses (4001) any method whose params fail its declared contract,
    # and check_params_accepted/check_result run unconditionally — so the wire contract must exist.
    import tui_gateway.contracts  # fills the registry tables
    from tui_gateway.contracts.registry import CANONICAL_METHODS, METHODS
    name = "session" "." "delegation" "." "handoff"
    assert (name in METHODS) or (name in CANONICAL_METHODS), \
        f"{name} not declared in METHODS/CANONICAL_METHODS"