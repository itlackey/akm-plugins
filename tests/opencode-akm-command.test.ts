import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { formatCliError, resolveAkmCommand, runAkm } from "../opencode-shared/akm-cli"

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
