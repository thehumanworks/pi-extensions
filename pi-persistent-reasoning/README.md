# pi-persistent-reasoning

Give Pi time to try, check and improve a solution within one user turn. The extension is
off by default. Persistent work can consume substantially more tokens and money.

```sh
pi install npm:@nothumanwork/pi-persistent-reasoning
pi --persistent --model openai/gpt-6.3-astra
```

Before publication, run `pi -e ./pi-persistent-reasoning --persistent` from the repository.
Use Node 22.19+ and Pi 1.4.0 or newer. Pi 1.10.0 includes GPT-6.3 Astra. On an older
installation, update Pi or its model catalog if the ID is missing.

| Control | Effect |
| --- | --- |
| `/persistent on` | Enable for subsequent user prompts in this session |
| `/persistent status` | Show the route and, while active, the UTC cutoff |
| `/persistent off` | Disable and abort an active persistent task, including clock waits |
| `/persistent` | Toggle the mode |
| `--persistent` | Start enabled |

Escape cancels the current task. The next prompt starts a fresh window if still enabled.
Disabling cannot undo a tool's effects. Changes made with the command are in memory.
Startup and session replacement use the CLI flag. Headless status goes to stderr.

## OpenAI

Select **OpenAI** in `/login`, then **Sign in with ChatGPT**, or supply `OPENAI_API_KEY`
to Pi. If both are present Pi normally prefers the saved login. Check access with
`pi auth check --provider openai`. The extension never reads credentials.

On `openai/gpt-6.3-astra` with the Responses API, each streaming request uses the
[official beta](https://developers.openai.com/api/docs/guides/persistent-reasoning.md).
Pi's fixed thinking effort is omitted on the wire. The hosted clock, encrypted reasoning
and stateless output history carry the deadline across tool results. Pi handles your
ordinary tools. Access depends on your account and model availability. The legacy
`openai-codex` Responses adapter also attempts the beta for this model. Its separate
backend may have different support. A missing first deadline produces a warning.
Provider errors are surfaced without switching models or automatically retrying in local mode.

## Other models

Every other model, including earlier OpenAI models and third-party compatible endpoints,
uses the **local** route. It keeps your normal provider settings. A request-local system
message supplies the current UTC time, cutoff and instructions to test results, revisit
assumptions, keep track of blockers and respect scope. Where Pi allows tools, the
`persistent_clock` tool reads the time or waits up to one hour per call within the budget.
Queued input wakes a wait. Use `--exclude-tools persistent_clock` to exclude it.
With tools disabled, time reminders and review still work.

After a normal text answer, one additional verification pass can use Pi's tools to
investigate and correct gaps. In an interactive transcript you may see both attempts.
Print mode emits the last answer. No extra pass runs after an error, abort, truncation,
or while another continuation is pending. This is client orchestration. It cannot change
a model's internal reasoning behavior.

## Keeping long tasks in context

**Astra** uses [server-side compaction](https://developers.openai.com/api/docs/guides/compaction.md).
The default trigger is 80% of Pi’s usable budget, capped at 200,000 tokens.
The server can compact during inference. On a continuation, the extension
replays from the most recent matching encrypted checkpoint, keeping subsequent
configuration updates, clock items and calls in order. It leaves an existing
`context_management` policy alone. A local edit invalidates a mismatched prefix.
The extension keeps replay data in memory. It does not put opaque OpenAI items
in other providers' prompts.

**Other concrete models** use Pi's configured context window minus
`compaction.reserveTokens` as the budget. Per-model overrides and
`compaction.keepRecentTokens` apply. For small models, implicit reserve and retention defaults are capped at a quarter of the window and a quarter of the usable budget respectively. Missing provider usage is estimated from the current conversation. No additional extension is required.

| Share of budget | What happens |
| --- | --- |
| 50% | The model sees remaining headroom. When tools are allowed it can call `persistent_checkpoint` alone to hand off its goal, constraints, verified progress and next action. |
| 60% | After a tool step, one tool-free summary request can run on the same model while the main task continues. |
| 80% | At a safe boundary Pi can apply a ready summary. All subsequent work stays verbatim. |
| Pi threshold or overflow | Use an eligible ready summary or let Pi recover immediately. A pending worker is cancelled. |

The model's handoff must pass the same size, history and deadline checks as a
background summary. Pi preserves the original session history. Summaries can
omit details, so verify consequential facts. A failed speculative call is
never retried in a loop. A slow or failed summary, a very large tool result,
or a small context window can still require a foreground pause. The worker
stops at the deadline, at two minutes, or when the active task ends.

Background calls cost tokens even when discarded. To leave compaction entirely
to Pi, put `{"persistentReasoning":{"compaction":false}}` in Pi's settings.
Disabling Pi's automatic compaction also disables ours. Manual `/compact` stays
under Pi's control. Virtual routes use Pi's own compaction. Exclude the checkpoint
tool with `--exclude-tools persistent_checkpoint` to keep automatic summaries only.
Leave other automatic summarizers off to avoid duplicate work. No part of this
package depends on `pi-background-compaction`.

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

From the monorepo root after `npm ci --ignore-scripts`:

```sh
npm run check -w pi-persistent-reasoning
npm test -w pi-persistent-reasoning
```

The offline suite unpacks the npm tarball into a temporary project, starts Pi with
synthetic credentials and supplies local streaming responses. To exercise a newer
CLI with Astra in its built-in catalog, set `PI_TEST_CLI` to its absolute JavaScript
entry point and `PI_TEST_STOCK=1`.

The separate live checks use real provider quota. They ask for a random test value
from the sole enabled local tool, check the returned deadline and verify the next
request carries it with the tool result. API-key mode requires `OPENAI_API_KEY`.
For ChatGPT, use a Pi CLI with Astra in its catalog and set `PI_CHATGPT_DIR` to a
dedicated Pi agent directory where you signed in with ChatGPT via `/login openai`.
Set `PI_TEST_CLI` if that CLI differs from the one in the workspace.

```sh
npm run test:live -w pi-persistent-reasoning -- api-key
npm run test:live -w pi-persistent-reasoning -- chatgpt
```

Append `--compact` after either route for an additional billable test. It adds
about 5,500 tokens of synthetic input and sets a 4,096-token server threshold
for that test. The test requires a real encrypted checkpoint at the start of
the next request and checks the cutoff does not change.
