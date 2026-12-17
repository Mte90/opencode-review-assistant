import { describe, expect, test, beforeAll, afterAll } from "bun:test"
import { getUncommittedDiff } from "../src/core/diff.js"
import { randomUUID } from "node:crypto"
import { writeFileSync, mkdirSync, rmSync, constants } from "node:fs"
import { execSync } from "node:child_process"
import { join } from "node:path"

const RUNNER_FIXTURE_DIR = join("/tmp/opencode", "diff-test")
const createdDirs: string[] = []

function makeRepo(modify: "modified" | "untracked" | "untracked-empty" | "untracked-binary" | "untracked-multi" | "no-commit" | "staged" | "self-noise" = "modified"): string {
  const dir = join(RUNNER_FIXTURE_DIR, `repo-${randomUUID()}`)
  createdDirs.push(dir)
  mkdirSync(dir, { recursive: true, mode: constants.S_IRWXU })
  try {
    execSync("git init -q", { cwd: dir, stdio: "ignore", timeout: 15000, killSignal: "SIGKILL" })
    execSync("git config user.email t@t", { cwd: dir, stdio: "ignore", timeout: 15000, killSignal: "SIGKILL" })
    execSync("git config user.name t", { cwd: dir, stdio: "ignore", timeout: 15000, killSignal: "SIGKILL" })
    execSync("git config user.signingkey dummy", { cwd: dir, stdio: "ignore", timeout: 15000, killSignal: "SIGKILL" })
    execSync("git config gpg.program /bin/true", { cwd: dir, stdio: "ignore", timeout: 15000, killSignal: "SIGKILL" })
    
    if (modify === "self-noise") {
      mkdirSync(join(dir, ".opencode-review"), { recursive: true })
      writeFileSync(join(dir, ".opencode-review", "history.jsonl"), "{}\n", "utf8")
      writeFileSync(join(dir, "visible.txt"), "visible\n", "utf8")
    } else if (modify === "untracked-empty") {
      writeFileSync(join(dir, "empty.txt"), "", "utf8")
    } else if (modify === "untracked-binary") {
      writeFileSync(join(dir, "blob.bin"), Buffer.from([0x00, 0x01, 0x02]))
    } else if (modify === "untracked-multi") {
      writeFileSync(join(dir, "multi.txt"), "one\ntwo\nthree\n", "utf8")
    } else if (modify === "untracked") {
      writeFileSync(join(dir, "untracked.txt"), "untracked content\n", "utf8")
    } else if (modify === "no-commit") {
      writeFileSync(join(dir, "uncommitted.txt"), "uncommitted content\n", "utf8")
    } else if (modify === "staged") {
      writeFileSync(join(dir, "base.txt"), "base content\n", "utf8")
      execSync("git add base.txt", { cwd: dir, stdio: "ignore", timeout: 15000, killSignal: "SIGKILL" })
      execSync("git commit -qm base", { cwd: dir, stdio: "ignore", timeout: 15000, killSignal: "SIGKILL" })
      writeFileSync(join(dir, "staged.txt"), "staged content\n", "utf8")
      execSync("git add staged.txt", { cwd: dir, stdio: "ignore", timeout: 15000, killSignal: "SIGKILL" })
    } else {
      // modified
      writeFileSync(join(dir, "committed.txt"), "committed\n", "utf8")
      execSync("git add committed.txt", { cwd: dir, stdio: "ignore", timeout: 15000, killSignal: "SIGKILL" })
      execSync("git commit -qm base", { cwd: dir, stdio: "ignore", timeout: 15000, killSignal: "SIGKILL" })
      writeFileSync(join(dir, "committed.txt"), "committed\nmodified line\n", "utf8")
    }
    return dir
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    createdDirs.splice(createdDirs.indexOf(dir), 1)
    throw e
  }
}

function cleanup() {
  for (const dir of createdDirs) {
    if (join(RUNNER_FIXTURE_DIR).startsWith("/tmp/opencode")) {
      try {
        execSync(`rm -rf "${dir}"`, { stdio: "ignore", timeout: 15000, killSignal: "SIGKILL" })
      } catch {}
    }
  }
  createdDirs.length = 0
}

describe("getUncommittedDiff", () => {
  beforeAll(() => {
    if (!createdDirs.includes(RUNNER_FIXTURE_DIR)) {
      mkdirSync(RUNNER_FIXTURE_DIR, { recursive: true, mode: constants.S_IRWXU })
      createdDirs.push(RUNNER_FIXTURE_DIR)
    }
  })

  afterAll(() => {
    cleanup()
  })

  test("untracked text file renders as an annotatable full-file add", async () => {
    const dir = makeRepo("untracked")
    const result = await getUncommittedDiff(dir)
    expect(result.untracked).toContainEqual("untracked.txt")
    expect(result.files).toHaveLength(1)
    const file = result.files[0]!
    expect(file.untracked).toBe(true)
    expect(file.path).toBe("untracked.txt")
    expect(file.hunks[0]!.header).toContain("(untracked)")
    const add = file.hunks[0]!.lines.find((l) => l.type === "add")
    expect(add?.newLine).toBe(1)
    expect(add?.text).toBe("untracked content")
  })

  test("freshly initialized repo (no commits) handles untracked without throwing", async () => {
    const dir = makeRepo("no-commit")
    const result = await getUncommittedDiff(dir)
    expect(result.untracked).toContainEqual("uncommitted.txt")
    expect(result.files).toHaveLength(1)
    expect(result.files[0]!.path).toBe("uncommitted.txt")
  })

  test("empty untracked file renders as a header-only section", async () => {
    const dir = makeRepo("untracked-empty")
    const result = await getUncommittedDiff(dir)
    expect(result.untracked).toContainEqual("empty.txt")
    expect(result.files).toHaveLength(1)
    expect(result.files[0]!.untracked).toBe(true)
    expect(result.files[0]!.binary).toBe(false)
    expect(result.files[0]!.hunks).toHaveLength(0)
  })

  test("binary untracked file renders as a binary section", async () => {
    const dir = makeRepo("untracked-binary")
    const result = await getUncommittedDiff(dir)
    expect(result.untracked).toContainEqual("blob.bin")
    expect(result.files).toHaveLength(1)
    expect(result.files[0]!.untracked).toBe(true)
    expect(result.files[0]!.binary).toBe(true)
    expect(result.files[0]!.hunks).toHaveLength(0)
  })

  test("multi-line untracked file numbers every line", async () => {
    const dir = makeRepo("untracked-multi")
    const result = await getUncommittedDiff(dir)
    const adds = result.files[0]!.hunks[0]!.lines.filter((l) => l.type === "add")
    expect(adds.map((l) => l.newLine)).toEqual([1, 2, 3])
    expect(adds.map((l) => l.text)).toEqual(["one", "two", "three"])
  })

  test("the plugin's own history file never appears in the diff", async () => {
    const dir = makeRepo("self-noise")
    const result = await getUncommittedDiff(dir)
    expect(result.untracked).toEqual(["visible.txt"])
    expect(result.files.some((f) => f.path.startsWith(".opencode-review/"))).toBe(false)
  })

  test("staged file (not committed) appears in files with new-file hunk", async () => {
    const dir = makeRepo("staged")
    const result = await getUncommittedDiff(dir)
    expect(result.files).toHaveLength(1)
    const file = result.files[0]!
    expect(file.path).toBe("staged.txt")
    const add = file.hunks.flatMap((h) => h.lines).find((l) => l.type === "add" && l.text === "staged content")
    expect(add?.newLine).toBe(1)
  })

  test("modified tracked file appears in files with the right line number", async () => {
    const dir = makeRepo("modified")
    const result = await getUncommittedDiff(dir)
    expect(result.untracked).toHaveLength(0)
    expect(result.files).toHaveLength(1)
    expect(result.files[0]!.path).toBe("committed.txt")
    const add = result.files[0]!.hunks.flatMap((h) => h.lines).find((l) => l.type === "add" && l.text === "modified line")
    expect(add?.newLine).toBe(2)
  })
})
