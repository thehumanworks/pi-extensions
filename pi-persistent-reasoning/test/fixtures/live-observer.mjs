// Loaded only by the opt-in live test. No filesystem, shell or network tools for the model.
import { writeFileSync } from "node:fs";
import { Type } from "typebox";

export default function observer(pi) {
  const compact = process.env.TEST_COMPACT === "1";
  const chatgpt = process.env.TEST_ROUTE === "chatgpt";
  const portable = !chatgpt && process.env.TEST_MODEL === "gpt-6.2-sol";
  const local = chatgpt || portable;
  let checkpoint;
  let cutoff;
  const stats = { requests: 0, tools: 0, replay: false, deadline: false, valid: true, compacted: false, answers: 0, runs: 0, checks: [] };
  // Persist only counters and protocol status, including when the parent
  // times out before agent_settled. Never write headers, prompts or responses.
  function save(stage) {
    writeFileSync("observations.json", JSON.stringify({ ...stats, stage }));
  }
  pi.on("after_provider_response", ({ status }) => {
    stats.httpStatus = status;
    save("response headers");
  });
  function checkDeadline(value) {
    if (!Number.isFinite(value) || (cutoff !== undefined && value !== cutoff)) stats.valid = false;
    cutoff = value;
    stats.deadline = Number.isFinite(value);
  }
  pi.on("agent_start", () => { stats.runs++; save("started"); });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    if (message.stopReason === "stop") stats.answers++;
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      stats.failure = message.stopReason;
      const category = /timeout|timed out|connection|stream|rate limit|overloaded|invalid request|server error|quota|context length|abort/i;
      stats.category = message.errorMessage?.match(category)?.[0] ?? "unknown";
    }
    save(message.stopReason);
  });
  pi.on("tool_execution_end", ({ toolName, result, isError, durationMs }) => {
    if (isError) stats.toolError = true;
    if (toolName !== "persistent_check") return;
    const { model, probability, decision } = result.details ?? {};
    stats.checks.push({ model, probability, decision, durationMs });
    save("check result");
    if (isError) stats.valid = false;
  });
  pi.registerTool({
    name: "test_value",
    label: "Read test value",
    description: "Return the short synthetic test value.",
    parameters: Type.Object({}),
    async execute() {
      stats.tools++;
      return { content: [{ type: "text", text: process.env.TEST_VALUE }], details: {} };
    },
  });
  pi.on("before_provider_request", ({ payload }, ctx) => {
    stats.requests++;
    save("request");
    const hostedClock = payload.tools?.some(t => t.type === "clock");
    const persistent = payload.reasoning?.experimental?.persistent;
    const serverCompaction = payload.context_management?.some(t => t.type === "compaction");
    const wrongRoute = local
      ? hostedClock || persistent || serverCompaction
      : !hostedClock || persistent?.deadline !== "24h" || !serverCompaction || payload.reasoning?.effort;
    if (stats.requests > 3 || ctx.model?.baseUrl !== "https://api.openai.com/v1" ||
        payload.model !== process.env.TEST_MODEL || ctx.modelRegistry.isUsingOAuth(ctx.model) !== chatgpt || wrongRoute) {
      stats.valid = false;
      ctx.abort();
      return;
    }
    const result = payload.input.some(item => item.type === "function_call_output" &&
      JSON.stringify(item.output)?.includes(process.env.TEST_VALUE));
    if (local) {
      const input = JSON.stringify(payload.input);
      checkDeadline(Date.parse(input.match(/Deadline \(UTC\) (\S+?Z)/)?.[1] ?? ""));
      stats.replay ||= result;
      if (input.includes("Final verification.")) stats.valid = false;
      if (portable && stats.requests === 1) {
        const tools = [...(payload.tools ?? []), ...payload.input.flatMap(item => item.tools ?? [])];
        stats.offered = tools.map(tool => tool.name);
        if (process.env.TEST_REQUIRE_CHECK === "1") {
          // Exercise the classifier even when a model would take a shortcut.
          if (!stats.offered.includes("persistent_check")) {
            stats.valid = false;
            ctx.abort();
            return;
          }
          return { ...payload, tool_choice: { type: "function", name: "persistent_check" }, parallel_tool_calls: false };
        }
      }
      return;
    }
    if (stats.requests > 1) {
      stats.compacted = Boolean(checkpoint && payload.input[0]?.type === "compaction" &&
        payload.input[0].encrypted_content === checkpoint);
      stats.replay = result && (stats.compacted || payload.input.some(item => item.type === "reasoning_deadline"));
    }
    return {
      ...payload,
      ...(compact ? { context_management: [{ type: "compaction", compact_threshold: 4096 }] } : {}),
      max_output_tokens: compact ? 2048 : 1024,
    };
  });
  pi.on("provider_stream_event", ({ data }) => {
    if (local) return;
    const items = data.type === "response.output_item.done" ? [data.item] : data.response?.output ?? [];
    for (const item of items) {
      if (item.type === "compaction") checkpoint = item.encrypted_content;
      if (item.type === "reasoning_deadline") checkDeadline(Date.parse(item.deadline));
    }
  });
  pi.on("agent_settled", () => save("settled"));
}
