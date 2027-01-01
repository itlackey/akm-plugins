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

// akm stands in only where the real one cannot be made to fail on cue: a step that errors.
function fakeRun(answers: Record<string, string>) {
  return async (args: string[]) => answers[args[0] === "doctor" ? "info" : (args[0] ?? "")] ?? ""
}
const noConfig = path.join(root, "no-config.json")
function fakeSetup(answers: Record<string, string>) {
  return fakeRun({ config: noConfig, ...answers })
}

const missing = path.join(root, "never-created")
// What `akm doctor info` reports with an empty config: every process is routed nowhere.
const NO_ROUTES = ["improve", "extract"].map((process) => ({ type: "process", process, kind: null, target: null, model: null }))
const unconfigured = { ok: true, bundleDir: missing, defaultBundle: null, connectionsAndHarnesses: NO_ROUTES }
const created = JSON.stringify({ ok: true, bundleDir: missing })
const failed = JSON.stringify({ ok: false, error: "no" })

describe("setUpAkmIfNeeded when a step fails", () => {
  test("a failed bundle create says nothing, so the host's own warning stands", async () => {
    expect(await setUpAkmIfNeeded(unconfigured, fakeSetup({ bundle: failed }))).toBe("")
  })

  // Once the bundle exists no later run sets akm up again, so the person is told even when learning-off then fails.
  test("a failed learning-off step after the bundle still tells the person", async () => {
    const note = await setUpAkmIfNeeded(unconfigured, fakeSetup({ bundle: created, setup: failed }))
    expect(note).toContain(missing)
    expect(note).toContain("`akm setup`")
    expect(note).not.toContain("learning is off")
  })

  // akm uses a bundle at the default path without any config file: that is a set-up home too.
  test("no config file but a bundle at the default path is left alone", async () => {
    expect(await setUpAkmIfNeeded({ ...unconfigured, bundleDir: root }, fakeSetup({ bundle: created, setup: JSON.stringify({ ok: true }) }))).toBe("")
  })

  test("createAkmSetup hands the note over once", async () => {
    const setup = createAkmSetup(fakeSetup({ info: JSON.stringify(unconfigured), bundle: created, setup: JSON.stringify({ ok: true }) }))
    await Promise.all([setup.ready(), setup.ready()])
    expect(setup.takeNote()).toContain(missing)
    await setup.ready()
    expect(setup.takeNote()).toBe("")
  })
})

test("extractHasModel reads akm's extract row: kind null is no model; no answer leaves the call to akm", () => {
  expect(extractHasModel(unconfigured)).toBe(false)
  expect(extractHasModel({ connectionsAndHarnesses: [{ type: "process", process: "extract", kind: "harness" }] })).toBe(true)
  expect(extractHasModel(undefined)).toBe(true)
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
  const env = hostEnv(
    {
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local/share"),
      XDG_STATE_HOME: path.join(home, ".local/state"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      // No usage report from a test run (akm never sends under CI); writing one into config.json would mean akm is set up.
      CI: "1",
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

  // A person's own setup is never rewritten: a configured bundle that is missing, or a harness with no bundle.
  for (const [what, config] of [
    ["a configured bundle whose directory is missing", { usage: { report: false }, bundles: { mine: { path: "MISSING" } }, defaultBundle: "mine" }],
    ["a configured harness and no bundle", { usage: { report: false }, harnesses: { claude: {} } }],
    ["bundles configured and no default", { bundles: { mine: { path: "MISSING" } } }],
  ] as const) {
    test(`Claude Code's SessionStart leaves ${what} alone`, () => {
      const h = freshHome(`own-${what.length}`)
      const file = path.join(h.home, ".config/akm/config.json")
      writeFileSync(file, JSON.stringify(config).replace("MISSING", path.join(h.home, "gone")))
      const before = readFileSync(file, "utf8")
      const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".claude-plugin/plugin.json"), "utf8"))
      const result = runClaudeHandler(manifest.hooks.SessionStart[0].hooks[0] as ClaudeHandler, {
        pluginRoot,
        cwd: h.project,
        env: { ...h.env, CLAUDE_PLUGIN_DATA: path.join(h.home, "data") },
        stdin: h.stdin({ session_id: "own-setup", cwd: h.project, hook_event_name: "SessionStart", source: "startup" }),
      })
      expect(result.exitCode).toBe(0)
      expect(readFileSync(file, "utf8")).toBe(before)
      expect(existsSync(path.join(h.home, "akm"))).toBe(false)
      expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).not.toContain("AKM was not set up")
    }, TIMEOUT_MS)
  }

  // A config file named by AKM_CONFIG_FILE is the person's setup, wherever it lives.
  test("Claude Code's SessionStart leaves a config named by AKM_CONFIG_FILE alone", () => {
    const h = freshHome("own-config-file")
    const file = path.join(h.home, "elsewhere/own.json")
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ bundles: { mine: { path: path.join(h.home, "mine") } }, defaultBundle: "mine" }))
    const before = readFileSync(file, "utf8")
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".claude-plugin/plugin.json"), "utf8"))
    const result = runClaudeHandler(manifest.hooks.SessionStart[0].hooks[0] as ClaudeHandler, {
      pluginRoot,
      cwd: h.project,
      env: { ...h.env, AKM_CONFIG_FILE: file, CLAUDE_PLUGIN_DATA: path.join(h.home, "data") },
      stdin: h.stdin({ session_id: "own-config-file", cwd: h.project, hook_event_name: "SessionStart", source: "startup" }),
    })
    expect(result.exitCode).toBe(0)
    expect(readFileSync(file, "utf8")).toBe(before)
    expect(existsSync(path.join(h.home, "akm"))).toBe(false)
    expect(existsSync(path.join(h.home, ".config/akm/config.json"))).toBe(false)
  }, TIMEOUT_MS)

  // A bundle, learning on (akm's default) and no model: every SessionEnd extraction could only fail LLM_NOT_CONFIGURED.
  test("Claude Code's SessionEnd starts no extraction when no model is configured", () => {
    const h = freshHome("claude-end-home")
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
