import { describe, expect, test } from "bun:test"
import { parseUnifiedDiff } from "../src/core/diff.js"
import { buildReviewPrompt } from "../src/core/prompt.js"
import { parseNotesPayload } from "../src/core/notes.js"

const FIXTURE = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,4 @@
 line1
-old2
+new2
+new3
 line4
diff --git a/b.json b/b.json
new file mode 100644
index 000..333
--- /dev/null
+++ b/b.json
@@ -0,0 +1,2 @@
+{
+  "a": 1
diff --git a/c.txt b/c.txt
index 444..555 100644
--- a/c.txt
+++ b/c.txt
@@ -1 +1 @@
-a
\\ No newline at end of file
+b`

describe("parseUnifiedDiff", () => {
  test("parses files, hunks and line numbers", () => {
    const files = parseUnifiedDiff(FIXTURE)
    expect(files).toHaveLength(3)

    const a = files[0]
    expect(a?.path).toBe("src/a.ts")
    expect(a?.hunks).toHaveLength(1)
    const lines = a?.hunks[0]?.lines ?? []
    expect(lines.map((l) => l.type)).toEqual(["context", "del", "add", "add", "context"])
    expect(lines[0]).toEqual({ type: "context", oldLine: 1, newLine: 1, text: "line1" })
    expect(lines[1]).toEqual({ type: "del", oldLine: 2, text: "old2" })
    expect(lines[2]).toEqual({ type: "add", newLine: 2, text: "new2" })
    expect(lines[3]).toEqual({ type: "add", newLine: 3, text: "new3" })
    expect(lines[4]).toEqual({ type: "context", oldLine: 3, newLine: 4, text: "line4" })
  })

  test("parses a new file starting at new line 1", () => {
    const b = parseUnifiedDiff(FIXTURE)[1]
    expect(b?.path).toBe("b.json")
    const lines = b?.hunks[0]?.lines ?? []
    expect(lines).toHaveLength(2)
    expect(lines[0]?.newLine).toBe(1)
    expect(lines[1]?.newLine).toBe(2)
  })

  test("skips the no-newline marker without breaking counters", () => {
    const c = parseUnifiedDiff(FIXTURE)[2]
    const lines = c?.hunks[0]?.lines ?? []
    expect(lines.map((l) => l.type)).toEqual(["del", "add"])
    expect(lines[0]?.oldLine).toBe(1)
    expect(lines[1]?.newLine).toBe(1)
  })

  test("empty diff yields no files", () => {
    expect(parseUnifiedDiff("")).toEqual([])
  })
})

describe("buildReviewPrompt", () => {
  const notes = [
    { file: "src/a.ts", line: 2, note: "is this fallback right?", severity: "question" },
    { file: "b.json", line: 1, note: "typo in key", severity: "suggestion" },
    { file: "src/a.ts", line: 3, note: "fix the off-by-one", severity: "must" },
  ] as const

  test("orders notes must → suggestion → question", () => {
    const prompt = buildReviewPrompt([...notes], 3)
    const must = prompt.indexOf("[must]")
    const suggestion = prompt.indexOf("[suggestion]")
    const question = prompt.indexOf("[question]")
    expect(must).toBeGreaterThan(-1)
    expect(must).toBeLessThan(suggestion)
    expect(suggestion).toBeLessThan(question)
  })

  test("anchors each note to file:line and forbids committing", () => {
    const prompt = buildReviewPrompt([...notes], 3)
    expect(prompt).toContain("Review my uncommitted changes (3 files changed)")
    expect(prompt).toContain("### 1. [must] src/a.ts:3")
    expect(prompt).toContain("fix the off-by-one")
    expect(prompt).toContain("Do not commit.")
  })

  test("includes hunk header and excerpt when present", () => {
    const prompt = buildReviewPrompt(
      [{ file: "src/a.ts", line: 3, note: "n", severity: "must", hunkHeader: "@@ -1,3 +1,4 @@", excerpt: "new3" }],
      1,
    )
    expect(prompt).toContain("hunk: @@ -1,3 +1,4 @@")
    expect(prompt).toContain("> new3")
  })
})

describe("parseNotesPayload", () => {
  test("accepts a valid payload", () => {
    const out = parseNotesPayload([
      { file: "a.ts", line: 1, note: "x", severity: "must" },
      { file: "a.ts", line: 2, note: "y", severity: "question" },
    ])
    expect(out).toHaveLength(2)
    expect(out[1]?.severity).toBe("question")
  })

  test("rejects empty, non-array and malformed payloads", () => {
    expect(() => parseNotesPayload("nope")).toThrow(/array/)
    expect(() => parseNotesPayload([])).toThrow(/empty/)
    expect(() => parseNotesPayload([{ file: "a.ts", line: 1, note: "x", severity: "critical" }])).toThrow(/severity/)
    expect(() => parseNotesPayload([{ file: "a.ts", line: "3", note: "x", severity: "must" }])).toThrow(/line/)
    expect(() =>
      parseNotesPayload([{ file: "a.ts", line: 1, note: "x".repeat(4001), severity: "must" }]),
    ).toThrow(/note 0\.note/)
  })

  test("rejects more than 200 notes", () => {
    const many = Array.from({ length: 201 }, (_, i) => ({ file: "a.ts", line: i + 1, note: "x", severity: "must" }))
    expect(() => parseNotesPayload(many)).toThrow(/too many/)
  })
})
