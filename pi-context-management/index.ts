import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { canClear, registerContextTools, type ClearRequest } from "./context-tools.ts";
import { BRAIN_GUIDANCE, brainProblem, startBrain } from "./brain.ts";
import { CLEAR_SOURCE, HANDOFF_PREFIX } from "./history.ts";
import { registerRetrieval } from "./retrieval.ts";

// Informational only; the agent decides when to call clear_context.
const CHECKPOINTS = [25, 50, 75, 90, 95];
const NOTICE_TYPE = "context-usage-checkpoint";
const tokenCount = new Intl.NumberFormat("en-US");

// Read the active branch rather than keeping a counter that goes stale on /tree or /reload.
function lastReportedCheckpoint(session: ExtensionContext["sessionManager"], contextWindow: number): number {
  let id = session.getLeafId();
  while (id) {
    const entry = session.getEntry(id);
    if (!entry || entry.type === "compaction" || entry.type === "model_change") break;
    if (entry.type === "custom_message" && entry.customType === NOTICE_TYPE) {
      const details = entry.details as { checkpoint: number; contextWindow: number } | undefined;
      return details?.contextWindow === contextWindow ? details.checkpoint : 0;
    }
    id = entry.parentId;
  }
  return 0;
}

export default function contextUsage(pi: ExtensionAPI) {
  let brain: string | undefined;
  let settledLeaf: string | null = null;
  let explicit: ClearRequest | undefined;

  // The tool result already told the model the clear was staged, so it must also hear when it was not done.
  const skipped = (reason: string) => pi.sendMessage({
    customType: "context-clear-skipped", display: true,
    content: `clear_context did not run: ${reason} This is still the original session. Follow the latest user input here. If a clear is still appropriate, retry clear_context alone.`,
  });

  registerRetrieval(pi);
  registerContextTools(pi, () => brain, (request, ctx) => {
    const entry = ctx.sessionManager.getLeafEntry();
    const calls = entry?.type === "message" && entry.message.role === "assistant"
      ? entry.message.content.filter(c => c.type === "toolCall") : [];
    if (calls.length !== 1 || calls[0].id !== request.callId) throw new Error("Call clear_context directly, alone in its turn.");
    explicit = request;
  });

  pi.on("session_start", (_event, ctx) => {
    brain = undefined;
    // A one-shot print or JSON run cannot clear context; it must not take the brain from a session that can.
    if (!canClear(ctx) || !ctx.isProjectTrusted()) return;
    const dir = join(ctx.cwd, ".pi", "brain");
    const unreadable = startBrain(dir, ctx.sessionManager.getSessionId(), ctx.sessionManager.getSessionFile()!);
    brain = dir;
    if (unreadable) ctx.ui.notify(`.pi/brain/meta.json was unreadable; kept it in .pi/brain/${unreadable} and wrote a new one.`, "warning");
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (!brain) return;
    event.systemPromptOptions.sections.pi_context_management = brainProblem(brain, ctx.sessionManager.getSessionId()) ?? BRAIN_GUIDANCE;
  });

  pi.on("turn_end", (event, ctx) => {
    const { message } = event;
    if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") return;
    // Leave the tool result at the leaf so agent_settled can verify it.
    if (message.content.some(c => c.type === "toolCall" && c.name === "clear_context")) return;
    const usage = ctx.getContextUsage();
    if (usage?.tokens == null || usage.percent == null || !(usage.contextWindow > 0)) return;
    const { tokens, contextWindow, percent } = usage;

    const checkpoint = CHECKPOINTS.findLast(threshold => percent >= threshold);
    if (checkpoint === undefined || checkpoint <= lastReportedCheckpoint(ctx.sessionManager, contextWindow)) return;
    const counts = `${tokenCount.format(tokens)} / ${tokenCount.format(contextWindow)} tokens`;
    const reminder = checkpoint >= 75 && canClear(ctx)
      ? " If the next operation and its output fit, continue here. If they risk automatic compaction, call clear_context now with the state needed to resume." : "";
    return { entries: [...event.entries, {
      type: "custom_message", customType: NOTICE_TYPE, display: true,
      content: `Pi context usage (${checkpoint}% checkpoint): estimated ${counts} (${percent.toFixed(1)}% used).${reminder}`,
      details: { checkpoint, tokens, contextWindow, percent },
    }] };
  });

  // Only dispatch an explicit clear if its successful result is still the leaf:
  // an abort, queued prompt, or subsequent assistant turn supersedes the request.
  pi.on("agent_settled", (event, ctx) => {
    if (!explicit) return;
    const leaf = ctx.sessionManager.getLeafEntry();
    if (!event.aborted && leaf?.type === "message" && leaf.message.role === "toolResult" &&
        leaf.message.toolCallId === explicit.callId && !leaf.message.isError) {
      settledLeaf = ctx.sessionManager.getLeafId();
      pi.sendUserMessage("/context-rollover", { expandPromptTemplates: true });
    } else {
      explicit = undefined;
      settledLeaf = null;
      skipped(event.aborted ? "the run was aborted." : "the conversation moved on before the session was idle.");
    }
  });

  pi.registerCommand("context-rollover", {
    description: "Finish a staged clear_context request",
    handler: async (_args, ctx) => {
      const leaf = settledLeaf;
      const request = explicit;
      settledLeaf = null;
      explicit = undefined;
      const parentSession = ctx.sessionManager.getSessionFile();
      if (!request || !parentSession || !leaf) return;
      if (ctx.sessionManager.getLeafId() !== leaf || !ctx.isIdle() || ctx.hasPendingMessages() ||
          (ctx.mode === "tui" && ctx.ui.getEditorText())) {
        skipped("the session changed or input was pending.");
        return;
      }
      const problem = brain && brainProblem(brain, ctx.sessionManager.getSessionId());
      if (problem) {
        skipped(problem);
        return;
      }
      const source = { sessionId: ctx.sessionManager.getSessionId(), leafId: leaf };
      const result = await ctx.newSession({
        parentSession,
        setup: async sm => {
          for (const m of request.retained) {
            if (m.role === "user") sm.appendMessage({ role: "user", content: m.content, timestamp: Date.now() });
            else sm.appendCustomMessageEntry("retained-history", [
              { type: "text", text: `Historical ${m.label} message (${m.id}):` }, ...m.content,
            ], true, { sourceId: m.id, sourceSessionId: source.sessionId, role: m.label });
          }
          sm.appendCustomEntry(CLEAR_SOURCE, source);
        },
        withSession: fresh => fresh.sendUserMessage(`${HANDOFF_PREFIX} Resume the same task now. Take the next unfinished action described below.\n\n${request.handoff}`),
      });
      if (result.cancelled) skipped("another extension cancelled the new session.");
    },
  });
}
