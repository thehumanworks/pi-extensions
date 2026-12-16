import assert from "node:assert/strict";
import { test } from "node:test";
import { NativeHistory } from "../src/history.ts";

const deadline = { type: "reasoning_deadline", id: "rd", deadline: "2026-12-08T14:00:00Z", reason: "activated" };
const reminder = { type: "current_time_reminder", id: "ctr", current_time: "2026-12-07T14:00:00Z" };
const reasoning = { type: "reasoning", id: "rs", encrypted_content: "opaque" };
const clock = { type: "clock_call", id: "cc", call_id: "c1" };
const time = { type: "clock_call_output", id: "cco", call_id: "c1", output: "2026-12-07T14:01:00Z" };
const message = { type: "message", id: "msg", phase: "commentary", content: [{ type: "output_text", text: "Checking" }] };
const call = { type: "function_call", id: "fc", call_id: "c2", name: "lookup", arguments: '{ "x": 1 }' };
const result = { type: "function_call_output", call_id: "c2", output: "ok" };
const output = [deadline, reminder, reasoning, clock, time, message, call];
const created = { type: "response.created", response: { id: "r" } };
const completed = { type: "response.completed", response: { id: "r", output } };

function record() {
  const history = new NativeHistory();
  history.observe(created);
  history.observe(completed);
  assert.equal(history.finish("r", true), Date.parse(deadline.deadline));
  return history;
}

test("stateless replay restores ordered hosted items and original JSON across tool steps and retries", () => {
  const h = record();
  const prompt = { role: "user", content: "go" };
  const projected = [prompt, reasoning, { ...message, phase: undefined }, { ...call, arguments: '{"x":1}' }, result];
  const expected = [prompt, ...output, result];
  assert.deepEqual(h.prepare(projected), expected);
  assert.deepEqual(h.prepare(expected), expected);
  h.observe({ type: "response.created", response: { id: "r2" } });
  const next = { ...call, id: "fc2", call_id: "c3" };
  const tick = { ...reminder, id: "ctr2" };
  h.observe({ type: "response.done", response: { id: "r2", output: [next, tick] } });
  assert.equal(h.finish("r2", true), undefined);
  assert.deepEqual(h.prepare([...projected, next]), [...expected, next, tick]);
});

test("streamed-only items are ordered by index, deduplicated and isolated from other responses", () => {
  const h = new NativeHistory();
  h.observe(created);
  for (const [output_index, item] of [...output.entries()].reverse()) {
    h.observe({ type: "response.output_item.done", item, output_index });
  }
  h.observe({ type: "response.output_item.done", item: clock, output_index: 3 });
  h.observe({ type: "response.output_item.done", item: call, output_index: 0, response_id: "wrong" });
  h.observe({ type: "response.completed", response: { id: "wrong", output: [call] } });
  h.observe({ type: "response.completed", response: { id: "r", output: [] } });
  assert.equal(h.finish("wrong", true), undefined);
  assert.equal(h.finish("r", true), Date.parse(deadline.deadline));
  assert.equal(h.finish("r", true), undefined);
  assert.deepEqual(h.prepare([reasoning, message, call]), output);
});

test("failed and abandoned attempts never contribute replay items", () => {
  for (const failed of [true, false]) {
    const h = new NativeHistory();
    h.observe(created);
    h.observe(completed);
    if (failed) h.finish("r", false);
    else h.prepare([]);
    assert.equal(h.finish("r", true), undefined);
    assert.deepEqual(h.prepare([call]), [call]);
  }
});

test("compaction and context edits do not resurrect discarded content or lose the cutoff", () => {
  const h = record();
  const edited = { ...message, content: [{ type: "output_text", text: "redacted" }] };
  const changed = { ...call, arguments: "{}" };
  const items = h.prepare([reasoning, edited, changed]);
  assert.deepEqual(items.slice(-2), [edited, changed]);
  const summary = { role: "user", content: "summary" };
  assert.deepEqual(h.prepare([summary]), [summary, deadline]);
  assert.deepEqual(h.prepare([summary, deadline]), [summary, deadline]);
  assert.deepEqual(new NativeHistory().prepare([call]), [call]);
});

test("only the matching incomplete deadline reason signals expiry", () => {
  for (const reason of ["max_output_tokens", "reasoning_deadline_exceeded"]) {
    const h = new NativeHistory();
    h.observe(created);
    h.observe({ type: "response.incomplete", response: { id: "r", incomplete_details: { reason } } });
    assert.equal(h.finish("r", false), reason === "max_output_tokens" ? undefined : "expired");
    assert.deepEqual(h.prepare([call]), [call]);
  }
});

test("a later activation cannot extend replay after compaction", () => {
  const h = record();
  const later = { ...deadline, id: "later", deadline: "2026-12-09T14:00:00Z" };
  h.observe({ type: "response.created", response: { id: "r2" } });
  h.observe({ type: "response.completed", response: { id: "r2", output: [later, { ...call, id: "fc2" }] } });
  h.finish("r2", true);
  assert.deepEqual(h.prepare([{ role: "user", content: "summary" }]).at(-1), deadline);
});

test("ordinary follow-ups keep historical timing only for an intact prefix and accept a new deadline", () => {
  const user = { role: "user", content: "first task" };
  const next = { role: "user", content: "second task" };
  const final = { ...message, phase: "final_answer" };
  for (const edit of ["none", "user", "answer"]) {
    const h = new NativeHistory();
    h.prepare([user]);
    h.observe(created);
    h.observe({ ...completed, response: { id: "r", output: [deadline, reminder, final] } });
    h.finish("r", true);
    assert.ok(h.seal());
    const prior = edit === "user" ? { ...user, content: "edited" } : user;
    const answer = edit === "answer" ? { ...final, content: [{ text: "replacement" }] } : final;
    const input = [prior, answer, next];
    assert.deepEqual(h.prepare(input), edit === "none" ? [user, deadline, reminder, final, next] : input);
    const renewed = { ...deadline, reason: "turn_start", id: "new", deadline: "2026-12-10T14:00:00Z" };
    h.observe(created);
    h.observe({ ...completed, response: { id: "r", output: [renewed, call] } });
    assert.equal(h.finish("r", true), Date.parse(renewed.deadline));
    h.invalidate();
    assert.deepEqual(h.prepare([next]), [next, renewed]);
  }
});

test("a terminal array wins over incomplete stream details and preserves hosted output without ids", () => {
  const h = new NativeHistory();
  h.observe(created);
  h.observe({ type: "response.output_item.done", item: reminder, output_index: 0 });
  const extra = { type: "hosted_result", value: 3 };
  h.observe({ type: "response.completed", response: { id: "r", output: [extra, call] } });
  h.finish("r", true);
  assert.deepEqual(h.prepare([{ role: "user" }, call]), [{ role: "user" }, extra, call]);
});
