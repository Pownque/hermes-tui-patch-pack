"""Coordinator transition queue handoff: leftover queued messages move to the successor, FIFO.

When a coordinator transition fires while the retiring session still has messages queued behind
its current turn, those leftover messages must land in the NEW coordinator's session queue (FIFO
preserved), and the retiring session must NOT process them. The handoff is an atomic in-memory
move: the retiring session's queue is cleared and its generation bumped (so an in-flight drain
claim is cancelled), while the retiring session's CURRENT turn is left untouched.
"""

import threading
import types

from tui_gateway import server


def _make_session(sid: str, queued: list[dict] | None = None) -> dict:
    """Lightweight session dict matching the gateway's in-memory shape."""
    entries = queued or []
    sess: dict = {
        "agent": types.SimpleNamespace(),
        "session_key": f"key-{sid}",
        "history": [],
        "history_lock": threading.Lock(),
        "history_version": 0,
        "running": False,
        "transport": None,
        "attached_images": [],
    }
    if entries:
        sess["queued_prompt"] = entries[0]
        if len(entries) > 1:
            sess["queued_prompts"] = entries[1:]
    return sess


def test_handoff_moves_retiring_queue_to_successor_in_fifo_order():
    """Two+ messages queued in the retiring session land in the successor's queue in arrival
    order; the retiring session's queue is cleared so it processes neither."""
    retiring = _make_session("retiring", [
        {"text": "first leftover", "transport": None},
        {"text": "second leftover", "transport": None},
        {"text": "third leftover", "transport": None},
    ])
    retiring["_queued_prompt_generation"] = 5
    successor = _make_session("successor")

    moved = server.handoff_retired_session_queue(retiring, successor)

    assert moved == 3
    # Successor received all three in FIFO order.
    assert successor["queued_prompt"]["text"] == "first leftover"
    assert [e["text"] for e in successor.get("queued_prompts", [])] == ["second leftover", "third leftover"]
    # Retiring session's queue is cleared — it will NOT process the moved messages.
    assert retiring.get("queued_prompt") is None
    assert not retiring.get("queued_prompts")
    # Generation bumped so an in-flight drain claim on the retiring session is cancelled.
    assert retiring["_queued_prompt_generation"] == 6


def test_handoff_preserves_successor_existing_queue_and_appends_after():
    """If the successor already has a queue, the handoff appends AFTER the existing entries."""
    retiring = _make_session("retiring", [
        {"text": "leftover A", "transport": None},
        {"text": "leftover B", "transport": None},
    ])
    successor = _make_session("successor", [
        {"text": "successor's own message", "transport": None},
    ])

    moved = server.handoff_retired_session_queue(retiring, successor)

    assert moved == 2
    # Successor's own message stays at the head; leftovers appended after.
    assert successor["queued_prompt"]["text"] == "successor's own message"
    assert [e["text"] for e in successor.get("queued_prompts", [])] == ["leftover A", "leftover B"]
    assert retiring.get("queued_prompt") is None


def test_handoff_copies_envelopes_not_merges_them():
    """Each envelope is copied as its own dict — no text-merge (the owner's model is one message
    per turn, so the successor receives each leftover as a separate envelope)."""
    retiring = _make_session("retiring", [
        {"text": "msg one", "transport": "ws", "turn_author": {"id": "bot-x"}},
        {"text": "msg two", "transport": None, "image_paths": ["/tmp/a.png"]},
    ])
    successor = _make_session("successor")

    moved = server.handoff_retired_session_queue(retiring, successor)

    assert moved == 2
    head = successor["queued_prompt"]
    tail = successor.get("queued_prompts", [])
    # Each envelope carries its own transport/author/images — not merged into one text blob.
    assert head["text"] == "msg one"
    assert head["transport"] == "ws"
    assert head["turn_author"] == {"id": "bot-x"}
    assert tail[0]["text"] == "msg two"
    assert tail[0]["image_paths"] == ["/tmp/a.png"]
    # The envelopes are distinct dicts (successor owns its own copy).
    assert head is not retiring["queued_prompt"]


def test_handoff_empty_queue_returns_zero():
    """A retiring session with no queued messages returns 0 and leaves the successor untouched."""
    retiring = _make_session("retiring")
    successor = _make_session("successor", [{"text": "existing", "transport": None}])

    moved = server.handoff_retired_session_queue(retiring, successor)

    assert moved == 0
    # Successor's queue is unchanged.
    assert successor["queued_prompt"]["text"] == "existing"
    assert not successor.get("queued_prompts")


def test_handoff_leaves_retiring_current_turn_untouched():
    """The handoff only moves the waiting queue — the retiring session's current turn (running
    state, agent, history) is not affected."""
    retiring = _make_session("retiring", [{"text": "queued", "transport": None}])
    retiring["running"] = True  # mid-turn
    retiring["history"] = [{"role": "user", "content": "current turn message"}]
    successor = _make_session("successor")

    moved = server.handoff_retired_session_queue(retiring, successor)

    assert moved == 1
    # The retiring session's turn is still running with its history intact.
    assert retiring["running"] is True
    assert retiring["history"] == [{"role": "user", "content": "current turn message"}]
    # But the queue is cleared.
    assert retiring.get("queued_prompt") is None