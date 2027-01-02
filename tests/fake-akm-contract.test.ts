import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import path from "node:path"
import { installFakeAkm, type FakeAkmAsset } from "../evals/lib/fake-akm"
import { validateRefCandidates } from "../claude/shared/ref-extraction"
import { akmResultList } from "../claude/shared/result-list"
import { akmConfigPath } from "../claude/shared/settings"

// Pins evals/lib/fake-akm.ts's envelopes for the verbs the plugin hooks
// actually invoke (search, curate, info, proposal
// list, proposal extract) against a REAL akm binary, so a real 0.9 envelope shape change
// would fail this test instead of passing every eval/unit test silently
// (the failure mode called out in docs/reviews/release-0.9.0-plugin-review.md
// §7 "Three independent fake-akm implementations, none contract-tested").
//
// Uses Bun.spawnSync rather than node:child_process's execFileSync
// deliberately: tests/opencode-plugin.test.ts calls `mock.module("node:
// child_process", ...)` at module scope, and bun:test module mocks are
// process-global for the whole `bun test tests/` run (not scoped to the
// file that registered them) — importing the real execFileSync here would
// silently bind to that mock when this file runs alongside it. Bun.spawnSync
// is a separate, unmocked code path.
//
// PATH `akm` is not assumed to exist in every environment this test runs in.
// Prefer the normal package-manager shim, but also support the linked
// akm-cli package used by release validation before npm has published the new
// floor. The CLI is launched through the current Bun runtime so this contract
// test needs no globally installed Node executable.
const repoRoot = path.resolve(import.meta.dir, "..")
const REAL_AKM = [
  path.join(repoRoot, "opencode/node_modules/.bin/akm"),
  path.join(repoRoot, "opencode/node_modules/akm-cli/dist/akm"),
].find(existsSync) ?? path.join(repoRoot, "opencode/node_modules/.bin/akm")
const akmAvailable = existsSync(REAL_AKM)

if (!akmAvailable) {
  console.warn(
    `[fake-akm-contract] skipping: no real akm binary at ${path.relative(repoRoot, REAL_AKM)}. ` +
      `Run \`bun install\` in opencode/ to pull in the bundled akm-cli and re-run.`,
  )
}

// A test that runs the real akm spawns it several times (a bundle, an index, the
// verbs under test): about 0.2 s a spawn here, about 0.5 s on a loaded CI runner.
// bun's 5 s default per-test limit leaves no headroom for that, and one of them
// timed out at 5.06 s there, so each says how long it may take. The ones that
// probe many refs also overlap their spawns, up to this many at a time.
const REAL_AKM_TIMEOUT_MS = 30_000
const REAL_AKM_CONCURRENCY = Math.max(2, Math.min(6, availableParallelism()))

/** Is the installed akm-cli at or past 0.10.<patch>? */
function akmAtLeast(minPatch: number): boolean {
  try {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "opencode/node_modules/akm-cli/package.json"), "utf8")) as { version: string }
    const [major, minor, patch] = pkg.version.split(/[.-]/).map(Number)
    return major > 0 || minor > 10 || (minor === 10 && patch >= minPatch)
  } catch {
    return false
  }
}

/**
 * Shape fingerprint used for comparison: sorted top-level keys for a JSON
 * object, or a type sentinel for scalars/arrays/null (real akm returns a
 * bare JSON scalar for leaf `config get` calls — there are no keys to
 * compare, so the fingerprint falls back to the JS type).
 */
// The keys of the response envelope, without its result list: akm older than the `results` key
// names the list `hits` (search) or `items` (curate), and 0.10.261111 emits both beside
// `results`; the fake emits `results` only. The plugins read the list through akmResultList.
function envelopeShape(value: unknown): string[] {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return Object.keys(value as Record<string, unknown>).filter((key) => !["results", "hits", "items"].includes(key)).sort()
  }
  return [`<${value === null ? "null" : typeof value}>`]
}

type SpawnResult = { exitCode: number; stdout: string; stderr: string }

function spawnSync(cmd: string, args: string[], env?: Record<string, string | undefined>): SpawnResult {
  const result = Bun.spawnSync([cmd, ...args], {
    env: env ?? process.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr.toString("utf8"),
  }
}

function realAkmEnv(cwd: RealEnv): Record<string, string | undefined> {
  // tests/preload.ts points AKM_CONFIG_DIR at an empty directory for the plugins; the real akm must keep to its own sandbox.
  const { AKM_CONFIG_DIR: _config, ...inherited } = process.env
  return {
    ...inherited,
    HOME: cwd.HOME,
    XDG_CONFIG_HOME: cwd.XDG_CONFIG_HOME,
    AKM_BUNDLE_DIR: cwd.AKM_BUNDLE_DIR,
    // akm-cli refuses to resolve a data/state directory under `bun test`
    // unless these are explicitly pointed at a temp dir (guards against
    // tests touching the developer's real ~/.local/share|state/akm).
    XDG_DATA_HOME: cwd.XDG_DATA_HOME,
    XDG_STATE_HOME: cwd.XDG_STATE_HOME,
  }
}

function runReal(cwd: RealEnv, args: string[]): unknown {
  const result = spawnSync(process.execPath, [REAL_AKM, ...args], realAkmEnv(cwd))
  if (result.exitCode !== 0) {
    throw new Error(`akm ${args.join(" ")} exited ${result.exitCode}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
  }
  return JSON.parse(result.stdout)
}

function runFake(akmPath: string, args: string[]): unknown {
  const result = spawnSync(akmPath, args)
  if (result.exitCode !== 0) {
    throw new Error(`fake akm ${args.join(" ")} exited ${result.exitCode}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
  }
  return JSON.parse(result.stdout)
}

/** The same as spawnSync(), for a test that probes many refs and runs them side by side. */
async function runAsync(cmd: string, args: string[], env?: Record<string, string | undefined>): Promise<SpawnResult> {
  const proc = Bun.spawn([cmd, ...args], { env: env ?? process.env, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { exitCode, stdout, stderr }
}

/** `fn` over `items`, at most `limit` at a time; results in the order of `items`. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (let index = next++; index < items.length; index = next++) results[index] = await fn(items[index] as T)
    }),
  )
  return results
}

/**
 * Raw spawn for verbs whose FAILURE path is the contract. Returns the exit
 * code and both streams unparsed so a test can pin which stream the envelope
 * arrived on — `envelopeShape()` alone cannot catch a fake that writes the
 * right keys to the wrong stream with the wrong exit code.
 */
function runRaw(cmd: string, args: string[], env?: Record<string, string | undefined>): SpawnResult {
  return spawnSync(cmd, args, env)
}

describe("fake-akm envelope contract", () => {
  test.skipIf(!akmAvailable)("search envelope matches real akm", () => {
    const real = makeRealEnv()
    const fake = makeFakeEnv()
    try {
      const args = ["--format", "json", "--detail", "normal", "-q", "search", "contract-no-match", "--from", "local"]
      const realEnvelope = runReal(real, args) as Record<string, unknown>
      const fakeEnvelope = runFake(fake.akmPath, args) as Record<string, unknown>
      expect(envelopeShape(fakeEnvelope)).toEqual(envelopeShape(realEnvelope))
    } finally {
      cleanup(real)
      cleanup(fake)
    }
  }, REAL_AKM_TIMEOUT_MS)

  // The plugins read their settings from akm's config.json and find it by a copy of akm's path rule
  // (claude/shared/settings.ts). This pins the copy to what the real akm reports as its config
  // directory, for each way a host points akm at one.
  test.skipIf(!akmAvailable)("the plugins find config.json where the real akm keeps it", () => {
    const root = mkdtempSync(path.join(tmpdir(), "akm-contract-config-"))
    try {
      const base = { PATH: process.env.PATH ?? "", XDG_DATA_HOME: path.join(root, "data"), XDG_STATE_HOME: path.join(root, "state"), XDG_CACHE_HOME: path.join(root, "cache") }
      const shapes: Array<[string, Record<string, string>]> = [
        ["AKM_CONFIG_DIR", { HOME: root, AKM_CONFIG_DIR: path.join(root, "explicit") }],
        ["XDG_CONFIG_HOME", { HOME: root, XDG_CONFIG_HOME: path.join(root, "xdg") }],
        ["HOME only", { HOME: root }],
        ["AKM_CONFIG_DIR beats XDG_CONFIG_HOME", { HOME: root, AKM_CONFIG_DIR: path.join(root, "explicit"), XDG_CONFIG_HOME: path.join(root, "xdg") }],
      ]
      for (const [label, env] of shapes) {
        const full = { ...base, ...env }
        const result = spawnSync(process.execPath, [REAL_AKM, "--format", "json", "-q", "doctor", "info"], full)
        expect({ label, exit: result.exitCode, stderr: result.exitCode === 0 ? "" : result.stderr }).toEqual({ label, exit: 0, stderr: "" })
        const configDir = (JSON.parse(result.stdout) as { configDir: string }).configDir
        expect({ label, path: akmConfigPath(full, "linux") }).toEqual({ label, path: path.join(configDir, "config.json") })
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, REAL_AKM_TIMEOUT_MS)

  test.skipIf(!akmAvailable)("curate envelope matches real akm", () => {
    const real = makeRealEnv()
    const fake = makeFakeEnv()
    try {
      const args = ["--format", "json", "--detail", "normal", "-q", "curate", "contract-no-match", "--from", "local", "--limit", "5"]
      const realEnvelope = runReal(real, args) as Record<string, unknown>
      const fakeEnvelope = runFake(fake.akmPath, args) as Record<string, unknown>
      expect(envelopeShape(fakeEnvelope)).toEqual(envelopeShape(realEnvelope))
    } finally {
      cleanup(real)
      cleanup(fake)
    }
  }, REAL_AKM_TIMEOUT_MS)

  // `info` gates ALL ref validation on both plugins: they resolve their
  // bundle root from $AKM_BUNDLE_DIR, else `akm doctor info --format json` →
  // .bundleDir (claude/hooks/akm-hook.ts resolveStashRoots(),
  // opencode/index.ts getAkmBundleDir()). With no bundle root,
  // validateRefCandidates() early-returns [] and auto-feedback silently
  // never fires — which is exactly how tier-2's feedback recall went 1 → 0
  // when the fake shim didn't model this verb at all.
  test.skipIf(!akmAvailable)("info envelope matches real akm", () => {
    const real = makeRealEnv()
    const fake = makeFakeEnv()
    try {
      const realEnvelope = runReal(real, ["--format", "json", "-q", "doctor", "info"]) as Record<string, unknown>
      const fakeEnvelope = runFake(fake.akmPath, ["--format", "json", "-q", "doctor", "info"]) as Record<string, unknown>
      expect(envelopeShape(fakeEnvelope)).toEqual(envelopeShape(realEnvelope))
      // The two fields the plugins actually consume: .bundleDir (the bundle
      // root every ref resolves against) and .assetTypes (the 0.9 asset-type
      // vocabulary the concept-root lists in ref-extraction derive from).
      expect(typeof fakeEnvelope.bundleDir).toBe("string")
      expect(realEnvelope.bundleDir).toBe(real.AKM_BUNDLE_DIR)
      expect(fakeEnvelope.assetTypes).toEqual(realEnvelope.assetTypes)
    } finally {
      cleanup(real)
      cleanup(fake)
    }
  }, REAL_AKM_TIMEOUT_MS)

  // The hook's quality probe (`akm show <ref>`) and the validator in front of it
  // (claude/shared/ref-extraction.ts) both assume real akm's ref grammar, so it
  // is pinned here instead of inferred from logs: a concept ID resolves, a ref
  // that names nothing does not, and a refusal leaves stdout empty, which is how
  // autoFeedback() reads "akm cannot resolve this ref". The path of a file that
  // holds a concept is refused before 0.10.261131 and reads that concept from it
  // on; the validator keeps such paths away from akm either way.
  test.skipIf(!akmAvailable)("show and feedback resolve concept IDs, and refuse what names nothing with an empty stdout", async () => {
    const real = makeRealEnv()
    try {
      const write = (file: string, body: string) => {
        mkdirSync(path.dirname(path.join(real.AKM_BUNDLE_DIR, file)), { recursive: true })
        writeFileSync(path.join(real.AKM_BUNDLE_DIR, file), body)
      }
      write("knowledge/guide.md", "# Guide\n")
      write("tasks/nightly.yml", "version: 4\nname: nightly\nrun: echo hi\n")
      write("skills/rollout/SKILL.md", "---\nname: rollout\ndescription: Roll out\nwhen_to_use: Rolling out\n---\n# Rollout\n")
      write("skills/rollout/scripts/run.py", "print('hi')\n")
      runReal(real, ["--format", "json", "-q", "index"])

      // Every call is independent of the others, so they overlap.
      const concepts = ["knowledge/guide", "knowledge/guide.md", "tasks/nightly", "skills/rollout"]
      // Each file's path, the concept it holds, and the missing ref last.
      const files = [
        ["tasks/nightly.yml", "tasks/nightly"],
        ["skills/rollout/SKILL.md", "skills/rollout"],
        ["knowledge/missing", undefined],
      ] as const
      const filesReadTheirConcept = akmAtLeast(261131)
      const calls = [
        ...concepts.map((ref) => ["--format", "json", "-q", "show", ref]),
        ...files.flatMap(([ref]) => [["--format", "json", "-q", "show", ref], ["feedback", ref, "--positive", "--format", "json", "-q"]]),
      ]
      const results = await mapLimit(calls, REAL_AKM_CONCURRENCY, (args) => runAsync(process.execPath, [REAL_AKM, ...args], realAkmEnv(real)))

      concepts.forEach((_ref, index) => {
        expect(results[index]?.exitCode).toBe(0)
        expect(typeof (JSON.parse(results[index]?.stdout ?? "") as { ref?: unknown }).ref).toBe("string")
      })
      files.forEach(([_ref, concept], index) => {
        const shown = results[concepts.length + 2 * index]
        const feedback = results[concepts.length + 2 * index + 1]
        if (concept !== undefined && filesReadTheirConcept) {
          expect(shown?.exitCode).toBe(0)
          expect((JSON.parse(shown?.stdout ?? "") as { ref?: unknown }).ref).toBe(concept)
          expect(feedback?.exitCode).toBe(0)
        } else {
          expect(shown?.exitCode).not.toBe(0)
          expect(shown?.stdout.trim()).toBe("")
          expect(feedback?.exitCode).not.toBe(0)
        }
      })
    } finally {
      cleanup(real)
    }
  }, REAL_AKM_TIMEOUT_MS)

  // The ref validator (claude/shared/ref-extraction.ts) is a path rule: a concept
  // ID is the file's path with the extension its type owns dropped. Its source
  // of truth is akm, so it is pinned here type by type against the real binary:
  // `show` and `feedback` accept the canonical ref of every asset type, both
  // refuse the spellings that merely name a file, and the validator says the same
  // about every one of them (checked against the pinned akm-cli). From 0.10.261131
  // akm also accepts the path of a file that holds a concept, and reads that
  // concept; the validator still keeps only the canonical ref.
  // It probes 38 refs: 9.7 s on GitHub's Linux runner, so a run 2.8x slower would reach 27 s of the 30 s default; it gets 60 s.
  test.skipIf(!akmAvailable)("show and feedback accept the canonical ref of every asset type, and the validator agrees", async () => {
    const real = makeRealEnv()
    try {
      const bundle = real.AKM_BUNDLE_DIR
      const write = (file: string, body: string) => {
        mkdirSync(path.dirname(path.join(bundle, file)), { recursive: true })
        writeFileSync(path.join(bundle, file), body)
      }
      // A new bundle git-ignores env/ and secrets/, and akm indexes what git
      // lists, so a stash that keeps them (the documented opt-in) un-ignores them.
      writeFileSync(path.join(bundle, ".gitignore"), "")
      write("agents/reviewer.md", "---\ndescription: Reviewer\n---\nReview.\n")
      write("commands/ship.md", "---\ndescription: Ship\n---\nShip it.\n")
      write("env/staging.env", "STAGING_KEY=1\n")
      write("env/.env", "DEFAULT_KEY=1\n")
      write("env/team/.env", "TEAM_KEY=1\n")
      write("facts/pricing.md", "---\ndescription: Pricing\n---\nTiers.\n")
      write("instructions/review.md", "---\ndescription: Review\n---\nReview PRs.\n")
      write("knowledge/guide.md", "# Guide\n")
      write("knowledge/guide.md.bak", "# Guide\n")
      write("lessons/rollback.md", "---\ndescription: Rollback\nwhen_to_use: Rolling back\n---\nRoll back.\n")
      write("memories/notes.md", "---\ndescription: Notes\n---\nNotes.\n")
      write("memories/solo.derived.md", "---\ndescription: Derived\n---\nDerived.\n")
      write("scripts/deploy.sh", "echo deploy\n")
      write("scripts/team/tool.py", "print('tool')\n")
      write("scripts/page.html", "<html></html>\n")
      write("scripts/data.json", "{}\n")
      write("secrets/api-token", "token\n")
      write("secrets/tls.pem", "pem\n")
      write("secrets/old.lock", "lock\n")
      write("sessions/retro.md", "---\ndescription: Retro\n---\nRetro.\n")
      write("skills/rollout/SKILL.md", "---\nname: rollout\ndescription: Roll out\nwhen_to_use: Rolling out\n---\n# Rollout\n")
      write("skills/rollout/scripts/run.py", "print('hi')\n")
      write("skills/rollout/references/notes.md", "# Notes\n")
      write("wikis/page.md", "# Page\n")
      write("top.md", "# Top\n")
      write("topscript.sh", "echo top\n")
      write("tasks/nightly.yml", "version: 4\nname: nightly\nrun: echo hi\n")
      write("tasks/legacy.yaml", "version: 4\nname: legacy\nrun: echo hi\n")
      write("workflows/release.md", "---\ntype: workflow\ndescription: Release\nsteps:\n  - id: one\n---\n\n# Release\n\n## one\n\nDo one thing.\n")
      write("workflows/ship.yml", "name: Ship\non:\n  workflow_dispatch: {}\njobs:\n  main:\n    runs-on: [self-hosted]\n    steps:\n      - id: one\n        run: echo hi\n")
      runReal(real, ["--format", "json", "-q", "index"])

      // One ref per type, in the spelling akm itself prints (plus `.md` where akm
      // tolerates it), a derived memory by its own ID, and the refs of files kept
      // outside their type's directory (a skill's script and reference page, a
      // page under wikis/, a file at the bundle root), which akm names by their path from the bundle root
      // (a bundle-root file also with the type folder akm once put in front, akm#1440).
      const canonical = [
        "agents/reviewer",
        "commands/ship",
        "env/default",
        "env/staging",
        "env/team/default",
        "facts/pricing",
        "instructions/review",
        "knowledge/guide",
        "knowledge/guide.md",
        "lessons/rollback",
        "memories/notes",
        "memories/solo.derived",
        "scripts/deploy.sh",
        "scripts/team/tool.py",
        "secrets/api-token",
        "secrets/tls.pem",
        "sessions/retro",
        "skills/rollout",
        "tasks/nightly",
        "top",
        "topscript.sh",
        "knowledge/top",
        "scripts/topscript.sh",
        "workflows/release",
        "workflows/release.md",
      ]
      // Each of these names a file akm has, and akm refuses it: `show` fails, or
      // answers without a ref, or `feedback` fails. A .yml workflow is not indexed at all since 0.10.
      const refused = [
        "env/.env",
        "env/staging.env",
        "env/team/.env",
        "knowledge/guide.md.bak",
        "knowledge/missing",
        "memories/solo",
        "scripts/data.json",
        "scripts/deploy",
        "scripts/page.html",
        "secrets/old.lock",
        "skills/rollout/SKILL.md",
        "tasks/legacy",
        "tasks/legacy.yaml",
        "tasks/nightly.yml",
        "workflows/ship",
        "workflows/ship.yml",
      ]

      // akm#1434 (0.10.261107) names a file outside its type folder by its bundle path; akm#1440
      // (0.10.261108) makes every command accept the older spelling again (one warning), as it
      // accepts a type folder repeated in front of an ID. The pin on main may predate either, so
      // each is probed only against an akm that has it.
      const pathRefs = ["skills/rollout/references/notes", "skills/rollout/scripts/run.py", "wikis/page"]
      const oldSpellings = [
        "knowledge/skills/rollout/references/notes",
        "knowledge/wikis/page",
        "scripts/skills/rollout/scripts/run.py",
        "knowledge/knowledge/guide",
        "scripts/scripts/deploy.sh",
      ]
      if (akmAtLeast(261107)) canonical.push(...pathRefs)
      if (akmAtLeast(261108)) canonical.push(...oldSpellings)
      // The paths of files that hold a concept, which akm reads as that concept from 0.10.261131.
      const filePaths = ["env/.env", "env/staging.env", "env/team/.env", "skills/rollout/SKILL.md", "tasks/nightly.yml"]
      const acceptedPaths = akmAtLeast(261131) ? filePaths : []
      const stillRefused = refused.filter((ref) => !acceptedPaths.includes(ref))

      const accepts = async (ref: string) => {
        const show = await runAsync(process.execPath, [REAL_AKM, "--format", "json", "-q", "show", ref], realAkmEnv(real))
        const named = show.exitCode === 0 && typeof (JSON.parse(show.stdout) as { ref?: unknown }).ref === "string"
        if (!named) return false
        return (await runAsync(process.execPath, [REAL_AKM, "feedback", ref, "--positive", "--format", "json", "-q"], realAkmEnv(real))).exitCode === 0
      }
      const refs = [...canonical, ...refused]
      const answers = await mapLimit(refs, REAL_AKM_CONCURRENCY, accepts)
      const accepted = new Map(refs.map((ref, index) => [ref, answers[index]] as const))

      expect(canonical.filter((ref) => !accepted.get(ref))).toEqual([])
      expect(acceptedPaths.filter((ref) => !accepted.get(ref))).toEqual([])
      expect(stillRefused.filter((ref) => accepted.get(ref))).toEqual([])
      expect(validateRefCandidates([...canonical, ...refused], [bundle])).toEqual([...canonical].sort())
    } finally {
      cleanup(real)
    }
  }, 60_000)

  // The hook's quality probe (refQuality in claude/hooks/akm-hook.ts) treats a
  // show response without `ref` as "not an asset". That rests on this: a file
  // under scripts/ whose extension is not a script extension is never indexed, so
  // `show` reads it off disk and exits 0 with an envelope that names no `ref`,
  // while `feedback` refuses it (checked against 0.9.20).
  test.skipIf(!akmAvailable)("show answers a file that is no asset without a ref, and feedback refuses it", () => {
    const real = makeRealEnv()
    try {
      mkdirSync(path.join(real.AKM_BUNDLE_DIR, "scripts"), { recursive: true })
      writeFileSync(path.join(real.AKM_BUNDLE_DIR, "scripts/health-report-template.html"), "<html></html>\n")
      writeFileSync(path.join(real.AKM_BUNDLE_DIR, "scripts/real.sh"), "echo hi\n")
      runReal(real, ["--format", "json", "-q", "index"])

      const run = (...args: string[]) => runRaw(process.execPath, [REAL_AKM, ...args], realAkmEnv(real))
      const asset = run("--format", "json", "-q", "show", "scripts/real.sh")
      expect(asset.exitCode).toBe(0)
      expect((JSON.parse(asset.stdout) as { ref?: unknown }).ref).toBe("scripts/real.sh")

      const file = run("--format", "json", "-q", "show", "scripts/health-report-template.html")
      expect(file.exitCode).toBe(0)
      const shown = JSON.parse(file.stdout) as Record<string, unknown>
      expect(shown.type).toBe("script")
      expect(shown.ref).toBeUndefined()
      expect(run("feedback", "scripts/health-report-template.html", "--positive", "--format", "json", "-q").exitCode).not.toBe(0)
    } finally {
      cleanup(real)
    }
  }, REAL_AKM_TIMEOUT_MS)

  // The same probe against the fake the tier-2 evals run the hook with: a ref it
  // resolves comes back as an envelope that names it, and one it cannot resolve
  // exits non-zero with nothing on stdout, exactly as real akm answers. A fake
  // that acked every show with no `ref` read as "not an asset" and silently
  // switched the hook's auto-feedback off (tier-2 claude_recall 1 -> 0).
  test.skipIf(!akmAvailable)("show envelope names the asset like real akm, and refuses an unknown ref with an empty stdout", () => {
    const real = makeRealEnv()
    const fake = makeFakeEnv([
      { ref: "knowledge/guide", type: "knowledge", name: "guide", description: "A guide", keywords: [] },
    ])
    try {
      mkdirSync(path.join(real.AKM_BUNDLE_DIR, "knowledge"), { recursive: true })
      writeFileSync(path.join(real.AKM_BUNDLE_DIR, "knowledge/guide.md"), "# Guide\n")
      runReal(real, ["--format", "json", "-q", "index"])

      const showArgs = (ref: string) => ["--format", "json", "-q", "show", ref]
      const resolves = (ref: string) => ({
        real: runRaw(process.execPath, [REAL_AKM, ...showArgs(ref)], realAkmEnv(real)),
        fake: runRaw(fake.akmPath, showArgs(ref)),
      })

      const known = resolves("knowledge/guide")
      for (const run of [known.real, known.fake]) {
        expect(run.exitCode).toBe(0)
        const shown = JSON.parse(run.stdout) as { type?: unknown; name?: unknown; ref?: unknown }
        expect([shown.type, shown.name, shown.ref]).toEqual(["knowledge", "guide", "knowledge/guide"])
      }

      const unknown = resolves("knowledge/missing")
      expect(unknown.real.exitCode).not.toBe(0)
      expect(unknown.fake.exitCode).toBe(unknown.real.exitCode)
      expect(unknown.real.stdout.trim()).toBe("")
      expect(unknown.fake.stdout.trim()).toBe("")
    } finally {
      cleanup(real)
      cleanup(fake)
    }
  }, REAL_AKM_TIMEOUT_MS)

  // What the subagent-start hook reads (claude/shared/subagent-start.ts): `search --type agent` answers agents
  // only, and `show` answers an agent as its text without the frontmatter (`prompt`) and its `model` (`modelHint`),
  // where every other asset has `content`.
  test.skipIf(!akmAvailable)("an agent is found by type and shown as a prompt with its model, like real akm", () => {
    const AGENT = "---\ndescription: Reviews a diff and reports findings\nmodel: balanced\n---\nYou are a senior reviewer.\n"
    const real = makeRealEnv()
    const fake = makeFakeEnv([
      { ref: "agents/reviewer", type: "agent", name: "reviewer", description: "Reviews a diff and reports findings", keywords: ["review", "diff"], body: AGENT },
      { ref: "knowledge/review-guide", type: "knowledge", name: "review-guide", description: "How to review a diff", keywords: ["review", "diff"], body: "# Review a diff\n" },
    ])
    try {
      for (const [file, body] of [["agents/reviewer.md", AGENT], ["knowledge/review-guide.md", "---\ndescription: How to review a diff\n---\n# Review a diff\n"]] as const) {
        mkdirSync(path.dirname(path.join(real.AKM_BUNDLE_DIR, file)), { recursive: true })
        writeFileSync(path.join(real.AKM_BUNDLE_DIR, file), body)
      }
      runReal(real, ["--format", "json", "-q", "index"])

      const searchArgs = ["search", "--type", "agent", "--limit", "3", "--detail", "agent", "--format", "json", "-q", "--", "review a diff"]
      const showArgs = ["show", "--format", "json", "-q", "--", "agents/reviewer"]
      for (const run of [(args: string[]) => runReal(real, args), (args: string[]) => runFake(fake.akmPath, args)]) {
        const found = akmResultList(run(searchArgs)) as Array<{ ref?: unknown; type?: unknown; description?: unknown }>
        expect(found.map((hit) => [hit.ref, hit.type, hit.description])).toEqual([["agents/reviewer", "agent", "Reviews a diff and reports findings"]])
        const shown = run(showArgs) as { type?: unknown; prompt?: string; modelHint?: unknown; content?: unknown }
        expect([shown.type, shown.prompt?.trim(), shown.modelHint, shown.content]).toEqual(["agent", "You are a senior reviewer.", "balanced", undefined])
      }
    } finally {
      cleanup(real)
      cleanup(fake)
    }
  }, REAL_AKM_TIMEOUT_MS)

  test.skipIf(!akmAvailable)("proposal list envelope matches real akm", () => {
    const real = makeRealEnv()
    const fake = makeFakeEnv()
    try {
      const realEnvelope = runReal(real, ["proposal", "list", "--status", "pending", "--format", "json"])
      const fakeEnvelope = runFake(fake.akmPath, ["proposal", "list", "--status", "pending", "--format", "json"])
      expect(envelopeShape(fakeEnvelope)).toEqual(envelopeShape(realEnvelope))
    } finally {
      cleanup(real)
      cleanup(fake)
    }
  }, REAL_AKM_TIMEOUT_MS)

  test.skipIf(!akmAvailable)("extract envelope matches real akm with no LLM configured", () => {
    const real = makeRealEnv()
    const fake = makeFakeEnv()
    try {
      // A freshly-created bundle (like these temp fixtures, and like tier-2's
      // fixtures) has no LLM engine configured, so a direct `akm proposal
      // extract` deterministically fails — that failure IS the contract.
      //
      // Both plugins now capture and report this envelope rather than
      // discarding it (SessionEnd harvest was a silent no-op on every
      // un-configured install). Three properties are load-bearing for that
      // reporting path, so all three are pinned on BOTH sides rather than
      // just the key set: the stream the envelope arrives on, the exit code,
      // and the machine-readable `code`. A fake that emitted these keys on
      // stdout with exit 0 — which is what it did before — would let a
      // regression in the reporting path pass this test silently.
      const args = [
        "--format",
        "json",
        "-q",
        "proposal",
        "extract",
        extractSelector,
        "opencode",
        "--session-id",
        "contract-test",
        "--dry-run",
      ]
      const realRun = runRaw(process.execPath, [REAL_AKM, ...args], realAkmEnv(real))
      const fakeRun = runRaw(fake.akmPath, args)

      // 1. Envelope goes to stderr; stdout stays empty.
      expect(realRun.stdout.trim()).toBe("")
      expect(fakeRun.stdout.trim()).toBe("")

      // 2. Non-zero exit, and the fake matches it exactly (78 = akm's
      //    documented "config error" code).
      expect(realRun.exitCode).not.toBe(0)
      expect(fakeRun.exitCode).toBe(realRun.exitCode)

      // 3. Same envelope shape and same machine-readable failure code.
      const realEnvelope = JSON.parse(realRun.stderr) as Record<string, unknown>
      const fakeEnvelope = JSON.parse(fakeRun.stderr) as Record<string, unknown>
      expect(envelopeShape(fakeEnvelope)).toEqual(envelopeShape(realEnvelope))
      expect(realEnvelope.ok).toBe(false)
      expect(fakeEnvelope.ok).toBe(false)
      expect(fakeEnvelope.code).toBe(realEnvelope.code)
    } finally {
      cleanup(real)
      cleanup(fake)
    }
  }, REAL_AKM_TIMEOUT_MS)
})

type RealEnv = {
  HOME: string
  XDG_CONFIG_HOME: string
  AKM_BUNDLE_DIR: string
  XDG_DATA_HOME: string
  XDG_STATE_HOME: string
  root: string
}

function makeRealEnv(): RealEnv {
  const root = mkdtempSync(path.join(tmpdir(), "akm-contract-real-"))
  const env: RealEnv = {
    HOME: root,
    XDG_CONFIG_HOME: path.join(root, "config"),
    AKM_BUNDLE_DIR: path.join(root, "bundle"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "state"),
    root,
  }
  mkdirSync(env.AKM_BUNDLE_DIR, { recursive: true })
  const init = spawnSync(process.execPath, [REAL_AKM, "bundle", "create", "--dir", env.AKM_BUNDLE_DIR, "--set-default"], realAkmEnv(env))
  if (init.exitCode !== 0) {
    throw new Error(`akm bundle create failed: exit ${init.exitCode}\nstdout: ${init.stdout}\nstderr: ${init.stderr}`)
  }
  // The fake models an indexed library; a read on one never indexed adds a `warnings` key (akm 0.10.261122).
  runReal(env, ["--format", "json", "-q", "index"])
  return env
}

function makeFakeEnv(assets: FakeAkmAsset[] = []) {
  const root = mkdtempSync(path.join(tmpdir(), "akm-contract-fake-"))
  const binDir = path.join(root, "bin")
  const callLog = path.join(root, "calls.log")
  const fake = installFakeAkm({ binDir, callLog, assets })
  return { ...fake, root }
}

function cleanup(env: { root: string }) {
  try {
    rmSync(env.root, { recursive: true, force: true })
  } catch {
    // best-effort
  }
}

// #159: the format-guidance gate's search, as the plugins build it (no `--from`), against a real akm.
// Unscoped guidance sits in an excluded bundle, the current space, a global bundle and the default bundle.
describe("format-guidance gate search selects by the project's sources", () => {
  // akm's projects (`--project`, the `projects` config) arrived after 0.10.261022: skipped on a real akm without them.
  const supportsProjects =
    akmAvailable && spawnSync(process.execPath, [REAL_AKM, "search", "--help"]).stdout.includes("--project")
  const gateArgv = (project?: string) => ["search", "formatproof", "--limit", "5", ...(project ? ["--project", project] : []), "--detail", "normal", "--format", "json", "-q"]

  test.skipIf(!supportsProjects)("honours the project's `from` by directory and by name, and falls back to all local without a project", () => {
    const real = makeRealEnv()
    try {
      const env = realAkmEnv(real)
      const run = (cwd: string, args: string[]) => {
        const result = Bun.spawnSync([process.execPath, REAL_AKM, ...args], { env, cwd, stdout: "pipe", stderr: "pipe" })
        if (result.exitCode !== 0) throw new Error(`akm ${args.join(" ")} exited ${result.exitCode}: ${result.stderr.toString()}`)
        return result.stdout.toString()
      }
      const refs = (cwd: string, args: string[]) =>
        (akmResultList(JSON.parse(run(cwd, args))) as Array<{ ref: string }>).map((hit) => hit.ref).sort()

      const defaultName = (JSON.parse(run(real.root, ["bundle", "list", "--format", "json", "-q"])) as { defaultBundle: string }).defaultBundle
      mkdirSync(path.join(real.AKM_BUNDLE_DIR, "knowledge"), { recursive: true })
      writeFileSync(path.join(real.AKM_BUNDLE_DIR, "knowledge", "format-proof-default.md"), "---\ndescription: formatproof guidance from default\n---\nformatproof body for default only\n")
      for (const name of ["global", "space-101", "space-102"]) {
        const dir = path.join(real.root, "bundles", name)
        mkdirSync(path.join(dir, "knowledge"), { recursive: true })
        writeFileSync(path.join(dir, "knowledge", `format-proof-${name}.md`), `---\ndescription: formatproof guidance from ${name}\n---\nformatproof body for ${name} only\n`)
        run(real.root, ["bundle", "add", dir, "--name", name, "-q"])
      }
      const projectDir = path.join(real.root, "work", "one", "101")
      const elsewhere = path.join(real.root, "work", "two")
      mkdirSync(projectDir, { recursive: true })
      mkdirSync(elsewhere, { recursive: true })
      run(real.root, ["config", "set", "projects", JSON.stringify({ "one-101": { paths: [projectDir], from: [defaultName, "global", "space-101"] } }), "-q"])
      run(real.root, ["index", "-q"])

      const expected = [
        "global//knowledge/format-proof-global",
        "space-101//knowledge/format-proof-space-101",
      ]
      const inProject = refs(projectDir, gateArgv())
      expect(inProject).toContain(expected[0])
      expect(inProject).toContain(expected[1])
      expect(inProject.some((ref) => ref.includes("space-102"))).toBe(false)
      expect(refs(real.root, gateArgv("one-101"))).toEqual(inProject)

      // The removed override: `--from local` pulls the excluded space back in.
      expect(refs(projectDir, [...gateArgv(), "--from", "local"]).some((ref) => ref.includes("space-102"))).toBe(true)

      // No project: every local bundle.
      expect(refs(elsewhere, gateArgv()).some((ref) => ref.includes("space-102"))).toBe(true)
    } finally {
      cleanup(real)
    }
  }, REAL_AKM_TIMEOUT_MS)
})

// The `rules` call and the usage list the session bootstrap makes. A real akm without `akm rules` skips this until the pin moves past it.
const realHelp = (...args: string[]) => (akmAvailable ? spawnSync(process.execPath, [REAL_AKM, ...args, "--help"]).stdout.toString() : "")
const supportsRules = akmAvailable && realHelp("rules").includes("The rules that apply here")
// `proposal extract --sessions` is akm 0.10.261120; the pinned build before it only knows `--type`.
const extractSelector = realHelp("proposal", "extract").includes("--sessions") ? "--sessions" : "--type"

describe("session bootstrap calls match the real akm", () => {
  test.skipIf(!supportsRules)("`akm rules` and the usage list have the real envelopes, with and without a project", () => {
    const real = makeRealEnv()
    const projectDir = path.join(real.root, "work", "acme")
    const elsewhere = path.join(real.root, "elsewhere")
    const ruleBody = (extra: string) => `---\ndescription: a rule\n${extra}---\n- keep it small\n`
    const assets: FakeAkmAsset[] = [
      { ref: "rules/shared", type: "rule", name: "shared", description: "a rule", keywords: [], body: ruleBody("") },
      { ref: "rules/acme", type: "rule", name: "acme", description: "a rule", keywords: [], project: "acme", body: ruleBody("project: acme\n") },
      { ref: "skills/deploy", type: "skill", name: "deploy", description: "deploy it", keywords: [] },
    ]
    const fake = installFakeAkm({ binDir: path.join(real.root, "fakebin"), callLog: path.join(real.root, "fake.log"), assets, projects: { acme: { paths: [projectDir] } } })
    try {
      for (const dir of [projectDir, elsewhere]) mkdirSync(dir, { recursive: true })
      mkdirSync(path.join(real.AKM_BUNDLE_DIR, "rules"), { recursive: true })
      mkdirSync(path.join(real.AKM_BUNDLE_DIR, "skills", "deploy"), { recursive: true })
      writeFileSync(path.join(real.AKM_BUNDLE_DIR, "rules", "shared.md"), ruleBody(""))
      writeFileSync(path.join(real.AKM_BUNDLE_DIR, "rules", "acme.md"), ruleBody("project: acme\n"))
      writeFileSync(path.join(real.AKM_BUNDLE_DIR, "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: deploy it\n---\nsteps\n")
      const env = realAkmEnv(real)
      const run = (cwd: string, args: string[]) => {
        const result = Bun.spawnSync([process.execPath, REAL_AKM, ...args], { env, cwd, stdout: "pipe", stderr: "pipe" })
        if (result.exitCode !== 0) throw new Error(`akm ${args.join(" ")} exited ${result.exitCode}: ${result.stderr.toString()}`)
        return result.stdout.toString()
      }
      run(real.root, ["config", "set", "projects", JSON.stringify({ acme: { paths: [projectDir] } }), "-q"])
      run(real.root, ["index", "-q"])
      const fakeRun = (cwd: string, args: string[]) => {
        const result = Bun.spawnSync([fake.akmPath, ...args], { cwd, stdout: "pipe", stderr: "pipe" })
        return result.stdout.toString()
      }
      const rules = ["rules", "--format", "json", "-q"]
      const usage = ["doctor", "metrics", "assets", "--limit", "10", "--detail", "normal", "--format", "json", "-q"]
      // One shown skill in the project, so the usage list has a hit to shape.
      run(projectDir, ["show", "skills/deploy", "--format", "json", "-q"])
      fakeRun(projectDir, ["show", "skills/deploy", "--format", "json", "-q"])

      for (const [cwd, extra] of [[projectDir, []], [elsewhere, ["--project", "none"]]] as Array<[string, string[]]>) {
        const realOut = JSON.parse(run(cwd, [...rules, ...extra])) as { project?: unknown; bundles: string[]; rules: Array<Record<string, unknown>> }
        const fakeOut = JSON.parse(fakeRun(cwd, [...rules, ...extra])) as typeof realOut
        // The fields the bootstrap reads: whether a project applies, the bundles read, and each rule's ref and body.
        expect(Boolean(fakeOut.project)).toBe(Boolean(realOut.project))
        expect(fakeOut.bundles).toEqual(realOut.bundles)
        expect(fakeOut.rules.map((rule) => [rule.ref, rule.content])).toEqual(realOut.rules.map((rule) => [rule.ref, rule.content]))
        expect(realOut.rules.map((rule) => rule.ref)).toEqual(extra.length ? ["rules/shared"] : ["rules/acme", "rules/shared"])

        const realList = JSON.parse(run(cwd, [...usage, ...extra])) as Record<string, unknown>
        const fakeList = JSON.parse(fakeRun(cwd, [...usage, ...extra])) as Record<string, unknown>
        expect(envelopeShape(fakeList)).toEqual(envelopeShape(realList))
        const realHits = akmResultList(realList) as Array<Record<string, unknown>>
        const fakeHits = akmResultList(fakeList) as Array<Record<string, unknown>>
        expect(fakeHits.map((hit) => hit.ref)).toEqual(realHits.map((hit) => hit.ref))
        for (const hit of [...realHits, ...fakeHits]) expect(typeof hit.description).toBe("string")
      }
    } finally {
      cleanup(real)
    }
  }, REAL_AKM_TIMEOUT_MS)
})

// `akm models --harness <name>`: the model each alias means on a harness, which the subagent-start hook reads for
// an agent that names a model. A real akm without the flag skips this until the pin moves past it.
const supportsHarnessModels = akmAvailable && realHelp("models").includes("--harness")

describe("the subagent-start hook's model call matches the real akm", () => {
  test.skipIf(!supportsHarnessModels)("models --harness answers the aliases of a harness like real akm", () => {
    const real = makeRealEnv()
    const fake = makeFakeEnv()
    try {
      const args = ["models", "--harness", "claude", "--format", "json", "-q"]
      const realEnvelope = runReal(real, args) as { harness?: unknown; aliases?: Record<string, unknown> }
      const fakeEnvelope = runFake(fake.akmPath, args) as { harness?: unknown; aliases?: Record<string, unknown> }
      expect(fakeEnvelope.harness).toBe(realEnvelope.harness)
      expect(typeof fakeEnvelope.aliases).toBe(typeof realEnvelope.aliases)
      // Each alias is a model name, or null where the harness picks its own.
      for (const model of Object.values(realEnvelope.aliases ?? {})) expect(model === null || typeof model === "string").toBe(true)
    } finally {
      cleanup(real)
      cleanup(fake)
    }
  }, REAL_AKM_TIMEOUT_MS)
})
