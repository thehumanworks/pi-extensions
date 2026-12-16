// Loaded only by the opt-in live test. No filesystem, shell or network tools for the model.
import { writeFileSync } from "node:fs";
import { Type } from "typebox";

export default function observer(pi) {
  const compact = process.env.TEST_COMPACT === "1";
  const chatgpt = process.env.TEST_ROUTE === "chatgpt";
  let checkpoint;
  let cutoff;
  const stats = { requests: 0, tools: 0, replay: false, deadline: false, valid: true, compacted: false, answers: 0, runs: 0 };
  function checkDeadline(value) {
    if (!Number.isFinite(value) || (cutoff !== undefined && value !== cutoff)) stats.valid = false;
    cutoff = value;
    stats.deadline = Number.isFinite(value);
  }
  pi.on("agent_start", () => stats.runs++);
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant" && message.stopReason === "stop") stats.answers++;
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
    const hostedClock = payload.tools?.some(t => t.type === "clock");
    const persistent = payload.reasoning?.experimental?.persistent;
    const serverCompaction = payload.context_management?.some(t => t.type === "compaction");
    const wrongRoute = chatgpt
      ? hostedClock || persistent || serverCompaction
      : !hostedClock || persistent?.deadline !== "24h" || !serverCompaction || payload.reasoning?.effort;
    if (stats.requests > 3 || ctx.model?.baseUrl !== "https://api.openai.com/v1" ||
        payload.model !== "gpt-6.3-astra" || ctx.modelRegistry.isUsingOAuth(ctx.model) !== chatgpt || wrongRoute) {
      stats.valid = false;
      ctx.abort();
      return;
    }
    const result = payload.input.some(item => item.type === "function_call_output" &&
      JSON.stringify(item.output)?.includes(process.env.TEST_VALUE));
    if (chatgpt) {
      const input = JSON.stringify(payload.input);
      checkDeadline(Date.parse(input.match(/Deadline \(UTC\) (\S+?Z)/)?.[1] ?? ""));
      stats.replay ||= result;
      if (input.includes("Final verification.")) stats.valid = false;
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
    if (chatgpt) return;
    const items = data.type === "response.output_item.done" ? [data.item] : data.response?.output ?? [];
    for (const item of items) {
      if (item.type === "compaction") checkpoint = item.encrypted_content;
      if (item.type === "reasoning_deadline") checkDeadline(Date.parse(item.deadline));
    }
  });
  pi.on("agent_settled", () => writeFileSync("observations.json", JSON.stringify(stats)));
}
