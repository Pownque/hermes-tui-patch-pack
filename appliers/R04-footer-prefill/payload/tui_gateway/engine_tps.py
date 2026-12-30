"""Live engine decode-throughput poller — the footer's system t/s gauge.

The TUI footer's ``↑ N t/s`` segment used to mirror the per-session rolling
average (``session.usage`` → ``avg_tps``), which only updates at turn end and
says nothing about the machine.  The owner asked (2026-12-21) for "a real time
read on how the system is performing": this module polls the serving engine's
``/metrics`` endpoint on a daemon thread and broadcasts the ENGINE-WIDE
AGGREGATE decode rate (the sum across all decode slots, right now) as the
session-less global event ``engine.tps``.

Empirical basis (probed against this box's Basalt 0.7.2 engine, 2 batch
slots, on 2026-12-21 — see ``the-internal-tps-footer-engine-readout-spec.md``):

* ``metrics.live.tok_s`` is the cross-slot aggregate over the engine's 2 s
  sliding window, and is ``null`` whenever the engine is not generating.
* ``metrics.history.tok_s`` (60 samples) is the same aggregate sampled over
  time; ``history.slot_tok_s`` holds one row per slot and the per-index sums
  match ``history.tok_s`` exactly, confirming the aggregate semantics.
* Under a live completion the aggregate climbed 264.9 → 334.4 → 429.1 t/s with
  one slot active; at idle ``live.tok_s`` flips to ``null``.

Footer formula (owner-approved "Type 1"):

* generating  → ``{active: true, tok_s: live.tok_s}``          (bright)
* idle, recent rate known → ``{active: false, tok_s: last}``  (dimmed last-known)
* idle, stale / engine down / never generated → ``{active: false, tok_s: null}``
  (segment hidden — never a jarring "0 t/s", never a crash)

Prefill gauge (owner-approved 2026-12-23): the SAME frame carries the engine's
prefill ("loading") phase — the time the engine spends processing the prompt
before the first token.  Each tick also reads the loopback engine's
``/v1/status`` and folds ``last_timings.prompt_ms`` into a SHORT rolling window
(the last ~10 REQUEST samples, ≈ a minute of activity) so the footer can show
``prefill_avg_ms`` / ``prefill_last_ms`` beside the decode rate: t/s = how fast
the engine thinks, prefill = how long the context load takes.  A tick between
requests would re-read the same ``last_timings`` row, so samples are keyed by
the request's own ``(at, prompt_ms)`` identity and only unseen keys land in the
window.  Null when there is no reading (engine down / never polled / last
sample stale) — the footer hides the segment, never a jarring zero.

The poller is read-only: it never restarts, reconfigures, or loads anything on
the engine.  One short probe completion was used during design only.
"""

from __future__ import annotations

import contextlib
import json
import threading
import time
from typing import TYPE_CHECKING

from .method_ctx import HandlerRegistry, bind_module

if TYPE_CHECKING:
    def _broadcast_global_event(event_type: str, payload: dict, *, skip: set | None = None) -> None: ...
    def _load_cfg() -> dict: ...

_registry = HandlerRegistry()

# ── Tunables ──────────────────────────────────────────────────────────
# Poll cadence: fast enough to read as "live" between turns, slow enough to
# be invisible on a localhost /metrics scrape.
_ENGINE_TPS_POLL_INTERVAL_S = 1.5
# Per-request HTTP timeout (connect + read).  The engine answers in ms; this
# only bounds the worst case when it is wedged.
_ENGINE_TPS_TIMEOUT_S = 2.0
# Cap on the /metrics body we will read (it is a few KB; this is a guard
# against a misrouted endpoint streaming unbounded data at us).
_ENGINE_TPS_MAX_BYTES = 256 * 1024
# Consecutive fetch failures before the footer hides the segment.  One blip
# (GC pause, transient socket reset) should not blank a working readout.
_ENGINE_TPS_DOWN_AFTER = 3
# How long a last-known rate stays "recent" while the engine is idle before
# the segment hides itself.  ~90 s reads as "the system was just busy".
_ENGINE_TPS_STALE_AFTER_S = 90.0
# Even when nothing changes, re-emit on this many ticks so a TUI that
# connects mid-idle picks up the current gauge within ~30 s.
_ENGINE_TPS_HEARTBEAT_EVERY = 20
# History samples scanned backwards for the last-known rate (the ring is 60).
_ENGINE_TPS_HISTORY_SCAN = 60
# Prefill gauge: the rolling window holds the last N REQUEST samples (one per
# completed request, ≈ a minute of activity at conversational cadence) behind
# the footer's average.  A plain list (not deque) because the rebound poller
# resolves globals in server.py's namespace, which imports no collections.
_ENGINE_TPS_PREFILL_WINDOW = 10

# ── Poller state (module-level; rebound onto the server by bind_module) ──
_engine_tps_started = False
_engine_tps_last_emit: tuple[bool, float | None, float | None, float | None] | None = None
_engine_tps_last_known: float | None = None
_engine_tps_last_active = 0.0
_engine_tps_failures = 0
_engine_tps_ticks = 0
# Prefill rolling window: prompt_ms per unseen request, oldest first.
_engine_tps_prefill_window: list[float] = []
# Identity of the request the newest window sample came from ((at, prompt_ms)),
# so a poll between requests does not re-count the same last_timings row.
_engine_tps_prefill_last_key: tuple[float, float] | None = None
# Monotonic time of the newest window sample (the staleness clock).
_engine_tps_prefill_last_seen = 0.0


def _engine_tps_metrics_url() -> str | None:
    """Derive ``http://host:port/metrics`` from the configured provider
    ``base_url`` (e.g. ``http://127.0.0.1:8080/v1`` → ``http://127.0.0.1:8080/metrics``).

    Read-only: nothing here edits config; a cloud provider with no LOOPBACK
    base_url simply yields ``None`` and the poller stays quiet (the footer
    hides its segment, which is the correct read for "no local engine").  The
    loopback restriction keeps the 1.5 s scrape off remote APIs entirely —
    this gauge is about *this* machine's serving engine.
    """
    from urllib.parse import urlsplit

    from agent.proxy_bypass import is_loopback_host

    with contextlib.suppress(Exception):  # health: allow BLE001 — config may be absent
        cfg = _load_cfg()
        base = ((cfg.get("model") or {}).get("base_url") or "").strip()
        if not base:
            return None
        parts = urlsplit(base)
        if parts.scheme not in ("http", "https") or not parts.netloc:
            return None
        if not is_loopback_host(parts.hostname or ""):
            return None
        return f"{parts.scheme}://{parts.netloc}/metrics"
    return None


def _engine_tps_status_url() -> str | None:
    """``http://host:port/v1/status`` for the prefill gauge — derived from the
    SAME loopback-gated provider ``base_url`` as the metrics scrape (via the
    metrics url), so a cloud provider simply yields ``None`` here too and the
    prefill segment stays hidden: this gauge is about *this* machine's engine.
    """
    from urllib.parse import urlsplit

    metrics_url = _engine_tps_metrics_url()
    if metrics_url is None:
        return None
    parts = urlsplit(metrics_url)
    return f"{parts.scheme}://{parts.netloc}/v1/status"


def _engine_tps_fetch(url: str) -> dict | None:
    """GET ``url`` once; return the parsed JSON object or ``None`` on any
    failure.  Loopback targets bypass any ambient HTTP(S)_PROXY so a corporate
    proxy env var cannot blackhole the local engine scrape.
    """
    import urllib.error
    import urllib.request
    from urllib.parse import urlsplit

    from agent.proxy_bypass import is_loopback_host

    try:
        if is_loopback_host(urlsplit(url).hostname or ""):
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        else:
            opener = urllib.request.build_opener()
        req = urllib.request.Request(url, headers={"Accept": "application/json"})
        with opener.open(req, timeout=_ENGINE_TPS_TIMEOUT_S) as resp:
            body = resp.read(_ENGINE_TPS_MAX_BYTES)
        data = json.loads(body)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError, urllib.error.URLError):
        return None


def _engine_tps_state(metrics: dict) -> tuple[bool, float | None]:
    """Map a /metrics snapshot to ``(active, tok_s)`` per the footer formula.

    ``live.tok_s`` is the engine-wide aggregate while generating and ``null``
    at idle; when idle we fall back to the newest positive ``history.tok_s``
    sample (the engine's own record of its last rate) so the footer can show a
    dimmed last-known value instead of blanking mid-conversation.
    """
    live = metrics.get("live")
    if isinstance(live, dict) and live.get("state") == "generating":
        rate = live.get("tok_s")
        if isinstance(rate, (int, float)) and not isinstance(rate, bool) and rate > 0:
            return True, float(rate)

    history = metrics.get("history")
    if isinstance(history, dict):
        ring = history.get("tok_s")
        if isinstance(ring, list):
            for sample in ring[-_ENGINE_TPS_HISTORY_SCAN:][::-1]:
                if isinstance(sample, (int, float)) and not isinstance(sample, bool) and sample > 0:
                    return False, float(sample)
    return False, None


def _engine_tps_record_prefill(status: dict) -> None:
    """Fold a /v1/status snapshot into the rolling prefill window.

    ``last_timings`` describes the engine's LAST COMPLETED request, so a poll
    between requests would re-read the same row.  The sample is keyed by the
    request's own ``(at, prompt_ms)`` identity and only a key this poller has
    not seen before lands in the window — one row per REQUEST, not per tick.
    A snapshot without a usable ``at`` cannot be deduped safely and is skipped
    (the gauge then hides rather than double-counting).
    """
    global _engine_tps_prefill_last_key, _engine_tps_prefill_last_seen
    timings = status.get("last_timings")
    if not isinstance(timings, dict):
        return
    ms = timings.get("prompt_ms")
    if not isinstance(ms, (int, float)) or isinstance(ms, bool) or ms <= 0:
        return
    at = timings.get("at")
    if not isinstance(at, (int, float)) or isinstance(at, bool):
        return
    key = (float(at), float(ms))
    if key == _engine_tps_prefill_last_key:
        return  # the same completed request re-read between turns
    _engine_tps_prefill_last_key = key
    _engine_tps_prefill_window.append(float(ms))
    overflow = len(_engine_tps_prefill_window) - _ENGINE_TPS_PREFILL_WINDOW
    if overflow > 0:
        del _engine_tps_prefill_window[:overflow]
    _engine_tps_prefill_last_seen = time.monotonic()


def _engine_tps_prefill_readout(now: float) -> tuple[float | None, float | None]:
    """``(avg, last)`` prefill readings for the footer, or ``(None, None)``.

    The average spans the short rolling window (the last ~10 request samples),
    not all time.  Mirrors the t/s staleness rule: once the newest sample is
    older than ``_ENGINE_TPS_STALE_AFTER_S`` the gauge hides rather than show
    an archaeologically old number.
    """
    if not _engine_tps_prefill_window:
        return None, None
    if now - _engine_tps_prefill_last_seen > _ENGINE_TPS_STALE_AFTER_S:
        return None, None
    window = _engine_tps_prefill_window
    return round(sum(window) / len(window), 1), window[-1]


def _engine_tps_broadcast(
    active: bool,
    tok_s: float | None,
    prefill_avg_ms: float | None,
    prefill_last_ms: float | None
) -> None:
    global _engine_tps_last_emit
    _engine_tps_last_emit = (active, tok_s, prefill_avg_ms, prefill_last_ms)
    _broadcast_global_event(
        "engine.tps",
        {
            "active": active,
            "tok_s": tok_s,
            "prefill_avg_ms": prefill_avg_ms,
            "prefill_last_ms": prefill_last_ms
        }
    )


def _engine_tps_tick() -> None:
    """One poll pass.  Never raises — the driver suppresses per-pass errors so
    a wedged engine can only hide the gauge, never kill the thread.
    """
    global _engine_tps_failures, _engine_tps_last_active, _engine_tps_last_known
    global _engine_tps_ticks

    _engine_tps_ticks += 1
    url = _engine_tps_metrics_url()
    if url is None:
        return  # no local engine configured — stay quiet, footer hides

    metrics = _engine_tps_fetch(url)
    if metrics is None:
        _engine_tps_failures += 1
        if _engine_tps_failures == _ENGINE_TPS_DOWN_AFTER:
            # Sustained outage: blank the gauge once (deduped by last_emit).
            _engine_tps_broadcast(False, None, None, None)
        return
    _engine_tps_failures = 0

    # Prefill gauge (owner-approved 2026-12-23): the same loopback engine also
    # serves /v1/status; one extra cheap read per tick feeds the rolling
    # prefill window.  A failed status read only forgoes THIS tick's sample —
    # the window keeps its last values until they go stale, so a wedged status
    # endpoint degrades to a hidden segment, never a wrong number.
    status_url = _engine_tps_status_url()
    if status_url is not None:
        status = _engine_tps_fetch(status_url)
        if status is not None:
            _engine_tps_record_prefill(status)

    active, tok_s = _engine_tps_state(metrics)
    now = time.monotonic()
    if active:
        _engine_tps_last_active = now
        _engine_tps_last_known = tok_s
    elif _engine_tps_last_known is not None and now - _engine_tps_last_active > _ENGINE_TPS_STALE_AFTER_S:
        # Idle and the last rate has gone stale — hide rather than show an
        # archaeologically old number.
        tok_s = None
    elif tok_s is None:
        # Engine reachable but has never generated (or its ring drained):
        # fall back to whatever this poller last saw while active.
        tok_s = _engine_tps_last_known

    prefill_avg, prefill_last = _engine_tps_prefill_readout(now)

    # Emit on change, plus a slow heartbeat so a freshly connected TUI (which
    # does not get this event replayed in gateway.ready) still picks it up.
    if (
        _engine_tps_last_emit != (active, tok_s, prefill_avg, prefill_last)
        or _engine_tps_ticks % _ENGINE_TPS_HEARTBEAT_EVERY == 0
    ):
        _engine_tps_broadcast(active, tok_s, prefill_avg, prefill_last)


def _engine_tps_loop() -> None:
    while True:
        time.sleep(_ENGINE_TPS_POLL_INTERVAL_S)
        with contextlib.suppress(Exception):  # health: allow BLE001 — the next pass re-reads /metrics
            _engine_tps_tick()


def _ensure_engine_tps_poller() -> None:
    """Start the process's one engine-tps poller thread.  Idempotent; called
    from both ready paths (``ws.py`` after the WebSocket handshake, ``entry.py``
    after the stdio ``gateway.ready`` write) mirroring ``_ensure_skin_watcher``.
    """
    global _engine_tps_started
    if _engine_tps_started:
        return
    _engine_tps_started = True
    threading.Thread(
        target=_engine_tps_loop,
        name="hermes-engine-tps",
        daemon=True,
    ).start()


def _reset_engine_tps_state() -> None:
    """Test hook: clear poller state between cases (mirrors
    ``_reset_change_notice_state``)."""
    global _engine_tps_failures, _engine_tps_last_active
    global _engine_tps_last_emit, _engine_tps_last_known, _engine_tps_ticks
    global _engine_tps_prefill_window, _engine_tps_prefill_last_key
    global _engine_tps_prefill_last_seen
    _engine_tps_failures = 0
    _engine_tps_last_active = 0.0
    _engine_tps_last_emit = None
    _engine_tps_last_known = None
    _engine_tps_ticks = 0
    _engine_tps_prefill_window = []
    _engine_tps_prefill_last_key = None
    _engine_tps_prefill_last_seen = 0.0


def register(server) -> None:
    bind_module(globals(), server, skip=("_",))
