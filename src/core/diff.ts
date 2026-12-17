import { join } from "node:path"

export interface DiffLine {
  type: "add" | "del" | "context"
  oldLine?: number
  newLine?: number
  text: string
}

export interface DiffHunk {
  header: string
  lines: DiffLine[]
}

export interface DiffFile {
  path: string
  binary: boolean
  untracked?: boolean
  hunks: DiffHunk[]
}

export interface DiffResult {
  files: DiffFile[]
  untracked: string[]
}

export async function getUncommittedDiff(cwd: string): Promise<DiffResult> {
  try {
    await run(cwd, ["git", "rev-parse", "--is-inside-work-tree"])
  } catch {
    throw Error(`rv: not a git repository — open /rv inside a git project (${cwd})`)
  }
  let text: string
  try {
    text = await run(cwd, ["git", "diff", "HEAD", "--no-color"])
  } catch {
    // repositories with no commits yet have no HEAD to diff against
    text = await run(cwd, ["git", "diff", "--no-color"])
  }
  const untracked = (await run(cwd, ["git", "ls-files", "--others", "--exclude-standard"]))
    .split("\n")
    .filter(Boolean)
    .filter((path) => !path.startsWith(".opencode-review/"))
  const untrackedViews: DiffFile[] = []
  for (const path of untracked) {
    untrackedViews.push(await untrackedView(cwd, path))
  }
  return { files: [...parseUnifiedDiff(text), ...untrackedViews], untracked }
}

const UNTRACKED_LINE_CAP = 2000

// untracked files have no hunks, so their whole content is rendered as adds and stays note-able;
// empty and binary ones render as header-only sections
async function untrackedView(cwd: string, path: string): Promise<DiffFile> {
  const bytes = new Uint8Array(await Bun.file(join(cwd, path)).arrayBuffer())
  if (bytes.length === 0) return { path, untracked: true, binary: false, hunks: [] }
  if (bytes.subarray(0, 8000).includes(0)) return { path, untracked: true, binary: true, hunks: [] }
  const lines = new TextDecoder().decode(bytes).split("\n")
  if (lines[lines.length - 1] === "") lines.pop()
  if (lines.length === 0) return { path, untracked: true, binary: false, hunks: [] }
  const capped = lines.length > UNTRACKED_LINE_CAP
  if (capped) lines.length = UNTRACKED_LINE_CAP
  return {
    path,
    untracked: true,
    binary: false,
    hunks: [{
      header: `@@ -0,0 +1,${lines.length} @@${capped ? ` (untracked, first ${UNTRACKED_LINE_CAP} lines)` : " (untracked)"}`,
      lines: lines.map((text, i) => ({ type: "add" as const, newLine: i + 1, text })),
    }],
  }
}

export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = []
  let file: DiffFile | undefined
  let hunk: DiffHunk | undefined
  let oldLine = 0
  let newLine = 0
  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      file = { path: pathFromGitLine(raw), binary: false, hunks: [] }
      files.push(file)
      hunk = undefined
      continue
    }
    if (!file) continue
    if (raw.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
      if (!m) throw Error(`rv: malformed hunk header: ${raw}`)
      oldLine = Number(m[1])
      newLine = Number(m[2])
      hunk = { header: raw, lines: [] }
      file.hunks.push(hunk)
      continue
    }
    if (raw.startsWith("Binary files")) {
      file.binary = true
      continue
    }
    if (
      raw.startsWith("index ") ||
      raw.startsWith("--- ") ||
      raw.startsWith("+++ ") ||
      raw.startsWith("new file mode") ||
      raw.startsWith("deleted file mode") ||
      raw.startsWith("rename ") ||
      raw.startsWith("copy ") ||
      raw.startsWith("similarity ") ||
      raw.startsWith("dissimilarity ") ||
      raw.startsWith("old mode") ||
      raw.startsWith("new mode") ||
      raw.startsWith("\\") ||
      raw === ""
    ) {
      continue
    }
    if (!hunk) continue
    if (raw.startsWith("+")) {
      hunk.lines.push({ type: "add", newLine, text: raw.slice(1) })
      newLine++
    } else if (raw.startsWith("-")) {
      hunk.lines.push({ type: "del", oldLine, text: raw.slice(1) })
      oldLine++
    } else if (raw.startsWith(" ")) {
      hunk.lines.push({ type: "context", oldLine, newLine, text: raw.slice(1) })
      oldLine++
      newLine++
    }
  }
  return files
}

function pathFromGitLine(line: string): string {
  const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line)
  const path = m?.[2]
  if (path === undefined) throw Error(`rv: malformed diff header: ${line}`)
  return path.startsWith('"') && path.endsWith('"') ? (JSON.parse(path) as string) : path
}

async function run(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) {
    throw Error(`rv: \`${args.join(" ")}\` failed (exit ${code}): ${stderr.trim().slice(0, 500)}`)
  }
  return stdout
}
