import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { register } from "../index.ts";
import { CHECK, CLOCK } from "../src/tools.ts";
import { WINDOW_MS } from "../src/state.ts";

const astra = { provider: "openai", api: "openai-responses", id: "gpt-6.3-astra" };
const other = { provider: "other", api: "other", id: "local-model" };
const payload = { model: astra.id, input: [], reasoning: { effort: "max" } };
const answer = { role: "assistant", content: [{ type: "text", text: "Result" }], stopReason: "stop" };
const boundary = { outcome: "completed", context: { llmMessages: [answer], pendingMessages: [] } };

// Only the host boundary is dynamic. Production registration is checked against Pi's declarations.
function host(model = astra, flag = true) {
  type Handler = (...args: any[]) => any;
  const events = new Map<string, Handler>();
  let command: Handler;
  let clock: Handler;
  let check: Handler;
  let tools = ["read"];
  let time = 0;
  const messages: string[] = [];
  const ctx = {
    sessionManager: { getSessionId: () => "test" },
    modelRegistry: { isUsingOAuth: () => false },
    model, hasUI: true, aborts: 0, pending: false, signal: new AbortController().signal,
    abort() { ctx.aborts++; },
    hasPendingMessages: () => ctx.pending,
    ui: {
      status: undefined as string | undefined,
      setStatus(_key: string, text: string | undefined) { ctx.ui.status = text; },
      notify(text: string) { messages.push(text); },
    },
  };
  const pi = {
    events: { on: () => () => {} },
    on(name: string, handler: Handler) { events.set(name, handler); },
    registerCommand(name: string, options: { handler: Handler }) {
      assert.equal(name, "persistent");
      command = options.handler;
    },
    registerFlag() {},
    getFlag: (name: string) => name === "persistent" && flag,
    getSettings: () => ({}),
    getAllTools: () => [{ name: CLOCK }, { name: CHECK }],
    getActiveTools: () => tools,
    setActiveTools: (names: string[]) => { tools = names; },
    registerTool(options: { name: string; execute: Handler; defaultActive: boolean }) {
      if (options.name === CHECK) check = options.execute;
      if (options.name !== CLOCK) return;
      assert.equal(options.defaultActive, false);
      clock = options.execute;
    },
  };
  register(pi as unknown as ExtensionAPI, () => time);
  const emit = (name: string, event = {}) => events.get(name)?.({ type: name, ...event }, ctx);
  const request = (body: unknown = payload) => emit("before_provider_request", { payload: body });
  const begin = (messageType = "user") => emit("before_agent_start", { messageType, systemPromptOptions: { selectedTools: tools } });
  emit("session_start");
  return {
    emit, ctx, request, begin, messages, tools: pi.getActiveTools,
    command: (arg: string) => command(arg, ctx),
    tick: (ms: number) => { time += ms; },
    check: (criterion = "Balance", signal?: AbortSignal) => check("c", {
      criterion, evidence: "Different totals", nextCheck: "Verify refunds",
    }, signal, undefined, ctx),
    clock: (waitSeconds = 0) => clock("id", { waitSeconds }, undefined, undefined, ctx),
  };
}

test("inert until enabled, session-local, no automatic run for extension messages", async () => {
  const h = host(astra, false);
  h.begin();
  assert.equal(h.request(), undefined);
  assert.equal(h.emit("context_with_system", { messages: [] }), undefined);
  await h.command("invalid");
  assert.match(h.messages.at(-1)!, /Usage/);
  await h.command("on");
  await h.command("status");
  assert.match(h.messages.at(-1)!, /native ready/);
  h.begin("custom");
  assert.equal(h.request(), undefined);
  h.begin();
  assert.equal(h.request().reasoning.experimental.persistent.deadline, "24h");
  assert.equal(h.emit("agent_before_settle", boundary), undefined);
  assert.deepEqual(h.emit("cache_warming_decision"), { action: "stop" });
  await h.command("");
  assert.equal(h.ctx.aborts, 1);
  assert.equal(h.request(), undefined);
  assert.equal(h.ctx.ui.status, undefined);
  h.emit("session_start");
  assert.equal(h.ctx.ui.status, undefined);
});

test("native replay and cutoff survive tool transitions, retries and compaction, then clear on settlement", () => {
  const h = host();
  h.begin();
  h.request();
  const stream = (data: unknown, provider = astra.provider) =>
    h.emit("provider_stream_event", { provider, api: astra.api, model: astra.id, data });
  const deadline = { type: "reasoning_deadline", id: "rd", deadline: new Date(1000).toISOString() };
  const call = { type: "function_call", id: "fc", call_id: "c", name: "read", arguments: "{}" };
  stream({ type: "response.created", response: { id: "r" } });
  stream({ type: "response.created", response: { id: "wrong" } }, "other");
  stream({ type: "response.completed", response: { id: "r", output: [deadline, call] } });
  h.emit("message_end", { message: { ...answer, provider: astra.provider, responseId: "r", stopReason: "toolUse" } });
  h.emit("agent_end");
  h.emit("session_compact");
  h.tick(999);
  h.begin();
  assert.deepEqual(h.request({ ...payload, input: [call] }).input, [deadline, call]);
  h.tick(1);
  assert.equal(h.request(), undefined);
  assert.equal(h.ctx.aborts, 1);
  h.emit("agent_settled");
  h.begin();
  assert.deepEqual(h.request().input, []);
  h.emit("session_shutdown");
  assert.equal(h.request(), undefined);
});

test("local flow adds time per request, settles immediately, keeps user tools and wakes on disable", async () => {
  const h = host(other);
  h.begin();
  assert.deepEqual(h.tools(), ["read", CLOCK, CHECK]);
  assert.equal(h.request(), undefined);
  const original = [{ role: "system", content: "keep" }, { role: "user", content: "go" }];
  const projected = h.emit("context_with_system", { messages: original }).messages;
  assert.deepEqual(projected.slice(0, 2), original);
  assert.equal(original.length, 2);
  assert.match(projected.at(-1).content, /Persistent reasoning/);
  h.ctx.pending = true;
  assert.equal(h.emit("agent_before_settle", boundary), undefined);
  h.ctx.pending = false;
  assert.equal(h.emit("agent_before_settle", boundary), undefined);
  assert.doesNotMatch(h.emit("context_with_system", { messages: original }).messages.at(-1).content, /Final verification/);
  h.tools().push("added");
  h.emit("agent_settled");
  assert.deepEqual(h.tools(), ["read", "added"]);
  await assert.rejects(h.clock(), /No portable/);
  h.begin();
  assert.equal((await h.clock()).details.remainingSeconds, 86400);
  const waiting = h.clock(30);
  await h.command("off");
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(h.emit("agent_before_settle", boundary), undefined);
});

test("expiry, abort, provider switches and invalid payloads cannot trigger fallback or review", () => {
  const h = host(other);
  h.tools().length = 0;
  h.begin();
  assert.deepEqual(h.tools(), []);
  h.tick(WINDOW_MS);
  assert.equal(h.emit("agent_before_settle", boundary), undefined);
  h.emit("agent_settled");
  h.begin();
  h.ctx.signal = AbortSignal.abort();
  assert.equal(h.emit("agent_before_settle", boundary), undefined);
  h.emit("session_tree");
  assert.equal(h.emit("context_with_system", { messages: [] }), undefined);

  const native = host();
  native.begin();
  native.ctx.model = other;
  assert.equal(native.request(), undefined);
  assert.equal(native.ctx.aborts, 1);
  native.emit("agent_settled");
  native.ctx.model = astra;
  native.begin();
  assert.equal(native.request({ ...payload, model: "wrong" }), undefined);
  assert.equal(native.ctx.aborts, 2);
});

test("a missing first cutoff is surfaced once, and server expiry stops further requests", () => {
  const h = host();
  h.begin();
  h.request();
  const message = { ...answer, provider: astra.provider, responseId: "r" };
  h.emit("message_end", { message });
  h.emit("message_end", { message });
  assert.equal(h.messages.filter(text => text.includes("unconfirmed")).length, 1);
  const stream = (data: unknown) => h.emit("provider_stream_event", { ...astra, model: astra.id, data });
  stream({ type: "response.created", response: { id: "r" } });
  stream({ type: "response.incomplete", response: {
    id: "r", incomplete_details: { reason: "reasoning_deadline_exceeded" },
  } });
  h.emit("message_end", { message: { ...message, stopReason: "error" } });
  assert.match(h.messages.at(-1)!, /reasoning_deadline_exceeded/);
  assert.equal(h.request(), undefined);
  assert.equal(h.ctx.aborts, 1);
});

test("a native continuation stops if the endpoint, session or login method changes mid-task", () => {
  for (const change of ["endpoint", "session", "login"]) {
    const h = host({ ...astra });
    h.begin();
    assert.ok(h.request());
    if (change === "endpoint") Object.assign(h.ctx.model, { baseUrl: "https://other.invalid" });
    if (change === "session") h.ctx.sessionManager.getSessionId = () => "other";
    if (change === "login") h.ctx.modelRegistry.isUsingOAuth = () => true;
    assert.equal(h.request(), undefined, change);
    assert.equal(h.ctx.aborts, 1, change);
    assert.match(h.ctx.ui.status!, /incompatible/);
  }
});

test("both ChatGPT adapters select the local policy before declaring tools", async () => {
  for (const model of [astra, { ...astra, provider: "openai-codex", api: "openai-codex-responses" }]) {
    const h = host(model);
    h.ctx.modelRegistry.isUsingOAuth = () => true;
    await h.command("status");
    assert.match(h.messages.at(-1)!, /local ready/);
    h.begin();
    assert.ok(h.tools().includes(CLOCK));
    assert.equal(h.request(), undefined);
    assert.match(h.emit("context_with_system", { messages: [] }).messages[0].content, /Deadline \(UTC\)/);
    assert.equal(h.emit("agent_before_settle", boundary), undefined);
    h.emit("agent_settled");
    assert.deepEqual(h.tools(), ["read"]);
  }
});

for (const step of ["request", "focused check"]) {
  test(`changing from ChatGPT to an API key before ${step} requires a fresh prompt`, async () => {
    const h = host();
    h.ctx.modelRegistry.isUsingOAuth = () => true;
    h.begin();
    assert.equal(h.request(), undefined);
    h.ctx.modelRegistry.isUsingOAuth = () => false;
    if (step === "request") assert.equal(h.request(), undefined);
    else await assert.rejects(h.check(), /No check/);
    assert.equal(h.emit("agent_before_settle", boundary), undefined);
    assert.equal(h.ctx.aborts, 1);
    h.emit("agent_settled");
    h.begin();
    assert.equal(h.request().reasoning.experimental.persistent.deadline, "24h");
    assert.ok(!h.tools().includes(CLOCK));
  });
}

test("a one-token Pi window produces guidance only for an enabled user prompt", () => {
  const tiny = { ...other, contextWindow: 2600 };
  const off = host(tiny, false);
  off.begin();
  assert.deepEqual(off.messages, []);
  const h = host(tiny);
  h.begin("custom");
  assert.deepEqual(h.messages, []);
  h.begin();
  h.begin();
  assert.equal(h.messages.length, 1);
  assert.match(h.messages[0]!, /4,096-token margin/);
  assert.match(h.ctx.ui.status!, /local/);
});

test("native carry requires a final answer, matching selection and unchanged active session", async () => {
  const prompt = { role: "user", content: "first task" };
  const answer = { type: "message", role: "assistant", phase: "final_answer", id: "msg", content: [] };
  const window = { type: "compaction", encrypted_content: "window" };
  for (const action of ["keep", "abort", "off", "model", "tree", "session", "edit", "answer", "auth", "manual", "partial"]) {
    const h = host();
    h.begin();
    h.request({ ...payload, input: [prompt] });
    const stream = (data: unknown) => h.emit("provider_stream_event", { ...astra, model: astra.id, data });
    const cutoff = { type: "reasoning_deadline", deadline: new Date(1000).toISOString() };
    stream({ type: "response.created", response: { id: "r" } });
    stream({ type: "response.completed", response: { id: "r", output: [
      cutoff, window, action === "partial" ? { ...answer, phase: "commentary" } : answer,
    ] } });
    h.emit("message_end", { message: { role: "assistant", provider: astra.provider, responseId: "r", stopReason: "stop" } });
    h.emit("agent_settled", { aborted: action === "abort" });
    if (action === "off") { await h.command("off"); await h.command("on"); }
    if (action === "model") h.emit("model_select");
    if (action === "tree") h.emit("session_tree");
    if (action === "session") h.ctx.sessionManager.getSessionId = () => "different";
    if (action === "auth") h.ctx.modelRegistry.isUsingOAuth = () => true;
    if (action === "manual") h.emit("session_compact");
    h.tick(5000); // The old deadline passed. The next prompt has a fresh budget.
    h.begin();
    const old = action === "edit" ? { ...prompt, content: "edited" } : prompt;
    const final = action === "answer" ? { ...answer, content: [{ text: "edited" }] } : answer;
    const next = { role: "user", content: "new task" };
    const request = h.request({ ...payload, input: [old, final, next] });
    if (action === "auth") {
      assert.equal(request, undefined);
      assert.match(h.ctx.ui.status!, /local/);
      assert.ok(h.tools().includes(CLOCK));
    } else {
      assert.deepEqual(request.input, [action === "keep" ? window : old, final, next], action);
    }
  }
});

test("only fresh evidence rearms a check, even across compaction", async () => {
  const h = host(other);
  const result = (toolName: string, text: string, isError = false) =>
    ({ toolName, content: [{ type: "text", text }], isError });
  const turn = (...toolResults: unknown[]) => h.emit("turn_end", { outcome: "completed", entries: [], toolResults });
  h.begin();
  turn(result("read", "A"));
  assert.equal((await h.check()).details.decision, "self");
  h.emit("session_compact");
  turn(result("read", "A"), result(CLOCK, "time"), result("persistent_checkpoint", "ok"), result("read", "B", true));
  await assert.rejects(h.check("rephrased"), /No check/);
  turn(result("read", "B"));
  await h.check();
  turn(result(CHECK, "ok"), result("read", "C"));
  await assert.rejects(h.check(), /No check/);
  h.emit("message_end", { message: { role: "user", content: "Reconcile the adjusted total" } });
  await h.check();
  h.emit("agent_settled");
  await assert.rejects(h.check(), /No check/);
  h.begin();
  await h.check();
});

test("admission precedes reservation and duplicate checks cannot race", async () => {
  const h = host(other);
  h.begin();
  await assert.rejects(h.check("  "), /criterion/);
  await assert.rejects(h.check("goal", AbortSignal.abort()), { name: "AbortError" });
  h.ctx.pending = true;
  await assert.rejects(h.check(), /No check/);
  h.ctx.pending = false;
  const outcomes = await Promise.allSettled([h.check(), h.check()]);
  assert.deepEqual(outcomes.map(o => o.status), ["fulfilled", "rejected"]);
  h.emit("agent_settled");
  h.begin();
  h.tick(WINDOW_MS);
  await assert.rejects(h.check(), /No check/);
  assert.equal(h.ctx.aborts, 1);
});

for (const change of ["disable", "settle", "model", "steer", "expiry", "pending"]) {
  test(`a delayed verdict cannot override ${change}`, async () => {
    const h = host(other);
    const entered = Promise.withResolvers<AbortSignal>();
    const response = Promise.withResolvers<unknown>();
    const model = { provider: "openai", id: "gpt-6-luna" };
    Object.assign(h.ctx.modelRegistry, {
      findOfType: () => model,
      getAvailableOfType: async () => [model],
      classify(_model: unknown, _context: unknown, { signal }: { signal: AbortSignal }) {
        entered.resolve(signal);
        return response.promise;
      },
    });
    h.begin();
    const first = h.check();
    const signal = await entered.promise;
    await assert.rejects(h.check(), /No check/);
    if (change === "disable") await h.command("off");
    if (change === "settle") { h.emit("agent_settled"); h.begin(); }
    if (change === "model") h.emit("model_select");
    if (change === "steer") h.emit("input", { text: "Stop" });
    if (change === "expiry") h.tick(WINDOW_MS);
    if (change === "pending") h.ctx.pending = true;
    response.resolve({ stopReason: "stop", answers: { proceed: { type: "bool", probability: 1 } } });
    if (change === "expiry" || change === "pending") {
      assert.equal((await first).details.decision, "self");
      assert.equal(h.ctx.aborts, change === "expiry" ? 1 : 0);
    } else {
      await assert.rejects(first, { name: "AbortError" });
      assert.ok(signal.aborted);
    }
    if (change === "settle") {
      Reflect.deleteProperty(h.ctx.modelRegistry, "classify");
      assert.equal((await h.check()).details.decision, "self", "new turn must remain eligible");
    }
    assert.equal(h.emit("agent_before_settle", boundary), undefined);
  });
}
