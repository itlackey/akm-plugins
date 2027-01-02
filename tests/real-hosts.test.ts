import { afterEach, describe, expect, it } from "bun:test"
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { installFakeAkm, readCallLog } from "../evals/lib/fake-akm"
import { writeBridgedAkmCli } from "../evals/lib/plugin-root"
import { IS_WINDOWS, hostEnv, makeBinDir, sandboxPath } from "./host-runtime"
import { BRIEF, CALLER_PROMPT, type ModelStandIn, startModelStandIn } from "./model-stand-in"

// The real Claude Code and the real Codex, started offline against this checkout's plugin, with the repo's fake
// akm on PATH: what the other hook tests emulate from the hosts' documentation and source, run by the hosts
// themselves. Neither host is given a credential or makes a model call:
//
// - `claude -p "<prompt>"` with no login runs SessionStart, UserPromptSubmit and SessionEnd hooks, then stops at
//   "Not logged in" before anything is sent anywhere.
// - `codex exec` runs its SessionStart and UserPromptSubmit hooks before the model request, and the model
//   provider here is a dead local port, so the request is refused on the machine.
//
// A subagent start needs a model that asks for one, so those tests give each host a stand-in model on this machine
// (model-stand-in.ts) and read what the host sent it.
//
// The plugin carries its own akm-cli (node_modules/akm-cli, which Claude Code installs from package.json and Codex gets
// as committed files). Here each host is given a local copy of the marketplace whose cli.js is a bridge to the fake akm
// on PATH, so no registry or real akm is involved in what the hosts run (evals/lib/plugin-root.ts).
//
// Skipped unless `claude` / `codex` is on PATH (the Windows CI job installs both from npm and adds them to PATH; the
// Linux jobs in tests.yml and release.yml install Codex the same way). The state they write goes under a temp
// tree; nothing outside it is read or written.

const repoRoot = path.resolve(import.meta.dir, "..")
const fixtureStash = path.join(repoRoot, "evals/fixtures/stash")
const claudeBin = Bun.which("claude") ?? undefined
const codexBin = Bun.which("codex") ?? undefined
const claudeManifest = JSON.parse(readFileSync(path.join(repoRoot, "claude/.claude-plugin/plugin.json"), "utf8"))
const claudeHandlerCount = Object.values(claudeManifest.hooks as Record<string, Array<{ hooks: unknown[] }>>).reduce(
  (total, groups) => total + groups.reduce((sum, group) => sum + group.hooks.length, 0),
  0,
)

// What Codex hashes to decide whether the user already trusted a hook: the command for the platform (`command`, or
// `commandWindows` on Windows) with the timeout and status message, not the version or the install path. Changing any
// of them asks every Codex user to trust the hooks again, so a change here is a decision. The same on Codex 0.147.0,
// 0.159.0 and 0.159.3; 0.160.0 hashes with the same sources (hooks/src/engine/discovery.rs, config/src/fingerprint.rs).
const TRUST_HASHES = {
  posix: {
    sessionStart: "sha256:6c7c4ebaa7d4f77513de3a63794d72db52f2736fed74ba481768b31b491c22a5",
    userPromptSubmit: "sha256:a76719185323239f40679d64d0ba75121428435cac1c83963c54793bb1309637",
    preToolUse: "sha256:0ff649eb34ea699a840519ad88b74e1e87685fd9353c6e34eacf8f7233b4dea8",
    subagentStart: "sha256:14affc3f76eca9cd09b52a6b69552f8faee578496f6dbebe7a0ffd311509d37f",
  },
  windows: {
    sessionStart: "sha256:e7e57212c07fed2b3a1379af5e9673427775519d8fc3a0a7956037eb63dc0e2b",
    userPromptSubmit: "sha256:c66747d1d7ca0b86602c058a8b4d7c3b765e5826295de7abb5791d993e9c9d74",
    preToolUse: "sha256:7e6fb21d52e624b98dcd3a955ec306887d55317dc73b1f00f40145bfc198051e",
    subagentStart: "sha256:77fbcd667184a95025263e0bb309abc82c0f37e35876d9cc66b211a8120d4996",
  },
}

const tempDirs: string[] = []
let standIn: ModelStandIn | undefined

afterEach(() => {
  standIn?.stop()
  standIn = undefined
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (!dir) continue
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {}
  }
})

async function waitFor<T>(probe: () => T | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const value = probe()
      if (value !== undefined) return value
    } catch {
      // Not there yet.
    }
    if (Date.now() >= deadline) throw new Error("waitFor timed out")
    await Bun.sleep(100)
  }
}

const REVIEWER = "You are a senior reviewer."
const RULE = "- Never force-push."

/** What the stand-in model was sent for the subagent, once the host has started one. */
function subagentRequest(model: ModelStandIn) {
  return waitFor(() => model.requests.find((request) => request.from === "subagent"), 60_000)
}

/** The fixture bundle with one rule added and its reviewer agent asking for the `balanced` model, for a test that reads what a subagent is given. */
function bundleForSubagents(root: string) {
  const stash = path.join(root, "stash")
  cpSync(fixtureStash, stash, { recursive: true })
  mkdirSync(path.join(stash, "rules"))
  writeFileSync(path.join(stash, "rules/house.md"), `---\ntype: rule\ndescription: House rules.\n---\n${RULE}\n`)
  const reviewer = path.join(stash, "agents/reviewer.md")
  writeFileSync(reviewer, readFileSync(reviewer, "utf8").replace("\n---\n", "\nmodel: balanced\n---\n"))
  return stash
}

/**
 * A home, a project, a PATH holding the fake akm over `stash`, and an environment that carries no host credential or
 * setting of the machine's own. `balanced` is the model the fake akm says that alias means on any harness.
 */
function makeSandbox(stash: (root: string) => string = () => fixtureStash, balanced?: string) {
  const root = mkdtempSync(path.join(tmpdir(), "akm-real-host-"))
  tempDirs.push(root)
  const stashDir = stash(root)
  const home = path.join(root, "home")
  const project = path.join(root, "project")
  const xdgState = path.join(root, "xdg-state")
  const callLog = path.join(root, "akm-calls.log")
  for (const dir of [home, project, xdgState]) mkdirSync(dir, { recursive: true })
  const binDir = makeBinDir(root)
  installFakeAkm({ binDir, callLog, assets: { stashDir }, harnessAliases: balanced ? { balanced } : {} })
  const env = (extra: Record<string, string>) =>
    hostEnv(
      {
        HOME: home,
        XDG_STATE_HOME: xdgState,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        XDG_DATA_HOME: path.join(home, ".data"),
        XDG_CACHE_HOME: path.join(home, ".cache"),
        PATH: sandboxPath(binDir),
        CLAUDE_PLUGIN_OPTION_AUTO_LEARNING: "0",
        AKM_BUNDLE_DIR: stashDir,
        ...extra,
      },
      (name) => /^(AKM_|XDG_|CLAUDE|ANTHROPIC_|CODEX_|OPENAI_|PLUGIN_)/i.test(name),
    )
  return { root, home, project, xdgState, callLog, env }
}

/**
 * A copy of the repo's marketplace for `host`, over a copy of claude/ whose akm-cli is the bridge. A marketplace added
 * from a local path is read in place, and Codex's real entry (a git-subdir source that names a tag on GitHub) is made
 * local, so what the host runs is this checkout's plugin and nothing is fetched.
 */
function makeMarketplace(root: string, host: "claude" | "codex") {
  const marketplaceRoot = path.join(root, `${host}-marketplace`)
  const manifest = host === "claude" ? ".claude-plugin/marketplace.json" : ".agents/plugins/marketplace.json"
  mkdirSync(path.dirname(path.join(marketplaceRoot, manifest)), { recursive: true })
  const marketplace = JSON.parse(readFileSync(path.join(repoRoot, manifest), "utf8"))
  if (host === "codex") for (const plugin of marketplace.plugins) plugin.source = { source: "local", path: "./claude" }
  writeFileSync(path.join(marketplaceRoot, manifest), JSON.stringify(marketplace, null, 2))
  cpSync(path.join(repoRoot, "claude"), path.join(marketplaceRoot, "claude"), { recursive: true, filter: (source) => !source.includes("node_modules") })
  writeBridgedAkmCli(path.join(marketplaceRoot, "claude"))
  return marketplaceRoot
}

function lines(file: string) {
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean)
}

describe.skipIf(!claudeBin)("the real Claude Code", () => {
  it(
    "installs the plugin from this checkout and runs its hooks through exec form, offline and without a login",
    async () => {
      const sandbox = makeSandbox()
      const configDir = path.join(sandbox.root, "claude-config")
      const debugLog = path.join(sandbox.root, "claude-debug.log")
      const env = sandbox.env({ CLAUDE_CONFIG_DIR: configDir, DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" })
      const claude = (args: string[]) =>
        Bun.spawnSync([claudeBin as string, ...args], { cwd: sandbox.project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 120_000 })

      const added = claude(["plugin", "marketplace", "add", makeMarketplace(sandbox.root, "claude")])
      expect({ step: "marketplace add", exit: added.exitCode, out: added.stdout.toString() + added.stderr.toString() }).toMatchObject({ exit: 0 })
      const installed = claude(["plugin", "install", "akm@akm-plugins"])
      expect({ step: "plugin install", exit: installed.exitCode, out: installed.stdout.toString() + installed.stderr.toString() }).toMatchObject({ exit: 0 })

      const prompt = "help me plan the akm release rollout this afternoon"
      const run = claude(["-p", prompt, "--debug-file", debugLog])
      // No login, so it stops there: the answer is "Not logged in" and nothing has been sent anywhere.
      expect((run.stdout.toString() + run.stderr.toString()).toLowerCase()).toContain("not logged in")

      // Claude Code registered exactly this manifest's handlers, from the plugin it installed.
      const debug = readFileSync(debugLog, "utf8")
      expect(debug).toContain(`Registered ${claudeHandlerCount} hooks`)
      // SessionStart, through `bun <plugin root>/hooks/akm-hook.ts session-start` with no shell: the hook found the
      // akm-cli the plugin carries, and Claude Code accepted what the hook printed.
      expect(debug).toMatch(/Hook SessionStart:startup \(SessionStart\) success/)
      // ...and its context says that `akm` in the session means the CLI the plugin carries, by path.
      expect(debug).toContain("In this session `akm` means `bun")
      const stateDir = path.join(sandbox.xdgState, "akm-claude")
      expect(lines(path.join(stateDir, "session.log"))[0]).toContain("akm_ready\tpath")
      // UserPromptSubmit: the prompt was recorded and handed to akm to curate.
      expect(readFileSync(path.join(stateDir, "feedback.log"), "utf8")).toContain(`user\tprompt\t${prompt}`)
      const calls = readCallLog(sandbox.callLog)
      expect(calls.find((call) => call.argv[0] === "curate" && call.argv.at(-1) === prompt)).toBeTruthy()
      expect(lines(path.join(stateDir, "events.jsonl")).map((line) => JSON.parse(line).harness)).not.toContain("codex")
      // SessionEnd: the reindex it starts detached outlives Claude Code's own hook runner.
      expect(debug).toMatch(/SessionEnd:other \[bun \$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/akm-hook\.ts session-end\] completed with status 0/)
      await waitFor(() => (readCallLog(sandbox.callLog).some((call) => call.argv[0] === "index") ? true : undefined), 60_000)
    },
    240_000,
  )

  it(
    "stops a subagent start with the bundle's matching agents, and starts the one the caller then names, with its text, the rules and its model",
    async () => {
      const sandbox = makeSandbox(bundleForSubagents, "haiku")
      const model = (standIn = startModelStandIn("anthropic"))
      const env = sandbox.env({
        CLAUDE_CONFIG_DIR: path.join(sandbox.root, "claude-config"),
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ANTHROPIC_BASE_URL: model.url,
        ANTHROPIC_API_KEY: "stand-in-not-a-key",
      })
      const claude = (args: string[]) => Bun.spawn([claudeBin as string, ...args], { cwd: sandbox.project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
      expect(await claude(["plugin", "marketplace", "add", makeMarketplace(sandbox.root, "claude")]).exited).toBe(0)
      expect(await claude(["plugin", "install", "akm@akm-plugins"]).exited).toBe(0)

      const run = claude(["-p", CALLER_PROMPT])
      try {
        const subagent = await subagentRequest(model)
        // The first start was stopped, and the caller was shown the agent akm found for the brief.
        const caller = model.requests.filter((request) => request.from === "caller")
        expect(caller[1]?.text).toContain("AKM has agents that may fit this task:")
        expect(caller[1]?.text).toContain("- agents/reviewer: Pull-request reviewer subagent.")
        // The second named it, and the subagent began as that agent: its text, then the brief, and the project's rules,
        // on the model the agent's alias means here and not the caller's.
        expect(subagent.text.indexOf(REVIEWER)).toBeGreaterThan(-1)
        expect(subagent.text.indexOf(REVIEWER)).toBeLessThan(subagent.text.indexOf(BRIEF))
        expect(subagent.text).toContain(RULE)
        expect(subagent.model).toContain("haiku")
        expect(caller[0]?.model).not.toContain("haiku")
      } finally {
        await Promise.race([run.exited, Bun.sleep(30_000)])
        run.kill()
      }
    },
    240_000,
  )
})

type RpcClient = { request: (method: string, params: unknown) => Promise<any>; notify: (method: string) => void; close: () => void }

/** A just-enough JSON-RPC client for `codex app-server` over stdio. */
function startAppServer(env: Record<string, string>, cwd: string): RpcClient {
  const proc = Bun.spawn([codexBin as string, "app-server"], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  const waiters = new Map<number, (message: any) => void>()
  ;(async () => {
    const decoder = new TextDecoder()
    let buffer = ""
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk)
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        try {
          const message = JSON.parse(line)
          if (typeof message.id === "number") waiters.get(message.id)?.(message)
        } catch {}
      }
    }
  })()
  let nextId = 1
  return {
    request(method, params) {
      const id = nextId++
      const answer = new Promise((resolve) => waiters.set(id, resolve))
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
      proc.stdin.flush()
      return Promise.race([answer, new Promise((_, reject) => setTimeout(() => reject(new Error(`no answer to ${method}`)), 60_000))])
    },
    notify(method) {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`)
      proc.stdin.flush()
    },
    close() {
      proc.kill()
    },
  }
}

type CodexHook = { eventName: string; key: string; trustStatus: string; currentHash: string; command: string }

/** Codex with this checkout's plugin installed in the sandbox: what it lists as the plugin's hooks and skills. */
async function installCodexPlugin(sandbox: ReturnType<typeof makeSandbox>) {
  const codexHome = path.join(sandbox.root, "codex-home")
  mkdirSync(codexHome, { recursive: true })
  const env = sandbox.env({ CODEX_HOME: codexHome })
  const codex = (args: string[]) => Bun.spawnSync([codexBin as string, ...args], { cwd: sandbox.project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 120_000 })

  const added = codex(["plugin", "marketplace", "add", makeMarketplace(sandbox.root, "codex")])
  expect({ step: "marketplace add", exit: added.exitCode, out: added.stdout.toString() + added.stderr.toString() }).toMatchObject({ exit: 0 })
  const installed = codex(["plugin", "add", "akm@akm-plugins"])
  expect({ step: "plugin add", exit: installed.exitCode, out: installed.stdout.toString() + installed.stderr.toString() }).toMatchObject({ exit: 0 })

  const server = startAppServer(env, sandbox.project)
  try {
    await server.request("initialize", { clientInfo: { name: "akm-plugins-test", version: "0.0.0" } })
    server.notify("initialized")
    const hooks: CodexHook[] = (await server.request("hooks/list", { cwds: [sandbox.project] })).result.data[0].hooks
    const skills: Array<{ name: string; pluginId: string | null }> = (await server.request("skills/list", { cwds: [sandbox.project] })).result.data[0].skills
    return { codexHome, env, hooks, skills }
  } finally {
    server.close()
  }
}

/**
 * Trust the hooks the way /hooks does, and make the model provider the one at `baseUrl`. Top-level keys go first:
 * after a table header they would belong to that table.
 */
function trustHooksAndSetProvider(codexHome: string, hooks: CodexHook[], baseUrl: string) {
  const configPath = path.join(codexHome, "config.toml")
  const existing = readFileSync(configPath, "utf8")
  writeFileSync(
    configPath,
    [
      'model = "stand-in"',
      'model_provider = "stand-in"',
      "",
      "[model_providers.stand-in]",
      'name = "stand-in"',
      `base_url = "${baseUrl}/v1"`,
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "request_max_retries = 0",
      "stream_max_retries = 0",
      "",
      existing,
    ].join("\n"),
  )
  for (const hook of hooks) appendFileSync(configPath, `\n[hooks.state."${hook.key}"]\ntrusted_hash = "${hook.currentHash}"\n`)
}

function codexExec(sandbox: ReturnType<typeof makeSandbox>, env: Record<string, string>, prompt: string) {
  return Bun.spawn([codexBin as string, "exec", "--skip-git-repo-check", "--json", "-s", "danger-full-access", prompt], { cwd: sandbox.project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
}

function stopCodex(proc: { kill: () => void; pid: number }) {
  proc.kill()
  if (IS_WINDOWS) Bun.spawnSync(["taskkill", "/F", "/T", "/PID", String(proc.pid)], { stdout: "ignore", stderr: "ignore" })
}

describe.skipIf(!codexBin)("the real Codex", () => {
  it(
    "installs the plugin from this checkout, lists its skills and runs the session hooks, offline, with the Windows command on Windows",
    async () => {
      const sandbox = makeSandbox()
      const { codexHome, env, hooks, skills } = await installCodexPlugin(sandbox)

      // Exactly the four hooks, untrusted until reviewed, with this platform's command: Codex hashes the effective one.
      expect(hooks.map((hook) => hook.eventName).sort()).toEqual(["preToolUse", "sessionStart", "subagentStart", "userPromptSubmit"])
      expect(hooks.every((hook) => hook.trustStatus === "untrusted")).toBe(true)
      expect(Object.fromEntries(hooks.map((hook) => [hook.eventName, hook.currentHash]))).toEqual(TRUST_HASHES[IS_WINDOWS ? "windows" : "posix"])
      for (const hook of hooks) {
        expect(hook.command).toContain("--harness=codex")
        expect(hook.command).not.toContain("${")
      }

      // The skill, and the five commands, which Codex turned into skills when it installed the plugin. It drops a command
      // it cannot carry over (one with $ARGUMENTS, say): codex-plugin.test.ts mirrors its rules.
      const commandSkills = readdirSync(path.join(repoRoot, "claude/commands")).map((file) => `akm:source-command-${file.replace(/\.md$/, "")}`)
      expect(skills.filter((skill) => skill.pluginId === "akm@akm-plugins").map((skill) => skill.name).sort()).toEqual(["akm:akm", ...commandSkills].sort())

      // The model provider is a port nothing listens on.
      trustHooksAndSetProvider(codexHome, hooks, "http://127.0.0.1:9")

      const prompt = "help me plan the akm release rollout this afternoon"
      const proc = codexExec(sandbox, env, prompt)
      try {
        // Both hooks fire before the model request, which then fails; newer Codex keeps retrying, so stop it once they have.
        const dataDir = path.join(codexHome, "plugins", "data", "akm-akm-plugins")
        const events = await waitFor(() => {
          const logged = lines(path.join(dataDir, "events.jsonl")).map((line) => JSON.parse(line))
          return logged.some((event) => event.event === "prompt_recall") ? logged : undefined
        }, 90_000)
        expect(events.map((event) => event.event)).toEqual(["session_started", "prompt_recall"])
        expect(events.every((event) => event.harness === "codex")).toBe(true)
        expect(new Set(events.map((event) => event.sessionId)).size).toBe(1)
        const calls = readCallLog(sandbox.callLog)
        expect(calls.find((call) => call.argv[0] === "curate" && call.argv.at(-1) === prompt)).toBeTruthy()
        expect(readFileSync(path.join(dataDir, "feedback.log"), "utf8")).toContain(`user\tprompt\t${prompt}`)
        // Nothing of Codex's went to Claude's state.
        expect(existsSync(path.join(sandbox.xdgState, "akm-claude"))).toBe(false)
        expect(existsSync(path.join(sandbox.home, ".local/state/akm-claude"))).toBe(false)
      } finally {
        stopCodex(proc)
      }
    },
    300_000,
  )

  it(
    "stops a subagent start with the bundle's matching agents, and starts the one the caller then names, with its text and the rules",
    async () => {
      // No model for the agent's alias here: Codex takes only the models its own list names, which change with its version.
      const sandbox = makeSandbox(bundleForSubagents)
      const model = (standIn = startModelStandIn("responses"))
      const { codexHome, env, hooks } = await installCodexPlugin(sandbox)
      trustHooksAndSetProvider(codexHome, hooks, model.url)

      const proc = codexExec(sandbox, env, CALLER_PROMPT)
      try {
        const subagent = await subagentRequest(model)
        // The first start was stopped, and the caller was shown the agent akm found for the brief.
        const caller = model.requests.filter((request) => request.from === "caller")
        expect(caller[1]?.text).toContain("AKM has agents that may fit this task:")
        expect(caller[1]?.text).toContain("- agents/reviewer: Pull-request reviewer subagent.")
        // The second named it, and the subagent began as that agent: its text, then the brief, and the project's rules.
        expect(subagent.text.indexOf(REVIEWER)).toBeGreaterThan(-1)
        expect(subagent.text.indexOf(REVIEWER)).toBeLessThan(subagent.text.indexOf(BRIEF))
        expect(subagent.text).toContain(RULE)
      } finally {
        stopCodex(proc)
      }
    },
    300_000,
  )
})
