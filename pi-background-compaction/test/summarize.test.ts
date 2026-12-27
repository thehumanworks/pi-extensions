import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { serializeConversation as piSerialize } from "@earendil-works/pi-coding-agent";
import type { SummaryJob } from "../src/controller.ts";
import { planCompaction } from "../src/plan.ts";
import { CODING_PROMPTS } from "../src/prompts.ts";
import { formatFiles, requestSummary, serializeConversation, serializedRequest, stripFiles, transcriptRequest, writeSummary } from "../src/summarize.ts";
import { assistant, config, session, usage } from "./helpers.ts";

const style = { prompts: CODING_PROMPTS, toolResultChars: 2000 };
const model = { provider: "test", id: "m" } as Model<Api>;

const budgets = config({ maxTokens: 12000, summaryMaxChars: 32000, previousSummaryMaxChars: 32000, compressionMaxTokens: 8000 });
function largeJob(): SummaryJob {
	const { manager } = session(6);
	const plan = planCompaction(manager.getBranch(), 2000)!;
	plan.previousSummary = "EARLY DECISION " + "x".repeat(40000) + "\n\n<read-files>\nold-path\n</read-files>";
	return { plan, mode: "transcript", transcript: [assistant(plan.previousSummary)], startedAt: 1, signal: new AbortController().signal, reason: "turn" };
}

test("a user example immediately preceding a real file footer survives", () => {
	for (const tag of ["read-files", "modified-files"]) {
		const example = `Example:\n<${tag}>\na.ts\n</${tag}>`;
		const footer = formatFiles({ readFiles: ["real.ts"], modifiedFiles: ["edited.ts"] });
		assert.equal(stripFiles(example + footer), example);
		assert.equal(stripFiles(example + formatFiles({ readFiles: ["file"], modifiedFiles: [] })), example);
		assert.equal(stripFiles(example), example);
	}
});

test("rebuild uses prior decisions without requiring a budget and does not repeat on refresh", async () => {
	const job = largeJob();
	job.plan.ordinal = 5;
	const prompts: string[] = [];
	for (const base of [undefined, { requests: 1, startedAt: 1, usage: usage(50) }]) {
		await writeSummary({ ...job, base, mode: "serialized" }, config({ rebuildEvery: 5 }), {
			model, sessionId: "test", sessionThinking: "off",
			complete: async (_model, context) => { prompts.push(JSON.stringify(context.messages)); return assistant("done"); },
		});
	}
	assert.match(prompts[0]!, /Rebuild the checkpoint/);
	assert.match(prompts[0]!, /EARLY DECISION/);
	assert.match(prompts[0]!, /question 0/);
	assert.doesNotMatch(prompts[1]!, /Rebuild the checkpoint/);
});

test("oversized previous checkpoint is compressed before updating", async () => {
	const calls: { text: string; maxTokens?: number }[] = [];
	const output = await writeSummary(largeJob(), budgets, {
		model: { ...model, maxTokens: 16000, contextWindow: 100000 }, sessionId: "test", sessionThinking: "off",
		complete: async (_model, context, options) => {
			calls.push({ text: JSON.stringify(context.messages), maxTokens: options.maxTokens });
			return assistant(calls.length === 1 ? "KEEP EARLY" : "final checkpoint", { usage: usage(calls.length * 100) });
		},
	});
	assert.equal(calls.length, 2);
	assert.match(calls[0]!.text, /EARLY DECISION/);
	assert.doesNotMatch(calls[0]!.text, /old-path|question 0/);
	assert.match(calls[1]!.text, /KEEP EARLY/);
	assert.match(calls[1]!.text, /question 0/);
	assert.doesNotMatch(calls[1]!.text, /EARLY DECISION|old-path/);
	assert.deepEqual(calls.map((call) => call.maxTokens), [8000, 12000]);
	assert.equal(output.usage.totalTokens, 300);
	assert.equal(output.requests, 2);
	assert.equal(output.text, "final checkpoint");
});

test("incomplete or over-budget replies at either stage cannot become summaries", async () => {
	for (const stage of [1, 2]) {
		for (const response of [assistant(""), assistant("partial", { stopReason: "length" }), assistant("x".repeat(32001)), assistant("<read-files>\na\n</read-files>")]) {
			let calls = 0;
			await assert.rejects(writeSummary(largeJob(), budgets, {
				model, sessionId: "test", sessionThinking: "off",
				complete: async () => ++calls === stage ? response : assistant("valid"),
			}), /empty|limit/);
			assert.equal(calls, stage);
		}
	}
});

test("only trailing file lists are stripped; examples stay in the summary", () => {
	const example = "Keep this example:\n\n<read-files>\na.ts\n</read-files>\n\nThen test it.";
	assert.equal(stripFiles(example + formatFiles({ readFiles: ["x"], modifiedFiles: ["y"] })), example);
	assert.equal(stripFiles("literal <modified-files>keep</modified-files>"), "literal <modified-files>keep</modified-files>");
});

test("file budget includes tags and separators, skipping whole paths that cannot fit", () => {
	const files = { readFiles: ["a"], modifiedFiles: ["b", "c".repeat(200)] };
	const exact = "\n\n<modified-files>\nb\n</modified-files>";
	assert.equal(formatFiles(files, { maxFileListChars: exact.length }), exact);
	assert.equal(formatFiles(files, { maxFileListChars: exact.length - 1 }), "\n\n<read-files>\na\n</read-files>");
	assert.equal(formatFiles(files, { maxFileListChars: 0 }), "");
	assert.equal(formatFiles(files, { includeReadFiles: false, maxModifiedFiles: 0 }), "");
});

test("serialization matches Pi's apart from the truncation marker", () => {
	const messages = [
		{ role: "user" as const, content: "fix the bug", timestamp: 0 },
		assistant("looking", { content: [{ type: "text", text: "looking" }, { type: "toolCall", id: "1", name: "read", arguments: { path: "a.ts" } }] }),
		{ role: "toolResult" as const, toolCallId: "1", toolName: "read", content: [{ type: "text" as const, text: "y".repeat(5000) }], isError: false, timestamp: 0 },
	];
	const marker = (text: string) => text.replace(/\n\n\[\.\.\. (\d+) more characters[^\]]*\]/g, "[cut $1]");
	assert.equal(marker(serializeConversation(messages, 2000)), marker(piSerialize(messages)));
	assert.match(serializeConversation(messages, 100), /\[\.\.\. 4900 more characters omitted from this transcript only; the assistant received the complete output\]/);
});

test("serialized requests carry the previous summary and focus", () => {
	const context = serializedRequest({ messages: [{ role: "user", content: "hello", timestamp: 0 }], previousSummary: "earlier" }, { ...style, focus: "tests" });
	assert.equal(context.systemPrompt, CODING_PROMPTS.system);
	const text = (context.messages[0]!.content as { text: string }[])[0]!.text;
	assert.match(text, /<conversation>\n\[User\]: hello\n<\/conversation>/);
	assert.match(text, /<previous-summary>\nearlier\n<\/previous-summary>/);
	assert.ok(text.includes(CODING_PROMPTS.update));
	assert.ok(text.endsWith("Additional focus: tests"));
});

test("transcript requests append one instruction to the native conversation", () => {
	const system = { role: "system" as const, content: "You are Pi.", timestamp: 0 };
	const context = transcriptRequest([system, { role: "user", content: "hi", timestamp: 0 }, assistant("hello")], style);
	assert.equal(context.systemPrompt, undefined);
	assert.equal(context.messages.length, 4);
	assert.equal(context.messages[0]!.role, "system");
	assert.equal(context.messages[3]!.role, "user");
});

test("file lists are replaced, not duplicated", () => {
	const files = { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] };
	const copied = `## Objective\n- x${formatFiles({ readFiles: ["old.ts"], modifiedFiles: [] })}`;
	assert.equal(stripFiles(copied) + formatFiles(files), "## Objective\n- x\n\n<read-files>\na.ts\n</read-files>\n\n<modified-files>\nb.ts\n</modified-files>");
});

test("failed, truncated, and tool-calling replies are not summaries", async () => {
	const reply = (overrides: Partial<AssistantMessage>) => async () => ({ ...assistant("summary"), usage: usage(10), ...overrides });
	assert.equal((await requestSummary(reply({}), model, { messages: [] }, {})).text, "summary");
	await assert.rejects(requestSummary(reply({ stopReason: "length" }), model, { messages: [] }, {}), /output token limit/);
	await assert.rejects(requestSummary(reply({ content: [{ type: "toolCall", id: "1", name: "read", arguments: {} }] }), model, { messages: [] }, {}), /called a tool/);
	await assert.rejects(requestSummary(reply({ content: [] }), model, { messages: [] }, {}), /empty/);
	let calls = 0;
	const flaky = async () => (calls++ === 0 ? { ...assistant(""), stopReason: "error" as const, errorMessage: "overloaded" } : assistant("second try"));
	await assert.rejects(requestSummary(flaky, model, { messages: [] }, {}), /overloaded/);
	assert.equal(calls, 1);
});
