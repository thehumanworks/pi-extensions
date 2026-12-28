import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compactionSettings, readConfig } from "../src/config.ts";
import { PI_PROMPTS } from "../src/prompts.ts";

test("rebuilds are opt-in and use an integer interval", () => {
	assert.equal(readConfig({}, "/tmp", {}).rebuildEvery, undefined);
	assert.equal(readConfig({ backgroundCompaction: { rebuildEvery: 5 } }, "/tmp", {}).rebuildEvery, 5);
	assert.throws(() => readConfig({}, "/tmp", { PI_BACKGROUND_COMPACTION_REBUILD_EVERY: "-1" }), /rebuildEvery/);
});

test("operationTimeoutMs overrides are bounded", () => {
	assert.equal(readConfig({}, "/tmp", { PI_BACKGROUND_COMPACTION_OPERATION_TIMEOUT_MS: "600000" }).operationTimeoutMs, 600000);
	assert.throws(() => readConfig({ backgroundCompaction: { operationTimeoutMs: -1 } }, "/tmp", {}), /operationTimeoutMs/);
});

test("summary budgets are optional positive integers", () => {
	const budgets = { summaryMaxChars: 32000, previousSummaryMaxChars: 30000, compressionMaxTokens: 8000 };
	const settings = readConfig({ backgroundCompaction: budgets }, "/tmp", {});
	for (const [key, value] of Object.entries(budgets)) {
		assert.equal(settings[key as keyof typeof budgets], value);
		assert.throws(() => readConfig({ backgroundCompaction: { [key]: 0 } }, "/tmp", {}), new RegExp(key));
	}
});

test("file limits accept zero and reject invalid settings", () => {
	const settings = { backgroundCompaction: { maxModifiedFiles: 20, includeReadFiles: false, maxFileListChars: 4000 } };
	const config = readConfig(settings, "/tmp", { PI_BACKGROUND_COMPACTION_MAX_MODIFIED_FILES: "0" });
	assert.equal(config.maxModifiedFiles, 0);
	assert.equal(config.includeReadFiles, false);
	assert.equal(config.maxFileListChars, 4000);
	for (const [key, value] of Object.entries({ maxModifiedFiles: 1.5, maxFileListChars: -1, includeReadFiles: "maybe" })) {
		assert.throws(() => readConfig({ backgroundCompaction: { [key]: value } }, "/tmp", {}), new RegExp(key));
	}
});

test("defaults", () => {
	const config = readConfig({}, "/tmp", {});
	assert.equal(config.enabled, false);
	assert.equal(config.trigger, 0.7);
	assert.equal(config.swap, "threshold");
	assert.equal(config.request, "auto");
	assert.equal(config.model, undefined);
	assert.equal(config.promptName, "coding");
	assert.equal(config.toolResultChars, 16_000);
	assert.equal(config.timeoutMs, 300_000);
	assert.equal(config.retries, 2);
	assert.equal(config.retryDelayMs, 10_000);
});

test("settings and environment overrides", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bg-config-"));
	await writeFile(join(dir, "focus.md"), "Keep test names.\n");
	const config = readConfig(
		{ backgroundCompaction: { trigger: 0.7, model: "openai/gpt-6.1-sol", prompt: "pi", focus: "@focus.md", keepRecentTokens: 8000 } },
		dir,
		{ PI_BACKGROUND_COMPACTION_TRIGGER: "0.9", PI_BACKGROUND_COMPACTION_REQUEST: "transcript", PI_BACKGROUND_COMPACTION_TRACE: "/tmp/t.jsonl" },
	);
	assert.equal(config.trigger, 0.9);
	assert.equal(config.model, "openai/gpt-6.1-sol");
	assert.equal(config.request, "transcript");
	assert.equal(config.prompts.initial, PI_PROMPTS.initial);
	assert.equal(config.focus, "Keep test names.");
	assert.equal(config.keepRecentTokens, 8000);
	assert.equal(config.trace, "/tmp/t.jsonl");
	const retry = readConfig({ backgroundCompaction: { retries: 0 } }, dir, { PI_BACKGROUND_COMPACTION_RETRY_DELAY_MS: "500" });
	assert.equal(retry.retries, 0);
	assert.equal(retry.retryDelayMs, 500);
	assert.equal(readConfig({}, dir, { PI_BACKGROUND_COMPACTION: "0" }).enabled, false);
	assert.throws(() => readConfig({ backgroundCompaction: { model: "session" } }, dir, {}), /explicit provider\/modelId/);
});

test("enabling requires an explicit model, and a model alone does not enable", () => {
	assert.equal(readConfig({ backgroundCompaction: { model: "test/cheap" } }, "/tmp", {}).enabled, false);
	assert.throws(() => readConfig({ backgroundCompaction: { enabled: true } }, "/tmp", {}), /set a compaction model/);
	assert.throws(() => readConfig({}, "/tmp", { PI_BACKGROUND_COMPACTION: "1" }), /set a compaction model/);
	assert.equal(readConfig({}, "/tmp", { PI_BACKGROUND_COMPACTION: "1", PI_BACKGROUND_COMPACTION_MODEL: "test/cheap" }).enabled, true);
});

test("session commands override environment and file controls", () => {
	const config = readConfig(
		{ backgroundCompaction: { enabled: true, model: "test/file" } }, "/tmp",
		{ PI_BACKGROUND_COMPACTION: "1", PI_BACKGROUND_COMPACTION_MODEL: "test/env" },
		{ enabled: false, model: "test/command" },
	);
	assert.equal(config.enabled, false);
	assert.equal(config.model, "test/command");
});

test("invalid settings are rejected", () => {
	assert.throws(() => readConfig({ backgroundCompaction: { trigger: 2 } }, "/tmp", {}), /trigger/);
	assert.throws(() => readConfig({ backgroundCompaction: { swap: "later" } }, "/tmp", {}), /swap/);
	assert.throws(() => readConfig({ backgroundCompaction: { model: "gpt" } }, "/tmp", {}), /model/);
	assert.throws(() => readConfig({ backgroundCompaction: { prompt: "nope" } }, "/tmp", {}), /prompt/);
	assert.throws(() => readConfig({ backgroundCompaction: [] }, "/tmp", {}), /object/);
});

test("compaction settings follow Pi's model overrides", () => {
	const settings = { compaction: { reserveTokens: 20000, modelOverrides: { "openai/big": { reserveTokens: 400000 } } } };
	assert.deepEqual(compactionSettings(settings, { provider: "openai", id: "big" }), { enabled: true, reserveTokens: 400000, keepRecentTokens: 20000 });
	assert.deepEqual(compactionSettings(settings, { provider: "openai", id: "small" }), { enabled: true, reserveTokens: 20000, keepRecentTokens: 20000 });
	assert.deepEqual(compactionSettings(undefined), { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 });
	assert.equal(compactionSettings({ compaction: { enabled: false } }).enabled, false);
});
