/**
 * First run. The plugin ships the akm it runs, so it also sets that akm up: with no
 * bundle configured and none at the default path, every hook call that reads the bundle
 * fails with STASH_DIR_NOT_FOUND and session extraction fails with LLM_NOT_CONFIGURED.
 * `akm setup --yes --harness <host>` creates the default bundle and makes the host agent
 * the one akm asks for model calls, which ends both. It runs only when akm has no setup at all:
 * no bundle configured and nothing routed to a harness or connection. A configured bundle, even a
 * missing one, or any harness is the person's own setup and is left alone: `--harness` would
 * otherwise route their model calls to this host.
 *
 * Zero third-party imports: the Claude hook runs as a bare Bun script.
 */

import { existsSync } from "node:fs"

/** Runs the public `akm` CLI and returns its stdout ("" when the call failed). */
export type SetupRun = (args: string[]) => Promise<string>

function parseJson(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/**
 * `info` is `akm doctor info --format json -q` stdout. When akm is not set up, sets it up
 * and returns the sentence to show the person; otherwise returns "". A failed setup also
 * returns "": the host's existing "Run `akm setup`" warning then still applies.
 */
export async function setUpAkmIfNeeded(info: string, run: SetupRun, harness: "claude" | "codex" | "opencode"): Promise<string> {
  const parsed = parseJson(info)
  if (!parsed || typeof parsed.defaultBundle === "string") return ""
  const routes = parsed.connectionsAndHarnesses
  if (!Array.isArray(routes) || routes.some((route) => route?.type !== "process" || route.kind !== null)) return ""
  if (typeof parsed.bundleDir !== "string" || !parsed.bundleDir || existsSync(parsed.bundleDir)) return ""
  const result = parseJson(await run(["setup", "--yes", "--harness", harness, "--no-probe", "--format", "json", "-q"]))
  if (result?.ok !== true || typeof result.bundleDir !== "string") return ""
  return `AKM was not set up, so the plugin set it up: your bundle is \`${result.bundleDir}\` and ${harness} answers akm's model calls. Run \`akm setup\` to change either.`
}

/**
 * For a long-lived host (the OpenCode plugins): the check and any setup run once, on the first
 * `ready()`. `takeNote()` hands the note over once, to the first caller after setup ran; "" after.
 * Never rejects.
 */
export function createAkmSetup(run: SetupRun, harness: "claude" | "codex" | "opencode") {
  let done: Promise<void> | undefined
  let note = ""
  return {
    ready: () =>
      (done ??= run(["doctor", "info", "--format", "json", "-q"])
        .then((info) => setUpAkmIfNeeded(info, run, harness))
        .then((text) => {
          note = text
        })
        .catch(() => {})),
    takeNote: () => {
      const text = note
      note = ""
      return text
    },
  }
}
