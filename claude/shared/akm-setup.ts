/**
 * First run. The plugin ships the akm it runs, so it also creates that akm's bundle: with no
 * bundle configured and none at the default path, every hook call that reads the bundle fails
 * with STASH_DIR_NOT_FOUND. `akm bundle create` makes the default bundle and `akm setup
 * --learning off` turns background learning off; nothing is routed to a harness or connection, so
 * akm makes no model call until the person runs `akm setup`. It runs only when akm has never been
 * set up: no config file (akm writes none until something is configured) and no bundle at the
 * default path (akm uses one there without a config). Anything else is the person's own setup
 * and is left alone.
 *
 * Zero third-party imports: the Claude hook runs as a bare Bun script.
 */

import { existsSync } from "node:fs"
import path from "node:path"
import { parseJson } from "./session-bootstrap"

/** Runs the public `akm` CLI and returns its stdout ("" when the call failed). */
export type SetupRun = (args: string[]) => Promise<string>

/** `akm doctor info --format json -q`, decoded once where it is read; undefined when akm could not say. */
export type DoctorInfo = Record<string, unknown> | undefined
export const decodeDoctorInfo: (raw: string) => DoctorInfo = parseJson

type Route = { type?: unknown; process?: unknown; kind?: unknown }

/** akm's `connectionsAndHarnesses` rows; `kind: null` is akm's own "nothing runs this". */
function routesOf(info: DoctorInfo): Route[] | undefined {
  const routes = info?.connectionsAndHarnesses
  return Array.isArray(routes) ? (routes as Route[]) : undefined
}

/**
 * When akm is not set up, creates the bundle with learning off and returns the line to show the
 * person; otherwise returns "". A failed `bundle create` also returns "": the host's existing
 * "Run `akm setup`" warning then still applies. Once the bundle exists a note is always returned;
 * if `setup --learning off` failed it says to finish with `akm setup`.
 */
export async function setUpAkmIfNeeded(info: DoctorInfo, run: SetupRun): Promise<string> {
  // akm's config file is `config.json` in the `configDir` it reports (src/core/paths.ts getConfigPath).
  if (typeof info?.configDir !== "string" || !info.configDir || existsSync(path.join(info.configDir, "config.json"))) return ""
  // akm reports the default path whether or not anything is there, so whether it exists is read from disk.
  if (typeof info.bundleDir !== "string" || !info.bundleDir || existsSync(info.bundleDir)) return ""
  const created = parseJson(await run(["bundle", "create", "--format", "json", "-q"]))
  if (created?.ok !== true || typeof created.bundleDir !== "string") return ""
  // The bundle ends this check, so once it exists the person is told, whatever the next step does.
  const learning = parseJson(await run(["setup", "--learning", "off", "--format", "json", "-q"]))
  if (learning?.ok !== true) return `AKM was not set up, so the plugin created your bundle at \`${created.bundleDir}\`. Run \`akm setup\` to finish setting it up.`
  return `AKM was not set up, so the plugin created your bundle at \`${created.bundleDir}\`; background learning is off. Run \`akm setup\` to turn it on.`
}

/**
 * False when akm reports nothing to run `akm proposal extract` (its `extract` row has `kind: null`).
 * When akm could not say, true: the extraction then runs and akm reports its own result, as before.
 */
export function extractHasModel(info: DoctorInfo): boolean {
  const extract = routesOf(info)?.find((route) => route?.type === "process" && route.process === "extract")
  return extract ? extract.kind !== null : true
}

/**
 * For a long-lived host (the OpenCode plugins): `ready()` reads `akm doctor info` and sets akm up
 * once, on the first call, and resolves to that read, decoded, for `extractHasModel`. `takeNote()`
 * hands the note over once, to the first caller after setup ran; "" after. Never rejects.
 */
export function createAkmSetup(run: SetupRun) {
  let done: Promise<DoctorInfo> | undefined
  let note = ""
  return {
    ready: () =>
      (done ??= run(["doctor", "info", "--format", "json", "-q"])
        .then(async (raw) => {
          const info = decodeDoctorInfo(raw)
          note = await setUpAkmIfNeeded(info, run)
          return info
        })
        .catch(() => undefined)),
    takeNote: () => {
      const text = note
      note = ""
      return text
    },
  }
}
