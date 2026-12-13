import { describe, it, expect } from "bun:test"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

function resolveFromTest(relativePath: string): string {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    relativePath,
  )
}

const fixtureStashDir = resolveFromTest("../evals/fixtures/stash")

describe("OpenCode eval harness", () => {
  it("keeps auto-feedback routed through the sandbox akm shim", async () => {
    const resultDir = mkdtempSync(path.join(tmpdir(), "akm-eval-harness-"))
    const resultPath = path.join(resultDir, "feedback.json")
    const stashSandboxUrl = pathToFileURL(resolveFromTest("../evals/lib/stash-sandbox.ts")).href
    const fakeAkmUrl = pathToFileURL(resolveFromTest("../evals/lib/fake-akm.ts")).href
    const harnessUrl = pathToFileURL(resolveFromTest("../evals/tier2/harness/opencode.ts")).href
    const script = `
      const { writeFileSync } = await import("node:fs")
      const { createSandbox } = await import(${JSON.stringify(stashSandboxUrl)})
      const { readCallLog } = await import(${JSON.stringify(fakeAkmUrl)})
      const { createOpenCodeHarness, uninstallEnvPatch } = await import(${JSON.stringify(harnessUrl)})

      async function waitForFeedback(callLogPath, timeoutMs = 2000) {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          const emitted = readCallLog(callLogPath)
            .filter((call) => call.argv.includes("feedback"))
            .map((call) => call.argv)
          if (emitted.length > 0) return emitted
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        return readCallLog(callLogPath)
          .filter((call) => call.argv.includes("feedback"))
          .map((call) => call.argv)
      }

      const sandbox = createSandbox({ sourceStash: ${JSON.stringify(fixtureStashDir)} })
      try {
        const harness = await createOpenCodeHarness(sandbox.env)
        // A failed akm call is not feedback on the asset (akm#999): this session
        // observes a failing lookup and must emit nothing.
        await harness.toolAfter({
          sessionID: "eval-feedback-0",
          tool: "akm_show",
          toolArgs: { ref: "skills/code-review" },
          output: "{\\"ok\\":false,\\"error\\":\\"asset not found\\",\\"ref\\":\\"skills/code-review\\"}",
        })
        // OpenCode's only automatic feedback is the user confirming an asset the
        // session observed: a successful lookup, then "thanks, that worked".
        await harness.toolAfter({
          sessionID: "eval-feedback-1",
          tool: "akm_show",
          toolArgs: { ref: "skills/code-review" },
          output: "{\\"ok\\":true,\\"type\\":\\"skill\\",\\"ref\\":\\"skills/code-review\\",\\"content\\":\\"Review pull requests...\\"}",
        })
        await harness.hooks["chat.message"](
          { sessionID: "eval-feedback-1", messageID: "msg-eval-feedback-1", agent: "build" },
          { parts: [{ type: "text", text: "thanks, that worked" }] },
        )
        const feedback = await waitForFeedback(sandbox.callLog)
        writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({
          feedback,
          calls: readCallLog(sandbox.callLog),
          logs: harness.client.__logs,
        }))
      } finally {
        sandbox.cleanup()
        uninstallEnvPatch()
      }
    `
    const proc = Bun.spawn([process.execPath, "--eval", script], {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
      stdout: "pipe",
      stderr: "pipe",
    })
    const stdout = await new Response(proc.stdout).text()
    const stderr = await new Response(proc.stderr).text()
    const exitCode = await proc.exited

    try {
      if (exitCode !== 0) {
        throw new Error(`OpenCode eval harness exited ${exitCode}\nstdout: ${stdout}\nstderr: ${stderr}`)
      }
      expect(exitCode).toBe(0)
      expect(stdout).toBe("")
      expect(stderr).toBe("")

      // What this test is about is the routing — that the harness's
      // child-process patch sends the plugin's `akm feedback` spawn to the
      // sandbox shim rather than to a real akm on PATH. The retrospective
      // confirmation is the one automatic feedback OpenCode has: a tool call
      // never submits any, successful or failed (akm#999).
      const result = JSON.parse(readFileSync(resultPath, "utf8")) as { feedback: string[][]; calls: unknown[]; logs: unknown[] }
      if (result.feedback.length === 0) {
        throw new Error(`The eval harness did not route feedback: ${JSON.stringify(result)}`)
      }
      expect(result.feedback).toContainEqual([
        "feedback",
        "--positive",
        "--reason",
        "opencode retrospective: user confirmed it worked",
        "--format",
        "json",
        "-q",
        "--",
        "skills/code-review",
      ])
      expect(result.feedback.some((argv) => argv.includes("--negative"))).toBe(false)
    } finally {
      rmSync(resultDir, { recursive: true, force: true })
    }
  })

  it("leaves no temp folder behind per tier-2 Claude hook call (akm-plugins#129)", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "akm-eval-claude-tmp-"))
    try {
      const harnessUrl = pathToFileURL(resolveFromTest("../evals/tier2/harness/claude.ts")).href
      const script = `
        const { runClaudeHook } = await import(${JSON.stringify(harnessUrl)})
        for (let i = 0; i < 3; i++) runClaudeHook(["curate-prompt"], { input: JSON.stringify({ session_id: "s", prompt: "hello" }), env: {} })
      `
      // TMPDIR points the child's tmpdir() at a folder this test owns, so only its own leftovers are counted.
      const proc = Bun.spawnSync([process.execPath, "--eval", script], {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
        env: { ...process.env, TMPDIR: tmp },
      })
      expect(proc.exitCode, proc.stderr.toString()).toBe(0)
      expect(readdirSync(tmp).filter((name) => name.startsWith("akm-eval-stdin-"))).toEqual([])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
