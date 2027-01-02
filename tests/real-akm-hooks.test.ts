import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { readVerbToolOutput } from "../opencode-shared/akm-cli"
import { buildFeedbackArgs, buildRememberArgs } from "../opencode-shared/tools"
import { akmResultList } from "../claude/shared/result-list"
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
// akm reads an argument that starts with "-" as a flag, and "-5 …" as short flags, unless it comes after a literal
// `--`. A prompt can start with a list item, a long-option shape or a number, and akm's refs are bundle paths, so a
// file or folder whose name starts with "-" has a ref that does too.
const DASH_PROMPTS = [`- ${PROMPT}`, `--${PROMPT}`, `-5 ${PROMPT}`]
const DASH_REF = "-drafts/rollback-notes"

let root = ""
let project = ""
let dashProject = ""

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
    mkdirSync(path.join(root, "stash", path.dirname(DASH_REF)))
    writeFileSync(path.join(root, "stash", `${DASH_REF}.md`), "---\nname: rollback-notes\ndescription: Notes kept in a folder whose name starts with a dash.\n---\n# Rollback notes\n")
    // SessionStart curates from the working directory: here only a README, whose first line that is not a heading is a list item.
    dashProject = path.join(root, "dash-project")
    mkdirSync(dashProject)
    writeFileSync(path.join(dashProject, "README.md"), "# Release tooling\n\n- deploy the release to production with the runbook\n")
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

  for (const prompt of [PROMPT, ...DASH_PROMPTS]) {
    const which = prompt === PROMPT ? "" : `, for a prompt that starts with ${JSON.stringify(prompt.slice(0, 2))}`

    test(`Claude Code's UserPromptSubmit hook returns each result with its description${which}`, () => {
      const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".claude-plugin/plugin.json"), "utf8"))
      const handler = manifest.hooks.UserPromptSubmit[0].hooks[0] as ClaudeHandler
      const result = runClaudeHandler(handler, {
        pluginRoot,
        cwd: project,
        env: env({ CLAUDE_PLUGIN_DATA: path.join(root, "data") }),
        stdin: stdin({ session_id: "real-akm-claude", cwd: project, hook_event_name: "UserPromptSubmit", prompt }),
      })
      expectRecall(result)
    }, TIMEOUT_MS)

    test(`Codex's UserPromptSubmit hook returns each result with its description${which}`, () => {
      const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".codex-plugin/plugin.json"), "utf8"))
      const handler = manifest.hooks.hooks.UserPromptSubmit[0].hooks[0] as CodexHandler
      const pluginData = path.join(root, "data")
      const command = substituteCodexPlaceholders(codexEffectiveCommand(handler), { pluginRoot, pluginData })
      const result = codexShells()[0].run(command, {
        cwd: project,
        env: env({ PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: pluginData, CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PLUGIN_DATA: pluginData }),
        stdin: stdin({ session_id: "real-akm-codex", transcript_path: null, cwd: project, hook_event_name: "UserPromptSubmit", prompt }),
      })
      expectRecall(result)
    }, TIMEOUT_MS)
  }

  // The hook on each program's subagent tool, with the bundle's own agents (evals/fixtures/stash/agents).
  const BRIEF = "Review the pull request diff and give structured review feedback."
  const REVIEWER_TEXT = "You are a senior reviewer. Walk the diff and report blocking issues, suggestions, and nits separately."
  const asReviewer = `${REVIEWER_TEXT}\n\n# Task\n\n${BRIEF}`

  function claudeSubagentTool(sessionId: string, toolInput: Record<string, unknown>) {
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".claude-plugin/plugin.json"), "utf8"))
    const group = (manifest.hooks.PreToolUse as Array<{ matcher?: string; hooks: ClaudeHandler[] }>).find((entry) => entry.matcher === "Agent")
    if (!group) throw new Error("no PreToolUse hook on the Agent tool")
    const result = runClaudeHandler(group.hooks[0], {
      pluginRoot,
      cwd: project,
      env: env({ CLAUDE_PLUGIN_DATA: path.join(root, "data") }),
      stdin: stdin({ session_id: sessionId, cwd: project, hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: toolInput }),
    })
    expect(result.exitCode).toBe(0)
    return result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : undefined
  }

  function codexSubagentTool(sessionId: string, toolInput: Record<string, unknown>) {
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".codex-plugin/plugin.json"), "utf8"))
    const group = (manifest.hooks.hooks.PreToolUse as Array<{ matcher?: string; hooks: CodexHandler[] }>).find((entry) => entry.matcher === "spawn_agent")
    if (!group) throw new Error("no PreToolUse hook on spawn_agent")
    const pluginData = path.join(root, "data")
    const command = substituteCodexPlaceholders(codexEffectiveCommand(group.hooks[0]), { pluginRoot, pluginData })
    const result = codexShells()[0].run(command, {
      cwd: project,
      env: env({ PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: pluginData, CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PLUGIN_DATA: pluginData }),
      stdin: stdin({ session_id: sessionId, transcript_path: null, cwd: project, hook_event_name: "PreToolUse", tool_name: "spawn_agent", tool_input: toolInput }),
    })
    expect(result.exitCode).toBe(0)
    return result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : undefined
  }

  test("Claude Code: a first subagent start is stopped with the bundle's matching agents, and the same brief again goes through", () => {
    const input = { description: "Review the PR", subagent_type: "general-purpose", prompt: BRIEF }

    const first = claudeSubagentTool("subagent-claude-1", input)

    expect(first.permissionDecision).toBe("deny")
    expect(first.permissionDecisionReason).toContain("- agents/reviewer: Pull-request reviewer subagent. Reads a diff and produces structured review feedback.")
    expect(first.permissionDecisionReason).toContain("its ref as the subagent_type")
    expect(first.updatedInput).toBeUndefined()
    expect(claudeSubagentTool("subagent-claude-1", input)).toBeUndefined()
    // Another session has not been answered.
    expect(claudeSubagentTool("subagent-claude-2", input).permissionDecision).toBe("deny")
  }, TIMEOUT_MS)

  test("Claude Code: a start that names a bundle agent becomes it, and the hook decides no permission", () => {
    const output = claudeSubagentTool("subagent-claude-3", { description: "Review the PR", subagent_type: "agents/reviewer", prompt: BRIEF, run_in_background: true })

    expect(output).toEqual({
      hookEventName: "PreToolUse",
      updatedInput: { description: "Review the PR", subagent_type: "general-purpose", prompt: asReviewer, run_in_background: true },
    })
    // In auto mode Claude Code has the caller send the changed call itself: it is not stopped with the matches.
    expect(claudeSubagentTool("subagent-claude-3", output.updatedInput)).toBeUndefined()
  }, TIMEOUT_MS)

  test("Claude Code: a brief that starts with a list item is searched as text", () => {
    const output = claudeSubagentTool("subagent-claude-4", { description: "Review", prompt: `- ${BRIEF}` })

    expect(output.permissionDecisionReason).toContain("- agents/reviewer:")
  }, TIMEOUT_MS)

  test("Claude Code: a type that is not a bundle agent is left as the caller named it", () => {
    const input = { description: "Find the config", subagent_type: "Explore", prompt: BRIEF }

    // Stopped once like any other start, then started as the caller named it: the hook changes nothing.
    expect(claudeSubagentTool("subagent-claude-5", input).permissionDecision).toBe("deny")
    expect(claudeSubagentTool("subagent-claude-5", input)).toBeUndefined()
  }, TIMEOUT_MS)

  test("Codex: a first subagent start is stopped with the matches, and one that names a bundle agent becomes it", () => {
    const first = codexSubagentTool("subagent-codex-1", { message: BRIEF })

    expect(first.permissionDecision).toBe("deny")
    expect(first.permissionDecisionReason).toContain("- agents/reviewer:")
    expect(first.permissionDecisionReason).toContain("its ref as the agent_type")
    expect(codexSubagentTool("subagent-codex-1", { message: BRIEF })).toBeUndefined()
    // Codex takes a changed call only in this form; the type is dropped, so its default worker runs.
    expect(codexSubagentTool("subagent-codex-1", { message: BRIEF, agent_type: "agents/reviewer", fork_context: false })).toEqual({
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: { message: asReviewer, fork_context: false },
    })
  }, TIMEOUT_MS)

  test("Claude Code's SessionStart hook curates from a working directory whose README starts with a list item", () => {
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".claude-plugin/plugin.json"), "utf8"))
    const handler = manifest.hooks.SessionStart[0].hooks[0] as ClaudeHandler
    const result = runClaudeHandler(handler, {
      pluginRoot,
      cwd: dashProject,
      env: env({ CLAUDE_PLUGIN_DATA: path.join(root, "data") }),
      stdin: stdin({ session_id: "real-akm-claude-start", cwd: dashProject, hook_event_name: "SessionStart", source: "startup" }),
    })
    expect(result.exitCode).toBe(0)
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string
    expect(context).toContain("AKM PROVENANCE")
    expect(context).toContain(`ref: ${RUNBOOK_REF}`)
  }, TIMEOUT_MS)

  // The same pinned akm behind the OpenCode plugins' read tools (opencode-shared/akm-cli.ts), which both majors use.
  test("the OpenCode read tools hand text and refs that start with '-' to akm as text", async () => {
    const command = { command: process.execPath, argsPrefix: [akmCli], displayCommand: akmCli }
    // runAkm lays its env over process.env, so every akm and XDG variable inherited from it is unset here.
    const inherited = Object.keys(process.env).filter((name) => /^(AKM_|XDG_)/.test(name))
    const options = {
      cwd: project,
      timeoutMs: TIMEOUT_MS,
      env: { ...Object.fromEntries(inherited.map((name) => [name, undefined])), ...env({ AKM_CONFIG_DIR: path.join(root, "home/.config/akm") }) },
    }
    for (const query of DASH_PROMPTS) {
      const search = await readVerbToolOutput(command, "search", { query, limit: 1 }, options)
      expect(search.ok, `search ${JSON.stringify(query)}: ${search.error}`).toBe(true)
      expect(akmResultList(JSON.parse(search.output)).map((hit) => (hit as { ref?: string }).ref)).toEqual([RUNBOOK_REF])
      const curate = await readVerbToolOutput(command, "curate", { query }, options)
      expect(curate.ok, `curate ${JSON.stringify(query)}: ${curate.error}`).toBe(true)
      expect(akmResultList(JSON.parse(curate.output)).map((hit) => (hit as { ref?: string }).ref)).toContain(RUNBOOK_REF)
    }
    const show = await readVerbToolOutput(command, "show", { ref: DASH_REF }, options)
    expect(show.ok, `show ${DASH_REF}: ${show.error}`).toBe(true)
    expect(JSON.parse(show.output).ref).toBe(DASH_REF)
  }, TIMEOUT_MS)

  // The OpenCode write tools' argv (opencode-shared/tools.ts), run by the same pinned akm in this file's temp home. Last,
  // because it writes a memory into the bundle the tests above search.
  test("the OpenCode write tools hand content and refs that start with '-' to akm as text", () => {
    const remember = akm(buildRememberArgs({ content: "- use port 8443", name: "port-note" }))
    expect(remember.exitCode, remember.stderr).toBe(0)
    expect(JSON.parse(remember.stdout).ok).toBe(true)
    const built = buildFeedbackArgs({ ref: DASH_REF, sentiment: "positive", note: "- it helped" })
    const feedback = akm("args" in built ? built.args : [])
    expect(feedback.exitCode, feedback.stderr).toBe(0)
    expect(JSON.parse(feedback.stdout).ok).toBe(true)
  }, TIMEOUT_MS)
})
