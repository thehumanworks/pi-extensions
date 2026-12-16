import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  SessionManager, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent, type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { CHECKPOINT } from "../src/tools.ts";
import { contextControl } from "../src/context.ts";

const notes = { goal: "Verify scheduling", constraints: "No duplicates", progress: "Checked rounds 1–3", next: "Check round 4" };

function fixture(background = true) {
  const manager = SessionManager.inMemory();
  const ids = Array.from({ length: 6 }, () => manager.appendMessage({ role: "user", content: "data".repeat(1000), timestamp: 10 }));
  let tokens: number | null = 6500;
  let now = 10;
  let enabled = true;
  let signal: AbortSignal | undefined;
  let calls = 0;
  const answer = Promise.withResolvers<unknown>();
  const ctx = {
    model: { provider: "fixture", api: "openai-completions", id: "test", maxTokens: 4096, contextWindow: 12000 },
    getContextUsage: () => ({ tokens, contextWindow: 12000 }),
    sessionManager: manager,
    modelRegistry: {
      streamSimple(_model: unknown, request: unknown, options: { signal: AbortSignal }) {
        calls++;
        signal = options.signal;
        assert.match(JSON.stringify(request), /outstanding approvals/);
        return { result: () => answer.promise };
      },
    },
  } as unknown as ExtensionContext;
  type Execute = (id: string, args: typeof notes, signal: undefined, update: undefined, ctx: ExtensionContext) => Promise<unknown>;
  let execute: Execute;
  let loadout: () => { hiddenDeclarations: readonly string[] } | undefined;
  const pi = {
    registerTool(definition: { execute: Execute; prepareLoadout: typeof loadout }) {
      execute = definition.execute;
      loadout = definition.prepareLoadout;
    },
    registerFlag() {},
    getFlag: () => background,
    getActiveTools: () => [CHECKPOINT],
    getSettings: () => ({ compaction: { enabled, reserveTokens: 2000, keepRecentTokens: 2000 } }),
  } as unknown as ExtensionAPI;
  const control = contextControl(pi, () => now, () => 1000);
  const event = {
    entries: [], outcome: "completed", message: { role: "assistant", content: [{ type: "toolCall", id: "id", name: CHECKPOINT }] },
    toolResults: [{ toolCallId: "id", isError: false }],
  };
  return {
    control, ids, manager, hint: () => control.hint(ctx), hidden: () => loadout()?.hiddenDeclarations,
    signal: () => signal, calls: () => calls,
    checkpoint: (args = notes) => execute("id", args, undefined, undefined, ctx),
    turn: (patch = {}) => control.boundary({ ...event, ...patch } as unknown as TurnEndEvent, ctx),
    limit: (reason: string) => control.atLimit({ reason, signal: new AbortController().signal } as SessionBeforeCompactEvent, ctx),
    tokens: (value: number | null) => { tokens = value; }, expire: () => { now = 1000; }, disable: () => { enabled = false; },
    finish: async () => {
      answer.resolve({ stopReason: "stop", content: [{ type: "text", text: "Summary of covered work" }] });
      await setImmediate();
    },
  };
}

test("early write is nonblocking and hands only the planned prefix to Pi when due", async () => {
  const h = fixture();
  h.tokens(4999);
  assert.equal(h.hint(), "");
  h.turn();
  assert.equal(h.control.phase(), "idle");
  h.tokens(6000);
  assert.equal(h.turn(), undefined);
  assert.match(h.hint(), /4000 tokens.*writing.*persistent_checkpoint/);
  h.turn();
  await h.finish();
  assert.equal(h.calls(), 1);
  assert.equal(h.control.phase(), "ready");
  assert.equal(h.turn(), undefined);
  h.tokens(8000);
  const draft = h.turn()?.entries?.[0];
  assert.equal(draft?.type, "compaction");
  assert.equal(draft.firstKeptEntryId, h.ids[4]);
  assert.equal(draft.summary, "Summary of covered work");
  assert.equal(h.control.phase(), "idle");
});

test("no waiting, cancellation or interference with Pi recovery when a worker is late", async () => {
  for (const reason of ["threshold", "manual", "overflow"]) {
    const h = fixture();
    h.turn();
    await setImmediate();
    assert.equal(h.limit(reason), undefined);
    assert.ok(h.signal()?.aborted);
    await h.finish();
    assert.equal(h.control.phase(), "idle");
  }
  const h = fixture();
  h.turn();
  await h.finish();
  assert.equal(h.limit("threshold")?.compaction.summary, "Summary of covered work");
  assert.equal(h.limit("threshold"), undefined);
});

test("opt-out, expiry, abort, and another controller's proposal invalidate work", async () => {
  for (const action of ["disabled", "expired", "manual", "aborted", "compaction", "context_edit"]) {
    const h = fixture();
    h.turn();
    await h.finish();
    h.tokens(8500);
    if (action === "disabled") h.disable();
    if (action === "expired") h.expire();
    const result = action === "manual" ? h.limit("manual") :
      h.turn(action === "aborted" ? { outcome: "aborted" } : { entries: [{ type: action }] });
    assert.equal(result, undefined);
    assert.equal(h.control.phase(), "idle");
  }
});

test("a complete standalone handoff needs no background call and cannot be applied twice", async () => {
  const h = fixture();
  h.tokens(4500);
  await assert.rejects(h.checkpoint(), /due/);
  h.tokens(5500);
  await assert.rejects(h.checkpoint({ ...notes, goal: " " }), /Include/);
  await h.checkpoint();
  const draft = h.turn()?.entries?.[0];
  assert.equal(draft?.type, "compaction");
  for (const item of Object.values(notes)) assert.ok(draft.summary.includes(item));
  assert.equal(h.turn(), undefined);
  assert.equal(h.calls(), 0);
});

test("a failed, mixed or superseded handoff cannot replace history", async () => {
  for (const action of ["error", "mixed", "edit", "stale", "expired"]) {
    const h = fixture();
    await h.checkpoint();
    if (action === "edit") h.manager.appendContextEdit(h.ids[0]!, { content: "edit" });
    if (action === "expired") h.expire();
    const result = { toolCallId: action === "stale" ? "other" : "id", isError: action === "error" };
    assert.equal(h.turn({ toolResults: action === "mixed" ? [result, result] : [result] }), undefined);
  }
});

test("only an applied checkpoint gets confirmation and a new tool step restores eligibility", async () => {
  for (const action of ["committed", "superseded", "unrelated", "failed"]) {
    const h = fixture(false);
    assert.equal(h.hidden(), undefined);
    await h.checkpoint();
    const receipt = { toolName: CHECKPOINT, toolCallId: "id", isError: action === "failed" };
    const draft = h.turn({ toolResults: [receipt] })?.entries?.[0];
    if (draft?.type === "compaction" && action !== "superseded") {
      const details = action === "unrelated" ? { source: "other", checkpointCallId: "id" } : draft.details;
      h.manager.appendCompaction(draft.summary, draft.firstKeptEntryId, 6500, details);
    }
    assert.deepEqual(h.hidden(), [CHECKPOINT]);
    assert.equal(h.hint().includes("The checkpoint is complete"), action === "committed");
    assert.doesNotMatch(h.hint(), /you may call/);
    await assert.rejects(h.checkpoint(), /Continue the task/);
    h.turn({ toolResults: [] });
    assert.deepEqual(h.hidden(), [CHECKPOINT]);
    h.turn({ toolResults: [{ toolName: "read", toolCallId: "next" }] });
    assert.equal(h.hidden(), undefined);
    assert.match(h.hint(), /you may call/);
    h.turn({ toolResults: [receipt] });
    h.control.reset();
    assert.equal(h.hidden(), undefined);
  }
});

test("an unmetered provider can still checkpoint after earlier compaction", async () => {
  const h = fixture();
  h.tokens(null);
  h.manager.appendCompaction("earlier work", h.ids[1]!, 6000);
  assert.match(h.hint(), /persistent_checkpoint/);
  await h.checkpoint();
  assert.equal(h.turn()?.entries?.[0]?.type, "compaction");
});

test("the default mode admits a manual checkpoint without any background calls", async () => {
  const h = fixture(false);
  h.tokens(9200);
  h.turn();
  assert.doesNotMatch(h.hint(), /Background summary/);
  assert.match(h.hint(), /persistent_checkpoint/);
  assert.equal(h.control.phase(), "idle");
  await h.checkpoint();
  assert.equal(h.turn()?.entries?.[0]?.type, "compaction");
  assert.equal(h.calls(), 0);
});

test("a separate clear_context handoff must stay the final entry on its branch", async () => {
  const h = fixture();
  h.turn();
  await h.finish();
  h.tokens(8600);
  assert.equal(h.turn({ toolResults: [{ toolName: "clear_context" }] }), undefined);
  assert.equal(h.control.phase(), "idle");
});
