# opencode-review-assistant

You're mid-project, the working tree has a pile of uncommitted changes, and you want a second pair of eyes before committing. This plugin gives you one: type `/rv` in OpenCode and you get your uncommitted diff, fullscreen, with the ability to pin notes on any line or range and send those notes to a session — or to a review subagent — as instructions to fix.

There are two ways to use it: a terminal panel (the `/rv` view) and a small web page that opens in your browser. Both show the same diff and take the same notes, and neither ever commits anything. Your notes travel to the agent as a markdown prompt with the file and line anchors attached, so "this loop should bail early" arrives pinned to the exact lines you meant. Everything you send is also kept in `.opencode-review/history.jsonl` inside the project, and the first note you write quietly adds that folder to your `.gitignore` (creating one if there's none), so the plugin never shows up in your git status.

It works with [oh-my-opencode](https://github.com/ggozad/oh-my-opencode-slim) (OMO) out of the box: OMO's subagents — designer, explorer, fixer, oracle and friends — appear in the review launcher, so a review can go to the right specialist. No OMO? Any agent with `"mode": "subagent"` in your `opencode.json` gets picked up the same way.

## Screenshots

| The `/rv` panel | The web hub |
| --- | --- |
| ![Terminal TUI panel with unified diff and note-anchoring navigation](docs/screenshots/tui-panel.png) | ![Web hub browser view with toolbar, diff, and notes tray for review](docs/screenshots/web-hub.png) |
| *Unified diff, severity-colored notes, keyboard navigation.* | *Project, session and agent pickers, diffstat headers, notes tray.* |

## What you need

OpenCode 2.0 or newer — this is a v2 plugin, and v1 isn't supported. For the agent-review feature you'll want at least one subagent-mode agent; if you don't have one, this is all it takes:

```json
{
  "agent": {
    "reviewer": { "mode": "subagent", "description": "reviews uncommitted changes", "prompt": "You are a careful code reviewer." }
  }
}
```

Everything else — the diff, the notes, sending to a session — works without one.

## Install

Once published on npm:

```json
{ "plugin": ["opencode-review-assistant"] }
```

Put that in your global `~/.config/opencode/opencode.json` (every project) or in a project's `opencode.json`, then restart OpenCode.

## The TUI — `/rv`

Type `/rv` in the OpenCode prompt (it's in the command palette too) and the panel opens over your session. Move with `j`/`k` or the arrow keys, or just click a line — click a second line in the same file to mark a range. Press `a` on a line that already has a note and you're editing that note, not adding a second one.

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

Notes are colored by severity as you write them (red `must`, yellow `suggestion`, blue `question`), file headers carry a `+adds −dels` count and a `?` when a file is untracked, and the status line keeps you oriented — what's selected, how many notes the current file holds, what just happened.

## The web hub

Prefer a browser? Open `http://127.0.0.1:34567` — it's already running, it starts with the OpenCode server, and there's nothing to log into. The project picker only lists projects with a TUI open right now: instances check in every few seconds and drop off the list shortly after they close.

From there it's the same idea with a mouse. Click a line, click another for a range, hit `Enter` to save the note (`Shift+Enter` if you want a newline). Clicking a line that already has a note opens it for editing — the form turns blue and the button becomes **Update note**. Saved notes leave a colored bar on their lines, file headers show how many notes they carry, and clicking a note in the tray jumps you to its lines in the diff.

The page refreshes itself every 10 seconds, politely: it waits while you're typing or selecting, pauses in a hidden tab, and keeps your scroll position and the files you collapsed. Both **Send notes to OpenCode** and **Launch agent review** tell you what happened — sending, sent, or failed — right under the buttons.

## What the agent actually receives

A markdown prompt: a short header ("Review my uncommitted changes (N files changed)"), then one section per note with the `file:start-end` anchor, the severity, your words, and a quoted excerpt of the lines. Launch an agent review without notes and the subagent reads the diff and reports back concrete issues with `file:line`, a severity, and a suggested fix.

## Configuration

One option, really: the hub port, `34567` by default. The first OpenCode instance to start claims it; any other instance waits and retries every 15 seconds. Change it in the plugin options if something else on your machine already owns that port.
