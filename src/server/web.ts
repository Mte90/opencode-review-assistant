import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { appendHistory, parseNotesPayload, type ReviewNote } from "../core/notes.js"
import type { DiffResult } from "../core/diff.js"
import { buildReviewPrompt } from "../core/prompt.js"

export interface ReviewState {
  directory: string
  sessionID?: string
  diff: DiffResult
  prompt?: (text: string) => Promise<unknown>
}

let server: Bun.Server<undefined> | null = null
let token = ""
let state: ReviewState | undefined

export async function ensureReviewServer(next: ReviewState): Promise<{ url: string }> {
  // re-running /rv refreshes the diff on the same server instead of stacking listeners
  state = next
  if (!server) {
    token = randomBytes(16).toString("hex")
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handle })
  }
  return { url: `http://127.0.0.1:${server.port}/?token=${token}` }
}

async function handle(req: Request): Promise<Response> {
  try {
    const url = new URL(req.url)
    if (req.method === "GET" && url.pathname === "/") return page(url)
    if (req.method === "POST" && url.pathname === "/api/send") return send(req)
    return new Response("not found", { status: 404 })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error("[opencode-review-assistant] web:", msg)
    return Response.json({ error: msg }, { status: 500 })
  }
}

function page(url: URL): Response {
  if (!tokenOk(url.searchParams.get("token"))) return new Response("unauthorized", { status: 401 })
  const s = state
  if (!s) return new Response("no review state — run /rv again", { status: 409 })
  const data = { token, files: s.diff.files, untracked: s.diff.untracked, hasSession: Boolean(s.prompt) }
  return new Response(renderPage(data), { headers: { "content-type": "text/html; charset=utf-8" } })
}

async function send(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || !tokenOk(body.token)) return Response.json({ error: "unauthorized" }, { status: 401 })
  let notes: ReviewNote[]
  try {
    notes = parseNotesPayload(body.notes)
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
  }
  const s = state
  if (!s || !s.prompt) {
    return Response.json({ error: "no session — run /rv from inside an OpenCode session" }, { status: 400 })
  }
  await s.prompt(buildReviewPrompt(notes, s.diff.files.length))
  await appendHistory(s.directory, notes)
  return Response.json({ ok: true, sent: notes.length })
}

function tokenOk(provided: unknown): boolean {
  if (typeof provided !== "string" || provided.length === 0) return false
  const a = createHash("sha256").update(provided).digest()
  const b = createHash("sha256").update(token).digest()
  return timingSafeEqual(a, b)
}

function renderPage(data: { token: string; files: DiffResult["files"]; untracked: string[]; hasSession: boolean }): string {
  const json = JSON.stringify(data).replace(/</g, "\\u003c")
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>rv — review uncommitted changes</title>
<style>
body{font-family:ui-monospace,monospace;background:#0d1117;color:#c9d1d9;margin:0}
header{padding:8px 16px;border-bottom:1px solid #30363d;display:flex;justify-content:space-between;align-items:baseline}
h1{font-size:16px;margin:0}
h2{font-size:13px;color:#58a6ff;margin:16px 0 4px}
#banner{color:#f85149;font-size:13px}
main{padding:0 16px 140px}
section{margin-bottom:24px}
.hunk-header{color:#8b949e;background:#161b22;padding:2px 8px;font-size:12px}
.line{display:flex;font-size:12px;line-height:1.5;white-space:pre-wrap}
.line .ln{width:3.5em;color:#484f58;text-align:right;padding-right:8px;flex:none;user-select:none}
.line .code{flex:1}
.line.add{background:rgba(46,160,67,.15)}
.line.del{background:rgba(248,81,73,.15)}
.line.clickable{cursor:pointer}
.line.clickable:hover{outline:1px solid #58a6ff}
.binary,.untracked{color:#8b949e;font-size:12px}
#notes{position:fixed;bottom:0;left:0;right:0;background:#161b22;border-top:1px solid #30363d;padding:8px 16px;max-height:40vh;overflow:auto}
#notelist{margin:4px 0;padding-left:20px;font-size:12px}
#notelist li{margin:2px 0}
#send{padding:6px 12px;background:#238636;color:#fff;border:none;border-radius:6px;cursor:pointer}
#send:disabled{opacity:.5;cursor:default}
#result{margin-left:8px;font-size:12px;color:#8b949e}
#noteform{position:fixed;bottom:44px;left:16px;right:16px;background:#161b22;border:1px solid #58a6ff;padding:8px;display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap;z-index:10}
#noteform textarea{flex:1;min-width:280px;height:48px;background:#0d1117;color:#c9d1d9;border:1px solid #30363d;padding:4px}
#noteform select,#noteform button{padding:4px 8px;background:#0d1117;color:#c9d1d9;border:1px solid #30363d}
#nf-file{font-size:12px;color:#58a6ff;flex-basis:100%}
</style>
</head>
<body>
<header><h1>rv — uncommitted changes</h1><div id="banner"></div></header>
<main id="files"></main>
<form id="noteform" hidden>
  <span id="nf-file"></span>
  <select id="nf-severity">
    <option value="must">must</option>
    <option value="suggestion" selected>suggestion</option>
    <option value="question">question</option>
  </select>
  <textarea id="nf-text" placeholder="note for this line"></textarea>
  <button id="nf-add" type="button">Add note</button>
  <button id="nf-cancel" type="button">Cancel</button>
</form>
<aside id="notes">
  <ol id="notelist"></ol>
  <button id="send" disabled>Send notes to OpenCode</button>
  <span id="result"></span>
</aside>
<script>
var DATA = ${json};
var notes = [];
var pending = null;
var filesEl = document.getElementById('files');
var form = document.getElementById('noteform');
DATA.files.forEach(function (file) {
  var sec = document.createElement('section');
  var h = document.createElement('h2');
  h.textContent = file.path;
  sec.appendChild(h);
  if (file.binary) {
    var b = document.createElement('p');
    b.className = 'binary';
    b.textContent = 'binary file — open externally';
    sec.appendChild(b);
  }
  file.hunks.forEach(function (hunk) {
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
      code.textContent = line.text || ' ';
      row.appendChild(old);
      row.appendChild(nw);
      row.appendChild(code);
      if (line.type !== 'del' && line.newLine != null) {
        row.className += ' clickable';
        row.onclick = function () { openForm(file.path, line.newLine, hunk.header, line.text) };
      }
      sec.appendChild(row);
    });
  });
  filesEl.appendChild(sec);
});
if (DATA.untracked.length) {
  var us = document.createElement('section');
  var uh = document.createElement('h2');
  uh.textContent = 'untracked (not in diff)';
  us.appendChild(uh);
  DATA.untracked.forEach(function (p) {
    var el = document.createElement('p');
    el.className = 'untracked';
    el.textContent = p;
    us.appendChild(el);
  });
  filesEl.appendChild(us);
}
if (!DATA.hasSession) {
  document.getElementById('banner').textContent = 'no session captured — run /rv inside an OpenCode session';
}
function openForm(file, line, hunkHeader, excerpt) {
  pending = { file: file, line: line, hunkHeader: hunkHeader, excerpt: excerpt };
  document.getElementById('nf-file').textContent = file + ':' + line;
  document.getElementById('nf-text').value = '';
  form.hidden = false;
  document.getElementById('nf-text').focus();
}
document.getElementById('nf-cancel').onclick = function () { form.hidden = true };
document.getElementById('nf-add').onclick = function () {
  var text = document.getElementById('nf-text').value.trim();
  if (!text) { alert('empty note'); return }
  notes.push({
    file: pending.file,
    line: pending.line,
    note: text,
    severity: document.getElementById('nf-severity').value,
    hunkHeader: pending.hunkHeader,
    excerpt: pending.excerpt
  });
  form.hidden = true;
  renderNotes();
};
function renderNotes() {
  var list = document.getElementById('notelist');
  list.textContent = '';
  notes.forEach(function (n, i) {
    var li = document.createElement('li');
    li.textContent = '[' + n.severity + '] ' + n.file + ':' + n.line + ' — ' + n.note;
    var rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = 'x';
    rm.onclick = function () { notes.splice(i, 1); renderNotes() };
    li.appendChild(rm);
    list.appendChild(li);
  });
  var send = document.getElementById('send');
  send.textContent = 'Send ' + notes.length + ' notes to OpenCode';
  send.disabled = notes.length === 0 || !DATA.hasSession;
}
document.getElementById('send').onclick = function () {
  var send = document.getElementById('send');
  var result = document.getElementById('result');
  send.disabled = true;
  result.textContent = 'sending…';
  fetch('/api/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: DATA.token, notes: notes })
  }).then(function (r) { return r.json() }).then(function (out) {
    if (out.ok) {
      result.textContent = 'sent ' + out.sent + ' notes to the session';
      notes = [];
      renderNotes();
    } else {
      result.textContent = out.error || 'send failed';
      send.disabled = notes.length === 0 || !DATA.hasSession;
    }
  }).catch(function (e) {
    result.textContent = String(e);
    send.disabled = notes.length === 0 || !DATA.hasSession;
  });
};
renderNotes();
</script>
</body>
</html>`
}
