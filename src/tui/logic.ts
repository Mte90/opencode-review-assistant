import type { DiffFile } from "../core/diff.js"

export interface FileView {
  path: string
  untracked: boolean
  text: string
  rows: Array<{ kind: "header" | "add" | "del" | "ctx"; newLine?: number }>
  rowByNewLine: Map<number, number>
}

export interface NoteableLine {
  fileIndex: number
  path: string
  row: number
  newLine: number
  hunk: string
  text: string
}

export function fileView(file: DiffFile): FileView {
  const rows: FileView["rows"] = []
  const parts: string[] = []
  const rowByNewLine = new Map<number, number>()
  for (const hunk of file.hunks) {
    parts.push(hunk.header)
    rows.push({ kind: "header" })
    for (const line of hunk.lines) {
      parts.push(`${line.type === "add" ? "+" : line.type === "del" ? "-" : " "}${line.text}`)
      const row = rows.length
      rows.push({ kind: line.type.replace("context", "ctx") as "add" | "del" | "ctx", newLine: line.newLine })
      if (line.newLine !== undefined) rowByNewLine.set(line.newLine, row)
    }
  }
  return { path: file.path, untracked: file.untracked === true, text: parts.join("\n"), rows, rowByNewLine }
}

export function fileStat(view: FileView): string {
  let adds = 0
  let dels = 0
  for (const row of view.rows) {
    if (row.kind === "add") adds++
    else if (row.kind === "del") dels++
  }
  let stat = ""
  if (adds) stat += ` +${adds}`
  if (dels) stat += ` -${dels}`
  return stat
}

export function buildLines(files: FileView[], parsed: DiffFile[]): NoteableLine[] {
  const lines: NoteableLine[] = []
  files.forEach((file, fileIndex) => {
    let hunk = ""
    for (const [rowIdx, row] of file.rows.entries()) {
      if (row.kind === "header") continue
      const meta = file.rows[rowIdx]!
      if (meta.newLine === undefined) continue
      lines.push({
        fileIndex,
        path: file.path,
        row: rowIdx,
        newLine: meta.newLine,
        hunk,
        text: "",
      })
    }
  })
  parsed.forEach((p, fileIndex) => {
    const view = files[fileIndex]!
    const byRow = new Map<number, { hunk: string; text: string }>()
    for (const hunk of p.hunks) {
      for (const line of hunk.lines) {
        const row = view.rowByNewLine.get(line.newLine ?? -1)
        if (row !== undefined && line.text !== undefined) {
          byRow.set(row, { hunk: hunk.header, text: line.text })
        }
      }
    }
    for (const l of lines) {
      if (l.fileIndex !== fileIndex) continue
      const extra = byRow.get(l.row)
      if (extra) {
        l.hunk = extra.hunk
        l.text = extra.text
      }
    }
  })
  return lines
}

export function anchorLabel(lines: NoteableLine[], index: number, anchor: number | null): string {
  const a = lines[index]
  if (!a) return ""
  const from = Math.min(index, anchor ?? index)
  const to = Math.max(index, anchor ?? index)
  return from === to ? `${a.path}:${a.newLine}` : `${a.path}:${lines[from]!.newLine}-${lines[to]!.newLine}`
}

export function clampCursor(count: number, cursor: number, delta: number): number {
  if (count <= 0) return 0
  return Math.min(count - 1, Math.max(0, cursor + delta))
}

export function fileJumpIndex(lines: NoteableLine[], cursor: number, delta: number): number {
  if (!lines.length) return cursor
  const current = lines[cursor]
  if (!current) return cursor
  const target = current.fileIndex + delta
  const index = lines.findIndex((l) => l.fileIndex === target)
  return index === -1 ? cursor : index
}

export function selectionBounds(cursor: number, anchor: number | null): { from: number; to: number } {
  if (anchor === null) return { from: cursor, to: cursor }
  return { from: Math.min(cursor, anchor), to: Math.max(cursor, anchor) }
}

export function globalRow(files: FileView[], line: NoteableLine): number {
  let sum = 0
  for (let i = 0; i < line.fileIndex; i++) {
    const file = files[i]
    if (file) sum += file.rows.length + 1
  }
  return sum + line.row
}
