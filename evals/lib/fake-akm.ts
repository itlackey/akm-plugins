// Deterministic fake `akm` CLI shim, written into a temp PATH dir at runtime.
// Tier-2 evals invoke the real plugin hooks, but stub the akm binary so
// retrieval is reproducible. Plugin changes that drop refs, truncate
// curation output, or break the hook → akm wiring will surface as metric
// regressions even though the underlying retrieval is held constant.
//
// The shim ranks fixture assets against the prompt with a tiny TF-IDF-ish
// keyword match (computed in the shim's parent process and baked into the
// shell script as a static lookup table). It also implements the subset of
// `akm` verbs the hooks actually call: `curate`, `feedback`, `remember`,
// `index`, `doctor info`, `doctor metrics assets`, `rules`, `search`, `config get`/`config set`,
// `proposal list`/`new`, `extract`, `--version`. Non-agent
// envelope shapes are pinned against a real `akm` binary by
// tests/fake-akm-contract.test.ts; `proposal new` is an authoring-agent boundary
// and the fake only acknowledges it deterministically. Any other verb still exits 0 (never breaks
// the hook) but logs to stderr instead of no-op'ing silently — see the bottom
// of RANK_HELPER_JS.
//
// `info` is the highest-stakes verb here even though nothing "interesting"
// happens in it: both plugins resolve their bundle root from
// `akm doctor info --format json` → .bundleDir when $AKM_BUNDLE_DIR is unset, and
// validateRefCandidates() early-returns [] with no bundle root — so an
// unimplemented `info` silently disables every ref-driven code path.

import { mkdirSync, writeFileSync, chmodSync, readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"

export type FakeAkmAsset = {
  // AKM 0.9 concept ID — the asset's own path inside the bundle, e.g.
  // `skills/code-review`, `knowledge/api-error-codes`, `scripts/lint.sh`.
  // (Pre-0.9 this was the `type:slug` form, e.g. `skill:code-review`.)
  ref: string
  // Singular asset type as reported by `akm doctor info` → .assetTypes.
  type: string
  name: string
  description: string
  keywords: string[]
  // The file's text, frontmatter included: what `akm show --format json` answers as `content`.
  body?: string
  // The `project` frontmatter key. A rule applies to the project of that name, or to every
  // project and to none when it has no `project`.
  project?: string
  // The bundle the asset lives in. `--from <name>` keeps only that bundle's assets (and unplaced ones).
  bundle?: string
}

export type FakeAkmConfig = {
  // Directory the shim will be installed into (usually a temp bin/).
  binDir: string
  // Path the shim writes call records to (one tab-separated line per call).
  callLog: string
  // The fixture stash to rank against. Either a parsed asset list or a
  // directory the loader can scan.
  assets: FakeAkmAsset[] | { stashDir: string }
  // Optional: how many results `curate` returns by default. Hook overrides via --limit.
  defaultLimit?: number
  // Configured projects (akm's `projects` config): a call in (a directory under) one of `paths`,
  // or with `--project <name>`, runs under that project; otherwise under none.
  projects?: Record<string, { paths: string[] }>
  // `akm show` events recorded before the test starts. Only source "user" (the default) counts
  // for `doctor metrics assets`.
  usage?: Array<{ ref: string; project?: string; source?: string }>
  // What `akm models --harness <name>` answers as `aliases`: alias to model, or null for an alias with none.
  harnessAliases?: Record<string, string | null>
}

export type LoadedFakeAkm = {
  binDir: string
  akmPath: string
  callLog: string
  assets: FakeAkmAsset[]
}

const FRONTMATTER_RE = /^---\s*\n([\s\S]*?)\n---/

function parseFrontmatter(body: string): Record<string, string | string[]> {
  const match = FRONTMATTER_RE.exec(body)
  if (!match) return {}
  const out: Record<string, string | string[]> = {}
  for (const line of match[1].split("\n")) {
    const colon = line.indexOf(":")
    if (colon < 0) continue
    const key = line.slice(0, colon).trim()
    const raw = line.slice(colon + 1).trim()
    if (!key) continue
    if (raw.startsWith("[") && raw.endsWith("]")) {
      out[key] = raw
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean)
    } else {
      out[key] = raw.replace(/^["']|["']$/g, "")
    }
  }
  return out
}

function fileToAsset(filePath: string, type: string, conceptId: string, name: string): FakeAkmAsset | null {
  let body = ""
  try {
    body = readFileSync(filePath, "utf8")
  } catch {
    return null
  }
  const fm = parseFrontmatter(body)
  const description =
    typeof fm.description === "string"
      ? fm.description
      : Array.isArray(fm.description)
        ? fm.description.join(" ")
        : ""
  const keywords = Array.isArray(fm.keywords)
    ? fm.keywords
    : typeof fm.keywords === "string" && fm.keywords
      ? fm.keywords.split(/\s+/)
      : []
  return {
    ref: conceptId,
    type,
    name,
    description,
    keywords,
    body,
    ...(typeof fm.project === "string" ? { project: fm.project } : {}),
  }
}

// AKM concept IDs are bundle-relative paths minus the type's own suffix
// (akm#1432): `.md` is dropped (`knowledge/auth/oauth-refresh-races.md` becomes
// `knowledge/auth/oauth-refresh-races`) while any other extension is part of the
// ref (`scripts/lint.sh`). claude/shared/ref-extraction.ts resolves a candidate by
// those suffixes, so a `scripts/lint` ref for an on-disk `scripts/lint.sh` would
// fail validation and vanish.
function conceptIdFor(dir: string, entry: string): string {
  return `${dir}/${entry.replace(/\.md$/i, "")}`
}

// Walk a fixture stash directory and produce an asset inventory the shim
// can rank against. Mirrors the AKM 0.9 bundle layout — the directories
// `akm bundle create` scaffolds: agents commands env facts instructions
// knowledge lessons memories scripts secrets sessions skills tasks workflows.
// (`wikis/` and `vaults/` are NOT 0.9 asset types and were dropped here;
// `akm doctor info` → .assetTypes lists neither.)
//
// `secrets/` is deliberately NOT scanned: a secret is one standalone value
// per file, and real akm never content-indexes it, so it must never show up
// in curate output. Its files still exist in the fixture stash so that
// `secrets/…` refs resolve during ref validation (which is what the
// auto-feedback skip-list fixtures exercise). `sessions/` is likewise not
// scanned — session transcripts aren't curation candidates.
export function loadFixtureStash(stashDir: string): FakeAkmAsset[] {
  const out: FakeAkmAsset[] = []
  const types: Array<{ dir: string; type: string; layout: "file" | "skill-dir" }> = [
    { dir: "skills", type: "skill", layout: "skill-dir" },
    { dir: "commands", type: "command", layout: "file" },
    { dir: "agents", type: "agent", layout: "file" },
    { dir: "knowledge", type: "knowledge", layout: "file" },
    { dir: "instructions", type: "instruction", layout: "file" },
    { dir: "rules", type: "rule", layout: "file" },
    { dir: "facts", type: "fact", layout: "file" },
    { dir: "memories", type: "memory", layout: "file" },
    { dir: "lessons", type: "lesson", layout: "file" },
    { dir: "scripts", type: "script", layout: "file" },
    { dir: "workflows", type: "workflow", layout: "file" },
    { dir: "tasks", type: "task", layout: "file" },
    // env values are never content-indexed either, but the asset's own
    // name/description metadata is discoverable — `akm env` lists them.
    { dir: "env", type: "env", layout: "file" },
  ]
  for (const t of types) {
    const root = path.join(stashDir, t.dir)
    let entries: string[]
    try {
      entries = readdirSync(root)
    } catch {
      continue
    }
    for (const entry of entries) {
      // Skip dotfiles (.gitkeep and friends) — they aren't assets, and a
      // `.gitkeep` previously produced a nameless `memory:` entry in the index.
      if (entry.startsWith(".")) continue
      const entryPath = path.join(root, entry)
      let stat
      try {
        stat = statSync(entryPath)
      } catch {
        continue
      }
      if (t.layout === "skill-dir" && stat.isDirectory()) {
        const asset = fileToAsset(path.join(entryPath, "SKILL.md"), t.type, `${t.dir}/${entry}`, entry)
        if (asset) out.push(asset)
      } else if (t.layout === "file" && stat.isFile()) {
        const name = entry.replace(/\.[^.]+$/, "")
        const asset = fileToAsset(entryPath, t.type, conceptIdFor(t.dir, entry), name)
        if (asset) out.push(asset)
      }
    }
  }
  return out
}

// Public API: install a fake `akm` binary into binDir. Returns metadata
// the harness uses to assemble PATH and inspect call logs.
export function installFakeAkm(config: FakeAkmConfig): LoadedFakeAkm {
  mkdirSync(config.binDir, { recursive: true })
  const assets = Array.isArray(config.assets)
    ? config.assets
    : loadFixtureStash(config.assets.stashDir)
  const defaultLimit = config.defaultLimit ?? 5
  // `akm doctor info` reports the bundle root, and both plugins fall back to it when
  // $AKM_BUNDLE_DIR is unset. Bake in the same directory the asset inventory
  // was scanned from so the shim's `info` answer stays consistent with what
  // it will actually rank and with what refs resolve against on disk.
  const bundleDir = Array.isArray(config.assets) ? "" : config.assets.stashDir
  const indexPath = path.join(config.binDir, "akm-index.json")
  writeFileSync(
    indexPath,
    JSON.stringify(
      {
        defaultLimit,
        callLog: config.callLog,
        bundleDir,
        assets,
        projects: config.projects ?? {},
        usage: config.usage ?? [],
        harnessAliases: config.harnessAliases ?? {},
      },
      null,
      2,
    ),
  )

  // The shim is a tiny POSIX shell script that delegates ranking to a
  // node helper. Keeping it shell-shaped means the existing hook can
  // invoke `akm` exactly as in production — including the
  // `--format json -q ...` global flags Claude's hook uses.
  const akmPath = path.join(config.binDir, "akm")
  const helperPath = path.join(config.binDir, "akm-rank.mjs")
  writeFileSync(helperPath, RANK_HELPER_JS)
  writeFileSync(
    akmPath,
    `#!/usr/bin/env sh
INDEX="${indexPath}"
HELPER="${helperPath}"
RUNTIME=${JSON.stringify(process.execPath)}
exec "$RUNTIME" "$HELPER" "$INDEX" "$@"
`,
  )
  chmodSync(akmPath, 0o755)
  // On Windows npm installs `akm` as `akm.cmd`, beside an extensionless sh script
  // that Windows cannot run. The shim gets the same pair, so a hook that took the
  // wrong file would fail here as it would on a real install.
  if (process.platform === "win32") {
    writeFileSync(path.join(config.binDir, "akm.cmd"), `@"${process.execPath}" "${helperPath}" "${indexPath}" %*\r\n`)
  }
  return {
    binDir: config.binDir,
    akmPath,
    callLog: config.callLog,
    assets,
  }
}

// Read the call-log file produced by the shim into a structured list.
// The on-disk format is:  <ts>\t<callId>\t<argv0>\t<argv1>\t…
// callId is a random per-invocation token used by readStdinForCall to
// fetch the captured stdin (when the verb piped one).
export function readCallLog(callLog: string): Array<{ ts: string; callId: string; argv: string[] }> {
  let body: string
  try {
    body = readFileSync(callLog, "utf8")
  } catch {
    return []
  }
  return body
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ts, callId, ...argv] = line.split("\t")
      return { ts, callId, argv }
    })
}

// For a given call (by callId), return the stdin the hook piped to akm.
// Returns null if no stdin was captured (verbs other than `remember`,
// or if the stdin write failed).
export function readStdinForCall(callLog: string, callId: string): string | null {
  const stdinPath = path.join(path.dirname(callLog), "stdin", callId + ".txt")
  try {
    return readFileSync(stdinPath, "utf8")
  } catch {
    return null
  }
}

// The ranking helper is shipped as a string so the shim is self-contained.
// It reads the prompt from argv (after stripping global flags & verb-args
// the hooks pass), scores each asset by keyword/description overlap with
// simple lowercase token-set matching, and prints the top-K refs.
//
// This helper is a deliberate CLI shim used by evals. Its stdout writes are
// the emulated terminal contract under test, not plugin runtime logging.
//
// The shim ALSO captures stdin to a sibling file (akm-stdin-<ts>.txt)
// when invoked with verbs that pipe content (notably `remember`). This
// lets tier-2's memory metric verify the actual payload the hook
// committed, which catches plugin-side regressions like buffer
// truncation or stripping that earlier versions of this framework would
// silently miss.
const RANK_HELPER_JS = `#!/usr/bin/env node
import { readFileSync, appendFileSync, mkdirSync, existsSync, writeFileSync, realpathSync } from "node:fs"
import path from "node:path"

const indexPath = process.argv[2]
const argv = process.argv.slice(3)
const idx = JSON.parse(readFileSync(indexPath, "utf8"))

// Append a tab-separated call record so tests can assert what the hook called.
const callId = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6)
try {
  const dir = path.dirname(idx.callLog)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  appendFileSync(idx.callLog, [new Date().toISOString(), callId, ...argv].join("\\t") + "\\n")
} catch {}

// Strip global flags so we can find the verb. Mirrors the akm CLI surface
// the hooks invoke: \`akm [--format X] [-q] [--detail Y] <verb> [args...]\`, where \`--detail\` takes
// brief|normal|full|agent. Omitting a value flag here made the shim mis-detect the
// verb as the flag's value and emit nothing, collapsing curation.
const args = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === "--") {
    args.push(...argv.slice(i))
    break
  }
  if (a === "--format" || a === "--detail") {
    i++
    continue
  }
  if (a === "-q" || a === "--quiet") continue
  args.push(a)
}

const verb = args[0] || ""
const tail = args.slice(1)

function tokens(s) {
  return (s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\\s+/)
    .filter((t) => t && t.length > 2)
}

function rank(query, limit) {
  const q = new Set(tokens(query))
  if (q.size === 0) return []
  const wantedType = flagValue("--type")
  const scored = idx.assets.filter((a) => inFrom(a) && (!wantedType || wantedType === "any" || a.type === wantedType)).map((a) => {
    const haystack = new Set([...tokens(a.description), ...a.keywords.flatMap(tokens), ...tokens(a.name)])
    let score = 0
    let matched = 0
    for (const t of q) {
      if (!haystack.has(t)) continue
      score += 1
      matched += 1
    }
    // Tie-break on keyword density so docs with denser hits beat ones that
    // mention the term once in passing.
    score += haystack.size > 0 ? Math.min(0.5, q.size / haystack.size) * 0.01 : 0
    return {
      ref: a.ref,
      type: a.type,
      name: a.name,
      description: a.description,
      score,
      // AKM 0.9.14 exposes lexical ladder provenance on normal/full and agent
      // hits. This fake has no prefix stage, but it preserves the exact vs.
      // relaxed distinction consumed by contract-aware harnesses.
      matchStage: matched === q.size ? "exact" : "relaxed",
    }
  })
  scored.sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref))
  return scored.filter((s) => s.score > 0).slice(0, limit)
}

function emitText(hits) {
  if (hits.length === 0) return
  for (const h of hits) {
    process.stdout.write(\`[\${h.type}] \${h.name} — \${h.description}\\n\`)
    process.stdout.write(\`  ref: \${h.ref}\\n\`)
  }
}

function emitSearchJson(hits, project) {
  process.stdout.write(JSON.stringify({ results: hits, searchMode: "keyword", ...(project ? { project } : {}) }))
}

function emitCurateJson(query, hits, project) {
  const items = hits.map((hit) => ({
    ...hit,
    source: "local",
    followUp: "akm show " + hit.ref,
  }))
  process.stdout.write(
    JSON.stringify({
      schemaVersion: 1,
      shape: "curate",
      query,
      summary:
        "Selected " + items.length + " curated result" + (items.length === 1 ? "" : "s") +
        (items.length > 0 ? ": " + items.map((item) => item.ref).join(", ") + "." : "."),
      results: items,
      searchMode: "keyword",
      ...(project ? { project } : {}),
    }),
  )
}

function getLimit(defaultLimit) {
  const i = tail.indexOf("--limit")
  if (i >= 0 && tail[i + 1]) {
    const n = parseInt(tail[i + 1], 10)
    if (!Number.isNaN(n) && n > 0) return n
  }
  return defaultLimit ?? idx.defaultLimit ?? 5
}

function nonFlagArgs() {
  const out = []
  for (let i = 0; i < tail.length; i++) {
    const a = tail[i]
    // As in akm, every token after \`--\` is a positional, even one that starts with "-".
    if (a === "--") {
      out.push(...tail.slice(i + 1))
      break
    }
    if (a === "--limit" || a === "--type" || a === "--from" || a === "--name" || a === "--reason" || a === "--run" || a === "--scope" || a === "--project" || a === "--format" || a === "--detail") {
      i++
      continue
    }
    if (a === "--positive" || a === "--negative" || a === "--force" || a === "--push" || a === "--all" || a === "--check") continue
    if (a.startsWith("--")) continue
    out.push(a)
  }
  return out
}

// --- projects, rules and usage ----------------------------------------------
// Mirrors akm's project-rules contract: a call runs under the project \`--project\` names
// (\`none\`: no project), else the one whose configured path contains the working directory,
// else none, and a response says which in a top-level \`project\`. An unknown \`--project\` name
// is accepted here (real akm rejects it). \`rules\` answers the rules that apply: those naming that
// project or none, from the \`--from\` bundle (else the default bundle, named "bundle"), with their bodies.
// \`doctor metrics assets\` (formerly \`search --by-usage\`) lists the eligible assets shown by a user, most shown first.
function flagValue(name) {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
function realPath(p) {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}
function resolveProject() {
  const flag = flagValue("--project")
  if (flag === "none") return undefined
  if (flag !== undefined) return { name: flag }
  const cwd = realPath(process.cwd())
  let best
  for (const [name, project] of Object.entries(idx.projects || {})) {
    for (const configured of project.paths || []) {
      const root = realPath(configured)
      if (cwd !== root && !cwd.startsWith(root.endsWith("/") ? root : root + "/")) continue
      if (!best || root.length > best.length) best = { name, path: configured, length: root.length }
    }
  }
  return best ? { name: best.name, path: best.path } : undefined
}
function inFrom(a) {
  const from = flagValue("--from")
  return !from || from === "local" || from === "all" || a.bundle === undefined || a.bundle === from
}
function toHit(a) {
  return { ref: a.ref, type: a.type, name: a.name, description: a.description, score: 1 }
}
const usageStore = path.join(path.dirname(idx.callLog), "akm-usage-events.json")
function usageEvents() {
  let recorded = []
  try {
    recorded = JSON.parse(readFileSync(usageStore, "utf8"))
  } catch {}
  return (idx.usage || []).concat(recorded)
}
function usageList(project, limit) {
  const counts = new Map()
  for (const event of usageEvents()) {
    if ((event.source || "user") !== "user") continue
    if (project && event.project !== project.name) continue
    const asset = idx.assets.find((a) => a.ref === event.ref)
    if (!asset || asset.type === "rule" || !inFrom(asset)) continue
    if (project && asset.project !== undefined && asset.project !== project.name) continue
    counts.set(asset.ref, (counts.get(asset.ref) || 0) + 1)
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([ref]) => toHit(idx.assets.find((a) => a.ref === ref)))
}

if (verb === "rules") {
  const project = resolveProject()
  const bundle = flagValue("--from") || "bundle"
  const rules = idx.assets
    .filter((a) => a.type === "rule" && (a.bundle === undefined || a.bundle === bundle) && (a.project === undefined || (project && a.project === project.name)))
    .sort((a, b) => (a.project === undefined) - (b.project === undefined) || a.ref.localeCompare(b.ref))
    .map((a) => ({ ref: a.ref, description: a.description, ...(a.project !== undefined ? { project: a.project } : {}), content: (a.body || "").replace(/^---\\r?\\n[\\s\\S]*?\\r?\\n---[ \\t]*(?:\\r?\\n|$)/, "").trim() }))
  process.stdout.write(JSON.stringify({ ok: true, shape: "rules", ...(project ? { project } : {}), bundles: [bundle], rules }))
  process.exit(0)
}

if ((verb === "doctor" && tail[0] === "metrics" && tail[1] === "assets") || (verb === "search" && argv.includes("--by-usage"))) {
  const project = resolveProject()
  process.stdout.write(JSON.stringify({ results: usageList(project, getLimit()), searchMode: "keyword", ...(project ? { project } : {}) }))
  process.exit(0)
}

if (verb === "curate" || verb === "search") {
  const query = nonFlagArgs().join(" ")
  const project = resolveProject()
  const limit = getLimit()
  const hits = rank(query, limit)
  if (argv.includes("--format") && argv[argv.indexOf("--format") + 1] === "json") {
    if (verb === "curate") emitCurateJson(query, hits, project)
    else emitSearchJson(hits, project)
  } else {
    emitText(hits)
  }
  process.exit(0)
}

// --- info -------------------------------------------------------------------
// The verb that gates ALL ref validation. Both plugins resolve their bundle
// root as \`akm info --format json -q\` → .bundleDir (the fake, like akm 0.10,
// answers from $AKM_BUNDLE_DIR first; newer akm no longer reads it) (claude/hooks/akm-hook.ts resolveStashRoots(), opencode/index.ts
// getAkmBundleDir()). With no bundle root, validateRefCandidates() returns []
// and auto-feedback never fires — so an unmodelled \`info\` is indistinguishable
// from a plugin that lost ref extraction entirely.
//
// assetTypes is the 0.9 asset-type vocabulary, in the order real akm emits it.
// tests/fake-akm-contract.test.ts pins both the envelope shape and this list
// against the real binary.
// 0.9.15 info reports the four XDG-derived directories alongside bundleDir.
function xdgDir(akmVar, xdgVar, fallback) {
  const direct = (process.env[akmVar] || "").trim()
  if (direct) return direct
  const base = (process.env[xdgVar] || "").trim()
  const root = base || require("node:path").join(process.env.HOME || "", fallback)
  return require("node:path").join(root, "akm")
}

if (verb === "info" || (verb === "doctor" && tail[0] === "info")) {
  const bundleDir = (process.env.AKM_BUNDLE_DIR || idx.bundleDir || "").trim()
  const byType = {}
  for (const a of idx.assets) byType[a.type] = (byType[a.type] || 0) + 1
  process.stdout.write(
    JSON.stringify({
      ok: true,
      schemaVersion: 1,
      version: "0.10.26101002",
      bundleDir,
      cacheDir: xdgDir("AKM_CACHE_DIR", "XDG_CACHE_HOME", ".cache"),
      configDir: xdgDir("AKM_CONFIG_DIR", "XDG_CONFIG_HOME", ".config"),
      dataDir: xdgDir("AKM_DATA_DIR", "XDG_DATA_HOME", ".local/share"),
      stateDir: xdgDir("AKM_STATE_DIR", "XDG_STATE_HOME", ".local/state"),
      defaultBundle: "bundle",
      assetTypes: [
        "skill",
        "command",
        "agent",
        "knowledge",
        "instruction",
        "workflow",
        "script",
        "memory",
        "env",
        "secret",
        "lesson",
        "task",
        "session",
        "fact",
        "rule",
      ],
      searchModes: ["fts"],
      semanticSearch: { mode: "off", status: "disabled" },
      registries: [],
      connectionsAndHarnesses: [],
      sourceProviders: bundleDir ? [{ type: "filesystem", name: "bundle", path: bundleDir }] : [],
      indexStats: {
        entryCount: idx.assets.length,
        byType,
        lastBuiltAt: null,
        hasEmbeddings: false,
        vecAvailable: false,
      },
      learning: { on: true, harness: null, scheduled: false },
      shape: "info",
    }),
  )
  process.exit(0)
}

// --- config get/set -------------------------------------------------------
// The plugins resolve AKM_BUNDLE_DIR directly and use akm doctor info as their
// fallback. Keep generic config get/set behavior here because it is still a
// public AKM surface exercised by eval scenarios.
// persist defaults.agent / profiles.agent.<platform>). Real akm returns a
// bare JSON scalar for a leaf \`config get\`, or an object wrapped with
// {shape:"config", schemaVersion:1} for a subtree; \`config set\` is
// acknowledged via exit code only when --silent is passed. Persist writes to
// a JSON store on disk so a later \`config get\` in the same test sees them.
const configStorePath = path.join(path.dirname(idx.callLog), "akm-config-store.json")

function readConfigStore() {
  try {
    return JSON.parse(readFileSync(configStorePath, "utf8"))
  } catch {
    return {}
  }
}

function writeConfigStore(store) {
  try {
    const dir = path.dirname(configStorePath)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(configStorePath, JSON.stringify(store))
  } catch {}
}

function getAtPath(obj, dottedKey) {
  return dottedKey.split(".").reduce((acc, part) => (acc && typeof acc === "object" ? acc[part] : undefined), obj)
}

function setAtPath(obj, dottedKey, value) {
  const parts = dottedKey.split(".")
  let node = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]
    if (!node[part] || typeof node[part] !== "object") node[part] = {}
    node = node[part]
  }
  node[parts[parts.length - 1]] = value
}

// \`config\` subcommand flags (--layer <value>, --silent, --all) are distinct
// from the global flags already stripped above, so filter them here to
// isolate the positional [sub, key, value] triple.
function configPositionals() {
  const out = []
  for (let i = 0; i < tail.length; i++) {
    const a = tail[i]
    if (a === "--layer") {
      i++
      continue
    }
    if (a === "--silent" || a === "--all") continue
    out.push(a)
  }
  return out
}

if (verb === "config") {
  const [sub, key, rawValue] = configPositionals()
  const store = readConfigStore()
  if (sub === "get") {
    const value = key ? getAtPath(store, key) : store
    const result = value === undefined ? null : value
    process.stdout.write(
      result && typeof result === "object" ? JSON.stringify({ ...result, shape: "config", schemaVersion: 1 }) : JSON.stringify(result),
    )
    process.exit(0)
  }
  if (sub === "set" && key) {
    let value = rawValue
    if (typeof value === "string") {
      try {
        value = JSON.parse(value)
      } catch {
        // Plain scalar (e.g. platform name) — keep as string.
      }
    }
    setAtPath(store, key, value)
    writeConfigStore(store)
    process.exit(0)
  }
  // Any other config subcommand (list/unset/path/...): ack and move on.
  process.exit(0)
}

// --- proposal list ----------------------------------------------------------
// getPendingProposalCount() (both plugins) parses \`.proposals\` off this to
// surface a pending-proposal count in the session-start header.
if (verb === "proposal" && tail[0] === "list") {
  const proposals = []
  process.stdout.write(JSON.stringify({ totalCount: 0, proposals }))
  process.exit(0)
}

// --- proposal new -----------------------------------------------------------
// Learning capture is intentionally fire-and-forget in both plugins. The fake
// does not run an authoring agent, but it returns the success fields the
// plugin's completion bookkeeping consumes so evals exercise that boundary.
if (verb === "proposal" && tail[0] === "new") {
  const type = tail[1] || "instruction"
  const name = tail[2] || "captured-learning"
  const ref = (type === "skill" ? "skills/" : type === "memory" ? "memories/" : "instructions/") + name
  process.stdout.write(
    JSON.stringify({
      schemaVersion: 2,
      ok: true,
      ref,
      proposal: { id: "fake-" + callId, ref, status: "pending" },
      engine: "fake",
      durationMs: 0,
    }),
  )
  process.exit(0)
}

// --- proposal extract ---------------------------------------------------
// SessionEnd fires this fire-and-forget on both plugins. Real akm's extract
// ALWAYS requires an LLM engine before it does anything — unlike most other
// verbs, its "feature disabled" fast path only applies when running as an
// improve-profile stage, not for a direct \`akm proposal extract\` invocation
// like the hooks make — so a real akm with no engine configured (the state a
// freshly-installed akm is normally in, and the state tier-2 fixtures are in)
// deterministically fails.
//
// Three properties of that failure are load-bearing and are all reproduced
// here, verified against akm-cli 0.9.14:
//   1. the envelope goes to STDERR, not stdout (stdout stays empty);
//   2. the exit code is 78 — akm's documented "config error" code, not 0;
//   3. the code is LLM_NOT_CONFIGURED.
// Both plugins now capture and report this failure instead of discarding it
// (the harvest path was previously a silent no-op on any un-configured
// install), so a fake that exits 0 on stdout would let a regression in that
// reporting path pass every eval and unit test. tests/fake-akm-contract.test.ts
// pins the envelope shape, the stream, and the exit code against the real
// binary. Writing to stderr here is the documented fake-CLI exception to the
// no-stderr-logging rule in AGENTS.md.
if (verb === "proposal" && tail[0] === "extract") {
  process.stderr.write(
    JSON.stringify({
      ok: false,
      error:
        "No LLM engine configured for extract. Set defaults.llmEngine, pass --engine, or select an improve strategy with processes.extract.engine.",
      code: "LLM_NOT_CONFIGURED",
      hint: "Run \\\`akm setup\\\` or configure an \\\`engines\\\` entry with \\\`kind: \\"llm\\"\\\`, then select it with \\\`defaults.llmEngine\\\`.",
    }),
  )
  process.exit(78)
}

if (verb === "remember") {
  // Capture the piped buffer body so tier-2's memory metric can score
  // what the hook actually flushed (rather than just whether it called
  // remember). The plugin pipes the session buffer to akm via stdin.
  let stdin = ""
  try {
    stdin = readFileSync(0, "utf8")
  } catch {}
  const stdinDir = path.join(path.dirname(idx.callLog), "stdin")
  try {
    if (!existsSync(stdinDir)) mkdirSync(stdinDir, { recursive: true })
    writeFileSync(path.join(stdinDir, callId + ".txt"), stdin)
  } catch {}
  if (argv.includes("--format") && argv[argv.indexOf("--format") + 1] === "json") {
    process.stdout.write(JSON.stringify({ ok: true, verb, args: tail }))
  }
  process.exit(0)
}

// --- show -------------------------------------------------------------------
// The Claude hook probes \`akm show <ref>\` before it submits feedback and reads
// the answer the way real akm gives it: a ref akm resolves comes back as the
// asset's own envelope, \`ref\` included, and one it cannot resolve exits 1 with
// nothing on stdout (the error goes to stderr). An ack with no \`ref\` reads as
// "not an asset". tests/fake-akm-contract.test.ts pins this against the binary.
if (verb === "show") {
  const wanted = (nonFlagArgs()[0] || "").replace(/^[^/#]+\\/\\//, "").replace(/#.*$/, "")
  const asset = idx.assets.find((a) => a.ref === wanted || a.ref + ".md" === wanted)
  if (!asset) {
    process.stderr.write(JSON.stringify({ ok: false, error: "Stash asset not found for ref: " + wanted, code: "ASSET_NOT_FOUND" }) + "\\n")
    process.exit(1)
  }
  // A show by a user is demand: it is recorded with the project it ran under. The plugins' own
  // reads run with AKM_EVENT_SOURCE=audit (or unknown), which is not.
  const eventSource = process.env.AKM_EVENT_SOURCE || "user"
  if (eventSource !== "unknown" && eventSource !== "audit") {
    const project = resolveProject()
    let recorded = []
    try {
      recorded = JSON.parse(readFileSync(usageStore, "utf8"))
    } catch {}
    recorded.push({ ref: asset.ref, source: eventSource, ...(project ? { project: project.name } : {}) })
    try {
      writeFileSync(usageStore, JSON.stringify(recorded))
    } catch {}
  }
  if (argv.includes("--format") && argv[argv.indexOf("--format") + 1] === "json") {
    process.stdout.write(
      JSON.stringify({
        type: asset.type,
        name: asset.name,
        ref: asset.ref,
        origin: "bundle",
        description: asset.description,
        // An agent is answered as akm answers one: its text without the frontmatter as \`prompt\`, and its
        // frontmatter \`model\` as \`modelHint\`.
        ...(asset.body === undefined
          ? {}
          : asset.type === "agent"
            ? {
                action: "Dispatch using the prompt below verbatim. Use modelHint if present.",
                prompt: asset.body.replace(/^---\\n[\\s\\S]*?\\n---\\n?/, ""),
                ...(/^model: *(.+)$/m.test(asset.body) ? { modelHint: /^model: *(.+)$/m.exec(asset.body)[1].trim() } : {}),
              }
            : { content: asset.body }),
      }),
    )
  }
  process.exit(0)
}

// \`models --harness <name>\`: the model each alias means on a harness, as the test configured it. akm's own three
// aliases are always there, null where the harness has no model for one.
if (verb === "models" && flagValue("--harness")) {
  process.stdout.write(JSON.stringify({ ok: true, shape: "models", harness: flagValue("--harness"), platform: flagValue("--harness"), aliases: { fast: null, balanced: null, reasoning: null, ...idx.harnessAliases } }))
  process.exit(0)
}

if (verb === "feedback" || verb === "index") {
  // The hooks call these for side effects; we just ack.
  if (argv.includes("--format") && argv[argv.indexOf("--format") + 1] === "json") {
    process.stdout.write(JSON.stringify({ ok: true, verb, args: tail }))
  }
  process.exit(0)
}

if (verb === "--version" || verb === "-V") {
  // Keep this a plausible 0.10 build: the OpenCode plugin reads it, and reporting an older fake version made it
  // treat the shim as an incompatible CLI and silently short-circuit auto-feedback (queueFeedback bails before spawning).
  // Node 24 can drop an async stdout write when this short-lived fake calls
  // process.exit() immediately afterwards and stdout is a pipe (as it is for
  // OpenCode's execFileSync version probe). Write synchronously so callers
  // always receive the semver that governs the compatibility gate.
  writeFileSync(1, "fake-akm 0.10.26101002\\n")
  process.exit(0)
}

// Truly unknown verb: still exit 0 so the hook never sees a hard failure it
// wasn't expecting, but log it to stderr (not swallowed — this shim is a
// documented fake-CLI exception to the no-stderr-logging rule, see
// AGENTS.md) so a verb the plugins start calling and this shim doesn't yet
// model shows up in CI output instead of vanishing silently. The call log
// (written unconditionally above, before verb dispatch) also has a durable
// record of the invocation for tier-2 metrics to inspect.
process.stderr.write("fake-akm: unhandled verb " + JSON.stringify(verb) + " (args: " + JSON.stringify(tail) + ")\\n")
process.exit(0)
`
