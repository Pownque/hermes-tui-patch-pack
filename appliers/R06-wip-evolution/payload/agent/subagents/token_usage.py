"""The positive-only live token reading shared by BOTH ``subagent.list`` paths.

LIVE-TOKEN AUTHORITY FIX (2026-12-27, owner GO): every ``subagent.list`` from an
authority-attached client (owner TUI, CLI, probes) is served by the gateway AUTHORITY
layer (``tui_gateway/ws.py`` ``_WS_OWNER_READ_METHODS`` → ``gateway/session_ancillary.py``
``handlers`` → ``read(kind='subagents')`` → ``_project`` → ``subagent_row``), while the
live token reading that already worked (``tui_gateway/methods_subagents.py``
``_live_token_usage``) is the LEGACY fallback handler, reached only when authority is not
attached — so the previous round's fix graded green on the wrong path and live rows still
showed ``—``. ONE implementation, TWO callers:

* ``gateway.session_ancillary.subagent_row`` — the authority projection's row builder;
* ``tui_gateway.methods_subagents._live_token_usage`` — the legacy fallback reader.

The rule is the settle path's house rule (``child_run._fabricated_entry``), replicated
verbatim from the legacy reader: for the record's live agent object
(``record.get("agent")``), map ``session_prompt_tokens``→``input_tokens``,
``session_completion_tokens``→``output_tokens``, ``_last_prompt_size_tokens``→
``final_context_tokens``. A key is emitted ONLY when the value is a non-bool int/float
AND positive after ``int()`` truncation — honest unknown, never a fabricated 0. No agent
→ ``{}``. Plain attribute reads are GIL-atomic; a slightly stale read is fine at poll
cadence. The module deliberately imports nothing: both callers reach it with a
function-level import (the established convention in both files), so there is no import
cycle in either direction.
"""


def record_token_usage(record):
    """The record's live agent's RUNNING token counters, positive-only.

    *record* is a registry record (an ``agent.subagents.registry._active_subagents``
    value). Returns ``{}`` when the record carries no agent object or no counter is
    positive yet. Wire keys: ``input_tokens``, ``output_tokens``,
    ``final_context_tokens``.
    """
    child = record.get("agent")
    if child is None:
        return {}
    usage = {}
    for key, attr in (("input_tokens", "session_prompt_tokens"),
                      ("output_tokens", "session_completion_tokens"),
                      ("final_context_tokens", "_last_prompt_size_tokens")):
        value = getattr(child, attr, None)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            continue
        value = int(value)
        if value > 0:
            usage[key] = value
    return usage