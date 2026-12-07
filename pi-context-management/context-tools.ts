import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Retained = { id: string; role: string; content: (TextContent | ImageContent)[] };
export type ClearRequest = { callId: string; handoff: string; retained: Retained[] };

// Only a saved session that Pi can replace in place can clear context, or own the brain that carries it over.
export const canClear = (ctx: ExtensionContext) =>
  (ctx.mode === "tui" || ctx.mode === "rpc") && !!ctx.sessionManager.getSessionFile();

// A selected tool result must be useful on its own, without replaying its call
// or inventing the missing half of a provider tool exchange.
function selectMessages(ctx: ExtensionContext, ids: string[]): Retained[] {
  if (!ids.length) return [];
  const wanted = new Set(ids);
  const retained: Retained[] = [];
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === "context_edit" && wanted.has(entry.targetId)) {
      throw new Error(`Message ${entry.targetId} was context-edited; include the relevant facts in the handoff instead.`);
    }
    if (!wanted.has(entry.id)) continue;
    const message = entry.type === "custom_message" ? { role: "custom" as const, content: entry.content }
      : entry.type === "message" ? entry.message : undefined;
    if (!message || !(message.role === "user" || message.role === "assistant" || message.role === "toolResult" || message.role === "custom")) {
      throw new Error(`Entry ${entry.id} is not a retainable conversation message.`);
    }
    const role = message.role === "toolResult" ? `tool result (${message.toolName})` : message.role;
    const content: Retained["content"] = [];
    if (typeof message.content === "string") content.push({ type: "text", text: message.content });
    else for (const block of message.content) {
      if (block.type === "text") content.push({ type: "text", text: block.text });
      if (block.type === "image") content.push(block);
      if (block.type === "toolCall") content.push({ type: "text", text: `Tool call: ${block.name}(${JSON.stringify(block.arguments)})` });
    }
    if (!content.length) throw new Error(`Message ${entry.id} has no visible content to retain.`);
    retained.push({ id: entry.id, role, content });
  }
  const found = new Set(retained.map(m => m.id));
  const missing = [...wanted].filter(id => !found.has(id));
  if (missing.length) throw new Error(`No such message on the active branch: ${missing.join(", ")}`);
  return retained;
}

export function registerContextTools(pi: ExtensionAPI, stage: (request: ClearRequest, ctx: ExtensionContext) => void) {
  pi.registerTool({
    name: "get_transcript_path", label: "Get transcript path",
    description: "Return the active session’s JSONL file path. Search it with Bash/jq for top-level message entry IDs; do not dump the whole file.",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, ctx) {
      const path = ctx.sessionManager.getSessionFile();
      if (!path) throw new Error("This session has no saved transcript.");
      return { content: [{ type: "text", text: path }], details: { path } };
    },
  });

  pi.registerTool({
    name: "clear_context", label: "Clear context",
    description: "Start a fresh session and send it the handoff prompt. You decide when to clear, at any usage level; checkpoints are informational and you need not ask the user. Use as the only tool call in the turn. Optionally retain selected active-branch messages in transcript order. Non-user messages are labeled historical content, not replayed tool calls. The old transcript is preserved.",
    parameters: Type.Object({
      handoff: Type.String({ minLength: 1, description: "Standalone first prompt for the new agent: goal, verified state, and next action." }),
      message_ids: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Top-level JSONL entry IDs (not tool call IDs). Omit or pass [] for handoff only." })),
    }),
    async execute(callId, { handoff, message_ids = [] }, _signal, _update, ctx) {
      if (!handoff.trim()) throw new Error("handoff must not be blank.");
      if (!canClear(ctx)) throw new Error("clear_context requires a saved interactive or RPC session.");
      stage({ callId, handoff, retained: selectMessages(ctx, message_ids) }, ctx);
      return { content: [{ type: "text", text: "Clear staged for the idle boundary; the original transcript is preserved." }], details: {}, terminate: true };
    },
  });
}
