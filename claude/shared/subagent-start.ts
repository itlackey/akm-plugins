/**
 * What happens when a program is about to start a subagent. One implementation for the
 * Claude/Codex hook and both OpenCode plugins; each adapts the decision to its program's hook.
 *
 * The bundle's agents are found the way every other asset is: akm is searched, the calling agent
 * reads the matches and picks one by its ref, and `akm show` gives that agent's text. The plugin
 * chooses nothing. It runs the search at the moment the subagent starts, and turns a ref the
 * caller named into the agent.
 */
import { akmResultList } from "./result-list"
import { type BootstrapRun, parseJson } from "./session-bootstrap"

/** The opening of the brief that akm is searched with. */
const QUERY_CHARS = 150
const MATCH_LIMIT = 3

export type SubagentStart = {
  /** The subagent type the caller named; "" when it named none. */
  type: string
  brief: string
  /** The model the caller set; "" when it set none. */
  model: string
}

export type SubagentHost = {
  /**
   * The akm platform of this program (`claude`, `codex`, `opencode`): its model aliases are the ones that apply.
   * Null when the program's subagent tool takes no model.
   */
  harness: string | null
  /** The name of the subagent tool's type field, for the words given to the caller. */
  typeField: string
  /** The briefs already dealt with in this session: stopped once, or built from a ref. A start with one goes through. */
  answered: { has(brief: string): boolean; add(brief: string): void }
}

export type SubagentDecision =
  /** Start it as the caller asked. */
  | { kind: "proceed" }
  /** Do not start it: the caller is given `reason`, and starts again. */
  | { kind: "stop"; reason: string }
  /** Start the program's generic worker with `brief`, and on `model` unless it is null (then as the caller asked). */
  | { kind: "agent"; brief: string; model: string | null }

/** `run` invokes the akm CLI and returns its stdout, "" when the call failed: then the start proceeds as asked. */
export async function decideSubagentStart(run: BootstrapRun, start: SubagentStart, host: SubagentHost): Promise<SubagentDecision> {
  // Codex's subagent tool can carry its task as `items` and no text: there is nothing to search with.
  if (!start.brief.trim()) return { kind: "proceed" }

  if (start.type) {
    // akm says whether the type is one of its agents; the plugin does not judge what a ref looks like.
    const shown = parseJson(await run(["show", "--format", "json", "-q", "--", start.type]))
    if (shown?.type === "agent" && typeof shown.prompt === "string" && shown.prompt.trim()) {
      const model = start.model || host.harness === null || typeof shown.modelHint !== "string" || !shown.modelHint ? null : await modelOn(run, host.harness, shown.modelHint)
      const brief = `${shown.prompt.trim()}\n\n# Task\n\n${start.brief}`
      // The agent is chosen: this brief is not one to search for. Claude Code in auto mode has the caller send it again.
      // A record that cannot be written costs that caller one stop; it does not cost the agent.
      try {
        host.answered.add(brief)
      } catch {}
      return { kind: "agent", brief, model }
    }
  }

  if (host.answered.has(start.brief)) return { kind: "proceed" }

  const found = parseJson(await run(["search", "--type", "agent", "--limit", String(MATCH_LIMIT), "--detail", "agent", "--format", "json", "-q", "--", start.brief.slice(0, QUERY_CHARS)]))
  const matches: string[] = []
  for (const hit of akmResultList(found) as Array<{ ref?: unknown; description?: unknown } | null>) {
    if (typeof hit?.ref !== "string" || !hit.ref) continue
    const description = typeof hit.description === "string" ? hit.description.replace(/\s+/g, " ").trim() : ""
    matches.push(description ? `- ${hit.ref}: ${description}` : `- ${hit.ref}`)
  }
  if (matches.length === 0) return { kind: "proceed" }

  host.answered.add(start.brief)
  return {
    kind: "stop",
    reason: [
      "AKM has agents that may fit this task:",
      ...matches,
      `If one fits, start the subagent again with its ref as the ${host.typeField}: its instructions are added for you. If none fits, start it again exactly as before.`,
    ].join("\n"),
  }
}

/**
 * The model `requested` (an agent's `model`) means on this program, from the aliases akm reports for it; null when
 * the program is left to pick its own. A name akm does not list as an alias is a model name, and is used as written:
 * a program that does not have it refuses the start and says so, as it does for `akm run`.
 */
async function modelOn(run: BootstrapRun, harness: string, requested: string): Promise<string | null> {
  const aliases = parseJson(await run(["models", "--harness", harness, "--format", "json", "-q"]))?.aliases
  if (!aliases || typeof aliases !== "object") return null
  if (!Object.hasOwn(aliases, requested)) return requested
  const model = (aliases as Record<string, unknown>)[requested]
  return typeof model === "string" && model ? model : null
}
