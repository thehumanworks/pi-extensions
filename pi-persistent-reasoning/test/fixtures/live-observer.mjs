// Loaded only by the opt-in live test. No filesystem, shell or network tools for the model.
import { writeFileSync } from "node:fs";
import { Type } from "typebox";

export default function observer(pi) {
  const stats = { requests: 0, tools: 0, replay: false, deadline: false, valid: true };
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
        payload.reasoning?.effort || !payload.tools?.some(t => t.type === "clock")) {
      stats.valid = false;
      ctx.abort();
      return;
    }
    if (stats.requests > 1) {
      stats.replay = payload.input.some(item => item.type === "reasoning_deadline") &&
        payload.input.some(item => item.type === "function_call_output");
    }
    if (!ctx.modelRegistry.isUsingOAuth(ctx.model)) return { ...payload, max_output_tokens: 1024 };
  });
  pi.on("provider_stream_event", ({ data }) => {
    const items = data.type === "response.output_item.done" ? [data.item] : data.response?.output ?? [];
    if (items.some(item => item.type === "reasoning_deadline" && Number.isFinite(Date.parse(item.deadline)))) {
      stats.deadline = true;
    }
  });
  pi.on("agent_settled", () => writeFileSync("observations.json", JSON.stringify(stats)));
}
