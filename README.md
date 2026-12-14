# opencode-review-assistant

OpenCode plugin that adds a `/rv` command: review your uncommitted changes in a browser page, attach line-anchored notes to the diff, and send them to the current OpenCode session as one prompt the agent acts on.

## Requirements

- OpenCode v2 or newer
- Bun (for development only)

## Install

Add the plugin to your `opencode.json`:

```json
{ "plugin": ["opencode-review-assistant"] }
```

## Usage

1. Make some uncommitted changes, then run `/rv` inside an OpenCode session.
2. The review page opens in your browser; the URL is also printed to the OpenCode log.
3. Click a diff line, write a note, pick a severity: `must`, `suggestion` or `question`.
4. Hit **Send** — the notes become a single prompt in the current session. The agent applies the fixes in the working tree; it does not commit.

The page binds to `127.0.0.1` on a random port and requires a token embedded in the URL, so other local processes cannot inject prompts. Notes anchor to new-side line numbers of the diff. Every send is appended to `.opencode-review/history.jsonl` for review history. Untracked files are listed for awareness but carry no line notes yet.

## Development

```bash
bun install
bun test
bun run typecheck
bun run build
```

`bun run build` emits the plugin entrypoints to `dist/` (`./v2` server part, `./tui` TUI part). To try a local build, point your plugin config at this checkout and restart OpenCode.

## Releasing

Releases publish to npm automatically. Bump `version` in `package.json`, push tag `vX.Y.Z`, and create a GitHub Release for it. The release workflow typechecks, tests, builds, verifies the tag matches `package.json` and runs `npm publish --provenance`. It requires an `NPM_TOKEN` repository secret with publish rights for the `opencode-review-assistant` package.

## Status

Phase 0 walking skeleton: the server part registers `/rv`, serves the review page and injects the notes prompt; the TUI part is a load-proof only — the in-TUI review panel is phase 1. See `docs/plan.md` for the roadmap.
