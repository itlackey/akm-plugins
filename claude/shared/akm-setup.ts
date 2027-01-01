/**
 * First run. The plugin ships the akm it runs, so it also sets that akm up: with no bundle
 * configured and none at the default path, every hook call that reads the bundle fails with
 * STASH_DIR_NOT_FOUND. One `akm setup --yes --no-probe --harness <host> --learning on` creates the
 * default bundle and turns background learning on with the host's fast model (Claude Haiku, Codex
 * gpt-6-luna, OpenCode the person's own `small_model`). When akm then reports no model for learning
 * (OpenCode without a `small_model`, which would run on its default model), learning is turned off
 * again. It runs only when akm has never been set up: no bundle at the default path and no config
 * file where akm reads one. Anything else is the person's own setup and is left alone.
 *
 * Zero third-party imports: the Claude hook runs as a bare Bun script.
 */

import { existsSync } from "node:fs"
import { parseJson } from "./session-bootstrap"

/** One run of the public `akm` CLI. `exitCode` is null when it could not start or was stopped. */
export type SetupResult = { exitCode: number | null; stdout: string; stderr: string }
export type SetupRun = (args: string[]) => Promise<SetupResult>

/**
 * True for the setup that lost to another setup at the same moment: akm exits 78 with
 * INVALID_CONFIG_FILE, "Setup config conflict …", when the config changed under it. The other
 * setup ran, so this is not a failure.
 */
export function isSetupConflict(result: SetupResult): boolean {
  if (result.exitCode !== 78) return false
  const error = parseJson(result.stderr.trim() ? result.stderr : result.stdout)
  return error?.code === "INVALID_CONFIG_FILE" && typeof error.error === "string" && error.error.startsWith("Setup config conflict")
}

/** `akm doctor info --format json -q`, decoded once where it is read; undefined when akm could not say. */
export type DoctorInfo = Record<string, unknown> | undefined
export const decodeDoctorInfo: (raw: string) => DoctorInfo = parseJson

type Route = { type?: unknown; process?: unknown; kind?: unknown }

/** akm's `connectionsAndHarnesses` rows; `kind: null` is akm's own "nothing runs this". */
function routesOf(info: DoctorInfo): Route[] | undefined {
  const routes = info?.connectionsAndHarnesses
  return Array.isArray(routes) ? (routes as Route[]) : undefined
}

/** Where akm routes background learning (its `improve` row): harness and model; model null when akm names none. */
function learningRoute(info: DoctorInfo): { target: string; model: string | null } | undefined {
  const row = routesOf(info)?.find((route) => route?.type === "process" && route.process === "improve") as
    | { target?: unknown; model?: unknown }
    | undefined
  if (typeof row?.target !== "string") return undefined
  return { target: row.target, model: typeof row.model === "string" && row.model ? row.model : null }
}

/**
 * When akm is not set up, sets it up and returns the line to show the person with akm's answer
 * afterwards; otherwise returns no note and `info` unchanged. A failed setup returns no note: the
 * host's existing "Run `akm setup`" warning then still applies. A setup that lost a race
 * (`isSetupConflict`) returns no note and akm's answer after the other setup.
 */
export async function setUpAkmIfNeeded(
  info: DoctorInfo,
  run: SetupRun,
  harness: "claude" | "codex" | "opencode",
): Promise<{ note: string; info: DoctorInfo }> {
  const unchanged = { note: "", info }
  // akm reports the default path whether or not anything is there, so whether it exists is read from disk.
  if (typeof info?.bundleDir !== "string" || !info.bundleDir || existsSync(info.bundleDir)) return unchanged
  // The config file akm actually reads (`AKM_CONFIG_FILE` included), as akm reports it.
  const configPath = (await run(["config", "path"])).stdout.trim()
  if (!configPath || existsSync(configPath)) return unchanged
  const setup = await run(["setup", "--yes", "--no-probe", "--harness", harness, "--learning", "on", "--format", "json", "-q"])
  const readInfo = async () => decodeDoctorInfo((await run(["doctor", "info", "--format", "json", "-q"])).stdout)
  if (isSetupConflict(setup)) return { note: "", info: await readInfo() }
  const done = parseJson(setup.stdout)
  if (done?.ok !== true || typeof done.bundleDir !== "string") return unchanged
  const bundle = `AKM was not set up, so the plugin set it up: your bundle is at \`${done.bundleDir}\``
  const after = await readInfo()
  // The note names what akm routed, which is another host's choice when that host's setup saved first.
  const route = learningRoute(after)
  if (route?.model) {
    return { note: `${bundle} and background learning runs on ${route.target}'s ${route.model}. Run \`akm setup --learning off\` to turn it off.`, info: after }
  }
  // No model named: learning would run on the harness's default model, so it is turned off.
  const off = parseJson((await run(["setup", "--learning", "off", "--format", "json", "-q"])).stdout)
  if (off?.ok !== true) return { note: `${bundle}. Run \`akm setup\` to finish setting it up.`, info: after }
  const target = route?.target ?? harness
  const how = target === "opencode" ? "set `small_model` in OpenCode's config, then run `akm setup --learning on`" : "run `akm setup` to choose a model"
  return { note: `${bundle}; background learning is off because ${target} has no fast model set. To turn it on, ${how}.`, info: await readInfo() }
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
 * once, on the first call, and resolves to akm's answer afterwards, decoded, for `extractHasModel`.
 * `takeNote()` hands the note over once, to the first caller after setup ran; "" after. Never rejects.
 */
export function createAkmSetup(run: SetupRun, harness: "claude" | "codex" | "opencode") {
  let done: Promise<DoctorInfo> | undefined
  let note = ""
  return {
    ready: () =>
      (done ??= run(["doctor", "info", "--format", "json", "-q"])
        .then(async (result) => {
          const setup = await setUpAkmIfNeeded(decodeDoctorInfo(result.stdout), run, harness)
          note = setup.note
          return setup.info
        })
        .catch(() => undefined)),
    takeNote: () => {
      const text = note
      note = ""
      return text
    },
  }
}
