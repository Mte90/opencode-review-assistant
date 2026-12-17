import { describe, expect, test, afterAll } from "bun:test"
import { parseUnifiedDiff } from "../src/core/diff.js"
import { buildAgentReviewPrompt, buildReviewPrompt } from "../src/core/prompt.js"
import { appendHistory, parseNotesPayload, type ReviewNote } from "../src/core/notes.js"
import { hubPage, handle } from "../src/server/hub.js"
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"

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
index 00..333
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
    { file: "src/a.ts", lineStart: 2, lineEnd: 2, note: "is this fallback right?", severity: "question" },
    { file: "b.json", lineStart: 1, lineEnd: 2, note: "typo in key", severity: "suggestion" },
    { file: "src/a.ts", lineStart: 3, lineEnd: 5, note: "fix the off-by-one", severity: "must" },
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

  test("anchors single lines and ranges to file:line and file:start-end", () => {
    const prompt = buildReviewPrompt([...notes], 3)
    expect(prompt).toContain("### 1. [must] src/a.ts:3-5")
    expect(prompt).toContain("### 2. [suggestion] b.json:1-2")
    expect(prompt).toContain("### 3. [question] src/a.ts:2")
    expect(prompt).toContain("Do not commit.")
  })

  test("includes hunk header and excerpt when present", () => {
    const prompt = buildReviewPrompt(
      [{ file: "src/a.ts", lineStart: 3, lineEnd: 3, note: "n", severity: "must", hunkHeader: "@@ -1,3 +1,4 @@", excerpt: "new3" }],
      1,
    )
    expect(prompt).toContain("hunk: @@ -1,3 +1,4 @@")
    expect(prompt).toContain("> new3")
  })
})

describe("hub handle", () => {
  test("a non-git directory answers 400 with a clean message, not a crash", async () => {
    const res = await handle(new Request("http://x/api/diff?directory=/tmp/opencode"))
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error?: string }
    expect(body.error).toContain("not a git repository")
  })

  test("missing directory answers 400", async () => {
    const res = await handle(new Request("http://x/api/diff"))
    expect(res.status).toBe(400)
  })

  test("unknown path answers 404", async () => {
    const res = await handle(new Request("http://x/api/nope"))
    expect(res.status).toBe(404)
  })
})

describe("hubPage inline script", () => {
  test("the page script parses as JavaScript", () => {
    const html = hubPage()
    const start = html.indexOf("<script>")
    const end = html.indexOf("</script>")
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const script = html.slice(start + "<script>".length, end)
    expect(() => new Function(script)).not.toThrow()
  })
})

describe("buildAgentReviewPrompt", () => {
  test("buildAgentReviewPrompt includes the file count", () => {
    const prompt = buildAgentReviewPrompt(3)
    expect(prompt).toContain("Review my uncommitted changes (3 files changed)")
    expect(prompt).toContain("report concrete issues")
    expect(prompt).toContain("Do not commit.")
  })
})

describe("parseNotesPayload", () => {
  test("accepts single-line and range notes", () => {
    const out = parseNotesPayload([
      { file: "a.ts", lineStart: 1, lineEnd: 1, note: "x", severity: "must" },
      { file: "a.ts", lineStart: 2, lineEnd: 7, note: "y", severity: "question" },
    ])
    expect(out).toHaveLength(2)
    expect(out[1]?.lineEnd).toBe(7)
  })

  test("rejects empty, non-array and malformed payloads", () => {
    expect(() => parseNotesPayload("nope")).toThrow(/array/)
    expect(() => parseNotesPayload([])).toThrow(/empty/)
    expect(() => parseNotesPayload([{ file: "a.ts", lineStart: 1, lineEnd: 1, note: "x", severity: "critical" }])).toThrow(/severity/)
    expect(() => parseNotesPayload([{ file: "a.ts", lineStart: "3", lineEnd: 3, note: "x", severity: "must" }])).toThrow(/lineStart/)
    expect(() =>
      parseNotesPayload([{ file: "a.ts", lineStart: 1, note: "x", severity: "must" }]),
    ).toThrow(/lineEnd/)
    expect(() =>
      parseNotesPayload([{ file: "a.ts", line: 1, note: "x", severity: "must" }]),
    ).toThrow(/lineStart/)
    expect(() =>
      parseNotesPayload([{ file: "a.ts", lineStart: 1, lineEnd: 1, note: "x".repeat(4001), severity: "must" }]),
    ).toThrow(/note 0\.note/)
  })

  test("rejects ranges that end before they start", () => {
    expect(() =>
      parseNotesPayload([{ file: "a.ts", lineStart: 5, lineEnd: 2, note: "x", severity: "must" }]),
    ).toThrow(/lineEnd/)
  })

  test("rejects more than 200 notes", () => {
    const many = Array.from({ length: 201 }, (_, i) => ({
      file: "a.ts",
      lineStart: i + 1,
      lineEnd: i + 1,
      note: "x",
      severity: "must",
    }))
    expect(() => parseNotesPayload(many)).toThrow(/too many/)
  })
})

const NOTES_FIXTURE_DIR = join("/tmp/opencode", "notes-test")
const noteDirs: string[] = []

function noteFixture(gitignore?: string): string {
  const dir = join(NOTES_FIXTURE_DIR, `case-${randomUUID()}`)
  noteDirs.push(dir)
  mkdirSync(dir, { recursive: true })
  if (gitignore !== undefined) writeFileSync(join(dir, ".gitignore"), gitignore, "utf8")
  return dir
}

const HISTORY_NOTE: ReviewNote = { file: "a.txt", lineStart: 1, lineEnd: 1, note: "fix", severity: "must" }

describe("appendHistory gitignore", () => {
  afterAll(() => {
    if (NOTES_FIXTURE_DIR.startsWith("/tmp/opencode")) {
      for (const dir of noteDirs) rmSync(dir, { recursive: true, force: true })
    }
    noteDirs.length = 0
  })

  test("first note appends .opencode-review/ to an existing .gitignore", async () => {
    const dir = noteFixture("*.log\n")
    await appendHistory(dir, [HISTORY_NOTE])
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*.log\n.opencode-review/\n")
  })

  test("later notes do not touch .gitignore again", async () => {
    const dir = noteFixture("*.log\n")
    await appendHistory(dir, [HISTORY_NOTE])
    await appendHistory(dir, [HISTORY_NOTE])
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*.log\n.opencode-review/\n")
  })

  test("a missing .gitignore is created with the entry", async () => {
    const dir = noteFixture()
    await appendHistory(dir, [HISTORY_NOTE])
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(".opencode-review/\n")
  })

  test("an existing entry is left untouched", async () => {
    const dir = noteFixture("node_modules/\n.opencode-review/\n")
    await appendHistory(dir, [HISTORY_NOTE])
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("node_modules/\n.opencode-review/\n")
  })

  test("a .gitignore without trailing newline gets a separator", async () => {
    const dir = noteFixture("*.log")
    await appendHistory(dir, [HISTORY_NOTE])
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*.log\n.opencode-review/\n")
  })
})
