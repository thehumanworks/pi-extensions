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

The [ChatGPT plan preview](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations.md)
uses the public Responses endpoint with a limited tool set. Its documented
tools omit the hosted clock. A signed-in request returned HTTP 400 with
`Unsupported tool type: clock`. The [recovery guide](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery.md)
describes `detail` as diagnostic text. Select the route using Pi's active
authentication type before declaring tools. Never parse a provider error to
resubmit work or change billing. The separate `openai-codex` subscription
adapter also uses the portable path. Codex's [client clock functions](https://github.com/openai/codex/blob/b12d1abd9c35de9e80cf9bfa0e33c2688691fb90/codex-rs/core/src/tools/handlers/current_time.rs)
do not establish support for the public hosted tool on that backend.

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

The public sources do not describe the model's internal policy. The portable
route supplies time and asks the working model to decide before replying.
A tool call signals more work. A plain answer needs no further request. A check
is a tool result and advisory only. By the time Pi dispatches `agent_before_settle`
a streaming client may have displayed the answer. This extension never uses that
event to order a second pass.

## Transition relation

One instance owns one Pi session. Times are Unix milliseconds. Let W = 86,400,000.
The states are Off, Ready, Native(d), Local(d,g) and Stopped(reason). d is an exclusive
cutoff and g is the check gate. Evaluate rows in order.
Unmatched pairs stutter. Inputs come from host events, never from parsing model prose.

Let N hold when provider = `openai`, API = `openai-responses`, model =
`gpt-6.3-astra` and Pi reports OAuth = false. Evaluate N at the start of a
task and before each inference. A changed route stops the active task. Only
a new user prompt after settlement can select the new route.

| Prior state | Event and guard at time t | Next state |
| --- | --- | --- |
| any | disable or shutdown | Off |
| Off | enable | Ready |
| enabled | settle, including abort or final error | Ready |
| Ready | begin a user task ∧ N | Native(t + W) |
| Ready | begin a user task ∧ ¬N | Local(t + W, open) |
| running | stop(reason) | Stopped(reason) |
| running | t ≥ d or invalid d | Stopped(expired) |
| running | check ∧ (native route ≠ N) | Stopped(incompatible) |
| Native(d) | deadline(c) with c ≤ t or invalid c | Stopped(expired) |
| Native(d) | deadline(c) | Native(min(d,c)) |
| Local(d,open) | claim an explicit focused check | Local(d,pending) |
| Local(d,pending) | resolve, including failure | Local(d,spent) |
| Local(d,spent) | new evidence from a later tool batch or user | Local(d,open) |

A check is an event before a new inference. Crossing the cutoff during a tool does
not interrupt it. A stopped task cannot admit another step. Begin requires an explicit
user submission. Pi's low-level agent end, tool calls, retries, steering and compaction
are not settlement. The earlier of the local guard and server deadline wins even after
reconnection. Disable clears all per-task state. After a completed native final answer,
the extension can retain the server output that Pi omits and any encrypted window
for the next prompt. This keeps an ordinary tool exchange intact even if the
service never compacted.

Let S be (session, provider, API, endpoint, model, credential type) and P the
Pi projection through the final answer. A successful native final answer
followed by settlement stores (S, length(P), SHA-256(P)) in memory. A tree or
model switch, local compaction, abort, intervening custom run or disable
invalidates it. At the next prompt, reuse requires S′ = S and an equal digest
of the first length(P) projected items. Otherwise discard the cached items.
During an active task, S′ ≠ S stops the next native step. A new user prompt
always starts a new local deadline. Old timing items are historical context.

## Verification obligations

For transition s → s′, use G for every step and X for the next state.

1. G(disable ⇒ X Off). G(Off ∧ ¬enable ⇒ X Off).
2. G(enabled ∧ settle ⇒ X Ready). Stopped is absorbing until settle or disable.
3. G(running ∧ X running ⇒ route′ = route ∧ t < d′ ≤ d).
4. G(check reservation ⇒ Local(d,open) ∧ t < d ∧ X Local(d,pending)).
   G(ordinary final answer ⇒ zero extension-initiated continuations).
   Only new evidence restores the gate. Per-task fingerprints of source and
   content exclude duplicate results and the extension's own receipts. A new
   byte sequence is a progress signal, not proof of semantic progress.
5. G(running ∧ check ∧ t ≥ d ⇒ X Stopped(expired)). If time advances past d
   and the host checks again, the extension admits no further step. No liveness claim
   depends on a stalled provider returning.
6. G(inject hosted clock or native deadline ⇒ Native ∧ N).
   G(OAuth ∧ admitted ⇒ Local). The credential guard is checked by
   the extension and packaged CLI tests at the host boundary.

The [TLA+ specification](https://github.com/thehumanworks/pi-extensions/tree/main/pi-persistent-reasoning/spec)
covers one submission, including decision and terminal states. Its test runner
checks the TypeScript gate against the abstract relation with TLC.
The [executable checker](test/state.test.ts) explores the least fixed point of reachable
states over representative time values, including equality at the cutoff. It checks the
transition rules on every edge, including repeated and out-of-order events. This is
finite model checking of the reducer, not proof of the surrounding Pi or provider code.

### Decision boundary

For default routing, C is the ordered sequence Luna, Gemini Decision 2, Jev.
The effective list is empty for self-assessment or a singleton for a pin.
Choose the first member in Pi's authenticated classifier catalog. Passing the
capability check does not guarantee provider admission. The only classifier
input is the bounded tool arguments plus a fixed Boolean question.

Let p be the reported probability that the criterion still requires the next
step and h the threshold. For a valid answer, test p ≥ h first (continue),
then 1 − p ≥ h (stop). Otherwise defer to the working model. Also defer on a
missing classifier, invalid result, lookup timeout or provider failure. No
branch in this decision can directly run an action or authorize one.

- G(classify ⇒ Local(d,pending) ∧ t < d ∧ selected ∈ C).
- G(claim ⇒ at most one classifier request before resolve or cancellation).
- G(adopt advice ⇒ same reservation ∧ no pending input ∧ t < min(d, lookup start + timeout)).
- G(cancel or supersede ⇒ no later adoption from the old reservation).

The reservation is taken synchronously. A controller invalidates outstanding work
on input, model selection or turn cleanup. Completion compares the reservation
by object identity. Late results cannot release a successor's reservation.
Only the working model produces the final answer. An early final answer can
still omit requirements because there is no independent post-answer veto.

## Context window invariants

[Automatic Responses compaction](https://developers.openai.com/api/docs/guides/compaction.md)
is a separate setting from persistence. It continues inference inside the response
and returns an opaque encrypted item. The [prefix guide](https://developers.openai.com/api/docs/guides/keep-prefix-unchanged.md)
explains why using OpenAI's checkpoint matters for retaining later reasoning.
The [Codex asynchronous path](https://github.com/openai/codex/blob/b12d1abd9c35de9e80cf9bfa0e33c2688691fb90/codex-rs/core/src/session/async_compaction.rs)
demonstrates speculative preparation, checking the history generation before adoption
and cancelling pending work. These are separate mechanisms. Our choice of trigger
fractions and timeout is a client policy.

Let P be the ordered model-visible prefix, K the first kept entry, T the tail starting
at K, and d the original turn deadline. Changes to P include edits, omissions and a
newer summary. A cut is admissible only before a user, assistant or custom message.
For a portable cut, let E be the most recent projected tool result other than
`persistent_checkpoint`, `persistent_check` or `persistent_clock`. If E exists, E ∈ T and its matching
call must be in T.
This protects the last exchange and subsequent steering even when a checkpoint
call alone fills the configured tail. If that leaves too little room, decline
the cut. Repeated handoffs cannot replace E with an earlier checkpoint receipt.

- **Native.** After a successful matching terminal response, remember the last
  encrypted compaction and the digest of the Pi input it covers. If that digest
  matches, send the checkpoint, its trailing updates and subsequent output in order.
  An unmatched client call forces full replay. An edit invalidates the checkpoint.
  No client-generated renewal is sent. Never apply this pruning rule to the
  standalone compact endpoint, whose entire output must be replayed.
- **Portable.** A worker receives the projected P and previous summary. It cannot
  run Pi tools, commit entries or trigger another agent turn. It uses the current
  concrete model and the host's credentials. The session thread alone may replace
  P with a summary. Full session entries remain on the branch.

For portable jobs, J identifies the pending object by identity. The signature H is
SHA-256 over the session, model, token settings, and ordered IDs and projected
messages of P. With no usage count, estimate the active projection.

Let C be the model's context window. Pi 1.4 and 1.10 reserve at least
4,096 tokens in `clampMaxTokensToContext`. If C ≤ 4,096 there is no usable
handoff budget. Otherwise the default reserve R = max(4,096, min(16,384,
⌊C/4⌋)). The threshold L = C − R and the default retained tail is
min(20,000, ⌊L/4⌋). Explicit Pi settings override the defaults. A nonpositive
L disables managed compaction. The extension leaves Pi's output cap and
automatic recovery settings unchanged.

| State | Event and guard | Next state and effect |
| --- | --- | --- |
| Idle | start, t < d, tokens < L, admissible cut | Writing(J), launch once |
| Writing(J) | complete(J), nonblank, t < d | Ready(J), hold privately |
| Writing(J) | failure, timeout, blank or late response | Failed, abort worker |
| Ready(J) | take, t < d, matching H and K, useful reduction | Idle, emit one summary with K and usage |
| Ready(J) | take, stale or oversized | Failed, leave Pi history unchanged |
| Ready(J) | take, t ≥ d | Idle, discard |
| any | reset | Idle, invalidate J before cancellation |
| any | completion for a different J | unchanged |

Unlisted transitions stutter. Useful reduction requires a smaller replacement than
P and estimated system, summary and tail size below 80% of L. At least 10% of L
must be eligible for summarization. G(commit ⇒ valid ∧ t < d ∧ X idle).
G(compact ∧ running ∧ X running ⇒ d′ ≤ d). Compaction never rearms a
focused check. A worker is cancelled by 120 seconds or d, whichever comes first.
The [race tests](test/background.test.ts) enumerate all orderings of completion,
reset and adoption, and also test late completion after a successor starts.

## Adoption boundaries

The persistence contract governs time and continuation. Context management
protects progress when the window fills. These responsibilities can coexist in
one session even when Pi cannot open a replacement session. A speculative
summary only reduces waiting time and incurs extra cost even when discarded,
so it requires explicit opt-in. The model's direct handoff and Pi's normal
recovery remain available with speculation off. A separate `clear_context`
tool replaces a session and therefore ends our budget.

For a local task, let u be Pi's estimated tokens divided by L. Unavailable windows
and disabled compaction prevent new work. No request is routed through the
separate background compaction extension.

| Boundary | Admission rule |
| --- | --- |
| Assistant step with tools | Opted in, 0.6 ≤ u < 1 and Idle permits a speculative write |
| Completed step | Opted in, u ≥ 0.8 and Ready permits validated adoption |
| Pi requests threshold or overflow compaction | Use an already valid Ready result or immediately return control to Pi |
| Manual compaction, abort, session change, model change, disable or settlement | Invalidate the worker and any staged handoff |
| Competing context edit or compaction draft | Discard our proposal and let Pi apply the other change |

A direct model handoff is an alternate producer. At u ≥ 0.5, a complete
`persistent_checkpoint` call can stage a plan and a summary. Staging never
changes history. At the very next turn boundary, consume the stage exactly once.
Commit requires a successful standalone tool call and result with the same ID,
the same valid prefix, sufficient space and t < d. Otherwise discard it. A
checkpoint cannot authorize an action or cause a tool to run again. Pi's
ordinary tool loop determines the next step.

### Checkpoint admission after a tool step

Let A be Available or Held(i), where i is a checkpoint call ID. Start in
Available. At a completed tool boundary, any checkpoint result, including an
error, sets A to Held(i). A tool boundary with only other results restores
Available. Text-only responses leave A unchanged. Settlement,
disable, model change, session change and host compaction reset A.

- G(Held(i) ⇒ no checkpoint declaration and no new direct stage). Pi's
  `prepareLoadout` hides only that declaration. The execution guard also
  handles calls issued from stale context.
- G(confirm(i) ⇒ Held(i) ∧ active summary source = this extension ∧
  active summary call ID = i). A proposed entry alone cannot confirm adoption.

This rule limits repeated checkpoint attempts. Ordinary tool permissions,
including repeated observations for monitoring, stay under Pi's control.
