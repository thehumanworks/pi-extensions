import {
	type Api,
	type AssistantMessage,
	type Context,
	contentText,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type ThinkingLevel,
	type Usage,
	uuidv7,
} from "@earendil-works/pi-ai";
import { convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";
import type { BackgroundCompactionConfig } from "./config.ts";
import type { SummaryJob, SummaryOutput } from "./controller.ts";
import { PermanentError } from "./jobs.ts";
import type { AgentMessage, FileLists, Plan } from "./plan.ts";
import { type PromptSet, REBUILD, WORKING_STATE, workingPrompts } from "./prompts.ts";

export type Complete = (model: Model<Api>, context: Context, options: SimpleStreamOptions) => Promise<AssistantMessage>;

export interface SummaryStyle {
	prompts: PromptSet;
	/** Extra instructions appended to the summary request. */
	focus?: string;
	/** Characters of each tool result kept when serializing; Pi keeps 2000. */
	toolResultChars: number;
}

export interface SummaryText {
	text: string;
	usage: Usage;
}

/**
 * Shorten a tool result for the summary transcript. The marker says the cut is the transcript's, not
 * the tool's: Pi's own wording ("N more characters truncated") leads summarizers to report that the
 * agent never saw the whole output and must read it again.
 */
function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters omitted from this transcript only; the assistant received the complete output]`;
}

/** Pi's summary serialization, with a configurable tool-result limit. Thinking is omitted. */
export function serializeConversation(messages: Message[], toolResultChars: number): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			const text = contentText(message.content, "");
			if (text) parts.push(`[User]: ${text}`);
		} else if (message.role === "assistant") {
			const calls = message.content.flatMap((block) =>
				block.type === "toolCall"
					? [`${block.name}(${Object.entries(block.arguments).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(", ")})`]
					: [],
			);
			if (message.content.some((block) => block.type === "text")) parts.push(`[Assistant]: ${contentText(message.content)}`);
			if (calls.length > 0) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
		} else if (message.role === "toolResult") {
			const text = contentText(message.content, "");
			if (text) parts.push(`[Tool result]: ${truncate(text, toolResultChars)}`);
		}
	}
	return parts.join("\n\n");
}

const userText = (text: string): Message => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });

/** A standalone request: the summarized messages as text, so any model can write the summary. */
export function serializedRequest(plan: Pick<Plan, "messages" | "previousSummary">, style: SummaryStyle): Context {
	let text = `<conversation>\n${serializeConversation(convertToLlm(plan.messages), style.toolResultChars)}\n</conversation>\n\n`;
	if (plan.previousSummary) text += `<previous-summary>\n${plan.previousSummary}\n</previous-summary>\n\n`;
	text += plan.previousSummary ? style.prompts.update : style.prompts.initial;
	if (style.focus) text += `\n\nAdditional focus: ${style.focus}`;
	return { systemPrompt: style.prompts.system, messages: [userText(text)] };
}

/**
 * The conversation as the session model last received it, prompt and tool declarations included, plus
 * one instruction. Providers serve the shared prefix from the prompt cache.
 */
export function transcriptRequest(messages: AgentMessage[], style: SummaryStyle): Context {
	let text = style.prompts.transcript;
	if (style.focus) text += `\n\nAdditional focus: ${style.focus}`;
	return { messages: [...convertToLlm(messages), userText(text)] };
}

type FileLimits = Pick<BackgroundCompactionConfig, "includeReadFiles" | "maxModifiedFiles" | "maxFileListChars">;

export function hasFileLimits(config: FileLimits): boolean {
	return config.includeReadFiles === false || config.maxModifiedFiles !== undefined || config.maxFileListChars !== undefined;
}

const section = (tag: string, paths: string[]) => paths.length ? `\n\n<${tag}>\n${paths.join("\n")}\n</${tag}>` : "";

/** Select whole paths newest first, then store them in chronological order for the next update. */
export function boundedFiles(files: FileLists, config: FileLimits): FileLists {
	if (!hasFileLimits(config)) return { readFiles: [...files.readFiles].sort(), modifiedFiles: [...files.modifiedFiles].sort() };
	let remaining = config.maxFileListChars ?? Infinity;
	function take(paths: string[], tag: string, count = Infinity): string[] {
		const kept: string[] = [];
		const overhead = section(tag, [""]).length;
		for (let i = paths.length - 1; i >= 0 && kept.length < count; i--) {
			const path = paths[i]!;
			const size = path.length + (kept.length ? 1 : overhead);
			if (size > remaining) continue;
			remaining -= size;
			kept.push(path);
		}
		return kept.reverse();
	}
	const modifiedFiles = take(files.modifiedFiles, "modified-files", config.maxModifiedFiles);
	const readFiles = config.includeReadFiles === false ? [] : take(files.readFiles, "read-files");
	return { readFiles, modifiedFiles };
}

export function formatFiles(files: FileLists, config?: FileLimits): string {
	const lists = config ? boundedFiles(files, config) : files;
	return section("read-files", lists.readFiles) + section("modified-files", lists.modifiedFiles);
}

/** Only remove standalone Pi-style footer blocks, never examples in the middle of prose. */
export function stripFiles(summary: string): string {
	const lines = summary.trim().split(/\r?\n/);
	let end = lines.length;
	// Pi emits at most one block of each type, in this order backwards, after a blank line.
	for (const tag of ["modified-files", "read-files"]) {
		if (lines[end - 1] !== `</${tag}>`) continue;
		const start = lines.lastIndexOf(`<${tag}>`, end - 1);
		if (start === -1 || (start > 0 && lines[start - 1] !== "")) break;
		end = Math.max(0, start - 1);
	}
	return lines.slice(0, end).join("\n").trim();
}

class OutputLimitError extends PermanentError {}

export function boundedRetries(config: BackgroundCompactionConfig): boolean {
	return !!(config.operationTimeoutMs || config.pauseOnFailure || config.summaryMaxChars || config.previousSummaryMaxChars);
}

/** Use the same terminal categories before scheduling a retry and before attempting overflow recovery. */
export function terminalFailure(message: string): "authorization" | "cancelled" | undefined {
	if (/unauthori[sz]ed|forbidden|not signed in|authori[sz]ation|authentication|api key|\b40[13]\b/i.test(message)) return "authorization";
	if (/\b(?:aborted|cancelled|canceled|AbortError)\b/i.test(message)) return "cancelled";
	return undefined;
}

/** Dispatch once. Only the durable queue schedules retries. */
export async function requestSummary(complete: Complete, model: Model<Api>, context: Context, options: SimpleStreamOptions): Promise<SummaryText> {
	options.signal?.throwIfAborted();
	let response: AssistantMessage;
	try {
		response = await complete(model, context, { ...options, maxRetries: 0 });
		if (response.stopReason === "aborted" || terminalFailure(response.rawStopReason ?? "") === "cancelled") throw new PermanentError("aborted");
		if (response.stopReason === "error") throw new Error(response.errorMessage || response.rawStopReason || "the provider returned an error");
	} catch (error) {
		const status = (error as { status?: number } | null)?.status;
		const reason = terminalFailure(String(error));
		if (status === 401 || status === 403 || reason === "authorization") throw new PermanentError("authorization failed");
		if (reason === "cancelled") throw new PermanentError("aborted");
		throw error;
	}
	if (response.stopReason === "length") throw new OutputLimitError("the summary hit the output token limit");
	if (response.content.some((block) => block.type === "toolCall")) throw new Error("the summarizer called a tool");
	const text = contentText(response.content.filter((block) => block.type === "text")).trim();
	if (!text) throw new Error("the summary was empty");
	return { text, usage: response.usage };
}

/** What a summary request runs on: the resolved summarizer model and the session it serves. */
export interface SummaryHost {
	model: Model<Api>;
	complete: Complete;
	/** The session's thinking level, used when `thinking` is `session`. */
	sessionThinking: ThinkingLevel | "off";
	/** Session ID for cache routing of transcript requests. */
	sessionId: string;
}

/** Reject an unusable body even when restoring output generated under older settings. */
export function checkedBody(text: string, limit?: number): string {
	const body = stripFiles(text);
	if (!body) throw new PermanentError("the summary body was empty");
	if (limit !== undefined && body.length > limit) throw new OutputLimitError(`the summary exceeded the ${limit} character limit`);
	return body;
}

function rebuilding(config: BackgroundCompactionConfig, plan: Plan): boolean {
	return !!config.rebuildEvery && !!plan.ordinal && plan.ordinal % config.rebuildEvery === 0;
}

export function standaloneUpdates(config: BackgroundCompactionConfig, plan: Plan): boolean {
	return rebuilding(config, plan) || hasFileLimits(config) || config.previousSummaryMaxChars !== undefined || config.summaryMaxChars !== undefined;
}

/** Compute the available room for each stage separately. */
function send(job: SummaryJob, config: BackgroundCompactionConfig, host: SummaryHost, request: Context, transcript: boolean, cap?: number): Promise<SummaryText> {
	const { model } = host;
	const thinking = config.thinking === "session" ? host.sessionThinking : config.thinking;
	// The request and its summary must fit the summarizer's context window.
	const input = request.messages.reduce((sum, message) => sum + estimateTokens(message), Math.ceil((request.systemPrompt?.length ?? 0) / 4));
	const room = model.contextWindow > 0 ? model.contextWindow - input - 1024 : Number.POSITIVE_INFINITY;
	// Reasoning counts against the cap, so leave room for a high session thinking level.
	const maxTokens = Math.min(cap ?? Infinity, config.maxTokens ?? Math.min(model.maxTokens || 16384, 65536), model.maxTokens || Infinity, room);
	if (maxTokens < 1024) throw new PermanentError(`the summary request does not fit ${model.provider}/${model.id}'s context window`);
	const options: SimpleStreamOptions = {
		signal: job.signal,
		maxTokens,
		reasoning: model.reasoning && thinking !== "off" ? (thinking as ThinkingLevel) : undefined,
		// Transcript requests share the session's cache routing. Standalone summaries skip cache writes,
		// which is also how bridge providers recognize a one-off summary.
		...(transcript ? { sessionId: host.sessionId, toolChoice: "none" as const } : { sessionId: uuidv7(), cacheRetention: "none" as const }),
	};
	return requestSummary(host.complete, model, request, options);
}

/** A preliminary rewrite is input to the update, never a standalone, swappable checkpoint. */
export async function writeSummary(
	job: SummaryJob, config: BackgroundCompactionConfig, host: SummaryHost,
	attempt = 1, saveForRetry?: (progress: NonNullable<SummaryJob["progress"]>, persist?: boolean) => Promise<void>,
): Promise<SummaryOutput> {
	const { previousSummaryMaxChars, summaryMaxChars } = config;
	const bounded = boundedRetries(config);
	const recovering = bounded && attempt > 1;
	const progress = { ...job.progress, requests: job.progress?.requests ?? 0 };
	const target = (limit: number) => recovering ? Math.max(1, Math.floor(limit / 2)) : limit;
	const tracked: SummaryHost = {
		...host,
		complete: async (model, context, options) => {
			progress.requests++;
			if (bounded) await saveForRetry?.(progress);
			options.signal?.throwIfAborted();
			const response = await host.complete(model, context, options);
			progress.usage = addUsage(progress.usage, response.usage);
			return response;
		},
	};

	async function stage(context: Context, transcript: boolean, limit?: number, cap?: number): Promise<string> {
		try {
			const result = await send(job, config, tracked, context, transcript, cap);
			return checkedBody(result.text, limit);
		} catch (error) {
			// A shorter target makes a single retry useful even for a length-limited response.
			if (bounded && error instanceof OutputLimitError) throw new Error(error.message);
			throw error;
		}
	}

	let previousSummary = progress.compressed ?? job.plan.previousSummary;
	const standalone = !!previousSummary && standaloneUpdates(config, job.plan);
	if (standalone && !job.previousBodyOnly && !progress.compressed) previousSummary = stripFiles(previousSummary!);
	if (previousSummaryMaxChars && previousSummary && previousSummary.length > previousSummaryMaxChars) {
		const instruction = `Rewrite only this previous checkpoint in at most ${target(previousSummaryMaxChars)} characters. ${WORKING_STATE}`;
		const request = {
			systemPrompt: config.prompts.system,
			messages: [userText(`<previous-summary>\n${previousSummary}\n</previous-summary>\n\n${instruction}`)],
		};
		previousSummary = await stage(request, false, previousSummaryMaxChars, config.compressionMaxTokens);
		progress.compressed = previousSummary;
		await saveForRetry?.(progress, true);
	}
	const rebuild = !job.base && rebuilding(config, job.plan) ? REBUILD : undefined;
	const budget = summaryMaxChars ? `${WORKING_STATE} Use at most ${target(summaryMaxChars)} characters.` : undefined;
	const recovery = recovering ? "Recovery: make this checkpoint substantially shorter. Prioritize only essential working state." : undefined;
	const style = {
		prompts: budget || rebuild ? workingPrompts(config.prompts) : config.prompts,
		focus: [config.focus, job.focus, rebuild, budget ?? (rebuild && WORKING_STATE), recovery].filter(Boolean).join("\n\n") || undefined,
		toolResultChars: config.toolResultChars,
	};
	const transcript = !standalone && job.mode === "transcript" ? job.transcript : undefined;
	const request = transcript ? transcriptRequest(transcript, style) : serializedRequest({ messages: job.plan.messages, previousSummary }, style);
	const text = await stage(request, !!transcript, summaryMaxChars);
	return {
		text, usage: progress.usage!, requests: progress.requests,
		model: `${host.model.provider}/${host.model.id}`,
	};
}

export function addUsage(a: Usage | undefined, b: Usage): Usage {
	if (!a) return b;
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		totalTokens: a.totalTokens + b.totalTokens,
		...(a.reasoning !== undefined || b.reasoning !== undefined ? { reasoning: (a.reasoning ?? 0) + (b.reasoning ?? 0) } : {}),
		cost: {
			input: a.cost.input + b.cost.input,
			output: a.cost.output + b.cost.output,
			cacheRead: a.cost.cacheRead + b.cost.cacheRead,
			cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
			total: a.cost.total + b.cost.total,
		},
	};
}
