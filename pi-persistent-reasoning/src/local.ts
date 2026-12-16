import { setTimeout as delay } from "node:timers/promises";
import type { Turn } from "./state.ts";

type Local = Extract<Turn, { route: "local" }>;

const GUIDANCE = `Before answering, compare the latest user request with the available evidence. If you can answer directly, do so now. Follow the requested output format exactly.
If a material requirement is unmet, take the next useful authorized action before writing a final answer. Verify consequential work and use discrepancies to guide the next step. Time remaining alone is never a reason to continue.
For monitoring, preserve the operation and check the stopping condition between waits. Stop on cancellation. Never broaden permissions, repeat completed side effects or invent related tasks.
If only the user can unblock you, explain what is needed and stop. Report uncertainty and incomplete checks honestly.`;

// Computed afresh for each request, never appended to the session log.
export function reminder(turn: Local, now: number) {
  return {
    role: "system" as const,
    timestamp: now,
    content: [
      "Persistent reasoning for this task", GUIDANCE,
      `Deadline (UTC) ${new Date(turn.deadline).toISOString()}`,
      `Current time (UTC) ${new Date(now).toISOString()}`,
    ].join("\n"),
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
