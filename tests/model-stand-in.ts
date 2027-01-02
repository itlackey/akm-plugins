// A stand-in for a model provider, for the tests that run a real agent program through a subagent start
// (real-hosts.test.ts). It plays one fixed caller: it starts a subagent with no bundle agent named, and when the
// answer lists bundle agents it starts the subagent again as the first one listed. Every other request, the
// subagent's own included, is answered "ok". It keeps each request it was sent, as text, for the test to read.

export const CALLER_PROMPT = "STAND-IN-CALLER start a subagent"
export const BRIEF = "STAND-IN-BRIEF Review the diff of the last commit for correctness and missing tests. Report findings."

/** `anthropic`: the Messages API Claude Code calls. `responses`: the Responses API Codex calls. */
export type StandInApi = "anthropic" | "responses"
export type ModelStandIn = {
  url: string
  /** Each model request so far: whether it came from the caller or from a subagent given BRIEF, and all its text. */
  requests: Array<{ from: "caller" | "subagent" | "other"; model: string; text: string }>
  stop: () => void
}

type ToolCall = { name: string; input: Record<string, unknown> }

/** The caller's next tool call given everything it was sent so far; null when it has nothing more to start. */
function nextCall(api: StandInApi, text: string, results: string[]): ToolCall | null {
  const tool = api === "anthropic" ? "Agent" : "spawn_agent"
  const start = (type?: string): ToolCall =>
    api === "anthropic"
      ? { name: tool, input: { description: "review", prompt: BRIEF, subagent_type: type ?? "general-purpose" } }
      : { name: tool, input: { message: BRIEF, ...(type ? { agent_type: type } : {}) } }
  if (results.length === 0) return start()
  const last = results.at(-1) ?? ""
  const offered = /- (agents\/[\w/-]+):/.exec(last)?.[1]
  if (results.length === 1 && offered) return start(offered)
  // Codex ends the run when the caller does, so the caller waits for the subagent it started.
  const agentId = api === "responses" && !text.includes("wait_agent") ? /agent_id[^0-9a-f]+([0-9a-f-]{20,})/.exec(last)?.[1] : undefined
  return agentId ? { name: "wait_agent", input: { targets: [agentId], timeout_ms: 20_000 } } : null
}

function anthropicAnswer(model: string, call: ToolCall | null, id: number): string {
  const block = call ? { type: "tool_use", id: `toolu_standin${id}`, name: call.name, input: {} } : { type: "text", text: "" }
  const delta = call ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) } : { type: "text_delta", text: "ok" }
  const events = [
    { type: "message_start", message: { id: `msg_standin${id}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
}

function responsesAnswer(call: ToolCall | null, namespace: string | undefined, id: number): string {
  const item = call
    ? { type: "function_call", id: `fc_standin${id}`, call_id: `call_standin${id}`, name: call.name, ...(namespace ? { namespace } : {}), arguments: JSON.stringify(call.input), status: "completed" }
    : { type: "message", id: `msg_standin${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }
  const usage = { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 }
  const events: Array<[string, Record<string, unknown>]> = [
    ["response.created", { response: { id: `resp_standin${id}`, status: "in_progress", output: [] } }],
    ["response.output_item.added", { output_index: 0, item }],
    ["response.output_item.done", { output_index: 0, item }],
    ["response.completed", { response: { id: `resp_standin${id}`, status: "completed", output: [item], usage } }],
  ]
  return events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`).join("")
}

export function startModelStandIn(api: StandInApi): ModelStandIn {
  const requests: ModelStandIn["requests"] = []
  const endpoint = api === "anthropic" ? "/messages" : "/responses"
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(request) {
      const body = (await request.json().catch(() => ({}))) as Record<string, any>
      if (!new URL(request.url).pathname.endsWith(endpoint)) return Response.json({})
      const turns: any[] = (api === "anthropic" ? body.messages : body.input) ?? []
      const text = JSON.stringify([body.system ?? body.instructions ?? "", turns])
      const from = text.includes(CALLER_PROMPT) ? "caller" : text.includes("STAND-IN-BRIEF") ? "subagent" : "other"
      const id = requests.push({ from, model: String(body.model ?? ""), text })
      const results =
        api === "anthropic"
          ? turns.flatMap((turn) => (Array.isArray(turn.content) ? turn.content : [])).filter((part: any) => part?.type === "tool_result").map((part: any) => JSON.stringify(part.content))
          : turns.filter((turn) => turn?.type === "function_call_output").map((turn) => JSON.stringify(turn.output))
      const call = from === "caller" ? nextCall(api, text, results) : null
      if (api === "responses") {
        // Newer Codex groups its subagent tools under a namespace, and a call names it.
        const namespace = JSON.stringify(body.tools ?? []).includes("multi_agent_v1") ? "multi_agent_v1" : undefined
        return new Response(responsesAnswer(call, namespace, id), { headers: { "content-type": "text/event-stream" } })
      }
      if (body.stream) return new Response(anthropicAnswer(String(body.model ?? "stand-in"), call, id), { headers: { "content-type": "text/event-stream" } })
      return Response.json({ id: `msg_standin${id}`, type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } })
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) }
}
