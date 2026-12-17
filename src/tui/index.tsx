import { Plugin } from "@opencode/plugin/tui"
import { createEffect } from "solid-js"
import open from "open"
import { randomUUID } from "node:crypto"
import type { DiffRenderable, ScrollBoxRenderable } from "@opentui/core"
import { pathToFiletype } from "@opentui/core"
import { getUncommittedDiff, type DiffFile, type DiffResult } from "../core/diff.js"
import { appendHistory, type ReviewNote, type Severity } from "../core/notes.js"
import { buildAgentReviewPrompt, buildReviewPrompt } from "../core/prompt.js"
import { HEARTBEAT_MS } from "../server/hub.js"
import {
  fileView,
  fileStat,
  buildLines,
  anchorLabel,
  clampCursor,
  fileJumpIndex,
  selectionBounds,
  globalRow,
} from "./logic.js"

interface RvState {
  open: boolean
  dialogOpen: boolean
  directory: string
  sessionID?: string
  projectID?: string
  files: FileView[]
  lines: NoteableLine[]
  untracked: string[]
  cursor: number
  anchor: number | null
  notes: ReviewNote[]
  status: string
}

const SEVERITIES: Severity[] = ["must", "suggestion", "question"]

export default Plugin.define({
  id: "opencode-review-assistant",
  setup(ctx) {
    const [state, update] = ctx.storage.memory<RvState>("rv", {
      initial: {
        open: false,
        dialogOpen: false,
        directory: "",
        files: [],
        lines: [],
        untracked: [],
        cursor: 0,
        anchor: null,
        notes: [],
        status: "",
      },
    })

    const instanceId = `${process.pid}-${randomUUID()}`
    const beat = (): void => {
      const port = typeof ctx.options?.port === "number" ? ctx.options.port : 34567
      fetch(`http://127.0.0.1:${port}/api/instances`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ directory: ctx.location.directory, id: instanceId }),
      }).catch(() => {
        // hub not up yet: the server part retries the port until it owns it
      })
    }
    beat()
    const beatTimer = setInterval(beat, HEARTBEAT_MS)

    const diffRefs: Array<DiffRenderable | undefined> = []
    let scrollRef: ScrollBoxRenderable | undefined
    let lastClick: number | null = null

    const theme = ctx.theme as unknown as Record<string, unknown>
    const selColor = (theme.accent as string) ?? "#58a6ff"
    const noteColors: Record<Severity, string> = {
      must: "#f85149",
      suggestion: (theme.warning as string) ?? "#d29922",
      question: "#58a6ff",
    }

    function sessionIdOf(raw: unknown): string {
      const o = raw as Record<string, unknown>
      const inner = o?.data as Record<string, unknown> | undefined
      const id = typeof inner?.id === "string" ? inner.id : typeof o?.id === "string" ? o.id : ""
      if (id.length === 0) throw Error("session.create returned no id")
      return id
    }

    function lineLabel(index: number): string {
      return anchorLabel(state.lines, index, state.anchor)
    }

    function noteSuffix(index: number): string {
      const line = state.lines[index]
      if (!line) return ""
      const count = state.notes.filter((n) => n.file === line.path).length
      return count > 0 ? ` (${count} ${count === 1 ? "note" : "notes"} in file)` : ""
    }

    function applyHighlights() {
      const { from, to } = selectionBounds(state.cursor, state.anchor)
      state.files.forEach((file, fileIndex) => {
        const ref = diffRefs[fileIndex]
        if (!ref) return
        ref.clearAllLineColors()
        for (const note of state.notes) {
          if (note.file !== file.path) continue
          for (let line = note.lineStart; line <= note.lineEnd; line++) {
            const row = file.rowByNewLine.get(line)
            if (row !== undefined) ref.setLineColor(row, noteColors[note.severity])
          }
        }
        const start = state.lines[from]
        const end = state.lines[to]
        if (start && end && start.fileIndex === fileIndex && end.fileIndex === fileIndex) {
          ref.highlightLines(start.row, end.row, selColor)
        }
      })
      const cursor = state.lines[state.cursor]
      if (cursor && state.lines.length > 0) {
        const global = globalRow(state.files, cursor)
        if (scrollRef) scrollRef.scrollTop = Math.max(0, global - 5)
      }
    }

    function move(delta: number) {
      if (!state.lines.length) return
      const next = clampCursor(state.lines.length, state.cursor, delta)
      update((d) => {
        d.cursor = next
        d.status = lineLabel(next) + noteSuffix(next)
      })
    }

    function jumpFile(delta: number) {
      if (!state.lines.length) return
      const current = state.lines[state.cursor]
      if (!current) return
      const next = fileJumpIndex(state.lines, state.cursor, delta)
      update((d) => {
        d.cursor = next
        d.status = lineLabel(next) + noteSuffix(next)
      })
    }

    async function addNote() {
      const line = state.lines[state.cursor]
      if (!line || state.dialogOpen) return
      const { from, to } = selectionBounds(state.cursor, state.anchor)
      const editing = state.notes.findIndex(
        (n) => n.file === line.path && line.newLine >= n.lineStart && line.newLine <= n.lineEnd,
      )
      const target = editing >= 0 ? state.notes[editing] : undefined
      update((d) => {
        d.dialogOpen = true
      })
      const text = await ctx.ui.dialog.prompt({
        title: `note for ${lineLabel(state.cursor)}${target ? " — editing" : ""}`,
        placeholder: "what should change here?",
        value: target?.note,
      })
      if (text === undefined || text.trim().length === 0) {
        update((d) => {
          d.dialogOpen = false
        })
        return
      }
      const severity =
        (await ctx.ui.dialog.select<Severity>({
          title: "severity",
          options: SEVERITIES.map((s) => ({ title: s, value: s })),
          current: target ? target.severity : "suggestion",
        })) ?? (target ? target.severity : "suggestion")
      update((d) => {
        const start = d.lines[from]!
        const end = d.lines[to]!
        const excerpt = state.lines
          .slice(from, to + 1)
          .map((l) => l.text)
          .join(" / ")
          .slice(0, 200)
        if (target) {
          const chosen = d.notes[editing]
          if (chosen) {
            chosen.note = text.trim()
            chosen.severity = severity
            chosen.excerpt = excerpt
            d.status = "note updated"
          }
        } else {
          d.notes.push({
            file: line.path,
            lineStart: start.newLine,
            lineEnd: end.newLine,
            note: text.trim(),
            severity,
            hunkHeader: line.hunk,
            excerpt,
          })
          d.status = `${d.notes.length} notes`
        }
        d.anchor = null
        d.dialogOpen = false
      })
    }

    async function listNotes() {
      if (!state.notes.length) {
        ctx.ui.toast.show({ title: "rv", message: "no notes yet — press a on a line", variant: "info" })
        return
      }
      update((d) => {
        d.dialogOpen = true
      })
      const index = await ctx.ui.dialog.select<number>({
        title: "Notes (Enter to select)",
        options: state.notes.map((n, i) => ({
          title: `[${n.severity}] ${n.file}:${n.lineStart === n.lineEnd ? n.lineStart : `${n.lineStart}-${n.lineEnd}`} — ${n.note.slice(0, 60)}`,
          value: i,
        })),
      })
      const note = index === undefined ? undefined : state.notes[index]
      if (!note) {
        update((d) => {
          d.dialogOpen = false
        })
        return
      }
      const anchor = `${note.file}:${note.lineStart === note.lineEnd ? note.lineStart : `${note.lineStart}-${note.lineEnd}`}`
      const action = await ctx.ui.dialog.select<string>({
        title: `[${note.severity}] ${anchor}`,
        options: [
          { title: "jump to line", value: "jump" },
          { title: `edit note (now: ${note.note.slice(0, 40)})`, value: "edit" },
          { title: `cycle severity (now: ${note.severity})`, value: "cycle" },
          { title: "remove note", value: "remove" },
          { title: "back", value: "back" },
        ],
      })
      if (action === "jump") {
        const idx = state.lines.findIndex((l) => l.path === note.file && l.newLine === note.lineStart)
        update((d) => {
          if (idx >= 0) {
            d.cursor = idx
            d.anchor = null
            d.status = lineLabel(idx) + noteSuffix(idx)
          }
          d.dialogOpen = false
        })
        return
      }
      if (action === "edit") {
        const edited = await ctx.ui.dialog.prompt({
          title: `edit note for ${anchor}`,
          value: note.note,
        })
        update((d) => {
          if (edited !== undefined && edited.trim().length > 0) {
            const chosen = d.notes[index]
            if (chosen) chosen.note = edited.trim()
            d.status = "note updated"
          }
          d.dialogOpen = false
        })
        return
      }
      update((d) => {
        if (action === "cycle") {
          const chosen = d.notes[index]
          if (chosen) {
            chosen.severity = SEVERITIES[(SEVERITIES.indexOf(chosen.severity) + 1) % SEVERITIES.length]
            d.status = `severity: ${chosen.severity}`
          }
        } else if (action === "remove") {
          d.notes.splice(index, 1)
          d.status = `${d.notes.length} notes`
        }
        d.dialogOpen = false
      })
    }

    async function launchAgentReview() {
      if (state.dialogOpen) return
      await ctx.data.location.agent.sync(ctx.location ?? undefined)
      const agents = (ctx.data.location.agent.list(ctx.location ?? undefined) ?? [])
        .filter((a) => !a.hidden && a.mode === "subagent")
      if (!agents.length) {
        ctx.ui.toast.show({ title: "rv", message: "no subagent-mode agents configured", variant: "warning" })
        return
      }
      update((d) => {
        d.dialogOpen = true
      })
      const agent = await ctx.ui.dialog.select<string>({
        title: "launch agent review",
        options: agents.map((a) => ({ title: a.name ?? a.id, description: a.description, value: a.id })),
      })
      update((d) => {
        d.dialogOpen = false
      })
      if (!agent) return
      const prompt = state.notes.length
        ? buildReviewPrompt(state.notes, state.files.length)
        : buildAgentReviewPrompt(state.files.length)
      const created = await ctx.client.session.create({
        ...(state.sessionID ? { parentID: state.sessionID } : {}),
        agent,
        title: "rv review",
        location: { directory: state.directory },
      })
      const childID = sessionIdOf(created)
      await ctx.client.session.prompt({ sessionID: childID, text: prompt })
      if (state.notes.length) {
        await appendHistory(state.directory, state.notes, childID).catch(() => undefined)
      }
      ctx.ui.toast.show({ title: "rv", message: `launched ${agent} review`, variant: "success" })
    }

    async function send() {
      if (!state.notes.length || state.dialogOpen) return
      const sessions = ctx.data.session
        .list()
      const projectID = state.projectID
      const candidates = sessions.filter((s) => !s.parentID && (!projectID || s.projectID === projectID))
      if (!candidates.length) {
        ctx.ui.toast.show({ title: "rv", message: "no sessions to send to", variant: "warning" })
        return
      }
      update((d) => {
        d.dialogOpen = true
      })
      const target = await ctx.ui.dialog.select<string>({
        title: "send notes to session",
        options: candidates.map((s) => ({
          title: s.title ?? "untitled session",
          description: s.id,
          value: s.id,
        })),
        current: state.sessionID,
      })
      update((d) => {
        d.dialogOpen = false
      })
      if (!target) return
      const prompt = buildReviewPrompt(state.notes, state.files.length)
      await ctx.client.session.prompt({ sessionID: target, text: prompt })
      await appendHistory(state.directory, state.notes, target).catch((e) => {
        ctx.ui.toast.show({ title: "rv", message: `history write failed: ${String(e)}`, variant: "error" })
      })
      ctx.ui.toast.show({
        title: "rv",
        message: `sent ${state.notes.length} notes to ${target.slice(0, 16)}`,
        variant: "success",
      })
      close()
    }

    async function refreshDiff() {
      if (state.dialogOpen) return
      update((d) => {
        d.status = "refreshing diff…"
      })
      const diff = await getUncommittedDiff(state.directory)
      const files = diff.files.map(fileView)
      const lines = buildLines(files, diff.files)
      lastClick = null
      update((d) => {
        d.files = files
        d.lines = lines
        d.untracked = diff.untracked
        d.cursor = clampCursor(lines.length, d.cursor, 0)
        d.status = lines.length ? "diff refreshed" + noteSuffix(d.cursor) : "no uncommitted changes — working tree clean"
      })
    }

    async function clearAllNotes() {
      if (!state.notes.length) {
        ctx.ui.toast.show({ title: "rv", message: "no notes to clear", variant: "info" })
        return
      }
      update((d) => {
        d.dialogOpen = true
      })
      const yes = await ctx.ui.dialog.confirm({
        title: "clear all notes",
        message: `${state.notes.length} notes will be removed`,
        label: { confirm: "clear", cancel: "keep" },
      })
      update((d) => {
        if (yes) {
          d.notes = []
          d.status = "notes cleared"
        }
        d.dialogOpen = false
      })
    }

    async function openHub() {
      const port = typeof ctx.options?.port === "number" ? ctx.options.port : 34567
      await open(`http://127.0.0.1:${port}/`)
    }

    function close() {
      const sessionID = state.sessionID
      update((d) => {
        d.open = false
        d.anchor = null
        d.status = ""
      })
      ctx.ui.router.navigate(sessionID ? { type: "session", sessionID } : { type: "home" })
    }

    async function open() {
      const route = ctx.ui.router.current()
      const sessionID = route.type === "session" ? route.sessionID : undefined
      const directory = ctx.location?.directory ?? ctx.data.location.default().directory
      update((d) => {
        d.open = true
        d.dialogOpen = false
        d.directory = directory
        d.sessionID = sessionID
        d.files = []
        d.lines = []
        d.untracked = []
        d.cursor = 0
        d.anchor = null
        d.notes = []
        d.status = "loading diff…"
      })
      ctx.ui.router.navigate({ type: "plugin", name: "review" })
      let diff: DiffResult
      try {
        diff = await getUncommittedDiff(directory)
      } catch (e) {
        ctx.ui.toast.show({ title: "rv", message: e instanceof Error ? e.message : String(e), variant: "error" })
        close()
        return
      }
      if (!diff.files.length && !diff.untracked.length) {
        update((d) => {
          d.status = "no uncommitted changes — working tree clean"
        })
        return
      }
      const files = diff.files.map(fileView)
      const lines = buildLines(files, diff.files)
      lastClick = null
      const projectID = sessionID ? ctx.data.session.get(sessionID)?.projectID : undefined
      update((d) => {
        d.projectID = projectID
        d.files = files
        d.lines = lines
        d.untracked = diff.untracked
        d.status = lines.length ? lineLabel(0) + noteSuffix(0) : ""
      })
    }

    const unregisterRoute = ctx.ui.router.register({
      name: "review",
      render: () => {
        createEffect(() => {
          if (state.open) applyHighlights()
        })
        // component-scoped: the layer lives exactly as long as the page does
        ctx.keymap.layer(panelLayer)
        return (
          <box style={{ flexDirection: "column", height: "100%", width: "100%" }}>
            <box style={{ flexDirection: "row", paddingBottom: 0 }}>
              <text style={{ color: selColor }}>
                rv — uncommitted changes ({state.files.length} files, {state.lines.length} note-able lines)
              </text>
            </box>
            <scrollbox
              ref={(el: ScrollBoxRenderable) => {
                scrollRef = el
              }}
              style={{ height: "100%", width: "100%" }}
            >
              {state.files.length === 0 ? (
                <box style={{ flexDirection: "column", width: "100%" }}>
                  <text style={{ color: selColor }}>No uncommitted changes — the working tree is clean.</text>
                  <text style={{ color: "#8b949e" }}>R refresh · w web hub · q close</text>
                </box>
              ) : state.files.map(
                (file, fileIndex) => (
                  <box
                    style={{ flexDirection: "column", width: "100%" }}
                    onMouseUp={(ev) => {
                      if (ev.button !== 0 || ev.isDragging) return
                      const ref = diffRefs[fileIndex]
                      const view = state.files[fileIndex]
                      if (!ref || !view) return
                      const local = ev.y - ref.screenY
                      if (local < 0 || local >= view.rows.length) {
                        ctx.ui.toast.show({ title: "rv", message: `no noteable line there (y=${ev.y}, local=${local}, rows=${view.rows.length})`, variant: "info" })
                        return
                      }
                      const row = view.rows[local]
                      if (row.newLine === undefined) {
                        ctx.ui.toast.show({ title: "rv", message: "hunk header — click a code line", variant: "info" })
                        return
                      }
                      const idx = state.lines.findIndex((l) => l.fileIndex === fileIndex && l.newLine === row.newLine)
                      if (idx < 0) return
                      update((d) => {
                        d.anchor = lastClick !== null && lastClick !== idx && state.lines[lastClick]?.fileIndex === fileIndex ? lastClick : null
                        d.cursor = idx
                        d.status = lineLabel(idx) + noteSuffix(idx)
                      })
                      lastClick = idx
                    }}
                  >
                    <text style={{ color: selColor, backgroundColor: "#161b22" }}>{file.path + (file.untracked ? " ?" : "") + fileStat(file)}</text>
                    <diff
                      diff={file.text}
                      view={"unified"}
                      wrapMode={"none"}
                      showLineNumbers={true}
                      filetype={pathToFiletype(file.path)}
                      ref={(el: DiffRenderable) => {
                        diffRefs[fileIndex] = el
                      }}
                    />
                  </box>
                ),
              )}
            </scrollbox>
            <box style={{ flexDirection: "column" }}>
              <box style={{ width: "100%" }}>
                <text style={{ color: noteColors.suggestion }}>{state.status}</text>
              </box>
              <box style={{ width: "100%" }}>
                <text>j/k move · click select · n/p file · v range · u clear · a note · l list · r agent · s send · R refresh · C clear · w web · q close</text>
              </box>
            </box>
          </box>
        )
      },
    })

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "rv.open",
          title: "Review uncommitted changes",
          description: "diff + line notes in a fullscreen panel",
          palette: true,
          slash: { name: "rv" },
          run: () => {
            open().catch((e) => {
              ctx.ui.toast.show({ title: "rv", message: String(e), variant: "error" })
            })
          },
        },
      ],
    }))

    const panelLayer = () => ({
      enabled: () => state.open && !state.dialogOpen,
      commands: [
        { id: "rv.down", bind: "down", run: () => move(1) },
        { id: "rv.up", bind: "up", run: () => move(-1) },
        { id: "rv.j", bind: "j", run: () => move(1) },
        { id: "rv.k", bind: "k", run: () => move(-1) },
        { id: "rv.nextFile", bind: "n", run: () => jumpFile(1) },
        { id: "rv.prevFile", bind: "p", run: () => jumpFile(-1) },
        { id: "rv.clear", bind: "u", run: () => update((d) => { d.anchor = null; d.status = lineLabel(d.cursor) + noteSuffix(d.cursor) }) },
        {
          id: "rv.visual",
          bind: "v",
          title: "toggle range selection",
          run: () =>
            update((d) => {
              d.anchor = d.anchor === null ? d.cursor : null
              d.status = d.anchor === null ? lineLabel(d.cursor) + noteSuffix(d.cursor) : `range from ${lineLabel(d.cursor)}`
            }),
        },
        {
          id: "rv.note",
          bind: "a",
          run: () => {
            addNote().catch((e) => {
              update((d) => {
                d.dialogOpen = false
              })
              ctx.ui.toast.show({ title: "rv", message: String(e), variant: "error" })
            })
          },
        },
        {
          id: "rv.list",
          bind: "l",
          run: () => {
            listNotes().catch((e) => {
              update((d) => {
                d.dialogOpen = false
              })
              ctx.ui.toast.show({ title: "rv", message: String(e), variant: "error" })
            })
          },
        },
        {
          id: "rv.agent",
          bind: "r",
          run: () => {
            launchAgentReview().catch((e) => {
              update((d) => {
                d.dialogOpen = false
              })
              ctx.ui.toast.show({ title: "rv", message: String(e), variant: "error" })
            })
          },
        },
        {
          id: "rv.send",
          bind: "s",
          run: () => {
            send().catch((e) => {
              update((d) => {
                d.dialogOpen = false
              })
              ctx.ui.toast.show({ title: "rv", message: String(e), variant: "error" })
            })
          },
        },
        { id: "rv.refresh", bind: "R", run: () => { refreshDiff().catch((e) => ctx.ui.toast.show({ title: "rv", message: String(e), variant: "error" })) } },
        { id: "rv.clearNotes", bind: "C", run: () => { clearAllNotes().catch((e) => ctx.ui.toast.show({ title: "rv", message: String(e), variant: "error" })) } },
        { id: "rv.web", bind: "w", run: () => openHub().catch((e) => ctx.ui.toast.show({ title: "rv", message: String(e), variant: "error" })) },
        { id: "rv.close", bind: "q", run: () => close() },
        { id: "rv.escape", bind: "escape", run: () => close() },
      ],
    })

    return () => {
      unregisterRoute()
      clearInterval(beatTimer)
      diffRefs.length = 0
    }
  },
})
