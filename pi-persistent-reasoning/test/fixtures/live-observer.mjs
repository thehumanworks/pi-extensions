// Loaded only by the opt-in live test. No filesystem, shell or network tools for the model.
import { writeFileSync } from "node:fs";
import { Type } from "typebox";

export default function observer(pi) {
  const compact = process.env.TEST_COMPACT === "1";
  let checkpoint;
  let cutoff;
  const stats = { requests: 0, tools: 0, replay: false, deadline: false, valid: true, compacted: false };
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
    if (stats.requests > 3 || ctx.model?.baseUrl !== "https://api.openai.com/v1" ||
        payload.model !== "gpt-6.3-astra" || payload.reasoning?.experimental?.persistent?.deadline !== "24h" ||
        payload.reasoning?.effort || !payload.context_management?.some(t => t.type === "compaction") ||
        !payload.tools?.some(t => t.type === "clock")) {
      stats.valid = false;
      ctx.abort();
      return;
    }
    if (stats.requests > 1) {
      stats.compacted = Boolean(checkpoint && payload.input[0]?.type === "compaction" &&
        payload.input[0].encrypted_content === checkpoint);
      stats.replay = (stats.compacted || payload.input.some(item => item.type === "reasoning_deadline")) &&
        payload.input.some(item => item.type === "function_call_output");
    }
    return {
      ...payload,
      ...(compact ? { context_management: [{ type: "compaction", compact_threshold: 4096 }] } : {}),
      ...(ctx.modelRegistry.isUsingOAuth(ctx.model) ? {} : { max_output_tokens: compact ? 2048 : 1024 }),
    };
  });
  pi.on("provider_stream_event", ({ data }) => {
    const items = data.type === "response.output_item.done" ? [data.item] : data.response?.output ?? [];
    for (const item of items) {
      if (item.type === "compaction") checkpoint = item.encrypted_content;
      if (item.type !== "reasoning_deadline") continue;
      const value = Date.parse(item.deadline);
      if (cutoff !== undefined && value !== cutoff) stats.valid = false;
      cutoff = value;
      stats.deadline = Number.isFinite(value);
    }
  });
  pi.on("agent_settled", () => writeFileSync("observations.json", JSON.stringify(stats)));
}
