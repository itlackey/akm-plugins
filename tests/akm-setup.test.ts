import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createAkmSetup, setUpAkmIfNeeded } from "../claude/shared/akm-setup"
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
const setUp = JSON.stringify({ ok: true, bundleDir: missing })

describe("setUpAkmIfNeeded", () => {
  test("sets akm up for the host when no bundle is configured and none exists", async () => {
    const { run, calls } = fakeRun({ setup: setUp })
    const note = await setUpAkmIfNeeded(unconfigured, run, "opencode")
    expect(calls).toEqual([["setup", "--yes", "--harness", "opencode", "--no-probe", "--format", "json", "-q"]])
    expect(note).toContain(missing)
    expect(note).toContain("`akm setup`")
  })

  test("leaves a configured bundle alone, even a missing one", async () => {
    const { run, calls } = fakeRun({ setup: setUp })
    expect(await setUpAkmIfNeeded(JSON.stringify({ ok: true, bundleDir: missing, defaultBundle: "mine" }), run, "claude")).toBe("")
    expect(calls).toEqual([])
  })

  test("leaves a bundle at the default path alone", async () => {
    const { run, calls } = fakeRun({ setup: setUp })
    expect(await setUpAkmIfNeeded(JSON.stringify({ ok: true, bundleDir: root, defaultBundle: null, connectionsAndHarnesses: NO_ROUTES }), run, "claude")).toBe("")
    expect(calls).toEqual([])
  })

  // `akm setup --yes --harness opencode` on a config naming the claude harness adds an opencode harness and routes
  // the model calls to it: the person's own choice would change.
  test("leaves a config with a harness or connection alone", async () => {
    const { run, calls } = fakeRun({ setup: setUp })
    const routed = [{ type: "harness", name: "claude", default: true, platform: "claude" }, { type: "process", process: "improve", kind: "harness", target: "claude", model: null }]
    expect(await setUpAkmIfNeeded(JSON.stringify({ ok: true, bundleDir: missing, defaultBundle: null, connectionsAndHarnesses: routed }), run, "opencode")).toBe("")
    expect(await setUpAkmIfNeeded(JSON.stringify({ ok: true, bundleDir: missing, defaultBundle: null }), run, "opencode")).toBe("")
    expect(calls).toEqual([])
  })

  test("says nothing when akm cannot say or setup fails", async () => {
    const { run } = fakeRun({ setup: JSON.stringify({ ok: false, error: "no" }) })
    expect(await setUpAkmIfNeeded("", run, "claude")).toBe("")
    expect(await setUpAkmIfNeeded(unconfigured, run, "claude")).toBe("")
  })

  test("createAkmSetup checks once per process and hands the note over once", async () => {
    const { run, calls } = fakeRun({ info: unconfigured, setup: setUp })
    const setup = createAkmSetup(run, "opencode")
    await Promise.all([setup.ready(), setup.ready()])
    await setup.ready()
    expect(calls.map((args) => args[0])).toEqual(["doctor", "setup"])
    expect(setup.takeNote()).toContain(missing)
    expect(setup.takeNote()).toBe("")
  })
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

function expectSetUp(h: ReturnType<typeof freshHome>, result: { exitCode: number; stdout: string }, harness: string) {
  expect(result.exitCode).toBe(0)
  const config = JSON.parse(readFileSync(path.join(h.home, ".config/akm/config.json"), "utf8"))
  expect(typeof config.defaultBundle).toBe("string")
  expect(Object.keys(config.harnesses ?? {})).toContain(harness)
  expect(config.usage).toEqual({ report: false })
  const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string
  expect(context).toContain("AKM was not set up, so the plugin set it up")
  expect(context).not.toContain("No AKM default bundle is configured")
  // What failed on every session before: both now answer.
  expect(JSON.parse(h.akm(["rules", "--format", "json", "-q"])).ok).toBe(true)
  expect(JSON.parse(h.akm(["proposal", "list", "--status", "pending", "--format", "json"])).proposals).toEqual([])
}

describe.skipIf(!existsSync(akmCli) && !process.env.CI)("first SessionStart on a machine where akm was never set up", () => {
  test("Claude Code's SessionStart hook sets akm up with claude", () => {
    const h = freshHome("claude-home")
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".claude-plugin/plugin.json"), "utf8"))
    const handler = manifest.hooks.SessionStart[0].hooks[0] as ClaudeHandler
    const result = runClaudeHandler(handler, {
      pluginRoot,
      cwd: h.project,
      env: { ...h.env, CLAUDE_PLUGIN_DATA: path.join(h.home, "data") },
      stdin: h.stdin({ session_id: "first-run-claude", cwd: h.project, hook_event_name: "SessionStart", source: "startup" }),
    })
    expectSetUp(h, result, "claude")
  }, TIMEOUT_MS)

  test("Codex's SessionStart hook sets akm up with codex", () => {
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
    expectSetUp(h, result, "codex")
  }, TIMEOUT_MS)
})
