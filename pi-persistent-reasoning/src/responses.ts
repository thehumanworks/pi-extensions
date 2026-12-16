import type { Route } from "./state.ts";

const ASTRA = "gpt-6.3-astra";
const ENCRYPTED = "reasoning.encrypted_content";
type Selection = { provider: string; api: string; id: string };

export function routeFor(model: Selection | undefined): Route {
  if (model?.id !== ASTRA) return "local";
  // Pi's openai provider owns both API keys and Sign in with ChatGPT.
  if (model.provider === "openai" && model.api === "openai-responses") return "native";
  if (model.provider === "openai-codex" && model.api === "openai-codex-responses") return "native";
  return "local";
}

export type Item = Record<string, unknown>;
export function isItem(value: unknown): value is Item {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fields(value: unknown, name: string): Item {
  if (value == null) return {};
  if (!isItem(value)) throw new Error(`Invalid Responses ${name}.`);
  return value;
}

// Recent Pi versions can move fixed effort into *input*, including on the first request.
function withoutEffortUpdate(item: unknown): unknown[] {
  if (!isItem(item) || item.type !== "configuration_update") return [item];
  const { reasoning, ...rest } = item;
  const { effort: _effort, ...options } = fields(reasoning, "configuration update");
  if (isItem(options.experimental) && options.experimental.persistent != null) {
    throw new Error("Explicit deadline renewal conflicts with this turn's budget.");
  }
  if (Object.keys(options).length) return [{ ...rest, reasoning: options }];
  return Object.keys(rest).some(key => key !== "type" && key !== "id") ? [rest] : [];
}

/** Transform the stateless streaming body Pi builds, leaving auth and transport to Pi. */
export function persistentRequest(payload: unknown, compactThreshold?: number) {
  if (!isItem(payload) || payload.model !== ASTRA || !Array.isArray(payload.input)) {
    throw new Error("Expected a GPT-6.3 Astra Responses request with replayable input.");
  }
  const { reasoning, tools = [], include = [], truncation, ...body } = payload;
  if (!Array.isArray(tools) || !Array.isArray(include)) throw new Error("Invalid Responses tools or include.");
  const { effort: _effort, experimental, ...options } = fields(reasoning, "reasoning");
  const experiments = fields(experimental, "reasoning.experimental");
  if (body.conversation != null || body.previous_response_id != null || body.store === true ||
      body.background === true || (truncation != null && truncation !== "disabled") ||
      body.multi_agent || experiments.multi_agent || tools.some(tool => isItem(tool) && tool.type === "multi_agent")) {
    throw new Error("Persistent mode requires stateless Responses without truncation or multi-agent.");
  }
  return {
    ...body,
    store: false,
    ...(compactThreshold && body.context_management === undefined ? {
      context_management: [{ type: "compaction", compact_threshold: compactThreshold }],
    } : {}),
    input: payload.input.flatMap(withoutEffortUpdate),
    tools: [...tools.filter(tool => !isItem(tool) || tool.type !== "clock"), { type: "clock" }],
    include: [...new Set([...include, ENCRYPTED])],
    reasoning: {
      ...options,
      experimental: { ...experiments, persistent: { deadline: "24h" } },
    },
  };
}
