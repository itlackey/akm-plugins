# akm-plugin test suite

## Test files

| File | What it covers |
| --- | --- |
| `settings.test.ts` | The plugins' settings (`claude/shared/settings.ts`): where `config.json` is found (`AKM_CONFIG_DIR`, `XDG_CONFIG_HOME`, `HOME`, Windows), the seven keys, a wrong value per key, `improve.enabled`, the retired `AKM_*` names, and the redaction table (config true, false, absent, wrong, by retired variable set or not, plus a file that is missing, malformed or the wrong shape: redaction can only be turned off by an explicit `false`) |
| `opencode-v2-plugin.test.ts` | The OpenCode 2 plugin (`opencode-v2/index.ts`, `Plugin.define`): drives the real entrypoint through a fake host context (`opencode-v2/testing.ts`) and the fake `akm`: tool registration and schemas, tool calls through the public CLI, recall through a fake `akm-cli/api` (options, timeout, abort, failure logged), auto-feedback, learning proposals and the pending nag, the shell environment, session extraction, failures logged not thrown, unload cleanup |
| `session-bootstrap.test.ts` | The session bootstrap (#154): the shared loader against the fake akm (project by directory and by override, two projects, no project with the list read from the reported bundle, empty bundles, no rules, no usage, budget, left-out note, read-only wording, a failed `akm rules` call, one `rules` call and one list call), the duplicate-callback claim, the OpenCode per-session holder, and the `session-start` hook (start, clear, repeated compactions, duplicates, resume, `AKM_AUTO_CURATE=0`, a failing akm, prompt-time curate staying separate and rule-free) |
| `opencode-shared.test.ts` | The pure argv/schema builders in `opencode-shared/` that both OpenCode plugins use |
| `opencode-akm-command.test.ts` | How both OpenCode plugins start the `akm-cli` they declare (`resolveAkmCommand()`): the bin script itself on Linux and macOS, `node` with the script on Windows, `bun` with the script where `PATH` has a `bun` and no `node`, an `AKM_OPENCODE_CLI` override left as-is, and the error when neither runtime is found. Then the pinned akm really run twice against a real bundle (index, search, curate, show, remember, feedback): with every directory that holds a `bun` off `PATH` (Node alone, the OpenCode Desktop case) and with every directory that holds a `node` off `PATH` (Bun alone). Runs in the Windows job too |
| `opencode-plugin.test.ts` | Full integration coverage for the OpenCode 1 plugin (`opencode/index.ts`): all tools, lifecycle hooks, proposal queue, improve/propose, env, secret, wiki, workflow, akm CLI resolution |
| `claude-plugin.test.ts` | Claude Code plugin (`claude/hooks/akm-hook.ts`): hook wiring, command/doc parity assertions |
| `codex-plugin.test.ts` | Codex plugin (`claude/.codex-plugin/plugin.json`, `.agents/plugins/marketplace.json`): manifest and marketplace checks, the commands Codex would convert into skills (a mirror of its install-time rules: one with `$ARGUMENTS` is dropped), then the manifest's two hook commands run as Codex runs them (`commandWindows` on Windows, `command` elsewhere; through every shell Codex may use: `sh -c`, or `pwsh`, `powershell.exe` and `cmd.exe /C` on Windows) — Codex's stdin and stdout shapes, state under `PLUGIN_DATA` rather than `akm-claude`, records labelled `codex`, the Codex wording of the no-bun message, no feedback submitted for a tool event or a "that worked", and the macOS and Linux command exiting 0 without a word when an upgrade has already deleted the plugin root it names |
| `hook-commands.test.ts` | The Claude plugin's manifest handlers (all exec form) run the way Claude Code runs them, with the repo's fake akm on `PATH`, on every platform: every handler dispatches, session-start / curate-prompt / auto-feedback / session-end / extract-session end to end, prompts with spaces and shell metacharacters, HOME unset, a reindex that outlives the hook; `spawnPlan()` (how akm.cmd is started on Windows) and `runPlan()` (what runs akm and gives up on it); on Windows a timed-out akm that has started `bun` and `node` children leaving nothing running |
| `real-hosts.test.ts` | The real Claude Code and the real Codex, started offline against this checkout's plugin (no login, no model call), the skills Codex lists for the plugin (the five commands among them), the trust hash Codex computes for each of its hooks, pinned because changing a hook asks every user to trust it again, and a subagent start on each, with a stand-in model on the machine (`model-stand-in.ts`): the first start stopped with the bundle's matching agents, and the named one started with its text and the rules (and, on Claude Code, its model). Skipped unless `claude` / `codex` is on `PATH`; the Windows CI job installs both from npm and adds them to `PATH`, and the Linux jobs (`tests.yml`, `release.yml`) install Codex the same way |
| `host-runtime.ts` | Not a test: what each host does to run a hook (Claude's exec form, Codex's per-platform command and shell), a PATH and environment that are right on Windows, and `itPosix` |
| `result-list.test.ts` | `akmResultList()` and every plugin read of a search or curate list (ref extraction, tool feedback, the proposed-quality warning, curated recall, the session bootstrap): each accepts `results`, `hits` and `items`, in that order of preference, and an empty list |
| `ref-extraction.test.ts` | `extractAkmRefs()` pattern matching: all ref shapes, edge cases |
| `ref-resolver-contract.test.ts` | Ref resolver contract: resolve + feedback integration |
| `opencode-eval-harness.test.ts` | Eval harness fixtures and score thresholds |
| `release-version.test.ts` | `scripts/release-version.ts`: the plugin release version derived from the akm version (0.11+ semver with the plugins' own patch, 0.10 monthly release numbers `0.10.YYMMNN[-stage]` with their own counter, retired 8-digit daily builds ignored and rejected, and the pinned ordering below them; the 0.9 `<akm_version><yyyymmddhhmm>` scheme), validation, and that no derived version is an 18-digit patch |
| `akm-availability.test.ts` | The plugin's bundled akm-cli: a missing one is reported through SessionStart context and the state log, never stderr, and nothing is installed; a healthy one ships the primer header and footer; against the akm-cli `claude/` declares (skipped unless `claude/`'s dependencies are installed) the hook runs the pinned version with no akm on PATH |

## AKM CLI resolution (audit #19)

`opencode-plugin.test.ts` — `describe("akm CLI availability")` — covers all three fallback
paths that `getBundledAkmCommand()` and `getResolvedAkmDetails()` exercise:

| Test | Path exercised |
| --- | --- |
| "uses a compatible AKM executable without attempting Bun auto-install" | `akm` on PATH (compatible version) |
| "falls back to ~/.local/bin/akm when PATH lookup fails" | `~/.local/bin/akm` user-local binary |
| "prefers ~/.config/opencode/node_modules/.bin/akm before user-local fallbacks" | `~/.config/opencode/node_modules/.bin/akm` (config-dir install) |
| "returns a compatibility error when only unsupported AKM versions are available" | No compatible candidate found → structured error |

The `moduleDir/node_modules/.bin/akm` path (the plugin's own bundled binary, first
candidate in `getBundledAkmCommand()`) is exercised indirectly: the mock filesystem
setup in `createPluginInput()` does not create that file, so the function falls through
to PATH candidates, matching normal dev-machine behavior. A direct
`getBundledAkmCommand()` unit test is not required because the function is a thin
`existsSync` + `readFileSync(package.json)` wrapper with no conditional logic beyond
file presence.

## Redaction patterns (audit #16)

`tests/redaction.test.ts` — unit tests for all patterns in `shared/redaction.ts`:

- Private key PEM blocks
- Bearer tokens
- GitHub tokens (gh[pousr]_* and github_pat_*)
- OpenAI API keys (sk-*)
- Slack tokens (xox[baprs]-*)
- Database connection strings (postgres://, mysql://, mongodb+srv://, redis://)
- AWS ARN structures with embedded 12-digit account IDs
- JWT-shaped tokens (eyJ header, three base64url segments)
- Env-assignment lines (KEY=VALUE) for sensitive key names
- JSON-like key:value pairs for password, secret, token, etc.
- High-entropy strings (opt-in via `plugins.redact.highEntropy`)

## Proposal cache invalidation (audit #15)

`tests/proposal-cache.test.ts` — verifies that `pendingProposalSummaryCache` is cleared
after `akm_proposal accept`, `akm_proposal reject`, and non-dry-run `akm_improve` so
the next `getPendingProposalCount()` call re-fetches from the CLI rather than returning
stale data.

## Windows

`.github/workflows/tests.yml` has a `windows` job (`windows-latest`) that runs the hook-side tests: `claude-plugin`, `codex-plugin`, `hook-commands`, `akm-availability` and the pure shared-module tests, then `real-hosts`. The OpenCode tests (both majors) and `fake-akm-contract` (which needs the `opencode/` dependencies and a POSIX shim) stay on Linux.

The fake akm installs an `akm.cmd` beside its extensionless sh script on Windows, as npm does for the real one, and `PATH` there holds only the test's bin directory, Bun's directory and the system directories, so `sh` (Git Bash) is not resolvable. Tests that write their own fake akm as a POSIX `sh` script, check POSIX mode bits or run `akm-hook.sh` are registered with `itPosix` (from `host-runtime.ts`), which skips them on Windows and puts that in the test's name. The Windows-capable tests above cover the same hook modes and akm calls.

## Settings in tests

The plugins read their settings from akm's `config.json`. `preload.ts` (registered in the root `bunfig.toml`) points `AKM_CONFIG_DIR` at an empty directory for every test process, so nothing reads a developer's own file. A test that needs settings calls `makeConfigDir({ plugins: { ... } })` (from `host-runtime.ts`) and passes the directory as `AKM_CONFIG_DIR` to the process it starts, or sets it before building an in-process plugin. The hook tests run with akm's learning switch off (`LEARNING_OFF`) unless a case passes a config of its own.

## Candidate core include acceptance

`AKM_INCLUDE_CORE_ROOT=/path/to/akm bun test tests/include-core-integration.test.ts` runs the native V2 plugin with a local candidate core in isolated storage. It verifies that `metadata.akm.project` selects effective project includes for startup/prompt recall and explicit search/curate, and that explicit tool selectors override them. It leaves dependency pins unchanged and skips when the candidate path is absent.
