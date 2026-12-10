import assert from "node:assert/strict";
import { test } from "node:test";
import { blockReason, boundaryCue, checkpointNotice, configuredRequired, lines } from "../policy.ts";

test("the required line stays ahead of Pi's compaction on small windows", () => {
  assert.deepEqual(lines(272_000), { plan: 70, required: 85, checkpoints: [25, 50, 70, 75, 80, 85] });
  assert.deepEqual(lines(Infinity).required, 85);
  // Compaction starts at 91.8% of 200k and 87.2% of 128k by default.
  assert.equal(lines(200_000).required, 83);
  assert.deepEqual(lines(128_000), { plan: 59, required: 74, checkpoints: [25, 50, 59, 64, 69, 74] });
  assert.deepEqual(lines(32_000), { plan: 35, required: 50, checkpoints: [25, 35, 40, 45, 50] });
  assert.equal(lines(1_000_000, 60).required, 60);
  assert.deepEqual(lines(272_000, null), { plan: 70, required: null, checkpoints: [25, 50, 70, 75, 80, 85, 90, 95] });
});

test("PI_CONTEXT_CLEAR_AT accepts a percentage or off, and reports anything else", () => {
  assert.deepEqual(configuredRequired(undefined), { required: 85 });
  assert.deepEqual(configuredRequired(" "), { required: 85 });
  assert.deepEqual(configuredRequired("70"), { required: 70 });
  assert.deepEqual(configuredRequired("OFF"), { required: null });
  for (const bad of ["0", "49", "96", "82.5", "soon"]) assert.deepEqual(configuredRequired(bad), { required: 85, invalid: bad });
});

test("notices escalate from a reading to a boundary request to a requirement", () => {
  const l = lines(500_000);
  const at = (tokens: number) => ({ tokens, contextWindow: 500_000, percent: tokens / 5_000 });
  assert.equal(checkpointNotice(25, at(125_000), l, true), "Pi context usage (25% checkpoint): estimated 125,000 / 500,000 tokens (25.0% used).");
  const plan = checkpointNotice(75, at(380_000), l, true);
  assert.match(plan, /required at 85%, about 45,000 tokens from here/);
  assert.match(plan, /next natural boundary/);
  const required = checkpointNotice(85, at(430_000), l, true);
  assert.match(required, /^Pi context handoff required \(85% limit reached\): estimated 430,000 \/ 500,000 tokens \(86\.0% used\)/);
  assert.match(required, /blocked until you do/);

  // A session that cannot clear only gets the reading, never an instruction it cannot follow.
  assert.equal(checkpointNotice(85, at(430_000), l, false), "Pi context usage (85% checkpoint): estimated 430,000 / 500,000 tokens (86.0% used).");
  const advisory = checkpointNotice(90, at(450_000), lines(500_000, null), true);
  assert.match(advisory, /next natural boundary/);
  assert.doesNotMatch(advisory, /required|blocked/);

  assert.match(boundaryCue(76, l), /starts a new unit of work/);
  assert.match(boundaryCue(90, l), /required at 85% and other tools are blocked/);
  assert.match(blockReason(86.04, 85), /^Not run: context is at 86\.0% and a handoff is required at 85%/);
});
