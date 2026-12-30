"""Dispatch-time delegation-unit stamp (race-attribution fix, brief
the-internal-race-attribution-fix-brief-2026-12-28.md item 1a).

``agent/subagents/batch.py`` stamps the unit's delegation id onto the child's
reserved session row (``model_config._delegation_unit_id``) when the unit id
is fixed, so a coordinator-transition fire can re-parent the child's durable
lineage by EXACT delegation id even before the child launches (the resumable
ledger only names children that started — ``record_start`` at run start).
The stamp is best-effort: a failed write must never block dispatch.
"""

from agent.subagents import batch


class _Sessions:
    def __init__(self):
        self.calls = []

    def patch_model_config(self, session_id, patch):
        self.calls.append((session_id, dict(patch)))


class _Persistence:
    def __init__(self):
        self.sessions = _Sessions()


class _Child:
    def __init__(self, session_id, persistence=None):
        self.session_id = session_id
        self.persistence = persistence if persistence is not None else _Persistence()


def test_stamp_writes_the_unit_marker():
    child = _Child("sess-1")
    batch._stamp_child_delegation_unit(child, "deleg_x")
    assert child.persistence.sessions.calls == [
        ("sess-1", {"_delegation_unit_id": "deleg_x"})]


def test_stamp_without_unit_id_is_a_noop():
    child = _Child("sess-1")
    batch._stamp_child_delegation_unit(child, None)
    batch._stamp_child_delegation_unit(child, "")
    assert child.persistence.sessions.calls == []


def test_stamp_failure_never_blocks_dispatch():
    class _Boom:
        def patch_model_config(self, session_id, patch):
            raise RuntimeError("db locked")

    class _BoomPersistence:
        sessions = _Boom()

    child = _Child("sess-1", persistence=_BoomPersistence())
    batch._stamp_child_delegation_unit(child, "deleg_x")  # must not raise


def test_stamp_missing_persistence_is_a_noop():
    child = _Child("sess-1")
    child.persistence = None
    batch._stamp_child_delegation_unit(child, "deleg_x")  # must not raise