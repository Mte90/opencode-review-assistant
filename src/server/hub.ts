import { randomUUID } from "node:crypto"
import { getUncommittedDiff, type DiffResult } from "../core/diff.js"
import { appendHistory, parseNotesPayload, type ReviewNote } from "../core/notes.js"
import { buildReviewPrompt, buildAgentReviewPrompt } from "../core/prompt.js"

const DEFAULT_PORT = 34567
export const HEARTBEAT_MS = 10_000
const EXPIRY_MS = 30_000

type ApiRunner = (args: string[]) => Promise<unknown>

interface SessionSummary {
  id: string
  title: string
  updated: number
}

interface InstanceEntry {
  directory: string
  ids: Map<string, number>
}

// live registry: each open TUI heartbeats its project; entries expire 30 s after the last beat
const instances = new Map<string, InstanceEntry>()

const spawnRunner: ApiRunner = async (args) => {
  const proc = Bun.spawn(["opencode", "api", ...args], { stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) {
    throw Error(`opencode api ${args[0]} failed (exit ${code}): ${stderr.trim().slice(0, 300)}`)
  }
  return JSON.parse(stdout)
}

let apiRunner: ApiRunner = spawnRunner

export function setApiRunnerForTests(runner?: ApiRunner): void {
  apiRunner = runner ?? spawnRunner
}

function register(directory: string, id: string): void {
  let entry = instances.get(directory)
  if (!entry) {
    entry = { directory, ids: new Map() }
    instances.set(directory, entry)
  }
  entry.ids.set(id, Date.now())
}

export async function startHub(options: { port?: unknown }): Promise<() => void> {
  const port = typeof options.port === "number" && Number.isInteger(options.port) && options.port > 0
    ? options.port
    : DEFAULT_PORT

  let server: Bun.Server<undefined> | undefined
  let disposed = false
  let retryTimer: ReturnType<typeof setInterval> | undefined

  const tryBind = async (): Promise<void> => {
    if (server || disposed) return
    try {
      server = Bun.serve({ hostname: "127.0.0.1", port, fetch: handle })
      console.log(`[opencode-review-assistant] web hub: http://127.0.0.1:${port}/`)
    } catch {
      // port busy: another opencode instance already hosts the hub; retry until it frees
      if (!retryTimer) {
        console.warn(`[opencode-review-assistant] port ${port} busy — another instance hosts the web hub; retrying`)
        retryTimer = setInterval(() => {
          tryBind().catch((e) => console.error("[opencode-review-assistant] hub retry:", e))
        }, 15000)
      }
    }
  }

  await tryBind()

  return () => {
    disposed = true
    if (retryTimer) clearInterval(retryTimer)
    server?.stop(true)
  }
}

export function prune(now: number = Date.now()): void {
  for (const [directory, entry] of instances) {
    for (const [id, at] of entry.ids) {
      if (now - at > EXPIRY_MS) entry.ids.delete(id)
    }
    if (entry.ids.size === 0) instances.delete(directory)
  }
}

export async function handle(req: Request): Promise<Response> {
  try {
    const url = new URL(req.url)
    if (req.method === "GET" && url.pathname === "/") return new Response(hubPage(), { headers: { "content-type": "text/html; charset=utf-8" } })
    if (req.method === "GET" && url.pathname === "/api/projects") return await projects()
    if (req.method === "POST" && url.pathname === "/api/instances") return await registerInstance(req)
    if (req.method === "GET" && url.pathname === "/api/sessions") return await sessions(url)
    if (req.method === "GET" && url.pathname === "/api/diff") return await diff(url)
    if (req.method === "GET" && url.pathname === "/api/agents") return await agents(url)
    if (req.method === "POST" && url.pathname === "/api/launch") return await launch(req)
    if (req.method === "POST" && url.pathname === "/api/send") return await send(req)
    return new Response("not found", { status: 404 })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error("[opencode-review-assistant] hub:", msg)
    return Response.json({ error: msg }, { status: 500 })
  }
}

async function registerInstance(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const directory = body ? (typeof body.directory === "string" ? body.directory : "") : ""
  const id = body ? (typeof body.id === "string" ? body.id : "") : ""
  if (directory.length === 0 || id.length === 0) return Response.json({ error: "missing directory or id" }, { status: 400 })
  register(directory, id)
  return Response.json({ ok: true })
}

async function projects(): Promise<Response> {
  prune()
  const out = [...instances.values()]
    .map((entry) => ({
      directory: entry.directory,
      instances: entry.ids.size,
      lastBeat: Math.max(...entry.ids.values()),
    }))
    .sort((a, b) => b.lastBeat - a.lastBeat)
  return Response.json({ ok: true, projects: out })
}

async function sessions(url: URL): Promise<Response> {
  const directory = url.searchParams.get("directory") ?? ""
  if (directory.length === 0) return Response.json({ error: "missing directory" }, { status: 400 })
  const out = await listSessions(directory)
  return Response.json({ ok: true, sessions: out })
}

function gitErrorResponse(e: unknown): Response {
  return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
}

async function diff(url: URL): Promise<Response> {
  const directory = url.searchParams.get("directory") ?? ""
  if (directory.length === 0) return Response.json({ error: "missing directory" }, { status: 400 })
  let result: DiffResult
  try {
    result = await getUncommittedDiff(directory)
  } catch (e) {
    return gitErrorResponse(e)
  }
  return Response.json({ ok: true, files: result.files, untracked: result.untracked })
}

async function send(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body) return Response.json({ error: "invalid body" }, { status: 400 })
  let notes: ReviewNote[]
  try {
    notes = parseNotesPayload(body.notes)
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
  }
  const directory = typeof body.directory === "string" ? body.directory : ""
  const target = typeof body.sessionID === "string" ? body.sessionID : ""
  if (directory.length === 0) return Response.json({ error: "missing directory" }, { status: 400 })
  if (target.length === 0) return Response.json({ error: "missing sessionID — pick a session" }, { status: 400 })
  const known = await listSessions(directory)
  if (!known.some((s) => s.id === target)) {
    return Response.json({ error: "unknown session — pick one from the list" }, { status: 400 })
  }
  let changedFiles: number
  try {
    changedFiles = (await getUncommittedDiff(directory)).files.length
  } catch (e) {
    return gitErrorResponse(e)
  }
  const prompt = buildReviewPrompt(notes, changedFiles)
  await opencodeApi(["session.prompt", "--param", `sessionID=${target}`, "--data", JSON.stringify({ text: prompt })])
  await appendHistory(directory, notes, target)
  return Response.json({ ok: true, sent: notes.length, sessionID: target })
}

async function agents(url: URL): Promise<Response> {
  const directory = url.searchParams.get("directory") ?? ""
  if (directory.length === 0) return Response.json({ error: "missing directory" }, { status: 400 })
  return Response.json({ ok: true, agents: await listAgents(directory) })
}

async function launch(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body) return Response.json({ error: "invalid body" }, { status: 400 })
  const directory = typeof body.directory === "string" ? body.directory : ""
  const agent = typeof body.agent === "string" ? body.agent : ""
  const parentID = typeof body.parentID === "string" ? body.parentID : ""
  if (directory.length === 0) return Response.json({ error: "missing directory" }, { status: 400 })
  if (agent.length === 0) return Response.json({ error: "missing agent — pick one" }, { status: 400 })
  const known = await listAgents(directory)
  if (!known.some((a) => a.id === agent)) {
    return Response.json({ error: "unknown agent — pick one from the list" }, { status: 400 })
  }
  let changedFiles: number
  try {
    changedFiles = (await getUncommittedDiff(directory)).files.length
  } catch (e) {
    return gitErrorResponse(e)
  }
  let prompt: string
  let notes: ReviewNote[] | undefined
  if (Array.isArray(body.notes) && body.notes.length > 0) {
    try {
      notes = parseNotesPayload(body.notes)
    } catch (e) {
      return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
    }
    prompt = buildReviewPrompt(notes, changedFiles)
  } else {
    prompt = buildAgentReviewPrompt(changedFiles)
  }
  const created = unwrap(await opencodeApi([
    "session.create",
    "--data",
    JSON.stringify({ ...(parentID ? { parentID } : {}), agent, title: "rv review", location: { directory } }),
  ])) as Record<string, unknown>
  const childID = typeof created.id === "string" ? created.id : ""
  if (childID.length === 0) return Response.json({ error: "session.create returned no id" }, { status: 500 })
  await opencodeApi(["session.prompt", "--param", `sessionID=${childID}`, "--data", JSON.stringify({ text: prompt })])
  if (notes) await appendHistory(directory, notes, childID)
  return Response.json({ ok: true, sessionID: childID, agent })
}

async function listAgents(directory: string): Promise<Array<{ id: string; name: string; description: string }>> {
  const raw = unwrap(await opencodeApi(["agent.list", "--param", `location[directory]=${directory}`]))
  const list = Array.isArray(raw) ? raw : []
  return list
    .map((a) => {
      const o = a as Record<string, unknown>
      return {
        id: typeof o.id === "string" ? o.id : "",
        name: typeof o.name === "string" && o.name.length > 0 ? o.name : typeof o.id === "string" ? o.id : "",
        description: typeof o.description === "string" ? o.description : "",
        mode: typeof o.mode === "string" ? o.mode : "",
        hidden: o.hidden === true,
      }
    })
    .filter((a) => a.id.length > 0 && !a.hidden && a.mode === "subagent")
    .map(({ id, name, description }) => ({ id, name, description }))
}

async function listSessions(directory: string): Promise<SessionSummary[]> {
  const raw = unwrap(await opencodeApi(["session.list", "--param", `directory=${directory}`]))
  const list = Array.isArray(raw) ? raw : []
  return list
    .map((s) => {
      const o = s as Record<string, unknown>
      const time = (o.time as Record<string, unknown> | undefined) ?? {}
      return {
        id: typeof o.id === "string" ? o.id : "",
        title: typeof o.title === "string" && o.title.length > 0 ? o.title : "untitled session",
        updated: typeof time.updated === "number" ? time.updated : 0,
      }
    })
    .filter((s) => s.id.length > 0)
    .sort((a, b) => b.updated - a.updated)
    .slice(0, 50)
}

async function opencodeApi(args: string[]): Promise<unknown> {
  return apiRunner(args)
}

function unwrap(raw: unknown): unknown {
  if (raw !== null && typeof raw === "object" && "data" in raw) {
    return (raw as Record<string, unknown>).data
  }
  return raw
}

export function hubPage(): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>rv hub — opencode review assistant</title>
<style>
body{font-family:ui-monospace,monospace;background:#0d1117;color:#c9d1d9;margin:0}
header{padding:8px 16px;border-bottom:1px solid #30363d;display:flex;justify-content:space-between;align-items:baseline}
h1{font-size:16px;margin:0}
#banner{color:#f85149;font-size:13px}
#toolbar{padding:8px 16px;border-bottom:1px solid #30363d;display:flex;gap:12px;align-items:center;font-size:13px}
#hint{padding:4px 16px;border-bottom:1px solid #30363d;color:#8b949e;font-size:12px}
select{background:#0d1117;color:#c9d1d9;border:1px solid #30363d;padding:4px;max-width:420px}
main{padding:0 16px 140px}
section{margin-bottom:24px}
h2{font-size:13px;color:#58a6ff;margin:16px 0 4px}
.hunk-header{color:#8b949e;background:#161b22;padding:2px 8px;font-size:12px}
.line{display:flex;font-size:12px;line-height:1.5;white-space:pre-wrap}
.line .ln{width:3.5em;color:#484f58;text-align:right;padding-right:8px;flex:none;user-select:none}
.line .code{flex:1}
.tok-kw{color:#ff7b72}
.tok-str{color:#a5d6ff}
.tok-num{color:#79c0ff}
.tok-com{color:#8b949e;font-style:italic}
.tok-fn{color:#d2a8ff}
.tok-type{color:#ffa657}
.line.add{background:rgba(46,160,67,.15)}
.line.del{background:rgba(248,81,73,.15)}
.line.clickable{cursor:pointer}
.line.clickable:hover{outline:1px solid #58a6ff}
.line.sel{outline:1px solid #d29922;background:rgba(187,128,9,.2)}
.binary,.untracked{color:#8b949e;font-size:12px}
#notes{position:fixed;bottom:0;left:0;right:0;background:#161b22;border-top:1px solid #30363d;padding:8px 16px;max-height:40vh;overflow:auto}
#notelist{margin:4px 0;padding-left:20px;font-size:12px}
#notelist li{margin:2px 0}
#notelist button{margin-left:8px}
.sev-must{color:#f85149}
.sev-suggestion{color:#d29922}
.sev-question{color:#58a6ff}
#toolbar button{background:#21262d;border:1px solid #30363d;color:#c9d1d9;border-radius:6px;padding:4px 10px;cursor:pointer}
#toolbar button:hover{border-color:#8b949e}
#files h2.file-header{cursor:pointer;user-select:none;display:flex;align-items:center;gap:8px}
.stat{margin-left:auto;display:flex;gap:6px;font-size:12px}
.stat-add{color:#3fb950}
.stat-del{color:#f85149}
.file-note-badge{background:#30363d;color:#c9d1d9;border:1px solid #58a6ff;border-radius:10px;padding:0 6px;font-size:11px}
#noteform.editing{border-color:#58a6ff}
#result{display:block;margin-top:8px;padding:8px;border-radius:4px;font-size:13px;border-left:3px solid transparent;background:#161b22;color:#c9d1d9}
#result.sending{border-left-color:#58a6ff}
#result.success{border-left-color:#3fb950;color:#3fb950}
#result.error{border-left-color:#f85149;color:#f85149}
#clear-notes{background:transparent;color:#f85149;border:1px solid #f85149;border-radius:6px;padding:4px 10px;cursor:pointer}
#files h2.file-header:hover{color:#58a6ff}
#files section.collapsed>*:not(h2){display:none}
.untracked-mark{color:#d29922}
.line-has-note{position:relative;background-color:rgba(88,166,255,.05)}
.line-has-note::before{content:'';position:absolute;left:0;top:0;bottom:0;width:3px}
.note-must::before{background:#f85149}
.note-suggestion::before{background:#d29922}
.note-question::before{background:#58a6ff}
.sel{box-shadow:inset 0 0 0 1px #58a6ff}
.flash{box-shadow:inset 0 0 0 1px #d29922}
#hub-toast{position:fixed;bottom:16px;right:16px;background:#161b22;border:1px solid #238636;color:#c9d1d9;border-radius:6px;padding:8px 14px;opacity:0;transform:translateY(20px);transition:opacity .3s ease,transform .3s ease;pointer-events:none;z-index:50}
#hub-toast.show{opacity:1;transform:translateY(0)}
#hub-toast.error{border-color:#f85149}
@keyframes note-pop{0%{background:#30363d}100%{background:transparent}}
li.note-new{animation:note-pop 1s ease-out}
li.empty-state{list-style:none;color:#8b949e;font-size:12px;padding:8px 0}
@media (prefers-reduced-motion:reduce){#hub-toast{transition:none;transform:none}li.note-new{animation:none}}
#send{padding:6px 12px;background:#238636;color:#fff;border:none;border-radius:6px;cursor:pointer;margin-left:8px}
#send:disabled{opacity:.5;cursor:default}
#launch{padding:6px 12px;background:#8957e5;color:#fff;border:none;border-radius:6px;cursor:pointer;margin-left:8px}
#launch:disabled{opacity:.5;cursor:default}
#result{margin-left:8px;font-size:12px;color:#8b949e}
#noteform{position:fixed;bottom:44px;left:16px;right:16px;background:#161b22;border:1px solid #d29922;padding:8px;display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap;z-index:10;transition:bottom .2s ease-out;box-shadow:0 -4px 12px rgba(0,0,0,.5)}
#noteform textarea{flex:1;min-width:280px;height:48px;background:#0d1117;color:#c9d1d9;border:1px solid #30363d;padding:4px}
#noteform select,#noteform button{padding:4px 8px;background:#0d1117;color:#c9d1d9;border:1px solid #30363d}
#nf-file{font-size:12px;color:#d29922;flex-basis:100%}
#nf-hint{font-size:11px;color:#8b949e;flex-basis:100%}
</style>
</head>
<body>
<header><h1>rv hub — pick a project, review its uncommitted changes</h1><div id="banner"></div></header>
<div id="toolbar">
  <label>project <select id="project"></select></label>
  <label>session <select id="session"></select></label>
  <label>agent <select id="agent"></select></label>
  <button id="refresh" type="button">Refresh diff</button>
  <button id="collapse-all" type="button">Collapse all</button>
</div>
<div id="hint">Click a line to select. Click another to set range. Press Enter or Add to save.</div>
<main id="files"><p style="color:#8b949e">loading projects…</p></main>
<form id="noteform" hidden>
  <span id="nf-file"></span>
  <select id="nf-severity">
    <option value="must">must</option>
    <option value="suggestion" selected>suggestion</option>
    <option value="question">question</option>
  </select>
  <textarea id="nf-text" placeholder="note for this line or range"></textarea>
  <button id="nf-add" type="button">Add note</button>
  <button id="nf-cancel" type="button">Cancel</button>
  <span id="nf-hint">click another line to extend the range · saved notes mark their lines in the diff</span>
</form>
<aside id="notes">
  <ol id="notelist"></ol>
  <button id="send" disabled>Send notes to OpenCode</button>
  <button id="launch" disabled>Launch agent review</button>
  <button id="clear-notes" type="button" hidden>Clear all</button>
  <span id="result"></span>
</aside>
<div id="hub-toast"></div>
<script>
var notes = [];
var pending = null;
var editIndex = -1;
var rows = [];
var directory = '';
var collapsed = new Set();
var filePaths = [];
var lastDiff = '';
var lastFiles = [];
var diffInFlight = false;
var form = document.getElementById('noteform');
var sessionSelect = document.getElementById('session');
var agentSelect = document.getElementById('agent');
var filesEl = document.getElementById('files');
function api(path) { return fetch(path).then(function (r) { return r.json() }) }
function banner(msg) { document.getElementById('banner').textContent = msg }
api('/api/projects').then(function (out) {
  if (!out.ok) { banner(out.error || 'failed to load projects'); return }
  var select = document.getElementById('project');
  if (!out.projects.length) { filesEl.textContent = 'no open opencode projects — open opencode in a project to see it here'; return }
  out.projects.forEach(function (p) {
    var o = document.createElement('option');
    o.value = p.directory;
    o.textContent = p.directory + (p.instances > 1 ? ' (' + p.instances + ')' : '');
    select.appendChild(o);
  });
  select.onchange = function () { loadProject(select.value) };
  loadProject(select.value);
}).catch(function (e) { banner(String(e)) });
function loadProject(dir) {
  directory = dir;
  notes = [];
  pending = null;
  collapsed.clear();
  lastDiff = '';
  form.hidden = true;
  filesEl.textContent = 'loading…';
  sessionSelect.textContent = '';
  agentSelect.textContent = '';
  Promise.all([api('/api/sessions?directory=' + encodeURIComponent(dir)), api('/api/diff?directory=' + encodeURIComponent(dir)), api('/api/agents?directory=' + encodeURIComponent(dir))])
    .then(function (both) {
      var sess = both[0];
      var df = both[1];
      if (!sess.ok) { banner(sess.error || 'sessions failed'); return }
      if (!df.ok) { banner(df.error || 'diff failed'); filesEl.textContent = df.error || 'diff failed'; return }
      if (!sess.sessions.length) { banner('no sessions in this project — open one in opencode first'); }
      sess.sessions.forEach(function (s) {
        var o = document.createElement('option');
        o.value = s.id;
        o.textContent = s.title + ' (' + s.id.slice(0, 12) + ')';
        sessionSelect.appendChild(o);
      });
      var ag = both[2];
      if (ag && ag.ok && ag.agents) {
        ag.agents.forEach(function (a) {
          var o = document.createElement('option');
          o.value = a.id;
          o.textContent = a.name;
          agentSelect.appendChild(o);
        });
      }
      renderDiff(df.files);
      renderNotes();
      updateButtons();
    })
    .catch(function (e) { banner(String(e)) });
  sessionSelect.onchange = updateButtons;
  agentSelect.onchange = updateButtons;
}
function refreshDiff(auto) {
  if (!directory || diffInFlight) return;
  if (auto && (pending || !form.hidden)) return;
  diffInFlight = true;
  api('/api/diff?directory=' + encodeURIComponent(directory))
    .then(function (df) {
      diffInFlight = false;
      if (!df.ok) { if (!auto) banner(df.error || 'diff failed'); return }
      var snapshot = JSON.stringify(df);
      if (snapshot === lastDiff) return;
      lastDiff = snapshot;
      lastFiles = df.files;
      var sc = filesEl.scrollTop;
      renderDiff(df.files);
      filesEl.scrollTop = sc;
      if (pending) {
        var still = rows.some(function (r) { return r.file === pending.file && r.line >= pending.start && r.line <= pending.end });
        if (!still) { pending = null; form.hidden = true; }
        updateHighlight();
      }
    })
    .catch(function (e) {
      diffInFlight = false;
      if (!auto) banner(String(e));
    });
}
document.getElementById('refresh').onclick = function () { refreshDiff(false) };
document.getElementById('collapse-all').onclick = function () {
  if (!directory) return;
  var anyOpen = filePaths.some(function (p) { return !collapsed.has(p) });
  if (anyOpen) { filePaths.forEach(function (p) { collapsed.add(p) }) } else { collapsed.clear() }
  var sc = filesEl.scrollTop;
  renderDiff(lastFiles);
  filesEl.scrollTop = sc;
};
setInterval(function () { if (document.visibilityState === 'visible') refreshDiff(true) }, 10000);
function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
var KW_SETS = {
  js: new Set('const let var function return if else for while class extends new import export from as async await try catch finally throw typeof instanceof switch case break continue default do yield delete void in of this super null undefined true false interface type enum implements private public protected static readonly abstract namespace declare satisfies keyof infer is'.split(' ')),
  py: new Set('def class return if elif else for while import from as try except finally raise with lambda pass yield global nonlocal assert del in is not and or None True False async await self print match case'.split(' ')),
  rs: new Set('fn let mut pub struct enum impl trait use mod match if else for while loop return crate self super where dyn ref move async await type const static unsafe as in true false Some None Ok Err'.split(' ')),
  go: new Set('func package import var const type struct interface map chan go defer if else for range return switch case break continue select true false nil make new error string int int64 float64 bool byte rune'.split(' ')),
  sh: new Set('if then else elif fi for while until do done case esac function return local export echo exit source set unset readonly in break continue shift trap'.split(' ')),
  yaml: new Set('true false null yes no on off'.split(' '))
};
var LANG_BY_EXT = { js:'js',mjs:'js',cjs:'js',ts:'js',tsx:'js',jsx:'js',mts:'js',cts:'js',py:'py',pyi:'py',rs:'rs',go:'go',sh:'sh',bash:'sh',zsh:'sh',json:'json',css:'css',scss:'css',html:'html',htm:'html',xml:'html',svg:'html',vue:'html',md:'md',markdown:'md',yml:'yaml',yaml:'yaml',toml:'yaml',ini:'yaml' };
function langOf(path) {
  var m = /\.([a-z0-9]+)$/.exec(path.toLowerCase());
  return m ? LANG_BY_EXT[m[1]] : null;
}
var COMMENT_RE = { js:'\\/\\/.*|\\/\\*[\\s\\S]*?\\*/', py:'#.*', rs:'\\/\\/.*|\\/\\*[\\s\\S]*?\\*/', go:'\\/\\/.*|\\/\\*[\\s\\S]*?\\*/', sh:'#.*', yaml:'#.*', json:'(?!)', md:'(?!)', css:'\\/\\*[\\s\\S]*?\\*/', html:'<!--[\\s\\S]*?-->' };
var STR_RE = /"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\x60(?:[^\x60\\\\]|\\\\.)*\x60/;
function tokSpan(cls, text) {
  return '<span class="tok-' + cls + '">' + escapeHtml(text) + '</span>';
}
function highlightLine(text, lang) {
  if (text == null || text === '') return ' ';
  var com = lang ? COMMENT_RE[lang] || '(?!)' : '(?!)';
  var re = new RegExp('(' + com + ')|(' + STR_RE.source + ')|(\\b0x[0-9a-fA-F]+\\b|\\b\\d+(?:\\.\\d+)?\\b)|([A-Za-z_$][\\w$]*)', 'g');
  var kw = lang ? KW_SETS[lang] : null;
  var out = '';
  var last = 0;
  var m;
  while ((m = re.exec(text)) !== null) {
    out += escapeHtml(text.slice(last, m.index));
    if (m[1] !== undefined) out += tokSpan('com', m[1]);
    else if (m[2] !== undefined) out += tokSpan('str', m[2]);
    else if (m[3] !== undefined) out += tokSpan('num', m[3]);
    else {
      var w = m[4];
      var after = text.charAt(re.lastIndex);
      if (kw && kw.has(w)) out += tokSpan('kw', w);
      else if (after === '(') out += tokSpan('fn', w);
      else if (/^[A-Z]/.test(w) && w.length > 1) out += tokSpan('type', w);
      else out += escapeHtml(w);
    }
    last = re.lastIndex;
    if (re.lastIndex === m.index) re.lastIndex++;
  }
  out += escapeHtml(text.slice(last));
  return out;
}
function renderDiff(files) {
  filesEl.textContent = '';
  rows = [];
  filePaths = files.map(function (f) { return f.path });
  files.forEach(function (file) {
    var sec = document.createElement('section');
    if (collapsed.has(file.path)) sec.className = 'collapsed';
    var h = document.createElement('h2');
    h.className = 'file-header';
    var hp = document.createElement('span');
    hp.className = 'file-path';
    hp.textContent = file.path + (collapsed.has(file.path) ? ' ▸' : ' ▾');
    h.appendChild(hp);
    if (file.untracked) {
      var um = document.createElement('span');
      um.className = 'untracked-mark';
      um.textContent = ' ?';
      um.title = 'untracked — not in git yet';
      h.appendChild(um);
    }
    var noteCount = 0;
    notes.forEach(function (n) { if (n.file === file.path) noteCount++ });
    if (noteCount) {
      var nb = document.createElement('span');
      nb.className = 'file-note-badge';
      nb.setAttribute('data-file', file.path);
      nb.textContent = noteCount + (noteCount === 1 ? ' note' : ' notes');
      h.appendChild(nb);
    }
    var adds = 0;
    var dels = 0;
    file.hunks.forEach(function (hunk) {
      hunk.lines.forEach(function (l) {
        if (l.type === 'add') adds++; else if (l.type === 'del') dels++;
      });
    });
    if (adds || dels) {
      var st = document.createElement('span');
      st.className = 'stat';
      if (adds) {
        var sa = document.createElement('span');
        sa.className = 'stat-add';
        sa.textContent = '+' + adds;
        st.appendChild(sa);
      }
      if (dels) {
        var sd = document.createElement('span');
        sd.className = 'stat-del';
        sd.textContent = '-' + dels;
        st.appendChild(sd);
      }
      h.appendChild(st);
    }
    h.onclick = function () {
      if (collapsed.has(file.path)) collapsed.delete(file.path); else collapsed.add(file.path);
      var shut = collapsed.has(file.path);
      sec.className = shut ? 'collapsed' : '';
      hp.textContent = file.path + (shut ? ' ▸' : ' ▾');
    };
    sec.appendChild(h);
    if (file.binary) {
      var b = document.createElement('p');
      b.className = 'binary';
      b.textContent = 'binary file — open externally';
      sec.appendChild(b);
    } else if (!file.hunks.length) {
      var emp = document.createElement('p');
      emp.className = 'untracked';
      emp.textContent = 'empty file';
      sec.appendChild(emp);
    }
    file.hunks.forEach(function (hunk) {
      var lang = langOf(file.path);
      var hd = document.createElement('div');
      hd.className = 'hunk-header';
      hd.textContent = hunk.header;
      sec.appendChild(hd);
      hunk.lines.forEach(function (line) {
        var row = document.createElement('div');
        row.className = 'line ' + (line.type === 'add' ? 'add' : line.type === 'del' ? 'del' : 'ctx');
        var old = document.createElement('span');
        old.className = 'ln';
        old.textContent = line.oldLine != null ? line.oldLine : '';
        var nw = document.createElement('span');
        nw.className = 'ln';
        nw.textContent = line.newLine != null ? line.newLine : '';
        var code = document.createElement('span');
        code.className = 'code';
        code.innerHTML = highlightLine(line.text || ' ', lang);
        row.appendChild(old);
        row.appendChild(nw);
        row.appendChild(code);
        if (line.type !== 'del' && line.newLine != null) {
          row.className += ' clickable';
          rows.push({ el: row, file: file.path, line: line.newLine, text: line.text });
          row.onclick = function (ev) { onLineClick(ev, file.path, line.newLine, hunk.header, line.text) };
        }
        sec.appendChild(row);
      });
    });
    filesEl.appendChild(sec);
  });
  if (!files.length) {
    var empty = document.createElement('p');
    empty.style.color = '#8b949e';
    empty.textContent = 'no uncommitted changes in this project';
    filesEl.appendChild(empty);
  }
  applyNoteMarks();
}
function resetFormMode() {
  editIndex = -1;
  document.getElementById('nf-add').textContent = 'Add note';
  form.classList.remove('editing');
}
function onLineClick(ev, file, line, hunkHeader, text) {
  if (pending && pending.file === file && line === pending.anchor) {
    form.hidden = true;
    pending = null;
    resetFormMode();
    updateHighlight();
    return;
  }
  var existing = -1;
  for (var i = 0; i < notes.length; i++) {
    if (notes[i].file === file && line >= notes[i].lineStart && line <= notes[i].lineEnd) { existing = i; break }
  }
  if (existing >= 0) {
    editIndex = existing;
    pending = { file: file, anchor: line, start: notes[existing].lineStart, end: notes[existing].lineEnd, hunkHeader: hunkHeader };
    document.getElementById('nf-file').textContent = label(pending) + ' — editing';
    document.getElementById('nf-text').value = notes[existing].note;
    document.getElementById('nf-severity').value = notes[existing].severity;
    document.getElementById('nf-add').textContent = 'Update note';
    form.classList.add('editing');
  } else {
    resetFormMode();
    if (pending && pending.file === file) {
      pending.start = Math.min(pending.anchor, line);
      pending.end = Math.max(pending.anchor, line);
    } else {
      pending = { file: file, anchor: line, start: line, end: line, hunkHeader: hunkHeader };
    }
    document.getElementById('nf-file').textContent = label(pending);
    document.getElementById('nf-text').value = '';
  }
  form.hidden = false;
  form.style.bottom = document.getElementById('notes').offsetHeight + 'px';
  document.getElementById('nf-text').focus();
  updateHighlight();
}
window.addEventListener('resize', function () {
  if (!form.hidden) form.style.bottom = document.getElementById('notes').offsetHeight + 'px';
});

window.onclick = function (ev) {
  const target = ev.target;
  const isNoteform = target.closest('#noteform') !== null;
  const isClickable = target.closest('.clickable') !== null;
  if (!isNoteform && !isClickable) {
    form.hidden = true;
    if (pending) {
      pending = null;
      resetFormMode();
      updateHighlight();
    }
  }
};
function label(p) {
  return p.file + ':' + (p.start === p.end ? p.start : p.start + '-' + p.end);
}
function updateHighlight() {
  rows.forEach(function (r) {
    var inRange = pending && r.file === pending.file && r.line >= pending.start && r.line <= pending.end;
    if (inRange) { r.el.classList.add('sel') } else { r.el.classList.remove('sel') }
  });
}
document.getElementById('nf-cancel').onclick = function () { form.hidden = true; pending = null; resetFormMode(); updateHighlight() };
document.getElementById('nf-add').onclick = function () {
  var text = document.getElementById('nf-text').value.trim();
  if (!text) { showToast('Write the note first', true); return }
  var updating = editIndex >= 0;
  var texts = [];
  rows.forEach(function (r) {
    if (r.file === pending.file && r.line >= pending.start && r.line <= pending.end) texts.push(r.text);
  });
  var entry = {
    file: pending.file,
    lineStart: pending.start,
    lineEnd: pending.end,
    note: text,
    severity: document.getElementById('nf-severity').value,
    hunkHeader: pending.hunkHeader,
    excerpt: texts.join(' / ').slice(0, 200)
  };
  if (updating) {
    notes[editIndex] = entry;
    showToast('Note updated — ' + notes.length + ' in tray');
  } else {
    notes.push(entry);
    showToast('Note saved — ' + notes.length + ' in tray');
  }
  document.getElementById('nf-text').value = '';
  form.hidden = true;
  pending = null;
  resetFormMode();
  updateHighlight();
  applyNoteMarks();
  applyFileBadges();
  renderNotes(!updating);
};
function applyNoteMarks() {
  rows.forEach(function (r) {
    r.el.classList.remove('line-has-note', 'note-must', 'note-suggestion', 'note-question');
  });
  notes.forEach(function (n) {
    var sev = 'note-' + n.severity;
    rows.forEach(function (r) {
      if (r.file === n.file && r.line >= n.lineStart && r.line <= n.lineEnd) r.el.classList.add('line-has-note', sev);
    });
  });
}
function applyFileBadges() {
  document.querySelectorAll('.file-note-badge').forEach(function (b) {
    var count = 0;
    notes.forEach(function (n) { if (n.file === b.getAttribute('data-file')) count++ });
    b.textContent = count + (count === 1 ? ' note' : ' notes');
    b.hidden = count === 0;
  });
}
var toastTimer = null;
function showToast(msg, isError) {
  var t = document.getElementById('hub-toast');
  t.textContent = msg;
  t.className = 'show' + (isError ? ' error' : '');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { t.className = ''; }, 2000);
}
function renderNotes(flash) {
  var list = document.getElementById('notelist');
  list.textContent = '';
  if (!notes.length) {
    var es = document.createElement('li');
    es.className = 'empty-state';
    es.textContent = 'No notes yet — select a line in the diff to start.';
    list.appendChild(es);
  }
  notes.forEach(function (n, i) {
    var li = document.createElement('li');
    li.textContent = '[' + n.severity + '] ' + n.file + ':' + (n.lineStart === n.lineEnd ? n.lineStart : n.lineStart + '-' + n.lineEnd) + ' — ' + n.note;
    li.title = 'click to jump to the line';
    li.onclick = function (ev) {
      if (ev.target.tagName === 'BUTTON') return;
      var row = rows.find(function (r) { return r.file === n.file && r.line === n.lineStart });
      if (!row) return;
      row.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      row.el.classList.add('flash');
      setTimeout(function () { row.el.classList.remove('flash') }, 1200);
    };
    var rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = 'x';
    rm.onclick = function () { notes.splice(i, 1); renderNotes(); applyNoteMarks(); applyFileBadges() };
    li.appendChild(rm);
    list.appendChild(li);
  });
  if (flash && list.lastElementChild) list.lastElementChild.classList.add('note-new');
  var send = document.getElementById('send');
  var launch = document.getElementById('launch');
  send.textContent = 'Send ' + notes.length + ' notes to OpenCode';
  send.disabled = notes.length === 0 || !sessionSelect.value;
  launch.disabled = !agentSelect.value;
  document.getElementById('clear-notes').hidden = notes.length === 0;
}
document.getElementById('nf-text').addEventListener('keydown', function (ev) {
  if (ev.key === 'Enter' && !ev.shiftKey) {
    ev.preventDefault();
    document.getElementById('nf-add').click();
  } else if (ev.key === 'Escape') {
    ev.preventDefault();
    document.getElementById('nf-cancel').click();
  }
});
document.getElementById('clear-notes').onclick = function () {
  if (!notes.length) return;
  notes = [];
  pending = null;
  form.hidden = true;
  resetFormMode();
  updateHighlight();
  renderNotes();
  applyNoteMarks();
  applyFileBadges();
  showToast('All notes cleared');
};
function updateButtons() {
  var send = document.getElementById('send');
  var launch = document.getElementById('launch');
  send.disabled = notes.length === 0 || !sessionSelect.value;
  launch.disabled = !agentSelect.value;
}
document.getElementById('send').onclick = function () {
  var send = document.getElementById('send');
  var result = document.getElementById('result');
  send.disabled = true;
  result.className = 'sending';
  result.textContent = 'Sending notes to OpenCode…';
  fetch('/api/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ directory: directory, sessionID: sessionSelect.value, notes: notes })
  }).then(function (r) { return r.json() }).then(function (out) {
    if (out.ok) {
      result.className = 'success';
      result.textContent = '✓ ' + out.sent + ' notes sent to session ' + String(out.sessionID).slice(0, 12);
      showToast('Notes sent successfully');
      notes = [];
      renderNotes();
      applyNoteMarks();
      applyFileBadges();
    } else {
      result.className = 'error';
      result.textContent = '✕ ' + (out.error || 'Failed to send notes. Try again.');
      send.disabled = notes.length === 0 || !sessionSelect.value;
    }
  }).catch(function (e) {
    result.className = 'error';
    result.textContent = '✕ ' + String(e);
    updateButtons();
  });
};
document.getElementById('launch').onclick = function () {
  var result = document.getElementById('result');
  result.className = 'sending';
  result.textContent = 'Launching ' + agentSelect.value + ' review…';
  fetch('/api/launch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ directory: directory, parentID: sessionSelect.value, agent: agentSelect.value, notes: notes })
  }).then(function (r) { return r.json() }).then(function (out) {
    if (out.ok) {
      result.className = 'success';
      result.textContent = '✓ launched ' + out.agent + ' review (' + String(out.sessionID).slice(0, 12) + ')';
      showToast(out.agent + ' review launched');
    } else {
      result.className = 'error';
      result.textContent = '✕ ' + (out.error || 'launch failed');
    }
  }).catch(function (e) {
    result.className = 'error';
    result.textContent = '✕ ' + String(e);
  });
};
updateButtons();
renderNotes();
</script>
</body>
</html>`
}
