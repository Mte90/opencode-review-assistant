import { describe, expect, test, beforeAll, afterAll, beforeEach, afterEach } from "bun:test"
import { handle, setApiRunnerForTests, prune } from "../src/server/hub.js"
import { randomUUID } from "node:crypto"
import { writeFileSync, mkdirSync, rmSync, constants, existsSync, readFileSync } from "node:fs"
import { execSync } from "node:child_process"
import { join } from "node:path"

const FIXTURE_DIR = join("/tmp/opencode", "hub-test")
const createdDirs: string[] = []
let runnerCalls: Array<{ args: string[] }> = []

function fakeRunner(args: string[]): Promise<unknown> {
  runnerCalls.push({ args })
  if (args[0] === "session.list") {
    return Promise.resolve({
      data: [
        { id: "ses_a", title: "alpha", time: { updated: 1 } },
        { id: "ses_b", title: "beta", time: { updated: 2 } },
      ],
    })
  }
  if (args[0] === "agent.list") {
    return Promise.resolve({
      data: [
        { id: "oracle", name: "oracle", description: "d", mode: "subagent", hidden: false },
        { id: "primary", name: "primary", mode: "primary", hidden: false },
        { id: "hid", name: "hid", mode: "subagent", hidden: true },
      ],
    })
  }
  if (args[0] === "session.create") return Promise.resolve({ data: { id: "ses_child" } })
  if (args[0] === "session.prompt") return Promise.resolve({ data: {} })
  return Promise.resolve({ data: null })
}

function dataOf(args: string[]): Record<string, unknown> {
  const i = args.indexOf("--data")
  return JSON.parse(args[i + 1] ?? "{}") as Record<string, unknown>
}

function recorded(cmd: string): Array<{ args: string[] }> {
  return runnerCalls.filter((c) => c.args[0] === cmd)
}

function promptTexts(): string[] {
  return recorded("session.prompt").map((c) => String(dataOf(c.args).text ?? ""))
}

function git(dir: string, cmd: string): void {
  execSync(cmd, { cwd: dir, stdio: "ignore", timeout: 15000, killSignal: "SIGKILL" })
}

function makeRepo(): string {
  const dir = join(FIXTURE_DIR, `repo-${randomUUID()}`)
  createdDirs.push(dir)
  mkdirSync(dir, { recursive: true, mode: constants.S_IRWXU })
  try {
    git(dir, "git init -q")
    git(dir, "git config user.email t@t")
    git(dir, "git config user.name t")
    git(dir, "git config user.signingkey dummy")
    git(dir, "git config gpg.program /bin/true")
    writeFileSync(join(dir, "a.txt"), "hello\n", "utf8")
    git(dir, "git add a.txt")
    git(dir, "git commit -qm base")
    writeFileSync(join(dir, "a.txt"), "hello\nline two\n", "utf8")
    return dir
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    createdDirs.splice(createdDirs.indexOf(dir), 1)
    throw e
  }
}

function lastHistoryLine(dir: string): string {
  return readFileSync(join(dir, ".opencode-review", "history.jsonl"), "utf8").trim().split("\n").pop() ?? ""
}

const NOTE = { file: "a.txt", lineStart: 2, lineEnd: 2, note: "fix it", severity: "must" }

function post(path: string, body: unknown): Promise<Response> {
  return handle(new Request(`http://x${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }))
}

describe("hub integration", () => {
  beforeAll(() => {
    mkdirSync(FIXTURE_DIR, { recursive: true, mode: constants.S_IRWXU })
  })

  afterAll(() => {
    if (FIXTURE_DIR.startsWith("/tmp/opencode")) {
      for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true })
    }
    createdDirs.length = 0
    setApiRunnerForTests()
  })

  beforeEach(() => {
    runnerCalls = []
    setApiRunnerForTests(fakeRunner)
  })

  afterEach(() => {
    setApiRunnerForTests()
  })

  test("a. POST /api/instances registry count via real handle()", async () => {
    prune()
    for (const id of ["i1", "i2"]) {
      await post("/api/instances", { directory: "/x", id })
    }
    const res = await handle(new Request("http://x/api/projects"))
    expect(res.status).toBe(200)
    const out = (await res.json()) as { ok: boolean; projects: Array<{ directory: string; instances: number }> }
    expect(out.ok).toBe(true)
    expect(out.projects).toHaveLength(1)
    expect(out.projects[0]!.directory).toBe("/x")
    expect(out.projects[0]!.instances).toBe(2)
  })

  test("b. Registry expiry: prune removes expired entries", async () => {
    prune()
    await post("/api/instances", { directory: "/y", id: "i1" })
    prune(Date.now() + 31000)
    const res = await handle(new Request("http://x/api/projects"))
    const out = (await res.json()) as { projects: Array<{ directory: string }> }
    expect(out.projects.some((p) => p.directory === "/y")).toBe(false)
  })

  test("c. GET /api/sessions returns sessions ordered by last update", async () => {
    const res = await handle(new Request("http://x/api/sessions?directory=" + encodeURIComponent("/x")))
    expect(res.status).toBe(200)
    const out = (await res.json()) as { ok: boolean; sessions: Array<{ id: string; title: string }> }
    expect(out.sessions).toHaveLength(2)
    expect(out.sessions[0]!.id).toBe("ses_b")
    expect(out.sessions[0]!.title).toBe("beta")
    expect(out.sessions[1]!.id).toBe("ses_a")
    expect(out.sessions[1]!.title).toBe("alpha")
  })

  test("d. GET /api/agents filters hidden and non-subagents", async () => {
    const res = await handle(new Request("http://x/api/agents?directory=" + encodeURIComponent("/x")))
    expect(res.status).toBe(200)
    const out = (await res.json()) as { ok: boolean; agents: Array<{ id: string; description: string }> }
    expect(out.agents).toHaveLength(1)
    expect(out.agents[0]!.id).toBe("oracle")
    expect(out.agents[0]!.description).toBe("d")
  })

  test("e. POST /api/send records the prompt and writes history", async () => {
    const dir = makeRepo()
    const res = await post("/api/send", { directory: dir, sessionID: "ses_a", notes: [NOTE] })
    expect(res.status).toBe(200)
    const out = (await res.json()) as { ok: boolean; sent: number; sessionID: string }
    expect(out.ok).toBe(true)
    expect(out.sent).toBe(1)
    expect(out.sessionID).toBe("ses_a")
    const prompts = recorded("session.prompt")
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.args).toContain("sessionID=ses_a")
    expect(promptTexts()[0]).toContain("fix it")
    expect(promptTexts()[0]).toContain("a.txt:2")
    expect(existsSync(join(dir, ".opencode-review", "history.jsonl"))).toBe(true)
    expect(lastHistoryLine(dir)).toContain("ses_a")
    expect(lastHistoryLine(dir)).toContain("fix it")
  })

  test("f. POST /api/send with unknown session returns 400", async () => {
    const dir = makeRepo()
    const res = await post("/api/send", { directory: dir, sessionID: "ses_zz", notes: [NOTE] })
    expect(res.status).toBe(400)
    const out = (await res.json()) as { error: string }
    expect(out.error).toBe("unknown session — pick one from the list")
  })

  test("g. POST /api/launch creates a child session and prompts it", async () => {
    const dir = makeRepo()
    const res = await post("/api/launch", { directory: dir, parentID: "ses_a", agent: "oracle", notes: [] })
    expect(res.status).toBe(200)
    const out = (await res.json()) as { ok: boolean; sessionID: string; agent: string }
    expect(out.ok).toBe(true)
    expect(out.sessionID).toBe("ses_child")
    expect(out.agent).toBe("oracle")
    const creates = recorded("session.create")
    expect(creates).toHaveLength(1)
    const payload = dataOf(creates[0]!.args)
    expect(payload.parentID).toBe("ses_a")
    expect(payload.agent).toBe("oracle")
    expect(payload.title).toBe("rv review")
    expect((payload.location as Record<string, unknown>).directory).toBe(dir)
    expect(promptTexts()[0]).toContain("report concrete issues")
    expect(recorded("session.prompt")[0]!.args).toContain("sessionID=ses_child")
  })

  test("h. POST /api/launch with notes sends them to the child prompt", async () => {
    const dir = makeRepo()
    const res = await post("/api/launch", { directory: dir, parentID: "ses_a", agent: "oracle", notes: [NOTE] })
    expect(res.status).toBe(200)
    expect(promptTexts()[0]).toContain("fix it")
    expect(promptTexts()[0]).toContain("a.txt:2")
    expect(lastHistoryLine(dir)).toContain("ses_child")
  })

  test("i. POST /api/launch with unknown agent returns 400", async () => {
    const dir = makeRepo()
    const res = await post("/api/launch", { directory: dir, parentID: "ses_a", agent: "primary", notes: [] })
    expect(res.status).toBe(400)
    const out = (await res.json()) as { error: string }
    expect(out.error).toBe("unknown agent — pick one from the list")
  })
})
