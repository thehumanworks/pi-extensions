import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readHandoff, startBrain } from "../brain.ts";

test("new brains offer a handoff outline, and only a usable saved brief can be forwarded", t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-handoff-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  startBrain(dir, "first", "first.jsonl");
  const file = join(dir, "handoff.md");
  assert.match(readFileSync(file, "utf8"), /Verified state and evidence/);
  assert.throws(() => readHandoff(dir), /only headings/);
  writeFileSync(file, "x".repeat(33 * 1024));
  assert.throws(() => readHandoff(dir), /32 KiB/);
  const authored = "Keep CSV headers stable. Header tests pass. Next: verify empty input.\n";
  writeFileSync(file, authored);
  startBrain(dir, "second", "second.jsonl");
  assert.equal(readHandoff(dir), authored);
  assert.equal(readHandoff(join(dir, "archive", "first")), authored);
});
