import { appendFile, mkdir } from "node:fs/promises"

export type Severity = "must" | "suggestion" | "question"

export interface ReviewNote {
  file: string
  line: number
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
    const out: ReviewNote = {
      file: str(o.file, `note ${i}.file`),
      line: positiveInt(o.line, `note ${i}.line`),
      note: str(o.note, `note ${i}.note`),
      severity: severityOf(o.severity, `note ${i}.severity`),
    }
    if (o.hunkHeader !== undefined) out.hunkHeader = str(o.hunkHeader, `note ${i}.hunkHeader`)
    if (o.excerpt !== undefined) out.excerpt = str(o.excerpt, `note ${i}.excerpt`)
    return out
  })
}

export async function appendHistory(directory: string, notes: ReviewNote[]): Promise<void> {
  const dir = `${directory}/.opencode-review`
  await mkdir(dir, { recursive: true })
  const lines = notes
    .map((n) => JSON.stringify({ at: new Date().toISOString(), ...n }))
    .join("\n")
  await appendFile(`${dir}/history.jsonl`, `${lines}\n`)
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
