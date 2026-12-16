import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { NativeHistory } from "../src/history.ts";
import { limits, serverThreshold } from "../src/limits.ts";
import { persistentRequest } from "../src/responses.ts";

const model = { provider: "openai", id: "gpt-6.3-astra", contextWindow: 272000 } as ExtensionContext["model"];
const user = { role: "user", content: "Continue the report" };
const deadline = { type: "reasoning_deadline", id: "rd", deadline: "2026-12-08T14:00:00Z" };
const message = { type: "message", role: "assistant", id: "msg", phase: "commentary",
  content: [{ type: "output_text", text: "Checking" }] };
const call = { type: "function_call", name: "read", id: "fc_1", call_id: "a", arguments: "{}" };
const result = { type: "function_call_output", call_id: "a", output: "ok" };
const compact = { type: "compaction", id: "cp", encrypted_content: "opaque" };
const format = { type: "configuration_update", text: { format: { type: "text" } } };
const tick = { type: "current_time_reminder", id: "tick", current_time: "2026-12-07T14:01:00Z" };

function finish(h: NativeHistory, output: unknown[], success = true) {
  h.observe({ type: "response.created", response: { id: "r" } });
  h.observe({ type: "response.completed", response: { id: "r", output } });
  return h.finish("r", success);
}

test("server budget honors Pi's per-model limits and explicit opt-outs", () => {
  assert.equal(serverThreshold(limits({}, model)), 200000);
  assert.equal(limits({ compaction: { enabled: false } }, model), undefined);
  assert.equal(limits({ persistentReasoning: { compaction: false } } as {}, model), undefined);
  assert.equal(limits({}, undefined), undefined);
  const budget = limits({ compaction: {
    keepRecentTokens: 500, reserveTokens: 500,
    modelOverrides: { "openai/gpt-6.3-astra": { reserveTokens: 72000 } },
  } }, model);
  assert.deepEqual(budget, { threshold: 200000, keep: 500 });
  const body = { model: model!.id, input: [user] };
  const request = persistentRequest(body, serverThreshold(budget));
  assert.deepEqual(request.context_management, [{ type: "compaction", compact_threshold: 160000 }]);
  assert.deepEqual(persistentRequest(request, 5000), request);
  assert.ok(!("context_management" in persistentRequest(body)));
});

test("trim only the prefix covered by the latest checkpoint and replay subsequent updates verbatim", () => {
  const h = new NativeHistory();
  h.prepare([user]);
  assert.equal(finish(h, [deadline, message, compact, format, tick, call]), Date.parse(deadline.deadline));
  assert.ok(h.justCompacted);
  const continuation = [user, { ...message, status: "completed" }, call, result];
  const expected = [compact, format, tick, call, result];
  assert.deepEqual(h.prepare(continuation), expected);
  assert.ok(!h.justCompacted);
  assert.deepEqual(h.prepare(continuation), expected);
  const second = { ...compact, id: "next" };
  finish(h, [compact, second, tick]);
  assert.deepEqual(h.prepare([...continuation, user]), [second, tick, user]);
});

test("aborted, edited and locally compacted histories cannot reuse opaque checkpoints", () => {
  for (const reason of ["aborted", "edit", "pi", "shorter"]) {
    const h = new NativeHistory();
    h.prepare([user]);
    finish(h, [deadline, compact, call], reason !== "aborted");
    if (reason === "pi") h.invalidate();
    const next = reason === "edit" ? [{ ...user, content: "edited" }, call, result] :
      reason === "shorter" ? [] : [user, call, result];
    const replay = h.prepare(next);
    assert.ok(!replay.includes(compact));
    assert.deepEqual(replay.filter(item => item !== deadline), next);
    assert.equal(replay.includes(deadline), reason !== "aborted");
  }
});

test("a checkpoint after an outstanding function call cannot orphan its result", () => {
  const h = new NativeHistory();
  h.prepare([user]);
  finish(h, [call, compact]);
  assert.deepEqual(h.prepare([user, call, result]), [user, call, compact, result]);
});

test("small models get bounded defaults without overriding configured limits", () => {
  const small = { ...model!, contextWindow: 8192 };
  assert.deepEqual(limits({}, small), { threshold: 4096, keep: 1024 });
  assert.deepEqual(limits({ compaction: { reserveTokens: 3000, keepRecentTokens: 2200 } }, small),
    { threshold: 5192, keep: 2200 });
  assert.equal(serverThreshold({ threshold: 1250, keep: 100 }), 1000);
  assert.equal(serverThreshold({ threshold: 1249, keep: 100 }), undefined);
});

test("implicit limits leave Pi's fixed input margin on small local models", () => {
  for (const contextWindow of [2048, 2600, 4096]) {
    assert.equal(limits({}, { ...model!, contextWindow }), undefined);
  }
  for (const contextWindow of [8192, 12000, 16384, 32768, 65536, 128000]) {
    const { threshold, keep } = limits({}, { ...model!, contextWindow })!;
    assert.ok(threshold <= contextWindow - 4096);
    assert.ok(keep <= threshold / 4);
    assert.ok(contextWindow - threshold <= 16384);
  }
});
