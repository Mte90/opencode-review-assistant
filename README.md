# opencode-review-assistant

An [OpenCode](https://opencode.ai) v2 plugin for reviewing uncommitted changes: a fullscreen TUI diff behind the `/rv` command plus a local web hub, both letting you anchor notes to lines or ranges and send them to an OpenCode session as a prompt, or hand the review to a subagent.

Works with [oh-my-opencode](https://github.com/ggozad/oh-my-opencode-slim) (OMO) out of the box: OMO's subagents — designer, explorer, fixer, oracle and the rest — appear directly in the review launcher (`r` in the TUI, the Launch button on the hub), so a review can be handed to the right specialist. Without OMO, any agent with `"mode": "subagent"` in `opencode.json` is picked up the same way.

## Screenshots

![Terminal TUI panel with unified diff and note-anchoring navigation](docs/screenshots/tui-panel.png)

*The `/rv` TUI: unified diff, severity-colored notes, keyboard navigation.*

![Web hub browser view with toolbar, diff, and notes tray for review](docs/screenshots/web-hub.png)

*The web hub at `127.0.0.1:34567`: project/session/agent pickers, diffstat headers, notes tray.*

## What it does

- `/rv` opens the uncommitted diff (tracked changes, staged changes, and untracked text files rendered as full-file adds) with note-able lines.
- Notes anchor to a single line or a range, carry a severity (`must`, `suggestion`, `question`), and are sent to a chosen session as a markdown prompt with `file:line` anchors and quoted excerpts — the agent then fixes what you flagged. Nothing is ever committed by the plugin.
- The same notes can instead launch a review subagent: a child session is created with the prompt and reports back to your session when done.
- Every send is appended to `.opencode-review/history.jsonl` in the project; on the first note the plugin adds `.opencode-review/` to the project's `.gitignore` (creating one if missing) and keeps its own artifacts out of the diff listing.
- The web hub at `http://127.0.0.1:34567` starts automatically with the OpenCode server, no command and no token needed.

## Requirements

- OpenCode >= 2.0 (the v2 plugin contract; v1 is not supported).
- An agent with `"mode": "subagent"` configured for the agent-review feature (everything else works without one). If you use [oh-my-opencode-slim](https://github.com/ggozad/oh-my-opencode-slim) you already have a full set; otherwise define your own in `opencode.json`:

```json
{
  "agent": {
    "reviewer": { "mode": "subagent", "description": "reviews uncommitted changes", "prompt": "You are a careful code reviewer." }
  }
}
```

## Install

From npm (once published):

```json
{ "plugin": ["opencode-review-assistant"] }
```

Add it to the global `~/.config/opencode/opencode.json` (all projects) or a project's `opencode.json`, then restart OpenCode.

## The TUI — `/rv`

Type `/rv` in the OpenCode prompt (it also appears in the command palette) to open the panel. Move with `j`/`k` or arrow keys, or click a line to select it — click another line in the same file to set a range. Press `a` on a line that already has a note to edit it in place.

| Key | Action |
| --- | --- |
| `j` `k` ↑ ↓ | move the cursor |
| click | select a line; second click in the same file sets a range |
| `n` `p` | jump to the next / previous file |
| `v` | toggle range mode from the cursor |
| `u` | clear the selection |
| `a` | add (or edit) a note on the selection — text first, then severity |
| `l` | notes list: jump to line, edit text, cycle severity, or remove |
| `s` | send notes to a session (picker) |
| `r` | launch an agent review (agent picker) |
| `R` | refresh the diff, keeping your notes |
| `C` | clear all notes (with confirm) |
| `w` | open the web hub in your browser |
| `q` `Esc` | close the panel |

Noted lines are colored by severity (red `must`, yellow `suggestion`, blue `question`), file headers show `+adds −dels` and a `?` for untracked files, and the status line reports the selection, the note count of the file under the cursor, and load/refresh progress.

## The web hub

Open `http://127.0.0.1:34567` (localhost only, no authentication). The picker lists only projects that currently have an OpenCode TUI open — instances heartbeat the hub and drop off about 30 seconds after they close.

- Click a line to select it, click another to set a range; click the same line, click outside, or press `Esc` to deselect. `Enter` saves the note (`Shift+Enter` for a newline).
- Clicking a line that already has a note opens it for editing — the form turns blue, the button becomes **Update note**, and saving replaces it in place.
- Saved notes mark their lines with a severity-colored bar, file headers show an "N notes" badge and a `+adds −dels` stat, and clicking a note in the tray jumps to its line.
- The diff auto-refreshes every 10 seconds: it re-renders only on change, defers while you are selecting or typing, pauses in hidden tabs, and preserves your scroll position and collapsed files.
- **Send notes to OpenCode** posts them to the chosen session; **Launch agent review** hands them to a subagent. Both show progress, success, and error states.
- Untracked text files appear with a `?` and are note-able like any other file; empty and binary ones stay as name-only entries.

## What gets sent

A markdown prompt is built per send: a header ("Review my uncommitted changes (N files changed)") followed by one section per note — the `file:start-end` anchor, the severity tag, the note text, and a quoted excerpt of the lines. It is delivered with `session.prompt`, so the receiving agent sees exactly the lines you flagged. For agent reviews without notes the prompt asks the subagent to read the diff and report concrete issues with `file:line`, severity, and a one-line fix.

## Configuration

| Option | Default | Meaning |
| --- | --- | --- |
| `port` | `34567` | the hub port; the first OpenCode instance to start owns it, others retry every 15 s |

## Development

Bun + TypeScript. `bun install`, then `bun run typecheck`, `bun test` (unit + fixture-based integration tests, including a syntax check of the hub's inline page script), `bun run build` (outputs `dist/`). The TUI part loads from source and hot-reloads; the hub serves the built server part.

GitHub Actions (`.github/workflows/ci.yml`) runs the full chain — install, typecheck, test, build — on every push and every pull request; the release workflow publishes to npm when a GitHub Release is created.

## License

MIT.
