import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { type ResolvedAkmCommand, formatCliError, readVerbToolOutput, resolveAkmCommand, runAkm } from "../opencode-shared/akm-cli"
import { buildFeedbackArgs, buildRememberArgs } from "../opencode-shared/tools"
import { akmResultList } from "../claude/shared/result-list"

// How the OpenCode plugins start the akm-cli they declare (#209). Its bin is a `#!/usr/bin/env node` script with no
// file extension: Linux and macOS read the shebang, Windows has none and cannot start the file, so there the plugin
// starts `node` with the script as its first argument. No test here uses `sh`, so the file also runs in the Windows
// job, where "on this platform" is the case the issue reported.
const PLUGIN_URL = new URL("../opencode-v2/index.ts", import.meta.url).href
const manifestPath = createRequire(PLUGIN_URL).resolve("akm-cli/package.json")
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version: string; bin: { akm: string } }
const akmBin = path.resolve(path.dirname(manifestPath), manifest.bin.akm)
const TIMEOUT_MS = 60_000

describe("the akm command the OpenCode plugins resolve", () => {
  let override: string | undefined
  beforeEach(() => {
    override = process.env.AKM_OPENCODE_CLI
    delete process.env.AKM_OPENCODE_CLI
  })
  afterEach(() => {
    if (override === undefined) delete process.env.AKM_OPENCODE_CLI
    else process.env.AKM_OPENCODE_CLI = override
  })

  it("is the bin script itself where the OS reads its shebang", () => {
    for (const platform of ["linux", "darwin"]) {
      expect(resolveAkmCommand(PLUGIN_URL, "akm-opencode-v2", platform)).toEqual({ command: akmBin, argsPrefix: [], displayCommand: akmBin })
    }
  })

  it("is node with the bin script as its first argument on Windows", () => {
    expect(resolveAkmCommand(PLUGIN_URL, "akm-opencode-v2", "win32")).toEqual({ command: "node", argsPrefix: [akmBin], displayCommand: akmBin })
  })

  it("starts the pinned akm in its Windows form", async () => {
    const command = resolveAkmCommand(PLUGIN_URL, "akm-opencode-v2", "win32")
    if ("ok" in command) throw new Error(command.error)
    const result = await runAkm(command, ["--version"], { timeoutMs: TIMEOUT_MS })
    expect(result).toEqual({ ok: true, stdout: expect.stringContaining(manifest.version) })
  }, TIMEOUT_MS)

  it("starts the pinned akm on this platform", async () => {
    const command = resolveAkmCommand(PLUGIN_URL, "akm-opencode-v2")
    if ("ok" in command) throw new Error(command.error)
    const result = await runAkm(command, ["--version"], { timeoutMs: TIMEOUT_MS })
    expect(result).toEqual({ ok: true, stdout: expect.stringContaining(manifest.version) })
  }, TIMEOUT_MS)

  it("still execs an AKM_OPENCODE_CLI override as-is on every platform", () => {
    process.env.AKM_OPENCODE_CLI = "C:\\tools\\akm.exe"
    for (const platform of ["linux", "win32"]) {
      expect(resolveAkmCommand(PLUGIN_URL, "akm-opencode-v2", platform)).toEqual({ command: "C:\\tools\\akm.exe", argsPrefix: [], displayCommand: "C:\\tools\\akm.exe" })
    }
  })
})

// The OpenCode Desktop case of #209: a machine with Node and no Bun. akm-cli's launcher hands akm to a `bun` it finds on
// PATH, and every CI runner has one, so the tests above reach akm through Bun. Here every directory that holds a bun is
// off PATH, which leaves the launcher only Node to run akm on, with Node's own SQLite driver, and the verbs behind the
// five tools run that way against a real bundle. Skipped off CI on a machine that keeps node and bun in one directory.
const pathKey = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH"
const holdsBun = (dir: string) => ["bun", "bun.exe"].some((file) => existsSync(path.join(dir, file)))
const pathWithoutBun = (process.env[pathKey] ?? "").split(path.delimiter).filter((dir) => dir && !holdsBun(dir)).join(path.delimiter)
const nodeWithoutBun = Bun.which("node", { PATH: pathWithoutBun }) !== null && Bun.which("bun", { PATH: pathWithoutBun }) === null

describe.skipIf(!nodeWithoutBun && !process.env.CI)("the akm the OpenCode plugins start, on a machine with Node and no Bun", () => {
  const RUNBOOK_REF = "knowledge/deployment-runbook"
  const PROMPT = "help me deploy the release to production this afternoon"
  let root = ""
  let override: string | undefined
  let command: ResolvedAkmCommand
  let options: { cwd: string; timeoutMs: number; env: Record<string, string | undefined> }

  beforeAll(async () => {
    override = process.env.AKM_OPENCODE_CLI
    delete process.env.AKM_OPENCODE_CLI
    const resolved = resolveAkmCommand(PLUGIN_URL, "akm-opencode-v2")
    if ("ok" in resolved) throw new Error(resolved.error)
    command = resolved

    root = mkdtempSync(path.join(tmpdir(), "akm-node-only-"))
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
        [pathKey]: pathWithoutBun,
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
    if (override !== undefined) process.env.AKM_OPENCODE_CLI = override
    // A leftover temp directory is not a test failure.
    try {
      if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {}
  })

  it("has node and no bun on the PATH akm is given", () => {
    expect(Bun.which("node", { PATH: pathWithoutBun })).not.toBeNull()
    expect(Bun.which("bun", { PATH: pathWithoutBun })).toBeNull()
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

describe("the error for an akm that could not be started", () => {
  const enoent = (file: string) => Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT", path: file })

  it("says Node.js is missing when node is what was not found", () => {
    const message = formatCliError(enoent("node"), "akm-opencode-v2")
    expect(message).toContain("Node.js")
    expect(message).not.toContain("Reinstall")
  })

  it("says to reinstall the plugin when the akm-cli file is what was not found", () => {
    expect(formatCliError(enoent(akmBin), "akm-opencode-v2")).toBe(
      "The akm-cli dependency could not be executed. Reinstall the akm-opencode-v2 plugin so the package manager installs it.",
    )
  })
})
