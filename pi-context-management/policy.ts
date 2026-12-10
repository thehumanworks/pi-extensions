// When the agent is told about its context usage, asked to hand over, and required to.
// Models rarely clear on a usage notice alone, so the last line is enforced by blocking tools.

// Pi starts automatic compaction when fewer than compaction.reserveTokens (default 16,384) remain.
const COMPACTION_RESERVE = 16_384;
const DEFAULT_REQUIRED = 85;
const count = new Intl.NumberFormat("en-US");

export type Usage = { tokens: number; contextWindow: number; percent: number };

/** Percentages of the model's context window. */
export type Lines = {
  /** From here the agent is asked to clear at the next natural boundary. */
  plan: number;
  /** From here other tools are blocked until the agent clears. Null when enforcement is off. */
  required: number | null;
  checkpoints: number[];
};

/** PI_CONTEXT_CLEAR_AT: a whole percentage from 50 to 95, or "off" for notices without the block. */
export function configuredRequired(value = process.env.PI_CONTEXT_CLEAR_AT): { required: number | null; invalid?: string } {
  const text = value?.trim().toLowerCase();
  if (!text) return { required: DEFAULT_REQUIRED };
  if (text === "off") return { required: null };
  const percent = Number(text);
  if (Number.isInteger(percent) && percent >= 50 && percent <= 95) return { required: percent };
  return { required: DEFAULT_REQUIRED, invalid: value };
}

export function lines(contextWindow: number, configured: number | null = DEFAULT_REQUIRED): Lines {
  if (configured === null) return { plan: 70, required: null, checkpoints: [25, 50, 70, 75, 80, 85, 90, 95] };
  // On a small window Pi's own compaction would start first. Stay a second reserve ahead of it.
  const beforeCompaction = Math.floor((1 - 2 * COMPACTION_RESERVE / contextWindow) * 100);
  const required = Math.max(50, Math.min(configured, beforeCompaction));
  const plan = required - 15;
  return { plan, required, checkpoints: [...[25, 50].filter(p => p < plan), plan, plan + 5, plan + 10, required] };
}

const HANDOFF = "the goal, the user's standing instructions and latest request (quoted where wording matters), verified state with evidence, and the first unfinished action";
const CLEAR = `call clear_context, alone in your message, with a handoff giving ${HANDOFF}`;

/** `clearable` is false where clear_context cannot succeed; such sessions only get the reading. */
export function checkpointNotice(checkpoint: number, usage: Usage, l: Lines, clearable: boolean): string {
  const { tokens, contextWindow, percent } = usage;
  const estimate = `estimated ${count.format(tokens)} / ${count.format(contextWindow)} tokens (${percent.toFixed(1)}% used)`;
  if (clearable && l.required !== null && checkpoint >= l.required) {
    return `Pi context handoff required (${l.required}% limit reached): ${estimate}. Now ${CLEAR}. You then continue the same task in a fresh context. Other tool calls are blocked until you do.`;
  }
  const reading = `Pi context usage (${checkpoint}% checkpoint): ${estimate}.`;
  if (!clearable || checkpoint < l.plan) return reading;
  const left = l.required === null ? "" :
    ` A handoff is required at ${l.required}%, about ${count.format(Math.max(0, Math.round(contextWindow * l.required / 100 - tokens)))} tokens from here, and other tools are blocked from then on.`;
  return `${reading}${left} Call clear_context at the next natural boundary: when the current unit of work is verified, or before you start another. Small steps fill the window as surely as one large one, so go by this notice, not by the size of the next step.`;
}

/** Sent when a run starts in the plan band or above: a new request is the boundary the agent was asked to wait for. */
export function boundaryCue(percent: number, l: Lines): string {
  const at = `Pi context is at ${percent.toFixed(1)}%`;
  if (l.required !== null && percent >= l.required) {
    return `${at}. A handoff is required at ${l.required}% and other tools are blocked. If this request needs tools, first ${CLEAR}, then do the work in the fresh context. A reply that needs no tools can be given here.`;
  }
  return `${at} and this request starts a new unit of work, which is a natural boundary. Unless it depends on details that only this conversation holds, first ${CLEAR}, then do the work in the fresh context.`;
}

export const blockReason = (percent: number, required: number) =>
  `Not run: context is at ${percent.toFixed(1)}% and a handoff is required at ${required}%. Now ${CLEAR}. Name this call as the next action if it is still needed. You continue the same task in a fresh context.`;
