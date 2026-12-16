import assert from "node:assert/strict";
import { test } from "node:test";
import { persistentRequest, routeFor } from "../src/responses.ts";

const astra = { id: "gpt-6.3-astra", provider: "openai", api: "openai-responses" };
const start = { model: astra.id, input: [{ role: "user", content: "Check this." }] };
const persistent = { experimental: { persistent: { deadline: "24h" } } };

test("select by provider, API and exact documented model, independently of credentials", () => {
  assert.equal(routeFor(astra), "native");
  assert.equal(routeFor({ ...astra, provider: "openai-codex", api: "openai-codex-responses" }), "native");
  for (const model of [
    undefined, { ...astra, provider: "openrouter" }, { ...astra, api: "openai-completions" },
    { ...astra, id: "gpt-6.2-astra" }, { ...astra, id: "gpt-6.3-astra-preview" },
  ]) assert.equal(routeFor(model), "local");
});

test("minimum stateless body includes the clock and encrypted reasoning even with thinking off", () => {
  assert.deepEqual(persistentRequest(start), {
    ...start, store: false, tools: [{ type: "clock" }], include: ["reasoning.encrypted_content"], reasoning: persistent,
  });
});

test("scrubs fixed effort without changing the source, tool calls, tier or other options", () => {
  const other = { type: "function", name: "clock" };
  const input = [
    ...start.input,
    { type: "configuration_update", reasoning: { effort: "medium" } },
    { type: "configuration_update", id: "cu_1", reasoning: { effort: "high", summary: "auto" } },
    { type: "configuration_update", reasoning: { effort: "max" }, other: true },
    { type: "function_call_output", call_id: "a", output: "effort" },
  ];
  const payload = {
    ...start, input, service_tier: "priority", stream: true, truncation: "disabled",
    reasoning: { effort: "high", summary: "auto", experimental: { extra: true } },
    tools: [{ type: "clock" }, other, { type: "clock" }], include: ["a", "reasoning.encrypted_content"],
  };
  const snapshot = structuredClone(payload);
  const result = persistentRequest(payload);
  assert.deepEqual(payload, snapshot);
  assert.deepEqual(result, {
    model: astra.id, store: false, service_tier: "priority", stream: true,
    include: payload.include, tools: [other, { type: "clock" }],
    reasoning: { summary: "auto", experimental: { extra: true, ...persistent.experimental } },
    input: [
      ...start.input, { type: "configuration_update", id: "cu_1", reasoning: { summary: "auto" } },
      { type: "configuration_update", other: true }, input.at(-1),
    ],
  });
  assert.deepEqual(persistentRequest(result), result);
});

test("reject incompatible transport, renewal, wrong wire model and invalid shapes", () => {
  for (const patch of [
    { conversation: "c" }, { previous_response_id: "r" }, { store: true }, { background: true },
    { truncation: "auto" }, { reasoning: { experimental: { multi_agent: true } } },
    { tools: [{ type: "multi_agent" }] }, { tools: {} }, { include: null }, { reasoning: "auto" },
    { reasoning: { experimental: 1 } }, { input: "other" }, { model: "another" },
    { input: [{ type: "configuration_update", reasoning: persistent }] },
  ]) assert.throws(() => persistentRequest({ ...start, ...patch }));
});
