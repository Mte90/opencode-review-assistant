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
  hunks: DiffHunk[]
}

export interface DiffResult {
  files: DiffFile[]
  untracked: string[]
}

export async function getUncommittedDiff(cwd: string): Promise<DiffResult> {
  await run(cwd, ["git", "rev-parse", "--is-inside-work-tree"])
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
  return { files: parseUnifiedDiff(text), untracked }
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
