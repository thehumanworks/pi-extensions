# Persistent reasoning in Pi

## Evidence and boundaries

[OpenAI’s beta contract](https://developers.openai.com/api/docs/guides/persistent-reasoning.md)
specifies GPT-6.3 Astra, a 24h deadline, the hosted clock and no fixed effort. Persistence
lets the model allocate time across attempts and checks. Background execution is optional.
Pi streams stateless requests. A tool result must follow the original ordered output, including
timing items, encrypted reasoning and assistant phases. The service answers its own clock.
A new user turn after a final answer can renew the window. Tool results, steering, queue
time and compaction consume the existing budget. An in-flight step can finish late.
The API also supports deliberate renewal by configuration update. This extension never
requests renewal or enables background storage.

The [Codex client](https://github.com/openai/codex/tree/b12d1abd9c35de9e80cf9bfa0e33c2688691fb90/codex-rs)
provides separate evidence about orchestration. The relevant sources follow.

- [Effort translation](https://github.com/openai/codex/blob/b12d1abd9c35de9e80cf9bfa0e33c2688691fb90/codex-rs/protocol/src/openai_models/reasoning_effort.rs)
  maps a client selection to an internal wire value. Sending that value would conflict with the public guide.
- [World state](https://github.com/openai/codex/blob/b12d1abd9c35de9e80cf9bfa0e33c2688691fb90/codex-rs/core/src/context/world_state/persistent_mode.rs)
  separates standing guidance from a turn budget, deduplicates updates and retires stale instructions.
- [Time reminders](https://github.com/openai/codex/blob/b12d1abd9c35de9e80cf9bfa0e33c2688691fb90/codex-rs/core/src/session/time_reminder.rs)
  anchor the budget at turn start and refresh the model's view of time at inference boundaries.
  Codex also supports catalog-specific unattended renewal.
- [Guidance](https://github.com/openai/codex/blob/b12d1abd9c35de9e80cf9bfa0e33c2688691fb90/codex-rs/prompts/templates/persistent_mode.md)
  emphasizes following unresolved work, using evidence and respecting authorization.

The public sources do not describe the model's internal policy. Our portable approximation
adds request-local guidance and time, lets Pi run its normal tool loop and allows one extra
verification pass on a candidate answer. This bound is a cost and termination choice.
A verification pass may itself use many tools. Neither route can guarantee a correct answer
or that a provider will keep a connection alive for a day.

## Transition relation

One instance owns one Pi session. Times are Unix milliseconds. Let W = 86,400,000.
The states are Off, Ready, Native(d), Local(d,r) and Stopped(reason). d is an exclusive
cutoff and r is a bit recording whether the review was requested. Evaluate rows in order.
Unmatched pairs stutter. Inputs come from host events, never from parsing model prose.

| Prior state | Event and guard at time t | Next state |
| --- | --- | --- |
| any | disable or shutdown | Off |
| Off | enable | Ready |
| enabled | settle, including abort or final error | Ready |
| Ready | begin a native user task | Native(t + W) |
| Ready | begin a portable user task | Local(t + W, 0) |
| running | stop(reason) | Stopped(reason) |
| running | t ≥ d or invalid d | Stopped(expired) |
| Native(d) | deadline(c) with c ≤ t or invalid c | Stopped(expired) |
| Native(d) | deadline(c) | Native(min(d,c)) |
| Local(d,0) | eligible review | Local(d,1), request one continuation |

A check is an event before a new inference. Crossing the cutoff during a tool does
not interrupt it. A stopped task cannot admit another step. Begin requires an explicit
user submission. Pi's low-level agent end, tool calls, retries, steering and compaction
are not settlement. The earlier of the local guard and server deadline wins even after
reconnection. Disable clears all per-task state. No replay data survives settlement.

## Verification obligations

For transition s → s′, use G for every step and X for the next state.

1. G(disable ⇒ X Off). G(Off ∧ ¬enable ⇒ X Off).
2. G(enabled ∧ settle ⇒ X Ready). Stopped is absorbing until settle or disable.
3. G(running ∧ X running ⇒ route′ = route ∧ t < d′ ≤ d).
4. G(review effect ⇒ Local(d,0) ∧ t < d ∧ X Local(d,1)).
   The rank 1 − r decreases strictly on each effect and never increases during a task.
5. G(running ∧ check ∧ t ≥ d ⇒ X Stopped(expired)). If time advances past d
   and the host checks again, the extension admits no further step. No liveness claim
   depends on a stalled provider returning.

The [executable checker](test/state.test.ts) explores the least fixed point of reachable
states over representative time values, including equality at the cutoff. It checks the
transition rules on every edge, including repeated and out-of-order events. This is
finite model checking of the reducer, not proof of the surrounding Pi or provider code.
