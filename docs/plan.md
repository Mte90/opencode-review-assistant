# /rv — OpenCode Review Assistant: plan

## Goal

An OpenCode plugin adding a `/rv` command: review uncommitted changes with line-anchored notes, then send the notes to the current session as a prompt the agent acts on. Two frontends: an in-TUI review panel (phase 1) and a local web page (phase 0), sharing one notes model. A CI pipeline checks every push and publishes the package to npm on every release.

## Key findings (evidence base)

- The host is OpenCode v2 (v2.5.1 installed); V1 plugins do not load on V2. The V2 contract, pinned from the installed `@opencode-ai/plugin` types and the working `opencode-pty` plugin: default-export `{ id, setup }`, register commands via `ctx.command.transform((draft) => draft.add({ name, description, execute }))`, inject prompts via `ctx.session.prompt({ sessionID, text })`.
- The TUI is OpenTUI/Solid and plugin-extensible: `TuiPluginModule` (`{ id, tui }`) with `api.ui.toast`, dialog components, keymap layers, theme diff colors and `api.client` (full SDK). TUI parts load via the package `./tui` export.
- The server part runs in the host's Bun process, so it can start its own HTTP listener (`Bun.serve`) — proven by `opencode-pty` — and open the browser via the `open` package.
- The built-in `/review` already exists (AI-only review of the diff). `/rv` differentiates as the human-in-the-loop, line-anchored flow; phase 3 composes the two (AI pre-annotations, human triage).
- Prior art: unified diff is the proven default; anchor notes to new-side file+line carrying hunk header + excerpt (survives line shifts — Zed proposal #54663 is this exact feature); severity labels; never auto-commit — the agent applies, the human commits. Closest product, Macroscope CLI, is AI-findings→autofix with no human line notes.

## Architecture

```mermaid
flowchart LR
    subgraph Host["opencode v2 (Bun server + OpenTUI)"]
        S["Server part - /rv via command.transform - git diff -> hunks - Bun.serve web page (127.0.0.1 + token) - session.prompt injection"]
        T["TUI part - review panel (phase 1)"]
        W["Local web page - diff + line notes + severity + send"]
        C[("Shared core - diff parsing - notes model - prompt builder")]
        A["Agent session - fixes the noted lines"]
    end
    S --> C
    T --> C
    W --> S
    S -.->|session.prompt| A
```

Components:

- `src/core/` — git diff acquisition (`git diff HEAD`, untracked list), unified-diff parsing into line-anchored hunks, notes model with strict boundary validation, prompt builder (severity-ordered, `file:line` + hunk header + excerpt, "do not commit" instruction).
- `src/server/` — V2 server part: registers `/rv`, serves the review page on `127.0.0.1:<random>` behind a random token (timing-safe comparison), injects the notes prompt into the invoking session, appends history to `.opencode-review/history.jsonl`.
- `src/tui/` — TUI part: phase 0 is a load-proof toast; phase 1 replaces it with the fullscreen review panel (OpenTUI/Solid JSX, theme diff colors, `j/k` line nav, `a` add-note, severity select, send via `api.client`).

## Decisions

1. TUI surface: V2 TUI part panel API (native, in-TUI). Fallback if the API churns: standalone TUI bin in a second terminal.
2. Notes state: file store (`.opencode-review/`) — survives restarts, shared by both parts, review history for free. RPC-part contract is a later option.
3. Send payload: direct `session.prompt` in phase 0; the prompt-box prefill (user edits before send) is the phase 1 default.
4. Packaging: one npm package, `./v2` (server) and `./tui` entrypoints, mirroring `opencode-pty`.

## CI and publishing

- `ci.yml`: on every push to `main` and every PR — `bun install --frozen-lockfile`, typecheck, `bun test`, build.
- `release.yml`: on every published GitHub Release — same checks, then a guard that the release tag `vX.Y.Z` equals `package.json` `version`, then `npm publish --access public --provenance` (OIDC `id-token: write`) using the `NPM_TOKEN` repository secret. `bun publish` lacks `--provenance` (checked: bun 1.3.12), hence npm CLI for the publish step.
- Release procedure: bump `version` in `package.json`, push tag `vX.Y.Z`, create the GitHub Release; the workflow publishes.

## Roadmap

- Phase 0 (done): walking skeleton — server part with `/rv`, review web page, notes→prompt injection, core modules with tests, CI + release workflows, TUI load-proof.
- Phase 1: in-TUI review panel (OpenTUI/Solid JSX: fullscreen diff, line cursor, add-note dialog, severity, send; prompt-box prefill option), verified live in the TUI.
- Phase 2: web UI upgrade (SolidJS, session picker, resolve/dismiss states, note threading), `xdg-open` fallbacks, auth hardening review.
- Phase 3: AI pre-annotations with human triage, verify-fixes mode (re-diff and mark notes resolved/shifted/missing), session-diff mode (review the agent's changes), project checklist injection, markdown report export.

## Risks

- V2 API churn (docs track the dev branch; two TUI API generations exist) — pin to installed types, contract tests, smoke-test before releases.
- The local web endpoint is an injection surface for local processes — `127.0.0.1` bind, random port, random token, timing-safe comparison, structured-notes-only POST.
- Anchor drift when lines shift — new-side line + hunk header + quoted excerpt; the agent relocates.
- No auto-commit anywhere — the agent applies fixes; committing stays human.
