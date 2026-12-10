import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { codexEffectiveCommand, codexShells, hostEnv, runClaudeHandler, substituteCodexPlaceholders, type ClaudeHandler, type CodexHandler } from "./host-runtime"

// The prompt hook of each host, run the way that host runs it, against the akm-cli the plugin pins
// (claude/node_modules/akm-cli) and a real bundle. Every other hook test puts a fake akm behind the hook, and the
// fake returns a description whatever flags it is given, so none of them can tell when the hook's `akm curate`
// arguments and the pinned akm disagree about what curate returns: a hook that stopped passing `--detail agent`
// while the pin was still an akm whose default left descriptions out passed the whole suite. This file is that
// check. tests.yml runs it against the pin on the branch, and release.yml against the pin it is about to publish.
const repoRoot = path.resolve(import.meta.dir, "..")
const pluginRoot = path.join(repoRoot, "claude")
const akmCli = path.join(pluginRoot, "node_modules/akm-cli/dist/cli.js")
const fixtureStash = path.join(repoRoot, "evals/fixtures/stash")
const pinned = JSON.parse(readFileSync(path.join(pluginRoot, "package.json"), "utf8")).dependencies["akm-cli"] as string
const installed = existsSync(akmCli)

// The real akm takes about 0.3 s a spawn, and the hook starts it more than once.
const TIMEOUT_MS = 60_000
const PROMPT = "help me deploy the release to production this afternoon"
const RUNBOOK_REF = "knowledge/deployment-runbook"
const runbookDescription = /^description: (.+)$/m.exec(readFileSync(path.join(fixtureStash, `${RUNBOOK_REF}.md`), "utf8"))?.[1] ?? ""

let root = ""
let project = ""

/** One home for akm and the hooks: nothing here reads the developer's config, bundles or state. */
function env(extra: Record<string, string> = {}) {
  return hostEnv(
    {
      HOME: path.join(root, "home"),
      XDG_CONFIG_HOME: path.join(root, "home/.config"),
      XDG_DATA_HOME: path.join(root, "home/.local/share"),
      XDG_STATE_HOME: path.join(root, "home/.local/state"),
      XDG_CACHE_HOME: path.join(root, "home/.cache"),
      AKM_BUNDLE_DIR: path.join(root, "stash"),
      ...extra,
    },
    // tests/preload.ts sets AKM_CONFIG_DIR for the fake-akm tests; here akm and the hooks read the sandbox's own config.
    (name) => /^(AKM_|XDG_|CLAUDE|CODEX_|PLUGIN_)/.test(name),
  )
}

function akm(args: string[]) {
  const result = Bun.spawnSync([process.execPath, akmCli, ...args], { cwd: project, env: env(), stdout: "pipe", stderr: "pipe" })
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

function stdin(payload: unknown) {
  const file = path.join(mkdtempSync(path.join(root, "stdin-")), "stdin.json")
  writeFileSync(file, JSON.stringify(payload))
  return Bun.file(file)
}

/** The recall the hook hands the host, checked for what the model needs from it. */
function expectRecall(result: { exitCode: number; stdout: string; stderr: string }) {
  expect(result.stderr).not.toContain("[deprecated]")
  expect(result.exitCode).toBe(0)
  const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string
  expect(context).toContain("AKM PROVENANCE")
  expect(context).toContain(`ref: ${RUNBOOK_REF}`)
  expect(context).toContain(runbookDescription)
  // Every result is `[type] name`, its description, then `ref:`. A result with no description has `ref:` straight
  // after its header.
  const lines = context.split("\n")
  const refs = lines.flatMap((line, index) => (line.trim().startsWith("ref:") ? [index] : []))
  expect(refs.length).toBeGreaterThan(0)
  for (const index of refs) expect(lines[index - 1], lines[index]).not.toMatch(/^\[[\w-]+\] /)
}

describe.skipIf(!installed && !process.env.CI)("the prompt hooks against the pinned akm-cli", () => {
  beforeAll(() => {
    if (!installed) throw new Error("claude/node_modules/akm-cli is missing: run `bun install --frozen-lockfile` in claude/")
    root = mkdtempSync(path.join(tmpdir(), "akm-real-hooks-"))
    project = path.join(root, "project")
    for (const dir of [project, path.join(root, "home/.config/akm"), path.join(root, "data")]) mkdirSync(dir, { recursive: true })
    cpSync(fixtureStash, path.join(root, "stash"), { recursive: true })
    // No usage report from a test run, and no learning worker left behind.
    writeFileSync(path.join(root, "home/.config/akm/config.json"), JSON.stringify({ usage: { report: false }, improve: { enabled: false } }))
    const indexed = akm(["index", "-q"])
    if (indexed.exitCode !== 0) throw new Error(`akm index failed: ${indexed.stderr}`)
  }, TIMEOUT_MS)

  afterAll(() => {
    // A detached akm child may still hold a file for a moment; a leftover temp directory is not a test failure.
    try {
      if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {}
  })

  test("the akm-cli under test is the one claude/package.json pins", () => {
    expect(akm(["--version"]).stdout.trim()).toContain(pinned)
  }, TIMEOUT_MS)

  test("Claude Code's UserPromptSubmit hook returns each result with its description", () => {
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".claude-plugin/plugin.json"), "utf8"))
    const handler = manifest.hooks.UserPromptSubmit[0].hooks[0] as ClaudeHandler
    const result = runClaudeHandler(handler, {
      pluginRoot,
      cwd: project,
      env: env({ CLAUDE_PLUGIN_DATA: path.join(root, "data") }),
      stdin: stdin({ session_id: "real-akm-claude", cwd: project, hook_event_name: "UserPromptSubmit", prompt: PROMPT }),
    })
    expectRecall(result)
  }, TIMEOUT_MS)

  test("Codex's UserPromptSubmit hook returns each result with its description", () => {
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".codex-plugin/plugin.json"), "utf8"))
    const handler = manifest.hooks.hooks.UserPromptSubmit[0].hooks[0] as CodexHandler
    const pluginData = path.join(root, "data")
    const command = substituteCodexPlaceholders(codexEffectiveCommand(handler), { pluginRoot, pluginData })
    const result = codexShells()[0].run(command, {
      cwd: project,
      env: env({ PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: pluginData, CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PLUGIN_DATA: pluginData }),
      stdin: stdin({ session_id: "real-akm-codex", transcript_path: null, cwd: project, hook_event_name: "UserPromptSubmit", prompt: PROMPT }),
    })
    expectRecall(result)
  }, TIMEOUT_MS)
})
