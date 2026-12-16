import type {
  ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent, TurnEndEvent, TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Background, writer } from "./background.ts";
import { CHECKPOINT } from "./tools.ts";
import { estimatedSize, planCheckpoint, validatedCheckpoint, type Plan, type View } from "./checkpoint.ts";
import { limits, wantsBackground } from "./limits.ts";
import { isItem } from "./responses.ts";

const START = 0.6;
const ADOPT = 0.8;
const HANDOFF = 0.5;

type Staged = { id: string; plan: Plan; text: string };
const field = Type.String({ minLength: 1, maxLength: 2000 });

/** Local persistence only. Native Responses owns its own encrypted windows. */
export function contextControl(
  pi: ExtensionAPI, now: () => number, deadline: (ctx: ExtensionContext) => number | undefined,
) {
  const flag = "persistent-background";
  pi.registerFlag(flag, {
    type: "boolean", description: "Allow speculative summaries during local persistent tasks (extra model usage)",
  });
  const speculative = () => pi.getFlag(flag) === true || wantsBackground(pi.getSettings());
  const job = new Background(now);
  let staged: Staged | undefined;
  let lastAttempt: string | undefined;

  function discard() {
    staged = undefined;
    job.reset();
  }

  function reset() {
    lastAttempt = undefined;
    discard();
  }

  function budget(ctx: ExtensionContext) {
    if (!ctx.model || ctx.model.api === "pi-virtual") return;
    return limits(pi.getSettings(), ctx.model);
  }

  function active(ctx: ExtensionContext) {
    const end = deadline(ctx);
    if (end === undefined || now() >= end || ctx.signal?.aborted) return;
    const config = budget(ctx);
    if (!config || !ctx.model) return;
    // Pi deliberately discards pre-compaction usage. Providers without
    // usage reports may never supply another authoritative count.
    const tokens = ctx.getContextUsage()?.tokens ?? estimatedSize(ctx.sessionManager.buildSessionProjection().messages);
    return { ...config, tokens, end, model: JSON.stringify([ctx.model.provider, ctx.model.api, ctx.model.id]) };
  }

  function snapshot(ctx: ExtensionContext, usage: NonNullable<ReturnType<typeof active>>): View {
    return {
      ...usage, session: ctx.sessionManager.getSessionId(),
      entries: ctx.sessionManager.buildSessionProjection().entries,
    };
  }

  function hint(ctx: ExtensionContext) {
    const usage = active(ctx);
    if (!usage) return "";
    if (lastAttempt !== undefined) {
      // Pi can reject or supersede a boundary proposal. Only its current
      // projection proves that the handoff actually committed.
      const latest = ctx.sessionManager.buildSessionProjection().entries[0]?.sourceEntry;
      const applied = latest?.type === "compaction" && isItem(latest.details) &&
        latest.details.source === "pi-persistent-reasoning" && latest.details.checkpointCallId === lastAttempt;
      return (applied ? "The checkpoint is complete. " : "No checkpoint is confirmed. ") +
        "Do not retry the handoff. Continue from the latest results or give the requested final answer.";
    }
    if (usage.tokens < HANDOFF * usage.threshold) return "";
    const remaining = Math.max(0, usage.threshold - usage.tokens);
    const control = pi.getActiveTools().includes(CHECKPOINT)
      ? ` At a natural boundary you may call ${CHECKPOINT} alone with a complete handoff.` : "";
    const status = speculative() ? ` Background summary is ${job.phase}.` : "";
    return `Approximately ${remaining} tokens before the context budget is reached.${status}` +
      " Keep tool results small and preserve decisions and unresolved actions." + control;
  }

  pi.registerTool({
    name: CHECKPOINT,
    label: "Persistent checkpoint",
    description: "At a safe boundary after half the context budget, compact older work and continue in this session. Call alone. Preserve all active requirements and evidence.",
    defaultActive: false,
    exposure: "model-only",
    // Leave Pi's active tool set and the user's exclusions alone.
    prepareLoadout: () => lastAttempt === undefined ? undefined : { hiddenDeclarations: [CHECKPOINT] },
    parameters: Type.Object({ goal: field, constraints: field, progress: field, next: field }),
    async execute(id, args, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (lastAttempt !== undefined) throw new Error("Continue the task before requesting another checkpoint.");
      const usage = active(ctx);
      if (!usage || usage.tokens < HANDOFF * usage.threshold) throw new Error("No local checkpoint is due.");
      const view = snapshot(ctx, usage);
      const plan = planCheckpoint(view);
      const sections = [args.goal, args.constraints, args.progress, args.next].map(s => s.trim());
      if (sections.some(s => !s)) throw new Error("Include the goal, constraints, verified progress and next action.");
      const text = ["Goal", "Constraints", "Verified progress", "Next action"]
        .map((label, i) => `## ${label}\n${sections[i]}`).join("\n\n");
      if (!plan || !validatedCheckpoint(view, plan, { text })) throw new Error("No safe cut with enough space. Keep working.");
      staged = { id, plan, text };
      // The receipt survives either outcome. Staging does not guarantee a cut.
      const receipt = "Checkpoint staged for validation. Resume at the next unfinished step. " +
        "Reuse the tool results above. Do not repeat completed actions unless fresh evidence is needed. " +
        "If the work is complete, give the answer now in the format the user requested.";
      return { content: [{ type: "text", text: receipt }], details: {} };
    },
  });

  function boundary(event: TurnEndEvent, ctx: ExtensionContext): TurnEndEventResult | undefined {
    const handoff = staged;
    staged = undefined;
    if (event.toolResults.length) {
      lastAttempt = event.toolResults.find(result => result.toolName === CHECKPOINT)?.toolCallId ?? handoff?.id;
    }
    // A separate session-replacement tool needs its result to stay at the leaf.
    const background = speculative();
    if ((!background && !handoff) || event.outcome !== "completed" ||
        event.toolResults.some(result => result.toolName === "clear_context") ||
        event.entries.some(entry => entry.type === "compaction" || entry.type === "context_edit")) {
      discard();
      return;
    }
    const usage = active(ctx);
    if (!usage) { reset(); return; }
    if (!handoff && usage.tokens < usage.threshold * START) return;
    const view = snapshot(ctx, usage);
    const [result] = event.toolResults;
    const calls = event.message.role === "assistant" ? event.message.content.filter(part => part.type === "toolCall") : [];
    const direct = handoff && event.toolResults.length === 1 && result?.toolCallId === handoff.id && !result.isError &&
      calls.length === 1 && calls[0]?.id === handoff.id && calls[0].name === CHECKPOINT;
    const ready = direct ? validatedCheckpoint(view, handoff.plan, { text: handoff.text })
      : background && usage.tokens >= usage.threshold * ADOPT ? job.take(view) : undefined;
    if (ready) {
      discard();
      const { summary, firstKeptEntryId, usage: cost, details } = ready;
      const metadata = direct && isItem(details) ? { ...details, checkpointCallId: handoff.id } : details;
      // Give Pi the cut, not a new session or a synthetic user turn.
      return { entries: [...event.entries, { type: "compaction", summary, firstKeptEntryId, usage: cost, details: metadata }] };
    }
    if (background && event.toolResults.length && usage.tokens >= usage.threshold * START && lastAttempt === undefined) {
      job.start(view, usage.end, writer(ctx));
    }
  }

  function atLimit(event: SessionBeforeCompactEvent, ctx: ExtensionContext) {
    // Never cancel automatic recovery waiting for an unreliable provider.
    const usage = active(ctx);
    const ready = usage && job.phase === "ready" && speculative() && event.reason !== "manual" && !event.customInstructions && !event.signal.aborted
      ? job.take(snapshot(ctx, usage)) : undefined;
    reset();
    if (ready) return { compaction: ready };
  }

  return { reset, hint, boundary, budget, atLimit, phase: () => job.phase };
}
