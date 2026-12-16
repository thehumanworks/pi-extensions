// Test-only Pi extension. Intercept SDK fetch after Pi installs its HTTP dispatcher.
// Children run with a fresh home and synthetic credentials.
import { appendFileSync } from "node:fs";
import { rollover } from "./rollover.mjs";

function chatgptOutput(n) {
  const useClock = process.env.SCENARIO === "clock-oauth";
  if (useClock && n === 1) {
    return [{ type: "function_call", id: "fc_clock", call_id: "call_clock", name: "persistent_clock", status: "completed", arguments: "{}" }];
  }
  const text = "verified";
  return [{ type: "message", id: "msg_" + n, role: "assistant", phase: "final_answer", status: "completed",
    content: [{ type: "output_text", text, annotations: [] }] }];
}

function nativeOutput(n) {
  return n === 1 ? [
    { type: "reasoning_deadline", id: "rd_1", deadline: new Date(Date.now() + 86400000).toISOString(), reason: "activated" },
    { type: "current_time_reminder", id: "ctr_1", current_time: new Date().toISOString() },
    { type: "reasoning", id: "rs_1", encrypted_content: "test-ciphertext", summary: [] },
    { type: "clock_call", id: "cc_1", call_id: "clock_1" },
    { type: "clock_call_output", id: "cco_1", call_id: "clock_1", output: new Date().toISOString() },
    { type: "message", id: "msg_1", role: "assistant", phase: "commentary", status: "completed",
      content: [{ type: "output_text", text: "Checking", annotations: [] }] },
    { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", status: "completed",
      arguments: '{ "path": "evidence.txt" }' },
  ] : [
    { type: "message", id: "msg_2", role: "assistant", phase: "final_answer", status: "completed",
      content: [{ type: "output_text", text: "verified", annotations: [] }] },
  ];
}

function responses(n, chatgpt) {
  const id = "resp_" + n;
  const expired = process.env.SCENARIO === "expired";
  const output = expired ? [] : chatgpt ? chatgptOutput(n) : nativeOutput(n);
  if (n === 1 && process.env.SCENARIO.startsWith("compact-")) {
    output.splice(-1, 0,
      { type: "compaction", id: "cp_1", encrypted_content: "encrypted-window" },
      { type: "configuration_update", text: { format: { type: "text" } } },
      { ...output[0], id: "rd_2" });
  }
  // Report the pre-compaction charge above Pi's threshold. A second local
  // summary would race a checkpoint the server has already produced.
  const usage = n === 1 && process.env.SCENARIO.startsWith("compact-")
    ? { input_tokens: 124000, output_tokens: 100, total_tokens: 124100 } : undefined;
  if (n === 3 && process.env.SCENARIO.endsWith("follow-up")) {
    output[0].id = "msg_3";
    output.unshift({ type: "reasoning_deadline", id: "rd_3",
      deadline: new Date(Date.now() + 86400000).toISOString(), reason: "turn_start" });
  }
  const status = expired ? "incomplete" : "completed";
  const incomplete_details = expired ? { reason: "reasoning_deadline_exceeded" } : undefined;
  return [
    { type: "response.created", response: { id, status: "in_progress" } },
    ...output.map((item, output_index) => ({ type: "response.output_item.done", item, output_index })),
    { type: "response." + status, response: { id, status, output, incomplete_details, usage } },
  ];
}

function completions(n) {
  if (process.env.SCENARIO.startsWith("portable-check") && n === 1) {
    const args = { criterion: "Totals reconcile", evidence: "Rows total 102, report says 100", nextCheck: "Recalculate refunds" };
    const tool = { index: 0, type: "function", id: "check_1", function: { name: "persistent_check", arguments: JSON.stringify(args) } };
    return [{ id: "check", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [tool] }, finish_reason: "tool_calls" }] }];
  }
  if (process.env.SCENARIO === "portable-clock" && n === 1) {
    const tool = { index: 0, type: "function", id: "wait_1", function: { name: "persistent_clock", arguments: "{}" } };
    const delta = { role: "assistant", tool_calls: [tool] };
    return [{ id: "clock", choices: [{ index: 0, delta, finish_reason: "tool_calls" }] }];
  }
  const delta = { role: "assistant", content: "verified" };
  return [{ id: "completion_" + n, choices: [{ index: 0, delta, finish_reason: "stop" }] }];
}

function anthropic(n) {
  return [
    { type: "message_start", message: { type: "message", id: "msg_" + n, role: "assistant", content: [],
      model: "claude", usage: { input_tokens: 30, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "verified" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ];
}

export default function fixture(pi) {
  let calls = 0;
  const scenario = process.env.SCENARIO;
  if (scenario === "portable-check-gemini") {
    // Neither pinned catalog has this classifier. Simulate a future Pi registration
    // without assuming an upstream Google URL or inventing a network protocol.
    pi.registerProvider("google", {
      baseUrl: "https://fixture.invalid/google", apiKey: "fixture-google",
      models: [{ id: "gemini-decision-2", name: "Decision fixture", type: "classifier", api: "fixture-decision",
        input: ["text"], contextWindow: 64000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      classifiers: { "fixture-decision": {
        async classify(model, context) {
          appendFileSync("decisions.jsonl", JSON.stringify({ body: { model: model.id, ...context } }) + "\n");
          return { model: model.id, api: model.api, provider: model.provider, timestamp: Date.now(),
            answers: { proceed: { type: "bool", probability: 1 } }, stopReason: "stop" };
        },
      } },
    });
  }
  const pressure = scenario.startsWith("rollover") ? rollover(scenario) : undefined;
  pi.on("agent_start", () => appendFileSync("events", "run\n"));
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant" && message.stopReason === "stop") appendFileSync("events", "answer\n");
  });
  pi.on("agent_settled", () => {
    if (scenario.endsWith("follow-up") && calls === 2) pi.sendUserMessage("New user task");
  });
  pi.on("tool_execution_start", ({ toolName }) => appendFileSync("executed", toolName + "\n"));
  globalThis.fetch = async (url, options) => {
    const endpoint = String(url);
    if (endpoint === "https://api.typesafe.ai/v1/systemone") {
      const authMatches = new Headers(options.headers).get("authorization") === "Bearer fixture-jev";
      appendFileSync("decisions.jsonl", JSON.stringify({ authMatches, body: JSON.parse(options.body) }) + "\n");
      return Response.json({ answers: { proceed: { type: "noul", noul: 1 } } });
    }
    if (endpoint === "https://api.openai.com/v1/decisions") {
      const authMatches = new Headers(options.headers).get("authorization") === "Bearer sk-fixture";
      appendFileSync("decisions.jsonl", JSON.stringify({ authMatches, body: JSON.parse(options.body) }) + "\n");
      if (scenario === "portable-check-error") return Response.json({ error: "test" }, { status: 503 });
      return Response.json({ answers: [{ name: "proceed", type: "predicate",
        probability: scenario === "portable-check-stop" ? 0 : 1 }] });
    }
    const openai = endpoint === "https://api.openai.com/v1/responses";
    const claude = endpoint.startsWith("https://api.anthropic.com/v1/messages");
    if (!openai && !claude && endpoint !== "https://fixture.invalid/v1/chat/completions") throw new Error("Offline test");
    if (++calls > (pressure ? 7 : 3)) throw new Error("Unexpected continuation");
    const expected = scenario.endsWith("oauth") ? "fixture-oauth" : "sk-fixture";
    const authorization = new Headers(options.headers).get("authorization");
    const chatgpt = authorization === "Bearer fixture-oauth";
    const authMatches = authorization === "Bearer " + expected;
    const body = JSON.parse(options.body);
    appendFileSync("requests.jsonl", JSON.stringify({ authMatches, body }) + "\n");
    if (chatgpt && body.tools?.some(tool => tool.type === "clock")) {
      return Response.json({ detail: "Unsupported tool type: clock" }, { status: 400 });
    }
    if (scenario === "denied-oauth") return Response.json({ detail: "ChatGPT plan unavailable" }, { status: 403 });
    const events = pressure ? await pressure(body, options.signal) :
      openai ? responses(calls, chatgpt) : claude ? anthropic(calls) : completions(calls);
    const sse = events.map(event => (claude ? "event: " + event.type + "\n" : "") + "data: " + JSON.stringify(event) + "\n\n").join("");
    return new Response(claude ? sse : sse + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  };
}
