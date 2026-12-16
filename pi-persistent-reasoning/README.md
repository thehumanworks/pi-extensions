# pi-persistent-reasoning

Give Pi time to try, check and improve a solution within one user turn. The extension is
off by default. Persistent work can consume substantially more tokens and money.

```sh
pi install npm:@nothumanwork/pi-persistent-reasoning
pi --persistent --model openai/gpt-6.2-sol
```

To test a checkout from the repository root, run
`pi --no-extensions -e ./pi-persistent-reasoning --persistent`. This skips
auto-discovery for that run, including any previously installed version.
Use Node 22.19+ and Pi 1.4.0 or newer. Pi 1.10.0 includes GPT-6.2 Sol and GPT-6.3 Astra. On an older
installation, update Pi or its model catalog if the ID is missing.

| Control | Effect |
| --- | --- |
| `/persistent on` | Enable for subsequent user prompts in this session |
| `/persistent status` | Show the route and, while active, the UTC cutoff |
| `/persistent off` | Disable and abort an active persistent task, including clock waits |
| `/persistent` | Toggle the mode |
| `--persistent` | Start enabled |
| `--persistent --persistent-background` | Also allow speculative summaries on the local route |

Escape cancels the current task. The next prompt starts a fresh window if still enabled.
Disabling cannot undo a tool's effects. Changes made with the command are in memory.
Startup and session replacement use the CLI flag. Headless status goes to stderr.

## OpenAI

The same `--persistent` flag works with either login method. Pi selects the
credential. Check it with `pi auth check --provider openai`, then use
`/persistent status` to see the route. A saved ChatGPT login normally takes
precedence over `OPENAI_API_KEY`. The extension reads only Pi's login type.

| Pi selection | Route | Who manages the deadline |
| --- | --- | --- |
| `openai/gpt-6.3-astra` on Responses with an API key | `native` | OpenAI and a local time limit |
| `openai/gpt-6.2-sol` with an API key | `local` | Pi |
| **Sign in with ChatGPT** on `openai`, including Astra | `local` | Pi |
| `openai-codex` or any other model | `local` | Pi |

**Sign in with ChatGPT.** The [ChatGPT plan preview](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations.md)
lists a limited set of hosted tools. This route can reject the required
`clock` with HTTP 400. Starting in 0.1.1 the extension chooses local
persistence before the first request. The working model stays on your selected
account and consumes its quota. See below for separate optional classifier calls.

**API key.** On `openai/gpt-6.3-astra` with Responses, each streaming request uses the
[official beta](https://developers.openai.com/api/docs/guides/persistent-reasoning.md).
Pi's fixed thinking effort is omitted on the wire. The hosted clock, encrypted reasoning
and stateless output history carry the deadline across tool results. Pi handles your
ordinary tools. Access depends on your account and model availability.
A missing first deadline produces a warning.
Provider errors are surfaced without switching models or automatically retrying in local mode.

## Local persistence

The **local** route keeps your normal provider settings and thinking effort. A request-local system
message supplies the current UTC time, cutoff and instructions to test results, revisit
assumptions, keep track of blockers and respect scope. Where Pi allows tools, the
`persistent_clock` tool reads the time or waits up to one hour per call within the budget.
Queued input wakes a wait. Use `--exclude-tools persistent_clock` to exclude it.
With tools disabled, the model still receives the deadline and instructions to check
its work before replying.

A normal answer ends the task. Pi can answer a simple question in one request.
For unfinished work, the model uses ordinary tools before replying. If the next
step is an unresolved judgment, the model can call `persistent_check` with a
criterion, brief evidence and a proposed next check. This uses the existing
tool loop and costs another inference. It never restarts a finished answer.

The check stays unavailable until there is new user input or a distinct successful
external tool result. Repeated results, clocks, check receipts and compaction
do not count. Use `--exclude-tools persistent_check` to disable this tool.
The model can still finish prematurely. The extension cannot change a model's
internal reasoning effort.

### Who decides when to stop?

The working model decides before answering. For a simple question there is no
classifier request. For unfinished work, a direct tool call takes priority.
Only an explicit `persistent_check` call can ask a decision model for advice.
When using `--tools`, include `persistent_check` in your allowlist to permit it.

**Data and cost.** By default a focused check may send its three arguments to
a different, separately billed provider. Pi supplies the credentials. The
extension sends the criterion, evidence and proposed next check, each limited
to 768 characters. It never attaches the conversation, local files or tool
history automatically. The model can include sensitive information in its
arguments. To keep the check on your working model, set this in Pi settings.

```json
{ "persistentReasoning": { "decision": { "mode": "self" } } }
```

In the default `assisted` mode Pi looks for the first available classifier in order.

1. `openai/gpt-6-luna` via [OpenAI Decisions](https://developers.openai.com/api/docs/guides/decisions). This requires an API key. ChatGPT sign-in excludes it.
2. `google/gemini-decision-2` when registered with Pi as a classifier. Neither tested Pi catalog includes this exact ID. An earlier Gemini version is never substituted.
3. `typesafe/jev-latest` with a configured TypeSafe provider.

To restrict classification to one provider and model, pin its full ID.

```json
{
  "persistentReasoning": {
    "decision": {
      "mode": "assisted",
      "model": "openai/gpt-6-luna",
      "threshold": 0.85,
      "timeoutMs": 1500
    }
  }
}
```

Omit `model` to restore the ordered list. A missing pin, invalid settings,
unavailable credentials or an older Pi without classifier support falls back to
self-assessment. Each check sends at most one classifier request. After sending,
an error or timeout returns control to the working model without a retry or a
second disclosure. The timeout covers model lookup and inference and cannot
extend the task deadline.

| Estimated need to continue | Default recommendation |
| --- | --- |
| 85% or higher | Continue if the proposed step is still needed and authorized |
| 15% or lower | Finish or explain the blocker |
| Between those values | Assess the evidence locally |

`threshold` accepts 0.5 through 1. At an exact 0.5 tie, continue wins.
`timeoutMs` accepts integers from 1 through 30000. Advice never grants permission,
runs a tool or proves that a test passed. The model consumes the result through
the normal tool loop, including a stop recommendation.

## Keeping long tasks in context

**Native mode** uses [server-side compaction](https://developers.openai.com/api/docs/guides/compaction.md).
The default trigger is 80% of Pi’s usable budget, capped at 200,000 tokens.
The server can compact during inference. On a continuation, the extension
replays from the most recent matching encrypted checkpoint, keeping subsequent
configuration updates, clock items and calls in order. It leaves an existing
`context_management` policy alone. On a follow-up after a final answer, the
extension preserves timing and clock items even if no compaction occurred.
It checks the prior conversation through the final answer before using that
history. The new task gets its own budget. Editing the prefix, switching
models, changing credential type, replacing the session or turning the mode
off invalidates the saved history. No opaque checkpoint is sent to another provider.

**Local mode**, including ChatGPT sign-in, gives concrete models context awareness and same-session handoff
by default. Halfway to the compaction threshold the model sees its remaining
headroom. If tools are allowed, it can call `persistent_checkpoint` alone with
the goal, constraints, verified progress and next action. Pi accepts the
handoff only if its call succeeds, it still covers the same history, and it
frees space. The latest tool exchange outside the extension, and everything
after it, stay verbatim even with a tiny retention setting. If that tail is
too large, the extension declines the cut. Pi keeps the original entries on
the branch. A summary can omit details, so verify consequential facts.

After a handoff attempt, Pi hides the checkpoint tool until a different tool
step, a new task or a context reset. The extension confirms adoption only
when the current summary records that call. Normal tools remain available.
The model can still request a repeat action. Keep side-effecting tools
idempotent and retain appropriate approval checks.

Pi's normal automatic compaction remains the fallback. Manual `/compact`
stays under Pi's control. The budget uses the model's context window minus
`compaction.reserveTokens`. Per-model overrides and `compaction.keepRecentTokens`
apply. When usage is missing, the extension estimates the current conversation size.

### Small local models

Pi 1.4 and 1.10 reserve at least 4,096 tokens when calculating output space.
If the configured window is that small, Pi can limit every answer to a single
token. The extension warns and skips its own compaction in that case.
Configure the real window supported by your server in `models.json`.

The extension's default reserve is a quarter of the window, bounded between
4,096 and 16,384 tokens. It keeps up to a quarter of the remaining budget
or 20,000 tokens, whichever is smaller. These defaults only affect the
extension. Pi's own large-model defaults can leave no useful cut on a small
model. To tune both together, use a per-model entry in Pi's `settings.json`.
For example, for an 8,192-token server, replace `local/model-id` below with
your provider and model.

```json
{
  "compaction": {
    "modelOverrides": {
      "local/model-id": { "reserveTokens": 5120, "keepRecentTokens": 512 }
    }
  }
}
```

### Optional background summaries

**Off by default.** If foreground compaction pauses are expensive for your
workload, start Pi with `--persistent --persistent-background` or set the
following in Pi's settings and enable persistent mode.

```json
{ "persistentReasoning": { "backgroundCompaction": true } }
```

On local runs this allows one tool-free summary request at a time on the same
model. At 60% of the budget, a tool step can start the request while Pi keeps
working. At 80%, a valid summary can be applied. If it is late, stale, blank,
truncated or ineffective when Pi needs space, Pi can compact normally.
The worker stops at the deadline, after two minutes, or when the task ends.
Even discarded requests can cost tokens. A failed worker is never retried in
a loop. A large tool result or delayed summary can still cause a pause.

To leave compaction entirely to Pi, set
`{"persistentReasoning":{"compaction":false}}`. This takes precedence over
the background option. Disabling Pi's automatic compaction also disables
ours. Virtual routes use Pi's own compaction. To exclude only the model's
handoff tool, use `--exclude-tools persistent_checkpoint`.

No other extension is required. Avoid enabling two background summarizers.
If you also use `pi-context-management`, use version 0.2.1 or later. It leaves
the current task's context policy to persistent reasoning by default and keeps
notes and earlier evidence available through `search_context` and `read_context`.
An explicit `PI_CONTEXT_CLEAR_AT` setting takes precedence. A deliberate
`clear_context` in a saved TUI or RPC session replaces the session and ends
its budget. Same-session checkpoints work in print and unsaved sessions too.

## Limits

- The 24-hour window is a ceiling. Tools, steering, queueing, retries and compaction do
  not extend it. An in-flight step may finish late. Submit a new prompt after expiry.
- Keep Pi running. This extension uses Pi's normal streaming transport, timeouts, steering
  and context limits. It does not schedule jobs, resume unfinished tools after restart,
  or request API background execution. Switching providers or routes during a task
  stops the next request. A new prompt uses the new selection.
- Use a direct model selection. Virtual routing and other extensions that force a
  replacement system prompt or rewrite the request after this extension can interfere.
  Use stateless Responses without Conversations, automatic truncation or API multi-agent.

See [design and verification rules](DESIGN.md) for the sources and state machine.

## Verify a checkout

From `pi-persistent-reasoning/`, the [Nix environment and model checker](https://github.com/thehumanworks/pi-extensions/tree/main/pi-persistent-reasoning/spec)
pin Node, both Pi versions and TLC. The first command checks the formal rules.
The matrix tests the packed extension with isolated profiles and simulated providers.

```sh
nix flake check -L
nix develop -c bash -c 'cd .. && npm ci --ignore-scripts'
nix develop -c bash test/matrix.sh
```

For a single version without Nix, run `npm run check` and `npm test` here after
installing the workspace dependencies. `PI_TEST_CLI` selects the absolute path
to a Pi CLI JavaScript entry point. `PI_TEST_STOCK=1` uses its built-in catalog
without the older version's model overlay.

### Billable end-to-end tests

The API-key suite defaults to GPT-6.2 Sol with Luna for decisions. It needs
`OPENAI_API_KEY` and uses a temporary Pi home. Run only with authorized model
access and quota. Within `nix develop`, use these commands.

```sh
PI_TEST_CLI="$PI_TEST_MINIMUM" npm run test:live -- api-key
PI_TEST_CLI="$PI_TEST_CURRENT" PI_TEST_STOCK=1 npm run test:live -- api-key
npm run test:live -- api-key --evaluate
npm run test:live -- api-key --holdout
```

The direct arithmetic and random tool-value cases let Sol choose its own actions.
The remaining three cases explicitly require a focused check to test both Luna
recommendations and self-assessment. Each probe checks the request count, tool
results, deadline and single final answer. The two evaluation commands use
separate labeled examples and report outcomes and latency. See the
[evaluation report](https://github.com/thehumanworks/pi-extensions/blob/main/pi-persistent-reasoning/spec/EVALUATION.md).

The separate `chatgpt` probe requires a dedicated `PI_CHATGPT_DIR` already signed
in via Pi, with Sol available. It checks local persistence with a synthetic
value and excludes the hosted clock. No personal subscription login is required
for the offline suite.

The native beta probe requires an API key and explicit approval. Only
`api-key --allow-astra` selects Astra. Adding `--compact` also submits about
5,500 synthetic tokens to force a real server checkpoint. The probe verifies
that the encrypted checkpoint starts the next request with the original cutoff.
