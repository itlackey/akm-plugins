import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { type ResolvedAkmCommand, formatCliError, readVerbToolOutput, resolveAkmCommand, runAkm } from "../opencode-shared/akm-cli"
import { buildFeedbackArgs, buildRememberArgs } from "../opencode-shared/tools"
import { akmResultList } from "../claude/shared/result-list"

// How the OpenCode plugins start the akm-cli they declare (#209). Its bin is a `#!/usr/bin/env node` script with no
// file extension: Linux and macOS read the shebang, Windows has none and cannot start the file, so there the plugin
// starts `node` with the script as its first argument. akm-cli's launcher also runs under Bun, so on a machine with a
// `bun` and no `node` the plugin starts `bun` with the script, on every platform. No test here uses `sh`, so the file
// also runs in the Windows job, where "on this platform" is the case the issue reported.
const PLUGIN = "akm-opencode-v2"
const PLUGIN_URL = new URL("../opencode-v2/index.ts", import.meta.url).href
const manifestPath = createRequire(PLUGIN_URL).resolve("akm-cli/package.json")
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version: string; bin: { akm: string } }
const akmBin = path.resolve(path.dirname(manifestPath), manifest.bin.akm)
const TIMEOUT_MS = 60_000

// Every test resolves the akm-cli dependency, so an AKM_OPENCODE_CLI another test file left set is out of the way.
let override: string | undefined
beforeAll(() => {
  override = process.env.AKM_OPENCODE_CLI
  delete process.env.AKM_OPENCODE_CLI
})
afterAll(() => {
  if (override !== undefined) process.env.AKM_OPENCODE_CLI = override
})

describe("the akm command the OpenCode plugins resolve", () => {
  // Directories that hold a file named like each runtime: all the resolver looks for on the PATH it is given.
  let fixtures = ""
  const pathOf = (...programs: string[]) => programs.map((program) => path.join(fixtures, program)).join(path.delimiter)
  beforeAll(() => {
    fixtures = mkdtempSync(path.join(tmpdir(), "akm-command-path-"))
    for (const program of ["node", "bun"]) {
      mkdirSync(path.join(fixtures, program))
      writeFileSync(path.join(fixtures, program, program), "")
    }
    mkdirSync(path.join(fixtures, "empty"))
  })
  afterAll(() => rmSync(fixtures, { recursive: true, force: true }))

  const script = { command: akmBin, argsPrefix: [], displayCommand: akmBin }
  const through = (runtime: string) => ({ command: runtime, argsPrefix: [akmBin], displayCommand: akmBin })

  it("is the bin script itself where the OS reads its shebang", () => {
    for (const platform of ["linux", "darwin"]) {
      expect(resolveAkmCommand(PLUGIN_URL, PLUGIN, platform, pathOf("node"))).toEqual(script)
      expect(resolveAkmCommand(PLUGIN_URL, PLUGIN, platform, pathOf("bun", "node"))).toEqual(script)
    }
  })

  it("is node with the bin script as its first argument on Windows", () => {
    expect(resolveAkmCommand(PLUGIN_URL, PLUGIN, "win32", pathOf("node"))).toEqual(through("node"))
    expect(resolveAkmCommand(PLUGIN_URL, PLUGIN, "win32", pathOf("bun", "node"))).toEqual(through("node"))
  })

  it("is bun with the bin script where PATH has a bun and no node, on every platform", () => {
    for (const platform of ["linux", "darwin", "win32"]) {
      expect(resolveAkmCommand(PLUGIN_URL, PLUGIN, platform, pathOf("empty", "bun"))).toEqual(through("bun"))
    }
  })

  it("stays the node form where PATH has neither, so the failure names Node.js", () => {
    expect(resolveAkmCommand(PLUGIN_URL, PLUGIN, "linux", pathOf("empty"))).toEqual(script)
    expect(resolveAkmCommand(PLUGIN_URL, PLUGIN, "win32", pathOf("empty"))).toEqual(through("node"))
    expect(resolveAkmCommand(PLUGIN_URL, PLUGIN, "win32", "")).toEqual(through("node"))
  })

  it("starts the pinned akm in its Windows form", async () => {
    const command = resolveAkmCommand(PLUGIN_URL, PLUGIN, "win32")
    if ("ok" in command) throw new Error(command.error)
    const result = await runAkm(command, ["--version"], { timeoutMs: TIMEOUT_MS })
    expect(result).toEqual({ ok: true, stdout: expect.stringContaining(manifest.version) })
  }, TIMEOUT_MS)

  it("starts the pinned akm on this platform", async () => {
    const command = resolveAkmCommand(PLUGIN_URL, PLUGIN)
    if ("ok" in command) throw new Error(command.error)
    const result = await runAkm(command, ["--version"], { timeoutMs: TIMEOUT_MS })
    expect(result).toEqual({ ok: true, stdout: expect.stringContaining(manifest.version) })
  }, TIMEOUT_MS)

  it("still execs an AKM_OPENCODE_CLI override as-is on every platform", () => {
    process.env.AKM_OPENCODE_CLI = "C:\\tools\\akm.exe"
    try {
      for (const platform of ["linux", "win32"]) {
        expect(resolveAkmCommand(PLUGIN_URL, PLUGIN, platform, pathOf("bun"))).toEqual({ command: "C:\\tools\\akm.exe", argsPrefix: [], displayCommand: "C:\\tools\\akm.exe" })
      }
    } finally {
      delete process.env.AKM_OPENCODE_CLI
    }
  })
})

// The machines the tests above do not have. akm-cli's launcher hands akm to a `bun` it finds on PATH, and every CI
// runner has both runtimes, so those tests start akm with node and run it on Bun. Each group here takes every
// directory that holds one runtime off PATH, resolves the command for what is left, and runs the verbs behind the five
// tools that way against a real bundle:
//   - Node and no Bun, the OpenCode Desktop case of #209: akm runs on Node, with Node's own SQLite driver.
//   - Bun and no Node: the plugin starts akm with `bun`.
// Off CI a group is skipped on a machine that keeps node and bun in one directory, or that lacks the runtime it keeps.
const pathKey = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH"
const holds = (dir: string, program: string) => [program, `${program}.exe`].some((file) => existsSync(path.join(dir, file)))
const pathWithout = (program: string) => (process.env[pathKey] ?? "").split(path.delimiter).filter((dir) => dir && !holds(dir, program)).join(path.delimiter)

function describeAkmOn(kept: "node" | "bun", removed: "node" | "bun", expectCommand: (command: ResolvedAkmCommand) => void) {
  const searchPath = pathWithout(removed)
  const ready = Bun.which(kept, { PATH: searchPath }) !== null && Bun.which(removed, { PATH: searchPath }) === null

  describe.skipIf(!ready && !process.env.CI)(`the akm the OpenCode plugins start, on a machine with ${kept} and no ${removed}`, () => {
    const RUNBOOK_REF = "knowledge/deployment-runbook"
    const PROMPT = "help me deploy the release to production this afternoon"
    let root = ""
    let command: ResolvedAkmCommand
    let options: { cwd: string; timeoutMs: number; env: Record<string, string | undefined> }

    beforeAll(async () => {
      const resolved = resolveAkmCommand(PLUGIN_URL, PLUGIN, process.platform, searchPath)
      if ("ok" in resolved) throw new Error(resolved.error)
      command = resolved

      root = mkdtempSync(path.join(tmpdir(), `akm-${kept}-only-`))
      const at = (...parts: string[]) => path.join(root, ...parts)
      for (const dir of ["project", "home", "config", "data", "state", "cache"]) mkdirSync(at(dir))
      cpSync(path.resolve(import.meta.dir, "../evals/fixtures/stash"), at("stash"), { recursive: true })
      // No usage report from a test run, and no learning worker left behind.
      writeFileSync(at("config", "config.json"), JSON.stringify({ usage: { report: false }, improve: { enabled: false } }))
      // runAkm lays its env over process.env, so every akm and XDG variable inherited from it is unset here.
      const inherited = Object.keys(process.env).filter((name) => /^(AKM_|XDG_)/.test(name))
      options = {
        cwd: at("project"),
        timeoutMs: TIMEOUT_MS,
        env: {
          ...Object.fromEntries(inherited.map((name) => [name, undefined])),
          [pathKey]: searchPath,
          HOME: at("home"),
          USERPROFILE: at("home"),
          AKM_CONFIG_DIR: at("config"),
          AKM_DATA_DIR: at("data"),
          AKM_STATE_DIR: at("state"),
          AKM_CACHE_DIR: at("cache"),
          AKM_BUNDLE_DIR: at("stash"),
        },
      }
      const indexed = await runAkm(command, ["index", "-q"], options)
      if (!indexed.ok) throw new Error(`akm index failed: ${indexed.error}`)
    }, TIMEOUT_MS)

    afterAll(() => {
      // A leftover temp directory is not a test failure.
      try {
        if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      } catch {}
    })

    it(`has ${kept} and no ${removed} on the PATH akm is given, and resolves the command for it`, () => {
      expect(Bun.which(kept, { PATH: searchPath })).not.toBeNull()
      expect(Bun.which(removed, { PATH: searchPath })).toBeNull()
      expectCommand(command)
    })

    it("starts the pinned akm", async () => {
      expect(await runAkm(command, ["--version"], options)).toEqual({ ok: true, stdout: expect.stringContaining(manifest.version) })
    }, TIMEOUT_MS)

    it("runs the read tools: search, curate and show", async () => {
      const refs = (output: string) => akmResultList(JSON.parse(output)).map((hit) => (hit as { ref?: string }).ref)
      const search = await readVerbToolOutput(command, "search", { query: PROMPT }, options)
      expect(search.ok, `search: ${search.error}`).toBe(true)
      expect(refs(search.output)).toContain(RUNBOOK_REF)
      const curate = await readVerbToolOutput(command, "curate", { query: PROMPT }, options)
      expect(curate.ok, `curate: ${curate.error}`).toBe(true)
      expect(refs(curate.output)).toContain(RUNBOOK_REF)
      const show = await readVerbToolOutput(command, "show", { ref: RUNBOOK_REF }, options)
      expect(show.ok, `show: ${show.error}`).toBe(true)
      expect(JSON.parse(show.output).ref).toBe(RUNBOOK_REF)
    }, TIMEOUT_MS)

    // Last, because it writes a memory into the bundle the test above searches.
    it("runs the write tools: remember and feedback", async () => {
      const remember = await runAkm(command, buildRememberArgs({ content: "use port 8443", name: "port-note" }), options)
      expect(remember.ok, remember.ok ? "" : remember.error).toBe(true)
      if (remember.ok) expect(JSON.parse(remember.stdout).ok).toBe(true)
      const built = buildFeedbackArgs({ ref: RUNBOOK_REF, sentiment: "positive", note: "it helped" })
      const feedback = await runAkm(command, "args" in built ? built.args : [], options)
      expect(feedback.ok, feedback.ok ? "" : feedback.error).toBe(true)
      if (feedback.ok) expect(JSON.parse(feedback.stdout).ok).toBe(true)
    }, TIMEOUT_MS)
  })
}

// Node alone: the platform's own form, which is the bin script itself wherever the OS reads its shebang.
describeAkmOn("node", "bun", (command) => expect(command.command).toBe(process.platform === "win32" ? "node" : akmBin))
// Bun alone: `bun` with the bin script, on every platform.
describeAkmOn("bun", "node", (command) => expect(command).toEqual({ command: "bun", argsPrefix: [akmBin], displayCommand: akmBin }))

describe("the error for an akm that could not be started", () => {
  const enoent = (file: string) => Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT", path: file })

  it("says Node.js and Bun are missing when node is what was not found", () => {
    const message = formatCliError(enoent("node"), PLUGIN)
    expect(message).toContain("Neither Node.js nor Bun")
    expect(message).not.toContain("Reinstall")
  })

  it("says to reinstall the plugin when the akm-cli file is what was not found", () => {
    expect(formatCliError(enoent(akmBin), PLUGIN)).toBe(
      "The akm-cli dependency could not be executed. Reinstall the akm-opencode-v2 plugin so the package manager installs it.",
    )
  })
})
