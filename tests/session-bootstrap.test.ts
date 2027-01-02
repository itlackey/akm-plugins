import { afterEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { type FakeAkmAsset, installFakeAkm, readCallLog } from "../evals/lib/fake-akm"
import { type BootstrapOptions, type BootstrapRun, type SessionBootstrapText, DUPLICATE_WINDOW_MS, USAGE_LIST_SIZE, claimBootstrap, loadSessionBootstrap } from "../claude/shared/session-bootstrap"
import { createSessionBootstrap } from "../opencode-shared/session-bootstrap"
import { PLUGIN_DIR, codexEffectiveCommand, codexShells, hostEnv, installScriptedAkm, makeBinDir, runClaudeHandler, sandboxPath, substituteCodexPlaceholders, itPosix, type ClaudeHandler, type CodexHandler } from "./host-runtime"

// The session bootstrap (#154): the project's rules and the assets used most in it, loaded at session
// start and after each compaction. The loader runs against the repo's fake akm, which models akm's
// project, rule and usage contract: `rules` and `doctor metrics assets`.

const repoRoot = path.resolve(import.meta.dir, "..")
const pluginDir = path.join(repoRoot, "claude")
const manifest = JSON.parse(readFileSync(path.join(pluginDir, ".claude-plugin/plugin.json"), "utf8"))

const tempDirs: string[] = []
function makeTempDir() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "akm-bootstrap-")))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

const rule = (name: string, bullets: string, project?: string): FakeAkmAsset => ({
  ref: `rules/${name}`,
  type: "rule",
  name,
  description: `${name} rules`,
  keywords: [],
  body: `---\ndescription: ${name} rules\n${project ? `project: ${project}\n` : ""}---\n${bullets}\n`,
  ...(project ? { project } : {}),
})
const asset = (type: string, name: string, description = `${name} description`): FakeAkmAsset => ({
  ref: `${type}s/${name}`,
  type,
  name,
  description,
  keywords: [],
})

type World = { root: string; acme: string; beta: string; elsewhere: string; binDir: string; callLog: string; run: (cwd: string) => BootstrapRun; usageFile: string }

/** A fake akm with two projects (acme, beta) and a default bundle named "bundle". */
function makeWorld(options: { assets?: FakeAkmAsset[]; usage?: Array<{ ref: string; project?: string; source?: string }> } = {}): World {
  const root = makeTempDir()
  const acme = path.join(root, "work", "acme")
  const beta = path.join(root, "work", "beta")
  const elsewhere = path.join(root, "elsewhere")
  for (const dir of [acme, beta, elsewhere]) mkdirSync(dir, { recursive: true })
  const binDir = makeBinDir(root)
  const callLog = path.join(root, "calls", "akm.log")
  const assets = options.assets ?? [
    rule("shared", "- Use tabs"),
    rule("acme-only", "- Acme: no force pushes", "acme"),
    rule("beta-only", "- Beta: squash merges", "beta"),
    asset("skill", "deploy"),
    asset("skill", "review"),
    asset("knowledge", "runbook"),
  ]
  const usage = options.usage ?? [
    { ref: "skills/deploy", project: "acme" },
    { ref: "skills/deploy", project: "acme" },
    { ref: "skills/review", project: "acme" },
    { ref: "knowledge/runbook", project: "beta" },
    { ref: "knowledge/runbook", project: "beta" },
    { ref: "skills/review", project: "beta" },
    { ref: "skills/review" },
    { ref: "skills/review" },
    { ref: "skills/review" },
  ]
  const fake = installFakeAkm({
    binDir,
    callLog,
    assets,
    usage,
    projects: { acme: { paths: [acme] }, beta: { paths: [beta] } },
  })
  mkdirSync(path.dirname(callLog), { recursive: true })
  const run = (cwd: string): BootstrapRun => async (args) => {
    const child = Bun.spawn([fake.akmPath, ...args], { cwd, stdout: "pipe", stderr: "pipe" })
    const [stdout] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    return (await child.exited) === 0 ? stdout : ""
  }
  return { root, acme, beta, elsewhere, binDir, callLog, run, usageFile: path.join(path.dirname(callLog), "akm-usage-events.json") }
}

const calls = (world: World) => readCallLog(world.callLog).map((call) => call.argv)
const BIG = 100_000
/** Both parts as a host joins them: the rules, then the list. */
const loadText = async (run: BootstrapRun, options: BootstrapOptions) => {
  const { rules, list } = await loadSessionBootstrap(run, options)
  return [rules, list].filter(Boolean).join("\n\n")
}

describe("loadSessionBootstrap", () => {
  it("gives the project's rules in full under their refs, then its most used assets, refs and descriptions only", async () => {
    const world = makeWorld()
    const text = await loadText(world.run(world.acme), { budgetChars: BIG })
    expect(text).toContain("# AKM rules for this session")
    expect(text).toContain("## rules/shared\n- Use tabs")
    expect(text).toContain("## rules/acme-only\n- Acme: no force pushes")
    expect(text).not.toContain("beta-only")
    expect(text).not.toContain("description:") // frontmatter is not rule text
    // Rule text first, then the list; most used first; a line is the ref and its description.
    expect(text.indexOf("## rules/acme-only")).toBeLessThan(text.indexOf("# AKM assets used most here"))
    expect(text).toContain("- skills/deploy — deploy description\n- skills/review — review description")
    expect(text).not.toContain("knowledge/runbook") // beta's, never leaked into acme's list
    // No counts or ranking evidence reach the agent.
    expect(text).not.toMatch(/\b\d+ (times|shows|events)\b|count|score/i)
  })

  it("the directory-selected project and an explicit override select the same rules and usage", async () => {
    const world = makeWorld()
    const byDirectory = await loadText(world.run(world.acme), { budgetChars: BIG })
    const byOverride = await loadText(world.run(world.elsewhere), { project: "acme", budgetChars: BIG })
    expect(byOverride).toBe(byDirectory)
    // The override is passed to akm as `--project`, on both calls.
    for (const verb of ["rules", "doctor"]) expect(calls(world).some((a) => a[0] === verb && a.join(" ").includes("--project acme"))).toBe(true)
  })

  it("two projects with different usage get different lists and their own rules", async () => {
    const world = makeWorld()
    const acme = await loadText(world.run(world.acme), { budgetChars: BIG })
    const beta = await loadText(world.run(world.beta), { budgetChars: BIG })
    expect(acme).not.toBe(beta)
    expect(beta).toContain("rules/beta-only")
    expect(beta).not.toContain("rules/acme-only")
    expect(beta.indexOf("knowledge/runbook")).toBeLessThan(beta.indexOf("skills/review"))
    expect(beta).not.toContain("skills/deploy")
  })

  it("with no project, takes the shared rules and reads the list from the bundle akm read, with no selection filters or preferences", async () => {
    const world = makeWorld()
    const text = await loadText(world.run(world.elsewhere), { budgetChars: BIG })
    expect(text).toContain("rules/shared")
    expect(text).not.toContain("acme-only")
    expect(text).not.toContain("beta-only")
    // Every show counts without a project, so review (5) leads deploy (2) and runbook (2).
    expect(text.indexOf("skills/review")).toBeLessThan(text.indexOf("skills/deploy"))
    const argv = calls(world)
    expect(argv.map((a) => a[0])).toEqual(["rules", "doctor"])
    expect(argv[0]).not.toContain("--project")
    expect(argv[1].join(" ")).toContain("--project none --from bundle")
    expect(argv[1]).not.toContain("--filter")
    expect(argv[1]).not.toContain("--prefer")
  })

  it("with no project and no bundle read, passes `--project none` and no `--from`", async () => {
    const argv: string[][] = []
    const run: BootstrapRun = async (args) => {
      argv.push(args)
      return args[0] === "rules" ? JSON.stringify({ ok: true, bundles: [], rules: [{ ref: "rules/r", content: "- x" }] }) : JSON.stringify({ results: [] })
    }
    expect(await loadText(run, { budgetChars: BIG })).toContain("## rules/r")
    expect(argv[1].slice(-2)).toEqual(["--project", "none"])
    expect(argv[1]).not.toContain("--from")
  })

  it("a project with rules and no usage history still gets its rules, and no list that implies a history", async () => {
    const world = makeWorld({ usage: [] })
    const text = await loadText(world.run(world.acme), { budgetChars: BIG })
    expect(text).toContain("## rules/acme-only")
    expect(text).not.toContain("used most")
  })

  it("a project with usage and no rules gets the list alone", async () => {
    const world = makeWorld({ assets: [asset("skill", "deploy")], usage: [{ ref: "skills/deploy", project: "acme" }] })
    const text = await loadText(world.run(world.acme), { budgetChars: BIG })
    expect(text).not.toContain("# AKM rules")
    expect(text).toContain("- skills/deploy — deploy description")
  })

  it("has nothing to say with no rules and no history", async () => {
    const world = makeWorld({ assets: [asset("skill", "deploy")], usage: [] })
    expect(await loadText(world.run(world.acme), { budgetChars: BIG })).toBe("")
  })

  it("makes one `rules` call and one list call, and no search or show", async () => {
    const world = makeWorld()
    await loadText(world.run(world.acme), { budgetChars: BIG })
    expect(calls(world).map((a) => a.slice(0, a[0] === "doctor" ? 3 : 1).join(" "))).toEqual(["rules", "doctor metrics assets"])
    expect(existsSync(world.usageFile)).toBe(false)
  })

  it("gives every rule whole, whatever the list's budget", async () => {
    const rules = Array.from({ length: 6 }, (_, n) => rule(`r${n}`, `- ${"x".repeat(1000)} rule ${n}`))
    const world = makeWorld({ assets: rules, usage: [] })
    for (const budgetChars of [BIG, 700, 0]) {
      const { rules: text } = await loadSessionBootstrap(world.run(world.acme), { budgetChars })
      expect([...text.matchAll(/^## rules\/r(\d)\n- x{1000} rule \1$/gm)]).toHaveLength(6)
      expect(text).not.toContain("left out")
    }
  })

  it("the budget is the list's alone: it is cut to it, saying so, and the rules take none of it", async () => {
    const usage = Array.from({ length: 6 }, (_, n) => ({ ref: `skills/s${n}`, project: "acme" }))
    const assets = usage.map((u, n) => asset("skill", `s${n}`, "d".repeat(80)))
    const withRule = makeWorld({ assets: [rule("a", `- ${"k".repeat(2000)}`), ...assets], usage })
    const { rules, list } = await loadSessionBootstrap(withRule.run(withRule.acme), { budgetChars: 500 })
    expect(rules).toContain(`## rules/a\n- ${"k".repeat(2000)}`)
    expect(list).toContain("(The list was cut to fit the context budget.)")
    expect(list.length).toBeLessThanOrEqual(500)
    const noRule = makeWorld({ assets, usage })
    expect((await loadSessionBootstrap(noRule.run(noRule.acme), { budgetChars: 500 })).list).toBe(list)
  })

  it("lists at most USAGE_LIST_SIZE assets", async () => {
    const usage = Array.from({ length: USAGE_LIST_SIZE + 4 }, (_, n) => ({ ref: `skills/s${String(n).padStart(2, "0")}`, project: "acme" }))
    const world = makeWorld({ assets: usage.map((u, n) => asset("skill", `s${String(n).padStart(2, "0")}`)), usage })
    const text = await loadText(world.run(world.acme), { budgetChars: BIG })
    expect(text.split("\n").filter((line) => line.startsWith("- skills/"))).toHaveLength(USAGE_LIST_SIZE)
  })

  it("returns nothing, and does not throw, when akm fails", async () => {
    expect(await loadText(async () => "", { budgetChars: BIG })).toBe("")
    expect(await loadText(async () => "not json", { budgetChars: BIG })).toBe("")
    expect(await loadText(async () => { throw new Error("spawn failed") }, { budgetChars: BIG })).toBe("")
  })

  it("with no budget for the list, gives the rules alone and does not read the list", async () => {
    const world = makeWorld()
    const { rules, list } = await loadSessionBootstrap(world.run(world.acme), { budgetChars: 0 })
    expect(rules).toContain("## rules/acme-only\n- Acme: no force pushes")
    expect(list).toBe("")
    expect(calls(world).map((a) => a[0])).toEqual(["rules"])
  })

  it("keeps the other half when one lookup fails", async () => {
    const world = makeWorld()
    const real = world.run(world.acme)
    const noList: BootstrapRun = async (args) => (args[0] === "doctor" ? "" : real(args))
    const text = await loadText(noList, { budgetChars: BIG })
    expect(text).toContain("## rules/acme-only")
    expect(text).not.toContain("used most")
  })
})

describe("claimBootstrap", () => {
  it("lets one callback per event through, and a later event of the same kind once the window has passed", () => {
    const seen: Record<string, number> = {}
    expect(claimBootstrap(seen, "s1:compact", 1_000)).toBe(true)
    expect(claimBootstrap(seen, "s1:compact", 1_000 + DUPLICATE_WINDOW_MS - 1)).toBe(false)
    expect(claimBootstrap(seen, "s1:start", 1_005)).toBe(true) // another kind
    expect(claimBootstrap(seen, "s2:compact", 1_005)).toBe(true) // another session
    expect(claimBootstrap(seen, "s1:compact", 1_000 + DUPLICATE_WINDOW_MS + 1)).toBe(true)
  })
})

describe("createSessionBootstrap (OpenCode)", () => {
  const held = (rules: string) => ({ rules, list: "" })
  function holder() {
    const loads: string[] = []
    let next = held("rules v1")
    let release: (() => void) | undefined
    let gate: Promise<void> | undefined
    const bootstrap = createSessionBootstrap(async (sessionID) => {
      loads.push(sessionID)
      if (gate) await gate
      return next
    })
    return {
      bootstrap,
      loads,
      setNext: (text: string) => void (next = held(text)),
      hold: () => void (gate = new Promise<void>((resolve) => (release = resolve))),
      release: () => release?.(),
    }
  }

  it("loads once when a session starts, however often it is asked and however many callbacks arrive", async () => {
    const h = holder()
    await Promise.all([h.bootstrap.ensure("s1"), h.bootstrap.ensure("s1")])
    await h.bootstrap.ensure("s1") // every later request
    expect(h.loads).toEqual(["s1"])
    expect(await h.bootstrap.text("s1")).toEqual(held("rules v1"))
  })

  it("reloads after a compaction, once per event, and the next request waits for it", async () => {
    const h = holder()
    await h.bootstrap.ensure("s1")
    h.setNext("rules v2")
    h.hold()
    const compacted = h.bootstrap.compacted("s1")
    const duplicate = h.bootstrap.compacted("s1") // the duplicate callback shares the load
    const pending = h.bootstrap.text("s1")
    h.release()
    await Promise.all([compacted, duplicate])
    expect(await pending).toEqual(held("rules v2"))
    expect(h.loads).toEqual(["s1", "s1"])
  })

  it("keeps what a session holds when a reload finds nothing, and forgets a session on clear", async () => {
    const h = holder()
    await h.bootstrap.ensure("s1")
    h.setNext("")
    await h.bootstrap.compacted("s1") // a failed or empty lookup
    expect(await h.bootstrap.text("s1")).toEqual(held("rules v1"))
    h.bootstrap.clear("s1")
    expect(await h.bootstrap.text("s1")).toEqual(held(""))
  })

  it("a session the plugin first sees later (a resumed one) is loaded on first use", async () => {
    const h = holder()
    expect(await h.bootstrap.text("resumed")).toEqual(held("")) // nothing is loaded by merely asking
    await h.bootstrap.ensure("resumed")
    expect(await h.bootstrap.text("resumed")).toEqual(held("rules v1"))
  })
})

// --- the Claude Code / Codex hook -----------------------------------------------------------------

// What Claude Code passes on from one hook, measured with the real Claude Code 2.1.283: a message of this many
// characters arrives whole, and one character more is replaced by its first 2,000 and a file path.
const HOST_LIMIT = 10_000
/** The rules section as a session or a subagent is given it: each rule whole under its ref, in ref order. */
const rulesSection = (rules: string[][]) =>
  ["# AKM rules for this session\nStanding rules from the AKM bundle. Each is under its source ref.", ...rules.map(([name, body]) => `## rules/${name}\n${body}`)].join("\n\n")

describe("session-start hook", () => {
  const handler = manifest.hooks.SessionStart[0].hooks[0] as ClaudeHandler
  const SESSION = "bootstrap-session-1"

  function startHook(world: World, input: Record<string, unknown>, env: Record<string, string> = {}) {
    const stateHome = path.join(world.root, "xdg-state")
    const home = path.join(world.root, "home")
    mkdirSync(home, { recursive: true })
    const inputPath = path.join(world.root, `stdin-${Math.random().toString(36).slice(2)}.json`)
    writeFileSync(inputPath, JSON.stringify({ session_id: SESSION, cwd: world.acme, ...input }))
    const result = runClaudeHandler(handler, {
      pluginRoot: PLUGIN_DIR,
      cwd: world.acme,
      env: hostEnv({ HOME: home, XDG_STATE_HOME: stateHome, PATH: sandboxPath(world.binDir), CLAUDE_PLUGIN_OPTION_AUTO_LEARNING: "0", ...env }, (name) => /^(AKM_|XDG_|CLAUDE_PLUGIN_|PLUGIN_)/.test(name)),
      stdin: Bun.file(inputPath),
    })
    expect(result.exitCode).toBe(0)
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string
    return { context, stateDir: path.join(stateHome, "akm-claude") }
  }
  const bootstrapCalls = (world: World) => calls(world).filter((a) => a[0] === "doctor" && a[1] === "metrics" && a[2] === "assets").length

  itPosix("a fresh session starts with the rules and the most used list in its context, ahead of the closing note", () => {
    const world = makeWorld()
    const { context } = startHook(world, { source: "startup" })
    expect(context).toContain("## rules/acme-only\n- Acme: no force pushes")
    expect(context).toContain("- skills/deploy — deploy description")
    expect(context.indexOf("# AKM rules for this session")).toBeLessThan(context.indexOf("# AKM assets used most here"))
    expect(context.indexOf("# AKM assets used most here")).toBeLessThan(context.indexOf("The public plugin surface"))
  })

  itPosix("a missing source is a start", () => {
    const world = makeWorld()
    const { context } = startHook(world, {})
    expect(context).toContain("## rules/acme-only")
  })

  itPosix("a compaction reloads both into the new context, each time", () => {
    const world = makeWorld()
    const first = startHook(world, { source: "startup" })
    const second = startHook(world, { source: "compact" })
    expect(second.context).toContain("## rules/acme-only")
    expect(second.context).toContain("# AKM assets used most here")
    expect(bootstrapCalls(world)).toBe(2)
    // A later compaction of the same session is a new event once the duplicate window has passed.
    const marker = path.join(first.stateDir, "bootstrap", `${SESSION}.compact`)
    const aged = new Date(Date.now() - 2 * DUPLICATE_WINDOW_MS)
    utimesSync(marker, aged, aged)
    const third = startHook(world, { source: "compact" })
    expect(third.context).toContain("## rules/acme-only")
    expect(bootstrapCalls(world)).toBe(3)
  })

  itPosix("a duplicate callback for the same start or compaction adds nothing", () => {
    const world = makeWorld()
    startHook(world, { source: "startup" })
    const duplicate = startHook(world, { source: "startup" })
    expect(duplicate.context).not.toContain("# AKM rules")
    expect(duplicate.context).not.toContain("used most")
    startHook(world, { source: "compact" })
    expect(startHook(world, { source: "compact" }).context).not.toContain("# AKM rules")
    expect(bootstrapCalls(world)).toBe(2)
  })

  itPosix("a fork carries the transcript, so it does not reload either", () => {
    const world = makeWorld()
    expect(startHook(world, { source: "fork" }).context).not.toContain("# AKM rules")
    expect(bootstrapCalls(world)).toBe(0)
  })

  itPosix("with many rules the context stays whole: no clipped note, no dangling provenance banner", () => {
    const rules = Array.from({ length: 8 }, (_, n) => rule(`r${n}`, `- ${"y".repeat(400)}`))
    const usage = Array.from({ length: 10 }, (_, n) => ({ ref: `skills/s${n}`, project: "acme" }))
    const world = makeWorld({ assets: [...rules, ...usage.map((u, n) => asset("skill", `s${n}`, "d".repeat(100)))], usage })
    writeFileSync(path.join(world.acme, "package.json"), JSON.stringify({ name: "acme-app", description: "acme app" }))
    const { context } = startHook(world, { source: "startup" })
    expect(context).not.toContain("[truncated for context]")
    // Every rule is there whole, and the budget is what the rest of the context keeps to.
    const ruleText = rulesSection(rules.map((_, n) => [`r${n}`, `- ${"y".repeat(400)}`]))
    expect(context).toContain(ruleText)
    expect(context.length - ruleText.length).toBeLessThanOrEqual(4000)
    // The curation is whole (banner, a hit, tip) or absent.
    expect(context.split("<!-- AKM PROVENANCE").length).toBe(context.split("Tip: call `akm show <ref>`").length)
    expect(context).toContain("The public plugin surface")
  })

  // The sizes of the report (#230): three ordinary rules, none of which the 4000-character budget could hold.
  itPosix("a project's rules arrive whole, however long the plugin's own introduction is", () => {
    const bodies = [["build", `- ${"a".repeat(2461)}`], ["review", `- ${"b".repeat(1574)}`], ["test", `- ${"c".repeat(1510)}`]]
    const world = makeWorld({ assets: bodies.map(([name, body]) => rule(name, body)), usage: [] })
    const { context } = startHook(world, { source: "startup" })
    expect(context).toContain(rulesSection(bodies))
    expect(context).not.toContain("left out")
    expect(context).toContain("# AKM is available in this session")
    expect(context).toContain("The public plugin surface")
    expect(context.length).toBeLessThanOrEqual(HOST_LIMIT)
  })

  itPosix("a resume without compaction does not reload", () => {
    const world = makeWorld()
    const { context } = startHook(world, { source: "resume" })
    expect(context).not.toContain("# AKM rules")
    expect(bootstrapCalls(world)).toBe(0)
  })

  itPosix("prompt-time curate does not reload the bootstrap", () => {
    const world = makeWorld()
    startHook(world, { source: "startup" })
    const before = bootstrapCalls(world)
    const prompt = "help me deploy the acme review runbook before the release cut this afternoon"
    const inputPath = path.join(world.root, "prompt.json")
    writeFileSync(inputPath, JSON.stringify({ session_id: SESSION, cwd: world.acme, prompt }))
    const promptHandler = manifest.hooks.UserPromptSubmit[0].hooks[0] as ClaudeHandler
    const result = runClaudeHandler(promptHandler, {
      pluginRoot: PLUGIN_DIR,
      cwd: world.acme,
      env: hostEnv({ HOME: path.join(world.root, "home"), XDG_STATE_HOME: path.join(world.root, "xdg-state"), PATH: sandboxPath(world.binDir), CLAUDE_PLUGIN_OPTION_AUTO_LEARNING: "0" }, (name) => /^(AKM_|XDG_|CLAUDE_PLUGIN_|PLUGIN_)/.test(name)),
      stdin: Bun.file(inputPath),
    })
    expect(result.exitCode).toBe(0)
    expect(bootstrapCalls(world)).toBe(before)
    const curate = calls(world).find((a) => a[0] === "curate" && a.at(-1) === prompt)
    expect(curate).toBeDefined()
    expect(curate?.join(" ")).toContain("--limit 5")
    const injected = result.stdout ? (JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string) : ""
    for (const ref of ["skills/deploy", "skills/review"]) expect(injected).toContain(ref)
  })

  itPosix("a failing akm leaves the session usable: the primer still arrives", () => {
    const world = makeWorld()
    installScriptedAkm(
      world.binDir,
      `if (args[0] === "--version") { console.log("akm 0.10.26101002"); process.exit(0) }
if (args[0] === "rules") { process.stderr.write(JSON.stringify({ ok: false, error: "boom" })); process.exit(1) }
process.exit(0)`,
    )
    const { context, stateDir } = startHook(world, { source: "startup" })
    expect(context).toContain("# AKM is available in this session")
    expect(context).not.toContain("# AKM rules")
    expect(readFileSync(path.join(stateDir, "session.log"), "utf8")).toContain("akm_failed")
    expect(readdirSync(path.join(stateDir, "bootstrap")).length).toBe(1)
  })
})

describe("subagent-start hook", () => {
  const handler = manifest.hooks.SubagentStart[0].hooks[0] as ClaudeHandler

  /** Runs the hook with what the real Claude Code 2.1.283 sends it: the agent's id and type, and no task. */
  function subagentHook(world: World) {
    const stateHome = path.join(world.root, "xdg-state")
    const home = path.join(world.root, "home")
    mkdirSync(home, { recursive: true })
    const inputPath = path.join(world.root, "subagent-stdin.json")
    writeFileSync(
      inputPath,
      JSON.stringify({ session_id: "parent-session-1", transcript_path: path.join(home, "transcript.jsonl"), cwd: world.acme, prompt_id: "prompt-1", agent_id: "a51dab65a0b7ee371", agent_type: "general-purpose", hook_event_name: "SubagentStart" }),
    )
    const result = runClaudeHandler(handler, {
      pluginRoot: PLUGIN_DIR,
      cwd: world.acme,
      env: hostEnv({ HOME: home, XDG_STATE_HOME: stateHome, PATH: sandboxPath(world.binDir), CLAUDE_PLUGIN_OPTION_AUTO_LEARNING: "0" }, (name) => /^(AKM_|XDG_|CLAUDE_PLUGIN_|PLUGIN_)/.test(name)),
      stdin: Bun.file(inputPath),
    })
    expect(result.exitCode).toBe(0)
    return { stdout: result.stdout.trim(), stateDir: path.join(stateHome, "akm-claude") }
  }

  itPosix("a subagent is given the project's rules whole, and nothing else", () => {
    const bodies = [["acme-only", `- ${"a".repeat(2461)}`], ["shared", `- ${"b".repeat(3000)}`]]
    const world = makeWorld({ assets: [rule("shared", bodies[1][1]), rule("acme-only", bodies[0][1], "acme"), rule("beta-only", "- Beta: squash merges", "beta"), asset("skill", "deploy")], usage: [{ ref: "skills/deploy", project: "acme" }] })
    const { stdout, stateDir } = subagentHook(world)
    expect(JSON.parse(stdout)).toEqual({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: rulesSection(bodies) } })
    // One `akm rules` call: no list, no curation.
    expect(calls(world).map((a) => a[0]).filter((verb) => verb !== "--version")).toEqual(["rules"])
    const event = readFileSync(path.join(stateDir, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((e) => e.event === "subagent_started")
    expect(event.input).toEqual({ agentType: "general-purpose" })
  })

  itPosix("Codex runs the same hook for its subagents: the project's rules, whole", () => {
    const codexManifest = JSON.parse(readFileSync(path.join(import.meta.dir, "../claude/.codex-plugin/plugin.json"), "utf8"))
    const codexHandler = codexManifest.hooks.hooks.SubagentStart[0].hooks[0] as CodexHandler
    const world = makeWorld({ assets: [rule("shared", "- Use tabs"), rule("acme-only", "- Acme: rebase, never merge", "acme")] })
    const pluginData = path.join(world.root, "codex-data")
    const inputPath = path.join(world.root, "codex-subagent-stdin.json")
    writeFileSync(inputPath, JSON.stringify({ session_id: "codex-parent-1", transcript_path: null, cwd: world.acme, agent_id: "019c-child", agent_type: "default", hook_event_name: "SubagentStart" }))

    const result = codexShells()[0].run(substituteCodexPlaceholders(codexEffectiveCommand(codexHandler), { pluginRoot: PLUGIN_DIR, pluginData }), {
      cwd: world.acme,
      env: hostEnv({ HOME: path.join(world.root, "home"), PATH: sandboxPath(world.binDir), PLUGIN_ROOT: PLUGIN_DIR, PLUGIN_DATA: pluginData }, (name) => /^(AKM_|XDG_|CLAUDE_PLUGIN_|PLUGIN_)/.test(name)),
      stdin: Bun.file(inputPath),
    })

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: rulesSection([["acme-only", "- Acme: rebase, never merge"], ["shared", "- Use tabs"]]) },
    })
  })

  itPosix("a project with no rules adds nothing to a subagent", () => {
    const world = makeWorld({ assets: [asset("skill", "deploy")], usage: [{ ref: "skills/deploy", project: "acme" }] })
    expect(subagentHook(world).stdout).toBe("")
  })

  itPosix("a failing akm adds nothing and does not fail the hook", () => {
    const world = makeWorld()
    installScriptedAkm(world.binDir, `process.stderr.write("boom"); process.exit(1)`)
    expect(subagentHook(world).stdout).toBe("")
  })
})

describe("loadSessionBootstrap: failures, sources and time", () => {
  it("a failed `akm rules` call gives no block and no list call", async () => {
    const world = makeWorld()
    const real = world.run(world.acme)
    const flaky: BootstrapRun = async (args) => (args[0] === "rules" ? "" : real(args))
    expect(await loadText(flaky, { budgetChars: BIG })).toBe("")
    expect(calls(world).map((a) => a[0])).toEqual([])
  })

  it("an explicit override akm rejects takes the same path", async () => {
    const world = makeWorld()
    const real = world.run(world.elsewhere)
    const rejecting: BootstrapRun = async (args) => (args.includes("bogus") ? "" : real(args))
    expect(await loadText(rejecting, { project: "bogus", budgetChars: BIG })).toBe("")
    expect(calls(world)).toEqual([])
  })

  it("with no project, assets of other bundles are not read, only the default bundle's", async () => {
    const other = (a: FakeAkmAsset): FakeAkmAsset => ({ ...a, bundle: "other" })
    const world = makeWorld({
      assets: [rule("shared", "- Use tabs"), { ...rule("elsewhere", "- Other bundle rule"), bundle: "other" }, asset("skill", "mine"), other(asset("skill", "theirs"))],
      usage: [{ ref: "skills/mine" }, { ref: "skills/theirs" }, { ref: "skills/theirs" }],
    })
    const text = await loadText(world.run(world.elsewhere), { budgetChars: BIG })
    expect(text).toContain("rules/shared")
    expect(text).toContain("skills/mine")
    expect(text).not.toContain("elsewhere")
    expect(text).not.toContain("skills/theirs")
  })

  it("reads no list once its deadline has passed", async () => {
    const world = makeWorld()
    const text = await loadText(world.run(world.acme), { budgetChars: BIG, deadlineMs: 0 })
    expect(calls(world).map((a) => a[0])).toEqual(["rules"])
    expect(text).toContain("## rules/acme-only")
    expect(text).not.toContain("used most")
  })

  it("says when the list was left out because no line fit", async () => {
    const world = makeWorld({ assets: [rule("a", "- keep"), asset("skill", "deploy", "d".repeat(160))], usage: [{ ref: "skills/deploy", project: "acme" }] })
    const tight = await loadText(world.run(world.acme), { budgetChars: 150 })
    expect(tight).toContain("## rules/a")
    expect(tight).toContain("The list of most-used assets was left out")
  })

  it("read-only sessions are pointed at the akm tool, not at the CLI", async () => {
    const world = makeWorld()
    const text = await loadText(world.run(world.acme), { budgetChars: BIG, readonly: true })
    expect(text).toContain("Read one with `akm_show` before relying on it.")
    expect(text).not.toContain("akm show <ref>")
  })
})

describe("createSessionBootstrap: a slow akm does not hold a request back", () => {
  it("returns what is held once the wait has passed, and the load finishes for the next request", async () => {
    let finish!: (text: SessionBootstrapText) => void
    const bootstrap = createSessionBootstrap(() => new Promise<SessionBootstrapText>((resolve) => (finish = resolve)), 30)
    void bootstrap.ensure("s1")
    const started = Date.now()
    expect(await bootstrap.text("s1")).toEqual({ rules: "", list: "" })
    expect(Date.now() - started).toBeLessThan(500)
    finish({ rules: "late rules", list: "" })
    await Bun.sleep(10)
    expect(await bootstrap.text("s1")).toEqual({ rules: "late rules", list: "" })
  })
})
