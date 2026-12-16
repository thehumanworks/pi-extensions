import assert from "node:assert/strict";
import { test } from "node:test";
import { transition, type Event, type State, WINDOW_MS } from "../src/state.ts";

const events: Event[] = [
  { type: "enable" }, { type: "disable" }, { type: "settle" },
  { type: "begin", route: "native" }, { type: "begin", route: "local" },
  { type: "check" }, { type: "claim" }, { type: "resolve" }, { type: "evidence" },
  { type: "stop", reason: "incompatible" }, { type: "stop", reason: "expired" },
  ...[0, 1, WINDOW_MS, WINDOW_MS + 1, NaN].map(cutoff => ({ type: "deadline" as const, cutoff })),
];

test("safety and progress on every reachable state and event in the finite clock model", () => {
  assert.equal(WINDOW_MS, 86_400_000);
  const reachable = new Map<string, State>([['{"phase":"off"}', { phase: "off" }]]);
  const seen = new Set<string>();
  // Map iteration includes newly discovered states. Explore to a fixed point, not a trace limit.
  for (const s of reachable.values()) {
    Object.freeze(s);
    seen.add(s.phase === "running" ? s.route : s.phase);
    for (const e of events) {
      for (const now of [0, 1, WINDOW_MS - 1, WINDOW_MS, WINDOW_MS + 1]) {
        const t = transition(s, e, now);
        const trace: string = JSON.stringify({ s, e, now, t });
        reachable.set(JSON.stringify(t), t);
        if (e.type === "disable") {
          assert.equal(t.phase, "off", trace);
        } else if (s.phase === "off") {
          assert.equal(t.phase, e.type === "enable" ? "ready" : "off", trace);
        } else if (e.type === "settle") {
          assert.equal(t.phase, "ready", trace);
        } else if (s.phase === "stopped") {
          assert.deepEqual(t, s, trace);
        } else if (s.phase === "ready") {
          if (e.type !== "begin") assert.deepEqual(t, s, trace);
          else {
            assert.equal(t.phase, "running", trace);
            assert.equal(t.route, e.route, trace);
            assert.equal(t.deadline - now, WINDOW_MS, trace);
            if (t.route === "local") assert.equal(t.gate, "open", trace);
          }
        } else if (e.type === "stop") {
          assert.deepEqual(t, { phase: "stopped", reason: e.reason }, trace);
        } else if (now >= s.deadline ||
          (s.route === "native" && e.type === "deadline" && !(e.cutoff > now))) {
          assert.deepEqual(t, { phase: "stopped", reason: "expired" }, trace);
        } else {
          assert.equal(t.phase, "running", trace);
          assert.equal(t.route, s.route, trace);
          assert.ok(t.deadline > now && t.deadline <= s.deadline, trace);
          if (s.route === "local" && t.route === "local") {
            assert.equal(t.deadline, s.deadline, trace);
            const gate = s.gate === "open" && e.type === "claim" ? "pending" :
              s.gate === "pending" && e.type === "resolve" ? "spent" :
              s.gate === "spent" && e.type === "evidence" ? "open" : s.gate;
            assert.equal(t.gate, gate, trace);
          } else if (e.type === "deadline") {
            assert.equal(t.deadline, Math.min(s.deadline, e.cutoff), trace);
          } else assert.deepEqual(t, s, trace);
        }
      }
    }
  }
  assert.deepEqual(seen, new Set(["off", "ready", "stopped", "native", "local"]));
});

test("only a fresh submission after settlement starts another window", () => {
  const start = Date.UTC(2026, 11, 7, 14);
  const begin = { type: "begin", route: "native" } as const;
  const active = transition({ phase: "ready" }, begin, start);
  const earlier = transition(active, { type: "deadline", cutoff: start + 500 }, start);
  assert.deepEqual(transition(earlier, begin, start + 499), earlier);
  const expired = transition(earlier, { type: "check" }, start + 500);
  assert.equal(expired.phase, "stopped");
  const ready = transition(expired, { type: "settle" }, start + 600);
  assert.deepEqual(transition(ready, begin, start + 700),
    { phase: "running", route: "native", deadline: start + 700 + WINDOW_MS });
});
