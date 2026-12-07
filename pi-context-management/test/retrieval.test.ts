import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { historyItems, historyText } from "../history.ts";
import { rankHistory } from "../retrieval.ts";

const user = (text: string) => ({ role: "user" as const, content: text, timestamp: Date.now() });

test("ranking retrieves the intended source from paths, corrections, scattered terms and long output", () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage(user("Use blue for the widget panel."));
  const correction = sm.appendMessage(user("Correction: use green for the widget panel."));
  const path = sm.appendMessage(user("Change only src/cache-index.ts."));
  sm.appendMessage(user("Change src/cache/index.ts.bak in another task."));
  const long = sm.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: "call",
    content: [{ type: "text", text: "retry ".repeat(2000) + "E319 retry quota exceeded in syncQueue; 3/7 passed." }],
    isError: true, timestamp: 100 });
  sm.appendMessage(user("Retry this step. The quota is enough."));
  sm.appendMessage(user("E319 in the unrelated exporter."));
  for (let i = 0; i < 30; i++) sm.appendMessage(user("Routine retry scheduled for another worker."));

  const search = (query: string) => rankHistory(historyItems(sm.getBranch(), undefined, true), query, 5);
  for (const [query, id] of [
    ["widget panel", correction], ["src/cache-index.ts", path], ["E319 quota retry", long],
    ["what was the syncQueue quota", long], ["sync queue", long], ["3/7 passed", long],
  ]) assert.equal(search(query).hits[0]?.id, id, query);
  const hit = search("E319 quota retry").hits[0]!;
  assert.ok(hit.offset > 10_000);
  assert.match(hit.excerpt, /E319 retry quota exceeded/);
  assert.ok(hit.excerpt.length <= 360);
  assert.match(hit.source, /\[error\]/);
  assert.equal(search("E3190").total, 0);
  assert.equal(search("canary").total, 0);
  assert.equal(search("retry").hits.length, 5);
  assert.equal(rankHistory(historyItems(sm.getBranch()), "quota", 1, "user").hits[0]?.role, "user");
});

test("lookup and retention honor the active branch and latest content edits across compaction", () => {
  const sm = SessionManager.inMemory();
  const edited = sm.appendMessage(user("private-original"));
  const keep = sm.appendMessage(user("verified-anchor"));
  const removed = sm.appendMessage(user("obsolete-removal"));
  sm.appendMessage(user("abandoned-direction"));
  sm.branch(removed);
  sm.appendContextEdit(edited, { content: "outdated-replacement" });
  sm.appendContextEdit(edited, { content: "corrected-through-edit" });
  sm.appendContextEdit(removed, null);
  sm.appendCompaction("phase summary", keep, 500);
  sm.appendCustomMessageEntry("context-usage-checkpoint", "fake checkpoint hit", true);
  sm.appendMessage({ role: "toolResult", toolName: "search_context", toolCallId: "lookup", isError: false,
    content: [{ type: "text", text: "A cached copy of obsolete-removal" }], timestamp: 5 });
  sm.appendMessage({ role: "bashExecution", command: "echo excluded", output: "private output", exitCode: 0,
    cancelled: false, truncated: false, excludeFromContext: true, timestamp: 5 });
  const branch = sm.getBranch();
  const searchable = [...historyItems(branch, undefined, true)].map(historyText);
  assert.deepEqual(searchable, ["corrected-through-edit", "verified-anchor", "phase summary"]);
  assert.deepEqual([...historyItems(branch, new Set([edited, removed]))].map(historyText), ["corrected-through-edit"]);
});

test("private thinking and image bytes stay out of searchable text", () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage({ role: "assistant",
    content: [{ type: "thinking", thinking: "private-thought" }, { type: "text", text: "public finding" }],
    api: "test", provider: "test", model: "test", stopReason: "stop", timestamp: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  sm.appendMessage({ role: "user", content: [{ type: "image", data: "encoded-pixels", mimeType: "image/png" }], timestamp: 2 });
  assert.deepEqual([...historyItems(sm.getBranch(), undefined, true)].map(historyText), ["public finding", "[image]"]);
});
