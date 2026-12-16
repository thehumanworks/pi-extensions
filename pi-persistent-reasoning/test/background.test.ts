/// <reference lib="es2024.promise" />
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Background } from "../src/background.ts";
import { planCheckpoint, validatedCheckpoint, type Summary, type View } from "../src/checkpoint.ts";

function session() {
  const manager = SessionManager.inMemory();
  const add = (content = "word".repeat(1000)) => manager.appendMessage({ role: "user", content, timestamp: 1 });
  const ids = Array.from({ length: 6 }, () => add());
  const view = (): View => ({
    entries: manager.buildSessionProjection().entries, session: manager.getSessionId(),
    model: "test/a", tokens: 6500, threshold: 10000, keep: 2000,
  });
  return { manager, add, ids, view };
}

const summary = { text: "Previous progress and remaining checks." };

test("projection honors earlier compaction, redactions and retained tool pairs", () => {
  const { manager, ids, view } = session();
  manager.appendCompaction("Earlier progress", ids[1]!, 6000);
  manager.appendContextEdit(ids[2]!, { content: "corrected" });
  const call = manager.appendMessage({
    role: "assistant", api: "test", provider: "test", model: "a", timestamp: 2, stopReason: "toolUse",
    content: [{ type: "toolCall", name: "read", id: "a", arguments: { path: "file" } }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  manager.appendCustomMessageEntry("notice", "A notice between the call and its result", false);
  manager.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "a", isError: false,
    timestamp: 3, content: [{ type: "text", text: "data".repeat(2600) }] });
  const plan = planCheckpoint(view())!;
  assert.equal(plan.previous, "Earlier progress");
  assert.equal(plan.firstKeptEntryId, call);
  assert.equal(plan.messages.length, 5);
  assert.match(JSON.stringify(plan.messages[1]), /corrected/);
  assert.equal(planCheckpoint({ ...view(), keep: 15000 }), undefined);
  manager.appendMessage({ role: "user", content: "New constraint after the lookup", timestamp: 4 });
  for (const name of ["persistent_clock", "persistent_check", "persistent_checkpoint"]) {
    manager.appendMessage({
      role: "assistant", api: "test", provider: "test", model: "a", timestamp: 5, stopReason: "toolUse",
      content: [{ type: "toolCall", name, id: name, arguments: {} }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
    manager.appendMessage({ role: "toolResult", toolName: name, toolCallId: name, isError: false,
      timestamp: 6, content: [{ type: "text", text: "ok" }] });
  }
  manager.appendCustomMessageEntry("review", "Verify before answering", false);
  // Neither the review nor the user update may crowd out the last exchange.
  assert.equal(planCheckpoint({ ...view(), keep: 1 })?.firstKeptEntryId, call);
  assert.equal(planCheckpoint({ ...view(), threshold: 3000, keep: 1 }), undefined);
  manager.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "unknown", isError: false,
    timestamp: 4, content: [{ type: "text", text: "late orphan" }] });
  assert.equal(validatedCheckpoint(view(), plan, summary), undefined);
});

test("adoption permits append-only growth but rejects edits, changed settings, owner and oversized tails", () => {
  const { manager, add, ids, view } = session();
  const plan = planCheckpoint(view())!;
  assert.equal(plan.firstKeptEntryId, ids[4]);
  const check = (change: Partial<View> = {}) => validatedCheckpoint({ ...view(), ...change }, plan, summary);
  add("new instruction");
  assert.equal(check()?.firstKeptEntryId, ids[4]);
  for (const change of [{ model: "test/b" }, { session: "different" }, { threshold: 9900 }, { keep: 3000 }]) {
    assert.equal(check(change), undefined);
  }
  assert.equal(validatedCheckpoint(view(), plan, { text: "word".repeat(5100) }), undefined);
  add("data".repeat(7000));
  assert.equal(check(), undefined);
  manager.branch(ids[5]!);
  manager.appendContextEdit(ids[1]!, { content: "changed" });
  assert.equal(check(), undefined);
  manager.branch(ids[2]!);
  add();
  assert.equal(check(), undefined);
});

test("single-flight worker never stalls the caller and commits once against current history", async () => {
  const { view, add } = session();
  const jobs = new Background(() => 10);
  const deferred = Promise.withResolvers<Summary>();
  assert.ok(jobs.start(view(), 1000, () => deferred.promise));
  assert.equal(jobs.phase, "writing");
  assert.equal(jobs.take(view()), undefined);
  assert.equal(jobs.start(view(), 1000, () => deferred.promise), false);
  add("steering");
  deferred.resolve(summary);
  await setImmediate();
  assert.equal(jobs.phase, "ready");
  assert.equal(jobs.take({ ...view(), tokens: 7500 })?.tokensBefore, 7500);
  assert.equal(jobs.take(view()), undefined);
  assert.equal(jobs.phase, "idle");
});

test("a late completion cannot replace a successor, even when cancellation is ignored", async () => {
  const { view } = session();
  const jobs = new Background(() => 0);
  const old = Promise.withResolvers<Summary>();
  let signal: AbortSignal | undefined;
  jobs.start(view(), 30000, (_plan, current) => { signal = current; return old.promise; });
  await setImmediate();
  jobs.reset();
  assert.equal(signal?.aborted, true);
  jobs.start(view(), 30000, async () => summary);
  await setImmediate();
  old.resolve({ text: "stale" });
  await setImmediate();
  assert.equal(jobs.take(view())?.summary, summary.text);
});

test("blank, failed, timed out, and expired results fall back without relaunch loops", async () => {
  const { view } = session();
  let now = 0;
  const jobs = new Background(() => now);
  for (const worker of [async () => ({ text: "   " }), async () => { throw new Error("offline"); }]) {
    jobs.start(view(), 30000, worker);
    await setImmediate();
    assert.equal(jobs.phase, "failed");
    assert.equal(jobs.start(view(), 30000, worker), false);
    jobs.reset();
  }
  assert.equal(jobs.start(view(), now, async () => summary), false);
  assert.equal(jobs.start({ ...view(), tokens: 10000 }, 30000, async () => summary), false);
  jobs.start(view(), 30000, async () => summary);
  await setImmediate();
  now = 30000;
  assert.equal(jobs.take(view()), undefined);
  const cancelled = Promise.withResolvers<void>();
  jobs.start(view(), now + 10, (_plan, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => { cancelled.resolve(); reject(new Error("cancelled")); });
  }));
  const timeout = setTimeout(() => cancelled.reject(new Error("timeout")), 3000);
  try { await cancelled.promise; } finally { clearTimeout(timeout); }
  assert.equal(jobs.phase, "failed");
});

test("every ordering of completion, reset and adoption respects ownership and at-most-once use", async () => {
  const { view } = session();
  for (const trace of ["CRA", "CAR", "RCA", "RAC", "ACR", "ARC"]) {
    const job = new Background(() => 0);
    const response = Promise.withResolvers<Summary>();
    job.start(view(), 30000, () => response.promise);
    await setImmediate();
    for (const event of trace) {
      if (event === "R") job.reset();
      if (event === "C") { response.resolve(summary); await setImmediate(); }
      if (event === "A") assert.equal(Boolean(job.take(view())), trace === "CAR", trace);
    }
    assert.equal(job.take(view()), undefined);
    assert.equal(job.phase, "idle");
  }
});

test("losing the compaction race or receiving a stale result cannot launch another charge", async () => {
  const { view, manager, ids } = session();
  const job = new Background(() => 0);
  job.start(view(), 30000, async () => summary);
  await setImmediate();
  manager.appendCompaction("A newer summary", ids[2]!, 7000);
  assert.equal(job.take(view()), undefined);
  assert.equal(job.phase, "failed");
  assert.equal(job.start(view(), 30000, async () => summary), false);
});
