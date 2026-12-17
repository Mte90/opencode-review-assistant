import { describe, expect, test } from "bun:test"
import {
  fileView,
  fileStat,
  buildLines,
  anchorLabel,
  clampCursor,
  fileJumpIndex,
  selectionBounds,
  globalRow,
} from "../src/tui/logic.js"
import type { DiffFile } from "../src/core/diff.js"

const FILE: DiffFile = {
  path: "a.ts",
  binary: false,
  hunks: [
    {
      header: "@@ -1,2 +1,3 @@",
      lines: [
        { type: "context", oldLine: 1, newLine: 1, text: "one" },
        { type: "del", oldLine: 2, text: "two" },
        { type: "add", newLine: 2, text: "TWO" },
        { type: "add", newLine: 3, text: "THREE" },
      ],
    },
  ],
}

const UNTRACKED: DiffFile = {
  path: "new.txt",
  binary: false,
  untracked: true,
  hunks: [{ header: "@@ -0,0 +1,1 @@ (untracked)", lines: [{ type: "add", newLine: 1, text: "n" }] }],
}

describe("fileView", () => {
  test("maps rows, kinds and line numbers", () => {
    const view = fileView(FILE)
    expect(view.path).toBe("a.ts")
    expect(view.untracked).toBe(false)
    expect(view.rows).toHaveLength(5)
    expect(view.rows[1]).toEqual({ kind: "ctx", newLine: 1 })
    expect(view.rows[2]).toEqual({ kind: "del" })
    expect(view.rowByNewLine.get(2)).toBe(3)
  })

  test("carries the untracked flag", () => {
    expect(fileView(UNTRACKED).untracked).toBe(true)
  })

  test("fileStat counts adds and dels", () => {
    expect(fileStat(fileView(FILE))).toBe(" +2 -1")
    expect(fileStat(fileView(UNTRACKED))).toBe(" +1")
    expect(fileStat(fileView({ path: "e", binary: false, hunks: [] }))).toBe("")
  })
})

describe("buildLines", () => {
  test("noteable lines in order with hunk and text, dels skipped", () => {
    const lines = buildLines([fileView(FILE)], [FILE])
    expect(lines.map((l) => l.newLine)).toEqual([1, 2, 3])
    expect(lines[1]!.text).toBe("TWO")
    expect(lines[0]!.hunk).toBe("@@ -1,2 +1,3 @@")
  })
})

describe("anchorLabel", () => {
  test("single line and range", () => {
    const lines = buildLines([fileView(FILE)], [FILE])
    expect(anchorLabel(lines, 1, null)).toBe("a.ts:2")
    expect(anchorLabel(lines, 2, 0)).toBe("a.ts:1-3")
  })
})

describe("clampCursor", () => {
  test("clamps both ends", () => {
    expect(clampCursor(5, 3, 10)).toBe(4)
    expect(clampCursor(5, 1, -10)).toBe(0)
  })

  test("empty line list stays at 0", () => {
    expect(clampCursor(0, 0, 1)).toBe(0)
  })
})

describe("fileJumpIndex", () => {
  test("jumps forward and backward, stays when no target", () => {
    const files = [fileView(FILE), fileView(UNTRACKED)]
    const lines = buildLines(files, [FILE, UNTRACKED])
    expect(fileJumpIndex(lines, 0, 1)).toBe(3)
    expect(fileJumpIndex(lines, 3, -1)).toBe(0)
    expect(fileJumpIndex(lines, 0, -1)).toBe(0)
    expect(fileJumpIndex(lines, 3, 1)).toBe(3)
  })
})

describe("selectionBounds", () => {
  test("null anchor is the cursor; ordered otherwise", () => {
    expect(selectionBounds(4, null)).toEqual({ from: 4, to: 4 })
    expect(selectionBounds(2, 7)).toEqual({ from: 2, to: 7 })
    expect(selectionBounds(7, 2)).toEqual({ from: 2, to: 7 })
  })
})

describe("globalRow", () => {
  test("sums earlier files plus the line row", () => {
    const files = [fileView(FILE), fileView(UNTRACKED)]
    const lines = buildLines(files, [FILE, UNTRACKED])
    expect(globalRow(files, lines[0]!)).toBe(1)
    expect(globalRow(files, lines[3]!)).toBe(7)
  })
})
