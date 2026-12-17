import { appendFile, mkdir } from "node:fs/promises"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export type Severity = "must" | "suggestion" | "question"

export interface ReviewNote {
  file: string
  lineStart: number
  lineEnd: number
  note: string
  severity: Severity
  hunkHeader?: string
  excerpt?: string
}

const SEVERITIES: readonly Severity[] = ["must", "suggestion", "question"]
const MAX_NOTES = 200
const MAX_TEXT = 4000

export function parseNotesPayload(input: unknown): ReviewNote[] {
  if (!Array.isArray(input)) throw Error("rv: notes payload must be an array")
  if (input.length === 0) throw Error("rv: notes payload is empty — nothing to send")
  if (input.length > MAX_NOTES) throw Error(`rv: too many notes (${input.length} > ${MAX_NOTES})`)
  return input.map((raw, i) => {
    if (typeof raw !== "object" || raw === null) throw Error(`rv: note ${i} is not an object`)
    const o = raw as Record<string, unknown>
    const lineStart = positiveInt(o.lineStart, `note ${i}.lineStart`)
    const lineEnd = positiveInt(o.lineEnd, `note ${i}.lineEnd`)
    if (lineEnd < lineStart) throw Error(`rv: note ${i}.lineEnd must not be lower than lineStart`)
    const out: ReviewNote = {
      file: str(o.file, `note ${i}.file`),
      lineStart,
      lineEnd,
      note: str(o.note, `note ${i}.note`),
      severity: severityOf(o.severity, `note ${i}.severity`),
    }
    if (o.hunkHeader !== undefined) out.hunkHeader = str(o.hunkHeader, `note ${i}.hunkHeader`)
    if (o.excerpt !== undefined) out.excerpt = str(o.excerpt, `note ${i}.excerpt`)
    return out
  })
}

const IGNORED_DIR = ".opencode-review/"

export async function appendHistory(directory: string, notes: ReviewNote[], sessionID?: string): Promise<void> {
  const dir = join(directory, ".opencode-review")
  const firstNote = !existsSync(join(dir, "history.jsonl"))
  await mkdir(dir, { recursive: true })
  const lines = notes
    .map((n) => JSON.stringify({ at: new Date().toISOString(), sessionID, ...n }))
    .join("\n")
  await appendFile(join(dir, "history.jsonl"), `${lines}\n`)
  if (firstNote) ignoreHistoryDir(directory)
}

// the first note in a project adds the history dir to .gitignore, creating the file when missing;
// the entry is never re-added after removal
function ignoreHistoryDir(directory: string): void {
  const ignorePath = join(directory, ".gitignore")
  if (!existsSync(ignorePath)) {
    writeFileSync(ignorePath, `${IGNORED_DIR}\n`)
    return
  }
  const current = readFileSync(ignorePath, "utf8")
  const already = current
    .split(/\r?\n/)
    .some((line) => line.trim() === IGNORED_DIR || line.trim() === ".opencode-review")
  if (already) return
  const separator = current.length === 0 || current.endsWith("\n") ? "" : "\n"
  writeFileSync(ignorePath, `${current}${separator}${IGNORED_DIR}\n`)
}

function str(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) throw Error(`rv: ${what} must be a non-empty string`)
  if (value.length > MAX_TEXT) throw Error(`rv: ${what} is longer than ${MAX_TEXT} characters`)
  return value
}

function positiveInt(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw Error(`rv: ${what} must be a positive integer`)
  }
  return value
}

function severityOf(value: unknown, what: string): Severity {
  if (typeof value !== "string" || !SEVERITIES.includes(value as Severity)) {
    throw Error(`rv: ${what} must be one of: ${SEVERITIES.join(", ")}`)
  }
  return value as Severity
}
