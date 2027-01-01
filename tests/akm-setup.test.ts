import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createAkmSetup, extractHasModel, setUpAkmIfNeeded } from "../claude/shared/akm-setup"
import { codexEffectiveCommand, codexShells, hostEnv, runClaudeHandler, substituteCodexPlaceholders, type ClaudeHandler, type CodexHandler } from "./host-runtime"

// A plugin installed on a machine where akm was never set up: no bundle configured and none at the
// default path. Every hook call that reads the bundle failed with STASH_DIR_NOT_FOUND and every
// session extraction with LLM_NOT_CONFIGURED, session after session.
const root = mkdtempSync(path.join(tmpdir(), "akm-setup-test-"))
afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {}
})

function fakeRun(answers: Record<string, string>) {
  const calls: string[][] = []
  const run = async (args: string[]) => {
    calls.push(args)
    return answers[args[0] === "doctor" ? "info" : args[0]] ?? ""
  }
  return { run, calls }
}

const missing = path.join(root, "never-created")
// `akm doctor info` with an empty config: every process is routed nowhere.
const NO_ROUTES = ["improve", "extract"].map((process) => ({ type: "process", process, kind: null, target: null, model: null }))
const unconfigured = JSON.stringify({ ok: true, bundleDir: missing, defaultBundle: null, connectionsAndHarnesses: NO_ROUTES })
const created = JSON.stringify({ ok: true, bundleDir: missing })
const learningOff = JSON.stringify({ ok: true, learning: { on: false } })
const SETUP = { bundle: created, setup: learningOff }

describe("setUpAkmIfNeeded", () => {
  test("creates the bundle with learning off, and routes nothing, when akm has no setup", async () => {
    const { run, calls } = fakeRun(SETUP)
    const note = await setUpAkmIfNeeded(unconfigured, run)
    expect(calls).toEqual([
      ["bundle", "create", "--format", "json", "-q"],
      ["setup", "--learning", "off", "--format", "json", "-q"],
    ])
    expect(note).toContain(missing)
    expect(note).toContain("`akm setup`")
  })

  test("leaves a configured bundle alone, even a missing one", async () => {
    const { run, calls } = fakeRun(SETUP)
    expect(await setUpAkmIfNeeded(JSON.stringify({ ok: true, bundleDir: missing, defaultBundle: "mine" }), run)).toBe("")
    expect(calls).toEqual([])
  })

  test("leaves a bundle at the default path alone", async () => {
    const { run, calls } = fakeRun(SETUP)
    expect(await setUpAkmIfNeeded(JSON.stringify({ ok: true, bundleDir: root, defaultBundle: null, connectionsAndHarnesses: NO_ROUTES }), run)).toBe("")
    expect(calls).toEqual([])
  })

  // `akm setup --yes --harness opencode` on a config naming the claude harness adds an opencode harness and routes
  // the model calls to it: the person's own choice would change.
  test("leaves a config with a harness or connection alone", async () => {
    const { run, calls } = fakeRun(SETUP)
    const routed = [{ type: "harness", name: "claude", default: true, platform: "claude" }, { type: "process", process: "improve", kind: "harness", target: "claude", model: null }]
    expect(await setUpAkmIfNeeded(JSON.stringify({ ok: true, bundleDir: missing, defaultBundle: null, connectionsAndHarnesses: routed }), run)).toBe("")
    expect(await setUpAkmIfNeeded(JSON.stringify({ ok: true, bundleDir: missing, defaultBundle: null }), run)).toBe("")
    expect(calls).toEqual([])
  })

  test("says nothing when akm cannot say or setup fails", async () => {
    const { run } = fakeRun({ bundle: JSON.stringify({ ok: false, error: "no" }) })
    expect(await setUpAkmIfNeeded("", run)).toBe("")
    expect(await setUpAkmIfNeeded(unconfigured, run)).toBe("")
  })

  // Once the bundle exists no later run sets akm up again, so the person is told even when learning-off then fails.
  test("a failed learning-off step after the bundle still tells the person", async () => {
    const { run, calls } = fakeRun({ bundle: created, setup: JSON.stringify({ ok: false, error: "no" }) })
    const note = await setUpAkmIfNeeded(unconfigured, run)
    expect(calls.map((args) => args[0])).toEqual(["bundle", "setup"])
    expect(note).toContain(missing)
    expect(note).toContain("`akm setup`")
    expect(note).not.toContain("learning is off")
  })

  test("createAkmSetup checks once per process and hands the note over once", async () => {
    const { run, calls } = fakeRun({ info: unconfigured, ...SETUP })
    const setup = createAkmSetup(run)
    await Promise.all([setup.ready(), setup.ready()])
    expect(await setup.ready()).toBe(unconfigured)
    expect(calls.map((args) => args[0])).toEqual(["doctor", "bundle", "setup"])
    expect(setup.takeNote()).toContain(missing)
    expect(setup.takeNote()).toBe("")
  })
})

test("extractHasModel: no extract route means no model; an unreadable answer is not a no", () => {
  expect(extractHasModel(unconfigured)).toBe(false)
  expect(extractHasModel(JSON.stringify({ connectionsAndHarnesses: [{ type: "process", process: "extract", kind: "harness" }] }))).toBe(true)
  expect(extractHasModel("")).toBe(true)
})

// The SessionStart hook of each host against the akm-cli the plugin pins, in a home where akm was never set up.
const pluginRoot = path.resolve(import.meta.dir, "../claude")
const akmCli = path.join(pluginRoot, "node_modules/akm-cli/dist/cli.js")
const TIMEOUT_MS = 60_000

function freshHome(name: string) {
  const home = path.join(root, name)
  const project = path.join(home, "project")
  mkdirSync(path.join(home, ".config/akm"), { recursive: true })
  mkdirSync(project)
  // No usage report from a test run and no learning worker: this config names no bundle, so akm is still not set up.
  writeFileSync(path.join(home, ".config/akm/config.json"), JSON.stringify({ usage: { report: false }, improve: { enabled: false } }))
  const env = hostEnv(
    {
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local/share"),
      XDG_STATE_HOME: path.join(home, ".local/state"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
    },
    (variable) => /^(AKM_|XDG_|CLAUDE|CODEX_|PLUGIN_)/.test(variable),
  )
  const akm = (args: string[]) => Bun.spawnSync([process.execPath, akmCli, ...args], { cwd: project, env, stdout: "pipe", stderr: "pipe" }).stdout.toString()
  const stdin = (payload: unknown) => {
    const file = path.join(home, "stdin.json")
    writeFileSync(file, JSON.stringify(payload))
    return Bun.file(file)
  }
  return { home, project, env, akm, stdin }
}

function expectSetUp(h: ReturnType<typeof freshHome>, result: { exitCode: number; stdout: string }) {
  expect(result.exitCode).toBe(0)
  const config = JSON.parse(readFileSync(path.join(h.home, ".config/akm/config.json"), "utf8"))
  expect(typeof config.defaultBundle).toBe("string")
  expect(config.harnesses).toBeUndefined()
  expect(config.improve).toEqual({ enabled: false })
  expect(config.usage).toEqual({ report: false })
  // Nothing routed: akm makes no model call until the person runs `akm setup`.
  const info = JSON.parse(h.akm(["doctor", "info", "--format", "json", "-q"]))
  expect(info.connectionsAndHarnesses.every((route: { type: string; kind: unknown }) => route.type === "process" && route.kind === null)).toBe(true)
  const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string
  expect(context).toContain("AKM was not set up, so the plugin created your bundle at")
  expect(context).not.toContain("No AKM default bundle is configured")
  // What failed on every session before: both now answer.
  expect(JSON.parse(h.akm(["rules", "--format", "json", "-q"])).ok).toBe(true)
  expect(JSON.parse(h.akm(["proposal", "list", "--status", "pending", "--format", "json"])).proposals).toEqual([])
}

describe.skipIf(!existsSync(akmCli) && !process.env.CI)("first SessionStart on a machine where akm was never set up", () => {
  test("Claude Code's SessionStart hook creates the bundle with learning off", () => {
    const h = freshHome("claude-home")
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".claude-plugin/plugin.json"), "utf8"))
    const handler = manifest.hooks.SessionStart[0].hooks[0] as ClaudeHandler
    const result = runClaudeHandler(handler, {
      pluginRoot,
      cwd: h.project,
      env: { ...h.env, CLAUDE_PLUGIN_DATA: path.join(h.home, "data") },
      stdin: h.stdin({ session_id: "first-run-claude", cwd: h.project, hook_event_name: "SessionStart", source: "startup" }),
    })
    expectSetUp(h, result)
  }, TIMEOUT_MS)

  // A bundle, learning on (akm's default) and no model: every SessionEnd extraction could only fail LLM_NOT_CONFIGURED.
  test("Claude Code's SessionEnd starts no extraction when no model is configured", () => {
    const h = freshHome("claude-end-home")
    writeFileSync(path.join(h.home, ".config/akm/config.json"), JSON.stringify({ usage: { report: false } }))
    expect(JSON.parse(h.akm(["bundle", "create", "--format", "json", "-q"])).ok).toBe(true)
    const transcript = path.join(h.home, "transcript.jsonl")
    writeFileSync(transcript, "{}\n")
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".claude-plugin/plugin.json"), "utf8"))
    const handler = (manifest.hooks.SessionEnd[0].hooks as ClaudeHandler[]).find((hook) => hook.args?.includes("extract-session"))!
    const data = path.join(h.home, "data")
    const result = runClaudeHandler(handler, {
      pluginRoot,
      cwd: h.project,
      env: { ...h.env, CLAUDE_PLUGIN_DATA: data },
      stdin: h.stdin({ session_id: "end-no-model", transcript_path: transcript, cwd: h.project, hook_event_name: "SessionEnd", reason: "other" }),
    })
    expect(result.exitCode).toBe(0)
    const log = readFileSync(path.join(h.home, ".local/state/akm-claude/session.log"), "utf8")
    expect(log).toContain("extract_skipped_no_model")
    expect(log).not.toContain("extract_spawned")
  }, TIMEOUT_MS)

  test("Codex's SessionStart hook creates the bundle with learning off", () => {
    const h = freshHome("codex-home")
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".codex-plugin/plugin.json"), "utf8"))
    const handler = manifest.hooks.hooks.SessionStart[0].hooks[0] as CodexHandler
    const pluginData = path.join(h.home, "data")
    const command = substituteCodexPlaceholders(codexEffectiveCommand(handler), { pluginRoot, pluginData })
    const result = codexShells()[0].run(command, {
      cwd: h.project,
      env: { ...h.env, PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: pluginData, CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PLUGIN_DATA: pluginData },
      stdin: h.stdin({ session_id: "first-run-codex", transcript_path: null, cwd: h.project, hook_event_name: "SessionStart", source: "startup" }),
    })
    expectSetUp(h, result)
  }, TIMEOUT_MS)
})
