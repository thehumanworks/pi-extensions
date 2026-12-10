import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { brainProblem, readHandoff } from "./brain.ts";
import { historyItems, type HistoryItem } from "./history.ts";

export type ClearRequest = { callId: string; handoff: string; retained: HistoryItem[] };

// Only a saved session that Pi can replace in place can clear context, or own the brain that carries it over.
export const canClear = (ctx: ExtensionContext) =>
  (ctx.mode === "tui" || ctx.mode === "rpc") && !!ctx.sessionManager.getSessionFile();

function selectMessages(ctx: ExtensionContext, ids: string[]): HistoryItem[] {
  if (!ids.length) return [];
  const wanted = new Set(ids);
  const retained = [...historyItems(ctx.sessionManager.getBranch(), wanted)];
  for (const m of retained) wanted.delete(m.id);
  if (wanted.size) throw new Error(`No visible message on the active branch for: ${[...wanted].join(", ")}. Use search_context for current entry IDs.`);
  return retained;
}

export function registerContextTools(pi: ExtensionAPI, getBrain: () => string | undefined, stage: (request: ClearRequest, ctx: ExtensionContext) => void) {
  pi.registerTool({
    name: "get_transcript_path", label: "Get transcript path",
    promptSnippet: "Get the active transcript path for file-level inspection",
    description: "Return the current saved Pi JSONL path for an exact file reference. Prefer search_context and read_context for evidence: raw JSONL also contains inactive branches, context edits and provider metadata.",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, ctx) {
      const path = ctx.sessionManager.getSessionFile();
      if (!path) throw new Error("This session has no saved transcript.");
      return { content: [{ type: "text", text: path }], details: { path } };
    },
  });

  pi.registerTool({
    name: "clear_context", label: "Clear context",
    promptSnippet: "Clear context and immediately resume the same task in a fresh session",
    description: "Use when continuing the task would benefit from a fresh context: at a natural boundary once usage notices ask for it, before a large operation that risks automatic compaction, and always when Pi reports that a handoff is required. Call this tool directly as the only tool call in that assistant message. Supply inline working notes in handoff, or omit it to use an up-to-date .pi/brain/handoff.md in a trusted project. Writing or announcing a handoff alone leaves the session unchanged. On success Pi starts your next turn with the notes automatically. Requires a saved TUI or RPC session.",
    parameters: Type.Object({
      handoff: Type.Optional(Type.String({ minLength: 1, description: "Working notes for your next turn after this clear. Give the goal, constraints, the user's standing instructions and latest request, verified progress with evidence, and the first unfinished action and how to check it. An inline note needs no separate file write." })),
      message_ids: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Current-branch top-level entry IDs from search_context (sessions_back 0). Entries are copied in branch order. Omit or pass [] for handoff only." })),
    }),
    async execute(callId, { handoff, message_ids = [] }, _signal, _update, ctx) {
      if (handoff !== undefined && !handoff.trim()) throw new Error("handoff must not be blank.");
      if (!canClear(ctx)) throw new Error("clear_context requires a saved interactive or RPC session.");
      const brain = getBrain();
      const problem = brain && brainProblem(brain, ctx.sessionManager.getSessionId());
      if (problem) throw new Error(problem);
      if (handoff === undefined) {
        if (!brain) throw new Error("No writable project brain in this session. Supply a standalone inline handoff.");
        handoff = readHandoff(brain);
      }
      stage({ callId, handoff, retained: selectMessages(ctx, message_ids) }, ctx);
      return { content: [{ type: "text", text: "Clear staged for the idle boundary. The original transcript is preserved." }], details: {}, terminate: true };
    },
  });
}
