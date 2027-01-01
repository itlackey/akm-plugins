/**
 * First run. The plugin ships the akm it runs, so it also creates that akm's bundle: with no
 * bundle configured and none at the default path, every hook call that reads the bundle fails
 * with STASH_DIR_NOT_FOUND. `akm bundle create` makes the default bundle and `akm setup
 * --learning off` turns background learning off; nothing is routed to a harness or connection, so
 * akm makes no model call until the person runs `akm setup`. It runs only when akm has no setup at
 * all: no bundle configured and nothing routed anywhere. Anything else is the person's own setup
 * and is left alone.
 *
 * Zero third-party imports: the Claude hook runs as a bare Bun script.
 */

import { existsSync } from "node:fs"

/** Runs the public `akm` CLI and returns its stdout ("" when the call failed). */
export type SetupRun = (args: string[]) => Promise<string>

type Route = { type?: unknown; process?: unknown; kind?: unknown }

function parseJson(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function routesOf(info: Record<string, unknown> | undefined): Route[] | undefined {
  const routes = info?.connectionsAndHarnesses
  return Array.isArray(routes) ? (routes as Route[]) : undefined
}

/**
 * `info` is `akm doctor info --format json -q` stdout. When akm is not set up, creates the bundle
 * with learning off and returns the line to show the person; otherwise returns "". A failed setup
 * also returns "": the host's existing "Run `akm setup`" warning then still applies.
 */
export async function setUpAkmIfNeeded(info: string, run: SetupRun): Promise<string> {
  const parsed = parseJson(info)
  if (!parsed || typeof parsed.defaultBundle === "string") return ""
  const routes = routesOf(parsed)
  if (!routes || routes.some((route) => route?.type !== "process" || route.kind !== null)) return ""
  if (typeof parsed.bundleDir !== "string" || !parsed.bundleDir || existsSync(parsed.bundleDir)) return ""
  const created = parseJson(await run(["bundle", "create", "--format", "json", "-q"]))
  if (created?.ok !== true || typeof created.bundleDir !== "string") return ""
  const learning = parseJson(await run(["setup", "--learning", "off", "--format", "json", "-q"]))
  if (learning?.ok !== true) return ""
  return `AKM was not set up, so the plugin created your bundle at \`${created.bundleDir}\`; background learning is off. Run \`akm setup\` to turn it on.`
}

/** False when `info` shows no model for `akm proposal extract`; true when it shows one or cannot say. */
export function extractHasModel(info: string): boolean {
  const extract = routesOf(parseJson(info))?.find((route) => route?.type === "process" && route.process === "extract")
  return extract ? extract.kind !== null : true
}

/**
 * For a long-lived host (the OpenCode plugins): `ready()` reads `akm doctor info` and sets akm up
 * once, on the first call. `takeNote()` hands the note over once, to the first caller after setup
 * ran; "" after. `canExtract()` answers from the same read, after `ready()`. Never rejects.
 */
export function createAkmSetup(run: SetupRun) {
  let done: Promise<void> | undefined
  let note = ""
  let extract = true
  return {
    ready: () =>
      (done ??= run(["doctor", "info", "--format", "json", "-q"])
        .then(async (info) => {
          note = await setUpAkmIfNeeded(info, run)
          extract = extractHasModel(info)
        })
        .catch(() => {})),
    takeNote: () => {
      const text = note
      note = ""
      return text
    },
    canExtract: () => extract,
  }
}
