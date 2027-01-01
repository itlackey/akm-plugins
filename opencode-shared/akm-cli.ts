// The ONE place the OpenCode plugins (V1 `akm-opencode`, V2 `akm-opencode-v2`)
// turn "run an akm verb" into a subprocess and the subprocess's JSON back into a
// result. Both plugins call the public `akm` CLI; neither deep-imports akm-cli
// internals. The CLI is the declared `akm-cli` dependency of the calling
// package, resolved the way any package invokes a dependency's executable.
//
// No console/stdout/stderr output here: every failure comes back as a value and
// the caller logs it through its host's logging channel.
import { execFile, execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

export type CliError = { ok: false; error: string }

export type ResolvedAkmCommand = {
  command: string
  argsPrefix: string[]
  displayCommand: string
}

/** What starts akm-cli's bin script where its shebang cannot: the interpreter the shebang names. */
const AKM_INTERPRETER = "node"
/** What starts it on a machine that has no `node`: akm-cli's launcher also runs under Bun. */
const AKM_FALLBACK_INTERPRETER = "bun"

export function isCliError(value: unknown): value is CliError {
  return !!value && typeof value === "object" && (value as { ok?: unknown }).ok === false
    && typeof (value as { error?: unknown }).error === "string"
}

export function formatCliError(error: unknown, packageName = "akm-opencode"): string {
  if (error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT") {
    // The file that was not found is `node` itself, which resolveAkmCommand names only when there is no `bun` either:
    // reinstalling the plugin would not help.
    if ((error as { path?: unknown }).path === AKM_INTERPRETER) {
      return "Neither Node.js nor Bun was found on PATH. On Windows the akm-cli dependency is started with node (22.15 or newer), or with bun when there is no node: install Node.js, then restart OpenCode."
    }
    return `The akm-cli dependency could not be executed. Reinstall the ${packageName} plugin so the package manager installs it.`
  }
  return error instanceof Error ? error.message : String(error)
}

/**
 * `akm-cli` is a declared dependency of the calling package, so the package
 * manager has already installed the exact tested version alongside it and
 * created its `bin` entry. `moduleUrl` is the caller's `import.meta.url`:
 * resolution must start from the plugin package, not from this shared file.
 *
 * That bin is a `#!/usr/bin/env node` script with no file extension. Linux and
 * macOS read the shebang, so there the script is the command. Windows has no
 * shebang and cannot start the file (ENOENT), so there the command is `node`,
 * found on PATH, with the script as its first argument: what the package
 * manager's own `akm.cmd` runs, without the batch file, which cannot be exec'd
 * without a shell (EINVAL) and whose cmd.exe would re-parse the user's text.
 * `process.execPath` is not that interpreter: inside OpenCode it is OpenCode.
 *
 * akm-cli's launcher also runs under Bun. On a machine whose PATH (`searchPath`)
 * has a `bun` and no `node`, on any platform, the command is `bun` with the
 * script as its first argument. With neither, it stays the `node` form, so the
 * failure names Node.js.
 *
 * `AKM_OPENCODE_CLI` is the one seam: an explicit absolute path to an akm
 * executable, exec'd as-is (the eval harness points it at its deterministic
 * shim). It is not discovery — nothing is searched for.
 */
export function resolveAkmCommand(
  moduleUrl: string,
  packageName = "akm-opencode",
  platform: string = process.platform,
  searchPath: string = processPath(),
): ResolvedAkmCommand | CliError {
  const override = process.env.AKM_OPENCODE_CLI?.trim()
  if (override) return { command: override, argsPrefix: [], displayCommand: override }
  try {
    const manifestPath = createRequire(moduleUrl).resolve("akm-cli/package.json")
    const bin = JSON.parse(readFileSync(manifestPath, "utf8")).bin
    const relative = typeof bin === "string" ? bin : bin?.akm
    if (!relative) throw new Error("akm-cli declares no 'akm' bin")
    const script = path.resolve(path.dirname(manifestPath), relative)
    const interpreter = !onPath(AKM_INTERPRETER, searchPath) && onPath(AKM_FALLBACK_INTERPRETER, searchPath) ? AKM_FALLBACK_INTERPRETER : AKM_INTERPRETER
    if (platform === "win32" || interpreter === AKM_FALLBACK_INTERPRETER) return { command: interpreter, argsPrefix: [script], displayCommand: script }
    return { command: script, argsPrefix: [], displayCommand: script }
  } catch (error) {
    return {
      ok: false,
      error: `The 'akm-cli' dependency could not be resolved (${error instanceof Error ? error.message : String(error)}). Reinstall the ${packageName} plugin so the package manager installs it.`,
    }
  }
}

/** PATH as this process has it. Windows names it `Path`. */
function processPath(): string {
  const name = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH")
  return (name && process.env[name]) || ""
}

/** Whether a directory of `searchPath` holds the program `name` (`name.exe` on Windows). */
function onPath(name: string, searchPath: string): boolean {
  return searchPath.split(path.delimiter).some((dir) => dir !== "" && (existsSync(path.join(dir, name)) || existsSync(path.join(dir, `${name}.exe`))))
}

export type ExecResolvedAkmOptions = Omit<NonNullable<Parameters<typeof execFileSync>[2]>, "encoding"> & {
  encoding: "utf8"
}

// Every akm these plugins start runs for OpenCode. The plugin lives in the
// OpenCode server process, which carries no OPENCODE_SESSION_ID of its own, so
// without this akm records the call as coming from an unknown source.
function akmEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { AKM_AGENT_HARNESS: "opencode", ...process.env, ...extra }
}

export function execResolvedAkm(command: ResolvedAkmCommand, args: string[], options: ExecResolvedAkmOptions): string {
  return execFileSync(command.command, [...command.argsPrefix, ...args], { ...options, env: akmEnv(options.env) }) as string
}

export type AkmRunResult =
  | { ok: true; stdout: string }
  | { ok: false; error: string; exitCode: number | null; stdout: string; stderr: string }

export type AkmRunOptions = {
  timeoutMs?: number
  cwd?: string
  env?: Record<string, string | undefined>
  signal?: AbortSignal
  packageName?: string
}

/** `runAkm` as exit code, stdout and stderr; exit code null when akm is unavailable or could not run. */
export async function akmResult(command: ResolvedAkmCommand | CliError, args: string[], options: AkmRunOptions = {}): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  if (isCliError(command)) return { exitCode: null, stdout: "", stderr: "" }
  const result = await runAkm(command, args, options)
  return result.ok ? { exitCode: 0, stdout: result.stdout, stderr: "" } : { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }
}

/** Asynchronous akm invocation. Never rejects: failure is a value. */
export function runAkm(command: ResolvedAkmCommand, args: string[], options: AkmRunOptions = {}): Promise<AkmRunResult> {
  return new Promise((resolve) => {
    try {
      const child = execFile(
        command.command,
        [...command.argsPrefix, ...args],
        {
          encoding: "utf8",
          timeout: options.timeoutMs,
          cwd: options.cwd,
          env: akmEnv(options.env),
          signal: options.signal,
          maxBuffer: 64 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ ok: true, stdout: String(stdout ?? "") })
            return
          }
          const status = (error as { code?: unknown }).code
          resolve({
            ok: false,
            error: stderrMessage(String(stderr ?? "")) ?? formatCliError(error, options.packageName),
            exitCode: typeof status === "number" ? status : null,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          })
        },
      )
      // No verb here reads stdin; close it so one that tries cannot hang on an open pipe.
      child?.stdin?.end()
    } catch (error) {
      resolve({ ok: false, error: formatCliError(error, options.packageName), exitCode: null, stdout: "", stderr: "" })
    }
  })
}

// akm prints failures as `{ok:false, error, code}` on stderr; surface the
// `error` text instead of the whole envelope when it parses.
function stderrMessage(stderr: string): string | undefined {
  const trimmed = stderr.trim()
  if (!trimmed) return undefined
  // A deprecation notice is a plain line before the (multi-line) error JSON, so parsing starts at the first line opening with `{`.
  const start = trimmed.search(/^\{/m)
  try {
    const parsed = JSON.parse(start < 0 ? trimmed : trimmed.slice(start)) as { error?: unknown }
    if (typeof parsed.error === "string" && parsed.error) return parsed.error
  } catch {
    // not JSON: fall through to the raw text
  }
  return trimmed.slice(0, 2_000)
}

// --- the read verbs: search / show / curate ---------------------------------

export type ReadOperation = "search" | "show" | "curate"

/**
 * Build the argv for the three read verbs from the plugin tool arguments.
 * Every verb is asked for `--format json`. `search` asks for `--detail full`
 * so a hit carries `description`/`tags` exactly as the in-process library
 * return did; `show` asks for `--outline` when its `detail` is `brief` or `summary`, and
 * passes no detail otherwise (akm 0.11 removes `--detail` on `show`). The query
 * or ref goes last, after `--`: akm reads an argument that starts with `-` as a
 * flag unless it follows a `--`.
 */
export function buildReadArgs(operation: ReadOperation, input: Record<string, unknown>): string[] {
  const str = (key: string): string | undefined => {
    const value = input[key]
    return typeof value === "string" && value.length > 0 ? value : undefined
  }
  const num = (key: string): number | undefined => {
    const value = input[key]
    return typeof value === "number" && Number.isFinite(value) ? value : undefined
  }
  const args: string[] = []
  let positional: string
  if (operation === "search") {
    args.push("search")
    positional = str("query") ?? ""
    const type = str("type")
    if (type) args.push("--type", type)
    const limit = num("limit")
    if (limit !== undefined) args.push("--limit", String(limit))
    const source = str("source")
    if (source) args.push("--from", source)
    const project = str("project")
    if (project) args.push("--project", project)
    if (input.includeProposed === true) args.push("--include", "quality=proposed")
    args.push("--detail", "full")
  } else if (operation === "show") {
    const ref = str("ref")
    if (!ref) throw new Error("ref is required")
    args.push("show")
    positional = ref
    const detail = str("detail")
    if (detail === "summary" || detail === "brief") args.push("--outline")
  } else {
    const query = str("query")
    if (!query) throw new Error("query is required")
    const pack = input.pack
    if (pack !== undefined && (typeof pack !== "number" || !Number.isInteger(pack) || pack <= 0)) {
      throw new Error("pack must be a positive integer token budget")
    }
    args.push("curate")
    positional = query
    const type = str("type")
    if (type) args.push("--type", type)
    const limit = num("limit")
    if (limit !== undefined) args.push("--limit", String(limit))
    const source = str("source")
    if (source) args.push("--from", source)
    const project = str("project")
    if (project) args.push("--project", project)
    if (typeof pack === "number") args.push("--max-tokens", String(pack))
  }
  if (operation !== "show" && input.include !== undefined) {
    if (!Array.isArray(input.include) || !input.include.every((value) => typeof value === "string" && /^(quality=proposed|type=\S+)$/.test(value))) {
      throw new Error("include must be an array of quality=proposed or type=<asset-type> selectors")
    }
    for (const selector of input.include) args.push("--include", selector)
  }
  args.push("--format", "json", "--", positional)
  return args
}

export type ReadResult = { ok: true; output: string; value: unknown } | { ok: false; error: string; exitCode: number | null }

/**
 * Run search|show|curate through the public CLI and return the JSON text the
 * tool hands to the model. A missing CLI, a non-zero exit, or output that is
 * not JSON all come back as `{ok:false}`, never as a throw.
 */
export async function runReadVerb(
  command: ResolvedAkmCommand,
  operation: ReadOperation,
  input: Record<string, unknown>,
  options: AkmRunOptions = {},
): Promise<ReadResult> {
  let args: string[]
  try {
    args = buildReadArgs(operation, input)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), exitCode: null }
  }
  const result = await runAkm(command, args, options)
  if (!result.ok) return { ok: false, error: result.error, exitCode: result.exitCode }
  try {
    const value = JSON.parse(result.stdout)
    return { ok: true, output: JSON.stringify(value), value }
  } catch {
    return { ok: false, error: "akm returned output that is not JSON", exitCode: 0 }
  }
}

/** Tool-facing form of {@link runReadVerb}: always a JSON string. */
export async function readVerbToolOutput(
  command: ResolvedAkmCommand | CliError,
  operation: ReadOperation,
  input: Record<string, unknown>,
  options: AkmRunOptions = {},
): Promise<{ output: string; ok: boolean; error?: string }> {
  if (isCliError(command)) return { output: JSON.stringify(command), ok: false, error: command.error }
  const result = await runReadVerb(command, operation, input, options)
  if (result.ok) return { output: result.output, ok: true }
  return { output: JSON.stringify({ ok: false, error: result.error }), ok: false, error: result.error }
}
