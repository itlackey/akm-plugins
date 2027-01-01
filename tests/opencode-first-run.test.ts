import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { AkmPlugin } from "../opencode/index"
import { startPlugin } from "../opencode-v2/testing"

// Both OpenCode plugins, with the akm-cli each pins, in a home where akm was never set up. Before the first-run setup
// every session's `akm rules` and `akm proposal list` failed with STASH_DIR_NOT_FOUND.
const repoRoot = path.resolve(import.meta.dir, "..")
const root = mkdtempSync(path.join(tmpdir(), "akm-opencode-first-run-"))
const TIMEOUT_MS = 60_000
const NOTE = "so the plugin set it up: your bundle is at"
const LEARNING_OFF = "background learning is off because opencode has no fast model set"
const VARS = ["CI", "PATH", "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "AKM_CONFIG_DIR", "AKM_BUNDLE_DIR", "AKM_OPENCODE_CLI"]
const saved: Record<string, string | undefined> = {}
let home = ""
let project = ""

afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {}
})

beforeEach(() => {
  home = mkdtempSync(path.join(root, "home-"))
  project = path.join(home, "project")
  mkdirSync(project)
  for (const name of VARS) saved[name] = process.env[name]
  for (const name of ["AKM_CONFIG_DIR", "AKM_BUNDLE_DIR", "AKM_OPENCODE_CLI"]) delete process.env[name]
  // No usage report from a test run (akm never sends under CI); writing one into config.json would mean akm is set up.
  process.env.CI = "1"
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.XDG_CONFIG_HOME = path.join(home, ".config")
  process.env.XDG_DATA_HOME = path.join(home, ".local/share")
  process.env.XDG_STATE_HOME = path.join(home, ".local/state")
  process.env.XDG_CACHE_HOME = path.join(home, ".cache")
})

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

function akm(pkg: string, args: string[]) {
  const cli = path.join(repoRoot, pkg, "node_modules/akm-cli/dist/cli.js")
  const result = Bun.spawnSync([process.execPath, cli, ...args], { cwd: project, env: process.env, stdout: "pipe", stderr: "pipe" })
  // A failed command prints its JSON error on stderr.
  return JSON.parse(result.stdout.toString() || result.stderr.toString())
}

function expectBefore(pkg: string) {
  expect(akm(pkg, ["rules", "--format", "json", "-q"]).code).toBe("STASH_DIR_NOT_FOUND")
}

function expectAfter(pkg: string) {
  const config = JSON.parse(readFileSync(path.join(home, ".config/akm/config.json"), "utf8"))
  expect(typeof config.defaultBundle).toBe("string")
  // OpenCode here has no `small_model`, so akm names no model for learning and the plugin turns it off.
  expect(Object.keys(config.harnesses ?? {})).toEqual(["opencode"])
  expect(akm(pkg, ["doctor", "info", "--format", "json", "-q"]).learning.on).toBe(false)
  expect(akm(pkg, ["rules", "--format", "json", "-q"]).ok).toBe(true)
  expect(akm(pkg, ["proposal", "list", "--status", "pending", "--format", "json"]).proposals).toEqual([])
}

const installed = (pkg: string) => existsSync(path.join(repoRoot, pkg, "node_modules/akm-cli/dist/cli.js"))

describe.skipIf(!installed("opencode") && !process.env.CI)("akm-opencode on a machine where akm was never set up", () => {
  test("the first session sets akm up and says so once", async () => {
    expectBefore("opencode")
    const logged: string[] = []
    const client = { app: { log: async (entry: { body: { message: string } }) => (logged.push(entry.body.message), { data: {}, error: undefined }) } }
    const hooks = await AkmPlugin({ client, project: {}, directory: project, worktree: project, serverUrl: new URL("http://localhost:3000"), $: {} } as any)
    const transform = hooks["experimental.chat.system.transform"]!
    const systemFor = async (sessionID: string) => {
      const output = { system: ["You are an agent."] }
      await transform({ sessionID } as any, output as any)
      return output.system.join("\n")
    }
    const created = (sessionID: string) => hooks.event!({ event: { type: "session.created", properties: { sessionID } } } as any)
    await created("first")
    // Once across the requests of one session, and not again in the next session.
    const first = await systemFor("first")
    expect(first).toContain(NOTE)
    expect(first).toContain(LEARNING_OFF)
    expect(await systemFor("first")).not.toContain(NOTE)
    await created("second")
    expect(await systemFor("second")).not.toContain(NOTE)
    expectAfter("opencode")
    // Learning is off: an idle session's extraction no longer fails LLM_NOT_CONFIGURED; akm answers that it is off.
    await hooks.event!({ event: { type: "session.idle", properties: { sessionID: "first" } } } as any)
    await new Promise((resolve) => setTimeout(resolve, 3000))
    expect(logged.filter((message) => message.includes("extract") && !message.includes("completed"))).toEqual([])
  }, TIMEOUT_MS)

  // akm asks OpenCode for its models with `opencode debug config`. There is no OpenCode in CI, so a
  // stand-in prints what OpenCode prints for a config that sets both.
  test("with small_model set, the first session turns learning on with it and names it once", async () => {
    const bin = path.join(home, "bin")
    mkdirSync(bin)
    writeFileSync(path.join(bin, "opencode"), `#!/bin/sh\necho '{"small_model":"test/fast","model":"test/main"}'\n`)
    chmodSync(path.join(bin, "opencode"), 0o755)
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`
    const client = { app: { log: async () => ({ data: {}, error: undefined }) } }
    const hooks = await AkmPlugin({ client, project: {}, directory: project, worktree: project, serverUrl: new URL("http://localhost:3000"), $: {} } as any)
    const transform = hooks["experimental.chat.system.transform"]!
    const systemFor = async () => {
      const output = { system: ["You are an agent."] }
      await transform({ sessionID: "first" } as any, output as any)
      return output.system.join("\n")
    }
    await hooks.event!({ event: { type: "session.created", properties: { sessionID: "first" } } } as any)
    expect(await systemFor()).toContain("background learning runs on opencode's test/fast. Run `akm setup --learning off` to turn it off.")
    expect(await systemFor()).not.toContain(NOTE)
    const info = akm("opencode", ["doctor", "info", "--format", "json", "-q"])
    expect(info.learning.on).toBe(true)
    const model = (name: string) => info.connectionsAndHarnesses.find((route: { process?: string }) => route.process === name)?.model
    expect([model("improve"), model("extract"), model("agents")]).toEqual(["test/fast", "test/fast", "test/main"])
  }, TIMEOUT_MS)
})

describe.skipIf(!installed("opencode-v2") && !process.env.CI)("akm-opencode-v2 on a machine where akm was never set up", () => {
  test("the first request after setup carries the note, later ones do not", async () => {
    expectBefore("opencode-v2")
    const host = await startPlugin(project)
    try {
      await host.subscribed
      await host.emit({ type: "session.created", data: { sessionID: "ses_first", location: { directory: project } }, location: { directory: project } })
      const text = async () => (await host.runContext("ses_first", [{ type: "text", text: "You are an agent." }])).map((part) => part.text).join("\n")
      expect(await text()).toContain(NOTE)
      expect(await text()).not.toContain(NOTE)
      expectAfter("opencode-v2")
    } finally {
      await host.unload()
    }
  }, TIMEOUT_MS)
})
