import { setTimeout as delay } from "node:timers/promises";
import type { AgentBeforeSettleEvent, AgentBeforeSettleEventResult } from "@earendil-works/pi-coding-agent";
import type { Turn } from "./state.ts";

export const CLOCK = "persistent_clock";
type Local = Extract<Turn, { route: "local" }>;

const GUIDANCE = `Work toward the user's requested outcome within the remaining time. Finish early when it is verified.
Identify concrete success criteria. Try a solution, test it against those criteria, and use discrepancies to guide the next attempt. Reconsider assumptions when stuck. Verify changes with available evidence and check for regressions.
Keep track of unresolved work through tool calls and steering. For monitoring, check the user's stopping condition and wait between observations. Stop on cancellation. Never broaden permissions, repeat completed side effects or invent related tasks.
If blocked on user input or approval, explain the specific blocker and wait for the user. Report uncertainty and incomplete checks honestly.`;

// Computed afresh for each request, never appended to the session log.
export function reminder(turn: Local, now: number) {
  const stage = turn.reviewed
    ? "Final verification. Recheck the preceding answer against the original goal. Correct material gaps using available tools. Respect any unresolved blocker. Follow the requested output format exactly. If the user asked for only a value, return that value alone."
    : "Complete the task and check the result. Pi may run a final verification pass.";
  return {
    role: "system" as const,
    timestamp: now,
    content: [
      "Persistent reasoning for this task", GUIDANCE, stage,
      `Deadline (UTC) ${new Date(turn.deadline).toISOString()}`,
      `Current time (UTC) ${new Date(now).toISOString()}`,
    ].join("\n"),
  };
}

// The program owns the continuation decision. No magic text in a model
// response, tool result or user prompt can reset the review allowance.
export function reviewCandidate(event: AgentBeforeSettleEvent): AgentBeforeSettleEventResult | undefined {
  if (event.outcome !== "completed" || event.continue || event.context.pendingMessages.length) return;
  const last = event.context.llmMessages.at(-1);
  if (last?.role !== "assistant" || last.stopReason !== "stop" ||
      last.content.some(block => block.type === "toolCall") ||
      !last.content.some(block => block.type === "text" && block.text.trim())) return;
  // Pi requires a non-assistant message for continuation. Keep the marker
  // neutral. Instructions for this step belong only to the request above.
  return {
    continue: true,
    entries: [{
      type: "custom_message",
      customType: "pi-persistent-reasoning:review",
      display: false,
      content: "Automated verification checkpoint for the preceding answer.",
    }],
  };
}

export const MAX_WAIT_SECONDS = 3600;

/** Wait only inside the running task. A queued steer wakes the model promptly. */
export async function readClock(
  deadline: number, waitSeconds: number, signal: AbortSignal, pending: () => boolean,
  now = Date.now, sleep = delay<void>,
) {
  if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > MAX_WAIT_SECONDS) {
    throw new Error(`Wait must be an integer from 0 to ${MAX_WAIT_SECONDS} seconds.`);
  }
  const until = Math.min(deadline, now() + waitSeconds * 1000);
  while (true) {
    signal.throwIfAborted();
    const current = now();
    if (current >= until || pending()) {
      return {
        currentTime: new Date(current).toISOString(),
        deadline: new Date(deadline).toISOString(),
        remainingSeconds: Math.max(0, Math.floor((deadline - current) / 1000)),
      };
    }
    await sleep(Math.min(1000, until - current), undefined, { signal });
  }
}
