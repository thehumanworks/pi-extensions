// One user submission through Pi settlement, including tools, steering and retries.
export const WINDOW_MS = 24 * 60 * 60 * 1000;

export type Route = "native" | "local";
export type Turn =
  | { phase: "running"; route: "native"; deadline: number }
  | { phase: "running"; route: "local"; deadline: number; reviewed: boolean };

export type State =
  | { phase: "off" }
  | { phase: "ready" }
  | Turn
  | { phase: "stopped"; reason: "expired" | "incompatible" };

export type Event =
  | { type: "enable" | "disable" | "settle" | "check" | "review" }
  | { type: "begin"; route: Route }
  | { type: "deadline"; cutoff: number }
  | { type: "stop"; reason: "expired" | "incompatible" };

/** No timers or effects here. The host checks time before admitting the next step. */
export function transition(state: State, event: Event, now: number): State {
  if (event.type === "disable") return { phase: "off" };
  if (state.phase === "off") return event.type === "enable" ? { phase: "ready" } : state;
  if (event.type === "settle") return { phase: "ready" };
  if (state.phase === "ready" && event.type === "begin") {
    const deadline = now + WINDOW_MS;
    return event.route === "native"
      ? { phase: "running", route: "native", deadline }
      : { phase: "running", route: "local", deadline, reviewed: false };
  }
  if (state.phase !== "running") return state;
  if (event.type === "stop") return { phase: "stopped", reason: event.reason };

  // A later activation (e.g. after compaction) must never buy another day.
  const cutoff = event.type === "deadline" && state.route === "native"
    ? Math.min(event.cutoff, state.deadline)
    : state.deadline;
  if (!Number.isFinite(cutoff) || now >= cutoff) return { phase: "stopped", reason: "expired" };
  if (event.type === "review" && state.route === "local" && !state.reviewed) {
    return { ...state, reviewed: true };
  }
  return cutoff < state.deadline ? { ...state, deadline: cutoff } : state;
}
