import assert from "node:assert/strict";
import { test } from "node:test";
import { readClock, reminder } from "../src/local.ts";

test("each request gets a fresh time and the same cutoff, even after a focused check", () => {
  const turn = { phase: "running", route: "local", deadline: 86400000, gate: "open" } as const;
  const first = reminder(turn, 0);
  const last = reminder({ ...turn, gate: "spent" }, 86399000);
  for (const item of [first, last]) {
    assert.equal(item.role, "system");
    assert.match(item.content, /1970-01-02T00:00:00.000Z/);
    assert.match(item.content, /permissions/);
    assert.doesNotMatch(item.content, /persistent_clock/); // Can run without tools.
  }
  assert.match(first.content, /1970-01-01T00:00:00.000Z/);
  assert.match(last.content, /1970-01-01T23:59:59.000Z/);
  assert.doesNotMatch(last.content, /Final verification/);
  assert.match(last.content, /Follow the requested output format exactly/);
});

test("clock waits respect steering, deadlines and bounds without wall time", async () => {
  let now = 0;
  const sleep = async (ms = 0) => { now += ms; };
  const read = (seconds: number, pending = () => false) =>
    readClock(5500, seconds, new AbortController().signal, pending, () => now, sleep);
  assert.equal((await read(0)).remainingSeconds, 5);
  assert.equal((await read(2)).remainingSeconds, 3);
  await read(10, () => now >= 3000);
  assert.equal(now, 3000);
  assert.equal((await read(3600)).remainingSeconds, 0);
  assert.equal(now, 5500);
  for (const invalid of [-1, 0.2, 3601, NaN, Infinity]) await assert.rejects(read(invalid), /integer/);
});

test("clock cancels a pending timer and respects pre-abort", async () => {
  const controller = new AbortController();
  const wait = () => readClock(Date.now() + 50000, 30, controller.signal, () => false);
  const pending = wait();
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(wait(), { name: "AbortError" });
});
