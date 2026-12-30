"""One queue pop runs ONE waiting message per turn (FIFO): the owner's model.

Each message typed (or injected) while the agent is busy gets its full completion before the next is
taken. The auto-continue cycle re-fires ``_drain_queued_prompt`` after each turn, so the queue walks
one envelope at a time instead of answering the whole backlog as a single combined turn. A sender
change is no longer a batch boundary — every envelope is its own turn regardless of author.
"""

import threading
import types

from persistence.conversation.messages import ConversationRequest, TranscriptView
from persistence_assembly import open_persistence, profile_scope
from tests.fixtures.storage_read import conversation
from tests.fixtures.storage_seed import seed_messages
from tests.tui_gateway.test_queued_prompt_persistence import _active_rows, _busy, _desktop_session, _run_turn
from tui_gateway import server


def test_each_queued_prompt_gets_its_own_turn_in_fifo_order(monkeypatch, tmp_path):
    """Three busy accepts (image, text, image) drain ONE per turn: the queue walks in arrival order,
    each message's images ride its own turn, and every message lands as its own durable user row."""
    db = open_persistence(profile_scope(home=tmp_path))
    sid, key = _desktop_session(monkeypatch, db)
    session = server._sessions[sid]
    try:
        server._ensure_session_db_row(session)
        seed_messages(db, key, {"role": "user", "content": "prompt A"})
        _busy(session)
        for text, images in (("B ONE", ["/tmp/b.png"]), ("C ONE", []), ("D ONE", ["/tmp/d.png"])):
            session["attached_images"] = list(images)
            assert server._handle_busy_submit("r", sid, session, text, "ws-1", queued=True,
                                              display_kind=None)["result"]["status"] == "queued"
        seed_messages(db, key, {"role": "assistant", "content": "reply A"})
        with session["history_lock"]:
            session["running"] = False
            server._clear_inflight_turn(session)
        calls = []

        def run(rid, s, sess, text, **kw):
            calls.append((text, kw.get("image_paths")))
            _run_turn(sess, db, key, text, "reply to " + text)

        monkeypatch.setattr(server, "_run_prompt_submit", run)

        # Turn 1: B ONE alone carries its image; C and D stay queued behind it.
        assert server._drain_queued_prompt("r2", sid, session) is True
        assert calls == [("B ONE", ["/tmp/b.png"])]
        assert session["queued_prompt"]["text"] == "C ONE"
        with session["history_lock"]:
            session["running"] = False

        # Turn 2: C ONE alone (no images); D stays queued.
        assert server._drain_queued_prompt("r3", sid, session) is True
        assert [c[0] for c in calls] == ["B ONE", "C ONE"]
        assert calls[-1][1] is None  # C ONE carried no images, so no image_paths kwarg
        assert session["queued_prompt"]["text"] == "D ONE"
        with session["history_lock"]:
            session["running"] = False

        # Turn 3: D ONE alone carries its image; the queue is now empty.
        assert server._drain_queued_prompt("r4", sid, session) is True
        assert [c[0] for c in calls] == ["B ONE", "C ONE", "D ONE"]
        assert calls[-1][1] == ["/tmp/d.png"]
        assert not session.get("queued_prompt") and not session.get("queued_prompts")
        with session["history_lock"]:
            session["running"] = False
        assert server._drain_queued_prompt("r5", sid, session) is False

        expected = [("user", "prompt A"), ("assistant", "reply A"),
                    ("user", "B ONE"), ("assistant", "reply to B ONE"),
                    ("user", "C ONE"), ("assistant", "reply to C ONE"),
                    ("user", "D ONE"), ("assistant", "reply to D ONE")]
        assert [(r["role"], r["content"]) for r in _active_rows(db, key)] == expected
        every = conversation(db, key, ConversationRequest(view=TranscriptView.ALL, include_row_ids=True))
        for part in ("B ONE", "C ONE", "D ONE"):  # each message survives in the raw transcript
            assert any(r["content"] == part for r in every)
    finally:
        server._sessions.pop(sid, None)
        db.close()


def test_stop_restores_the_claimed_envelope_and_the_queue_walks_fifo(monkeypatch):
    """A Stop landing while the pop claims ONE envelope restores the queue exactly; the drains that
    follow walk the queue one envelope at a time in FIFO order, each carrying its own sender."""
    x, y = {"id": "bot-x", "is_bot": True}, {"id": "bot-y", "is_bot": True}
    x1, x2, y1 = ({"text": t, "transport": None, "turn_author": a} for t, a in (("x1", x), ("x2", x), ("y1", y)))
    session = {"agent": types.SimpleNamespace(), "session_key": "k", "history": [], "history_lock": threading.Lock(),
               "history_version": 0, "running": False, "transport": None, "attached_images": [],
               "queued_prompt": x1, "queued_prompts": [x2, y1]}
    calls = []
    monkeypatch.setattr(server, "_run_prompt_submit",
                        lambda rid, s, sess, text, **kw: calls.append((text, kw.get("turn_author"))))
    real_uses_host = server._session_uses_compute_host

    def stop_during_claim(sess, *a):
        sess["_queued_prompt_generation"] = int(sess.get("_queued_prompt_generation", 0)) + 1
        return real_uses_host(sess, *a)
    monkeypatch.setattr(server, "_session_uses_compute_host", stop_during_claim)
    assert server._drain_queued_prompt("stop", "sid", session) is True
    assert calls == [] and session["running"] is False
    assert [session["queued_prompt"], *session["queued_prompts"]] == [x1, x2, y1]

    monkeypatch.setattr(server, "_session_uses_compute_host", real_uses_host)
    assert server._drain_queued_prompt("d1", "sid", session) is True
    assert calls == [("x1", x)]
    assert session["queued_prompt"] == x2 and session["queued_prompts"] == [y1]
    session["running"] = False
    assert server._drain_queued_prompt("d2", "sid", session) is True
    assert calls == [("x1", x), ("x2", x)]
    assert session["queued_prompt"] == y1 and not session.get("queued_prompts")
    session["running"] = False
    assert server._drain_queued_prompt("d3", "sid", session) is True
    assert calls == [("x1", x), ("x2", x), ("y1", y)]
    assert not session.get("queued_prompt") and not session.get("queued_prompts")