# Gilded skin — install note

`gilded.yaml` is the gilded palette for the Hermes TUI. It rides the **upstream
`display.skin` mechanism** — no patch is required for the skin itself. The mechanism was
verified against upstream hermes-agent `v1.0.7` source before writing this note.

## Install

1. Copy `gilded.yaml` into your Hermes home `skins/` directory:

   - Hermes home defaults: `~/.hermes` (POSIX) or `%LOCALAPPDATA%\hermes` (Windows)
     (`hermes_constants.py::get_hermes_home`).
   - Destination: `<HERMES_HOME>/skins/gilded.yaml` — the file name (minus `.yaml`) is the
     skin name; `list_skins()` globs `<HERMES_HOME>/skins/*.yaml`
     (`hermes_cli/skin_engine.py::list_skins`).

2. Select it in `<HERMES_HOME>/config.yaml`:

   ```yaml
   display:
     skin: gilded
   ```

   `display.skin` takes the skin name (`hermes_cli/config.py` — setting it touches
   `<HERMES_HOME>/skins/<name>.yaml`, and the gateway's skin watcher live-applies palette
   changes on mtime; no gateway restart needed for the palette itself).

## Resolution order (verified, `skin_engine.py::load_skin`)

User skins (`<HERMES_HOME>/skins/`) take priority, then built-in skins, then the default
skin. A user-supplied `gilded.yaml` therefore always wins over any same-named built-in.

## What the skin does / does not do

- The palette (colors, borders, status-bar hues) is applied by the TUI through the skin
  record — see the gilded scene in
  [`../docs/images/agent-tracker-pane-renders.png`](../docs/images/agent-tracker-pane-renders.png).
- The skin file alone does not add features. Tracker-pane rows, token columns, and the
  other harness-bound pieces are gated separately — see
  [`../docs/FEATURE-GATES.md`](../docs/FEATURE-GATES.md). Round R06 of the pack carries
  the TUI-side theme wiring that consumes the skin record.