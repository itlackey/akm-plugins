import { describe, expect, test } from "bun:test"
import { type SubagentStart, decideSubagentStart } from "../claude/shared/subagent-start"

// The decision every plugin makes when its program is about to start a subagent. `run` stands in for the akm CLI:
// it answers with what akm prints, and "" for a call that failed.

const BRIEF = "Review the diff of the last commit for correctness and missing tests. Report findings."
const REVIEWER = {
  type: "agent",
  ref: "agents/code-review-expert",
  description: "Reviews a code change.",
  prompt: "\n# Code Review Expert\n\nYou review one change.\n",
  modelHint: "balanced",
}
const HITS = {
  hits: [
    { ref: "agents/code-review-expert", type: "agent", description: "Reviews a code change." },
    { ref: "team//agents/coding/task-worker", type: "agent", description: "Does one well-scoped coding task." },
  ],
}
const ALIASES = { harness: "claude", platform: "claude", aliases: { fast: "haiku", balanced: "sonnet", reasoning: "opus", mine: null } }

type Answers = { show?: Record<string, unknown>; search?: unknown; models?: unknown }

function akm(answers: Answers) {
  const calls: string[][] = []
  const run = async (args: string[]) => {
    calls.push(args)
    const verb = args[0]
    if (verb === "show") return answers.show?.[args.at(-1) ?? ""] ? JSON.stringify(answers.show[args.at(-1) ?? ""]) : ""
    if (verb === "search") return answers.search === undefined ? "" : JSON.stringify(answers.search)
    if (verb === "models") return answers.models === undefined ? "" : JSON.stringify(answers.models)
    return ""
  }
  return { run, calls, ran: (verb: string) => calls.filter((call) => call[0] === verb) }
}

const host = (answered = new Set<string>()) => ({ harness: "claude", typeField: "subagent_type", answered })
const start = (over: Partial<SubagentStart> = {}): SubagentStart => ({ type: "", brief: BRIEF, model: "", ...over })

describe("a start that names a bundle agent", () => {
  test("becomes that agent: its text, then the brief, on the model its alias means here", async () => {
    const cli = akm({ show: { "agents/code-review-expert": REVIEWER }, models: ALIASES })

    const decision = await decideSubagentStart(cli.run, start({ type: "agents/code-review-expert" }), host())

    expect(decision).toEqual({ kind: "agent", brief: `# Code Review Expert\n\nYou review one change.\n\n# Task\n\n${BRIEF}`, model: "sonnet" })
    expect(cli.ran("models")).toEqual([["models", "--harness", "claude", "--format", "json", "-q"]])
    expect(cli.ran("search")).toEqual([])
  })

  test("the brief it was given is not stopped when the caller sends it again", async () => {
    // Claude Code in auto mode does not run a call a hook changed: it has the caller send the changed call itself.
    const cli = akm({ show: { "agents/code-review-expert": REVIEWER }, search: HITS, models: ALIASES })
    const session = host()
    const first = await decideSubagentStart(cli.run, start({ type: "agents/code-review-expert" }), session)
    if (first.kind !== "agent") throw new Error("expected the agent")

    const again = await decideSubagentStart(cli.run, start({ type: "general-purpose", brief: first.brief, model: "sonnet" }), session)

    expect(again).toEqual({ kind: "proceed" })
    expect(cli.ran("search")).toEqual([])
  })

  test("it becomes the agent even when the session's record cannot be written", async () => {
    const cli = akm({ show: { "agents/code-review-expert": REVIEWER }, models: ALIASES })
    const unwritable = { has: () => false, add: () => { throw new Error("EROFS") } }

    const decision = await decideSubagentStart(cli.run, start({ type: "agents/code-review-expert" }), { ...host(), answered: unwritable })

    expect(decision.kind).toBe("agent")
  })

  test("the type goes to akm as text, whatever it starts with", async () => {
    const cli = akm({ search: { hits: [] } })

    await decideSubagentStart(cli.run, start({ type: "-drafts/agent" }), host())

    expect(cli.ran("show")).toEqual([["show", "--format", "json", "-q", "--", "-drafts/agent"]])
  })

  test("a model the caller set is left alone", async () => {
    const cli = akm({ show: { "agents/code-review-expert": REVIEWER }, models: ALIASES })

    const decision = await decideSubagentStart(cli.run, start({ type: "agents/code-review-expert", model: "opus" }), host())

    expect(decision).toMatchObject({ kind: "agent", model: null })
    expect(cli.ran("models")).toEqual([])
  })

  test("a model that is not an alias is a model name, and is passed as written", async () => {
    const cli = akm({ show: { "agents/x": { ...REVIEWER, modelHint: "opus" } }, models: ALIASES })

    expect(await decideSubagentStart(cli.run, start({ type: "agents/x" }), host())).toMatchObject({ kind: "agent", model: "opus" })
  })

  test("no model is passed for an alias the harness has none for, an agent that names none, or an akm that cannot say", async () => {
    const unmapped = akm({ show: { "agents/x": { ...REVIEWER, modelHint: "mine" } }, models: ALIASES })
    const unnamed = akm({ show: { "agents/x": { ...REVIEWER, modelHint: undefined } }, models: ALIASES })
    const silent = akm({ show: { "agents/x": REVIEWER } })

    expect(await decideSubagentStart(unmapped.run, start({ type: "agents/x" }), host())).toMatchObject({ kind: "agent", model: null })
    expect(await decideSubagentStart(unnamed.run, start({ type: "agents/x" }), host())).toMatchObject({ kind: "agent", model: null })
    expect(unnamed.ran("models")).toEqual([])
    expect(await decideSubagentStart(silent.run, start({ type: "agents/x" }), host())).toMatchObject({ kind: "agent", model: null })
  })

  test("a program whose subagent tool takes no model is not asked about one", async () => {
    const cli = akm({ show: { "agents/code-review-expert": REVIEWER }, models: ALIASES })

    const decision = await decideSubagentStart(cli.run, start({ type: "agents/code-review-expert" }), { ...host(), harness: null })

    expect(decision).toMatchObject({ kind: "agent", model: null })
    expect(cli.ran("models")).toEqual([])
  })

  test("an asset that is not an agent is not used as one", async () => {
    const cli = akm({ show: { "rules/coding": { type: "rule", ref: "rules/coding", content: "Be careful." } }, search: HITS })

    const decision = await decideSubagentStart(cli.run, start({ type: "rules/coding" }), host())

    expect(decision.kind).toBe("stop")
  })
})

describe("a first attempt that names no bundle agent", () => {
  test("is stopped, and the caller is given the matches and how to use one", async () => {
    const cli = akm({ search: HITS })
    const answered = new Set<string>()

    const decision = await decideSubagentStart(cli.run, start({ type: "general-purpose" }), host(answered))

    expect(decision).toEqual({
      kind: "stop",
      reason: [
        "AKM has agents that may fit this task:",
        "- agents/code-review-expert: Reviews a code change.",
        "- team//agents/coding/task-worker: Does one well-scoped coding task.",
        "If one fits, start the subagent again with its ref as the subagent_type: its instructions are added for you. If none fits, start it again exactly as before.",
      ].join("\n"),
    })
    expect(answered.has(BRIEF)).toBe(true)
  })

  test("akm is searched for agents with the opening of the brief, as text", async () => {
    const cli = akm({ search: HITS })
    const long = `- ${"review ".repeat(60)}`

    await decideSubagentStart(cli.run, start({ brief: long }), host())

    expect(cli.ran("search")).toEqual([["search", "--type", "agent", "--limit", "3", "--detail", "agent", "--format", "json", "-q", "--", long.slice(0, 150)]])
    expect(cli.ran("show")).toEqual([])
  })

  test("a result with no ref cannot be named, and is not offered", async () => {
    const cli = akm({ search: { hits: [{ type: "agent", description: "No ref." }, HITS.hits[0]] } })

    const decision = await decideSubagentStart(cli.run, start(), host())

    expect(decision.kind === "stop" && decision.reason.split("\n").filter((line) => line.startsWith("- "))).toEqual(["- agents/code-review-expert: Reviews a code change."])
  })
})

describe("a start that goes through untouched", () => {
  test("the same brief again in the session: akm is not searched a second time", async () => {
    const cli = akm({ search: HITS })
    const answered = new Set<string>()
    await decideSubagentStart(cli.run, start(), host(answered))

    const again = await decideSubagentStart(cli.run, start(), host(answered))

    expect(again).toEqual({ kind: "proceed" })
    expect(cli.ran("search")).toHaveLength(1)
  })

  test("a reworded brief is a new brief", async () => {
    const cli = akm({ search: HITS })
    const answered = new Set<string>()
    await decideSubagentStart(cli.run, start(), host(answered))

    expect((await decideSubagentStart(cli.run, start({ brief: `${BRIEF} Be brief.` }), host(answered))).kind).toBe("stop")
  })

  test("akm has no agent for it, or could not be asked: nothing is remembered", async () => {
    for (const answers of [{ search: { hits: [] } }, {}]) {
      const answered = new Set<string>()

      expect(await decideSubagentStart(akm(answers).run, start(), host(answered))).toEqual({ kind: "proceed" })
      expect(answered.size).toBe(0)
    }
  })

  test("a start with no brief", async () => {
    const cli = akm({ search: HITS })

    expect(await decideSubagentStart(cli.run, start({ brief: "  " }), host())).toEqual({ kind: "proceed" })
    expect(cli.calls).toEqual([])
  })
})
