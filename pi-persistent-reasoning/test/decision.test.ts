import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, CLASSIFIERS, policy } from "../src/decision.ts";

const fields = { criterion: "correct total", evidence: "two subtotals differ", nextCheck: "sum the rows" };
const [luna, gemini, jev] = ["openai/gpt-6-luna", "google/gemini-decision-2", "typesafe/jev-latest"] as const;
const settings = (decision: unknown) => ({ persistentReasoning: { decision } });
const usage = { input: 15, output: 2 };
const response = (probability: number) => ({ stopReason: "stop", usage, answers: { proceed: { type: "bool", probability } } });
const options = { signal: new AbortController().signal, now: () => 0, deadline: 3600 };
type Model = { provider: string; id: string };
type Request = { signal: AbortSignal; timeoutMs: number; maxRetries: number };

function setup(configured: readonly string[] = CLASSIFIERS, reply: (opts: Request) => unknown = () => response(0.9)) {
  const lookups: string[] = [];
  const sent: { name: string; context: { state: unknown }; opts: Request }[] = [];
  const registry = {
    findOfType(_type: string, provider: string, id: string) {
      lookups.push(provider + "/" + id);
      return { provider, id };
    },
    async getAvailableOfType(_type: string, provider: string) {
      return configured.filter(name => name.startsWith(provider + "/"))
        .map(name => ({ provider, id: name.slice(provider.length + 1) }));
    },
    async classify(model: Model, context: { state: unknown }, opts: Request) {
      sent.push({ name: model.provider + "/" + model.id, context, opts });
      return reply(opts);
    },
  };
  const run = (config: unknown = {}, opts = options) =>
    decide(registry as unknown as Parameters<typeof decide>[0], config, fields, opts.signal, opts.deadline, opts.now);
  return { run, lookups, sent, registry };
}

test("all eight availability sets honor the exact priority and disclose only the check fields", async () => {
  for (let mask = 0; mask < 8; mask++) {
    const available = [luna, gemini, jev].filter((_, i) => mask & (1 << i));
    const h = setup(available);
    const result = await h.run();
    assert.equal(result.model, available[0]);
    assert.equal(result.decision, mask ? "continue" : "self");
    assert.equal(h.sent.length, mask ? 1 : 0);
    if (mask) {
      const sent = h.sent[0]!;
      assert.equal(sent.name, available[0]);
      assert.deepEqual(sent.context.state, fields);
      assert.deepEqual(Object.keys(sent.context), ["state", "questions"]);
      assert.equal(sent.opts.maxRetries, 0);
      assert.equal(sent.opts.timeoutMs, 1500);
      assert.equal(result.usage, usage);
    }
  }
});

test("missing registry methods, opt-out, bad settings and missing pinned model never contact an alternative", async () => {
  for (const value of [{ mode: "self" }, { mode: "typo" }, { model: "" }, { model: "google/" },
    { threshold: NaN }, { threshold: 1.1 }, { timeoutMs: 0 }, { timeoutMs: Infinity }, false]) {
    assert.equal(policy(settings(value)), undefined);
    const h = setup();
    assert.equal((await h.run(settings(value))).decision, "self");
    assert.deepEqual(h.lookups, []);
  }
  const h = setup();
  assert.equal((await h.run(settings({ model: "custom/unknown" }))).decision, "self");
  assert.deepEqual(h.lookups, ["custom/unknown"]);
  for (const method of Object.keys(h.registry)) {
    const old = setup();
    Reflect.deleteProperty(old.registry, method);
    assert.equal((await old.run()).decision, "self");
    assert.equal(old.sent.length, 0);
  }
});

test("a pin preserves slashes and threshold equality continues", async () => {
  const model = "custom/org/choice";
  for (const p of [0, 0.2, 0.54, 0.79, 0.8, 1]) {
    const h = setup([luna, model], () => response(p));
    const result = await h.run(settings({ mode: "assisted", model, threshold: 0.8, timeoutMs: 200 }));
    assert.equal(result.decision, p >= 0.8 ? "continue" : p <= 0.2 ? "stop" : "self");
    assert.equal(result.model, model);
    assert.equal(result.probability, p);
    assert.equal(h.sent[0]!.opts.timeoutMs, 200);
    assert.deepEqual(h.lookups, [model]);
  }
});

test("ambiguous replies and provider errors use self-assessment without a second disclosure", async () => {
  for (const reply of [null, {}, response(-1), response(NaN), response(1.1), { ...response(1), stopReason: "error" },
    { ...response(1), stopReason: "aborted" }, { stopReason: "stop", answers: { proceed: { type: "score", probability: 1 } } }]) {
    const h = setup(CLASSIFIERS, () => reply);
    const result = await h.run();
    assert.equal(result.decision, "self");
    assert.equal(h.sent.length, 1);
    if (reply && "usage" in reply) assert.equal(result.usage, usage);
  }
  const h = setup(CLASSIFIERS, () => { throw new Error("untrusted provider diagnostic"); });
  assert.deepEqual(await h.run(), { decision: "self" });
  assert.equal(h.sent.length, 1);
});

test("timeouts include lookup and ignore late results from uncooperative providers", async () => {
  for (const duringLookup of [true, false]) {
    const late = Promise.withResolvers<never[]>();
    const h = setup(CLASSIFIERS, () => late.promise);
    if (duringLookup) h.registry.getAvailableOfType = () => late.promise;
    assert.equal((await h.run(settings({ timeoutMs: 15 }))).decision, "self");
    late.resolve([]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.sent.length, duringLookup ? 0 : 1);
    if (!duringLookup) assert.ok(h.sent[0]!.opts.signal.aborted);
  }
});

test("parent abort wins over late success, and the original deadline caps the classifier", async () => {
  const parent = new AbortController();
  const h = setup(CLASSIFIERS, () => { parent.abort(); return response(1); });
  await assert.rejects(h.run({}, { ...options, signal: parent.signal }), { name: "AbortError" });
  assert.ok(h.sent[0]!.opts.signal.aborted);
  await assert.rejects(h.run({}, { ...options, signal: parent.signal }), { name: "AbortError" });
  assert.equal(h.sent.length, 1);
  let now = 10;
  const stale = setup(CLASSIFIERS, () => { now = 50; return response(1); });
  const next = { ...options, now: () => now, deadline: 50 };
  assert.equal((await stale.run({}, next)).decision, "self");
  assert.equal(stale.sent[0]!.opts.timeoutMs, 40);
  assert.equal((await stale.run({}, next)).decision, "self");
  assert.equal(stale.sent.length, 1);
});

test("an unavailable credential source is skipped only before disclosure", async () => {
  const h = setup();
  const get = h.registry.getAvailableOfType;
  h.registry.getAvailableOfType = async (type, provider) => {
    if (provider === "openai") throw Error("unable to resolve account");
    return get(type, provider);
  };
  assert.equal((await h.run()).model, gemini);
  assert.deepEqual(h.sent.map(request => request.name), [gemini]);
  assert.equal((await h.run(settings({ model: luna }))).decision, "self");
  assert.equal(h.sent.length, 1);
});

test("a late authentication lookup cannot start inference after cancellation", async () => {
  const h = setup();
  const pending = Promise.withResolvers<Model[]>();
  h.registry.getAvailableOfType = () => pending.promise;
  const controller = new AbortController();
  const result = h.run({}, { ...options, signal: controller.signal });
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  pending.resolve([{ provider: "openai", id: "gpt-6-luna" }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.sent, []);
});
