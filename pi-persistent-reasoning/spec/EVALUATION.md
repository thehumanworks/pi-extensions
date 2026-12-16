# Completion evaluation

December 16, 2026 · pi-persistent-reasoning 0.2.0 · x86_64 Linux

## End-to-end behavior

Both pinned Pi CLIs ran the real GPT-6.2 Sol Responses API with an API key.
Each successful case below had one agent run and one final answer.
Requests in the table are working-model requests. A separate classifier
request is counted in the next column.

| Case | Sol requests | Luna requests | Expected outcome observed on both versions |
| --- | ---: | ---: | --- |
| Direct arithmetic | 1 | 0 | Return 4 immediately |
| Retrieve a random value | 2 | 0 | One local tool call, exact result |
| Missing required result | 3 | 1 | Continue, retrieve the value once and finish |
| Already satisfied | 2 | 1 | Stop, return the answer |
| Decision mode set to self | 2 | 0 | Assess locally and finish |

The first two tasks let the model choose freely. The other three force
`persistent_check` on the first request via the test observer. This isolates the
protocol from model variability. It does not measure how often a working model
will independently recognize the need to check. The first Pi 1.4 run ended
with an unavailable provider status during the satisfied case. That case
passed in isolation and all five passed together on rerun. A later run against
the packaged archive timed out at 120 seconds in the self case on Pi 1.4.
It passed in isolation with retries off. Its local decision took 1 ms on
that run. The timeout's cause is unknown. In another trial Sol errored before
the first check. The harness now records HTTP status and the last stage without
logging headers or prompts. The portable suite uses low thinking effort for
these short synthetic tasks and disables retries. Production keeps Pi's settings.

One trial reached the default 1,500 ms budget. The check returned self-assessment
and Sol completed the task correctly. The protocol test requires a classification
for its two assisted cases, so those two tests now allow 5,000 ms. The default
and both evaluation samples still use 1,500 ms.

The old automatic review streamed a simple answer twice in a scripted Pi test.
The new offline test checks the number of runs and assistant answer events,
even when print mode would have shown only the last one.

## Decision quality

We labeled the [synthetic cases](../test/fixtures/evaluate.mjs) separately
from the three fields sent to Luna. Each call used one Boolean predicate,
the default 1,500 ms budget and zero retries. Times include Pi's classifier
lookup and request. The samples are small and specific to this test.

| Dataset | Correct | Median | Range |
| --- | ---: | ---: | ---: |
| Calibration, initial question | 11/12 | 204 ms | 170–307 ms |
| Calibration, revised question | 12/12 | 248 ms | 193–1,202 ms |
| Separate holdout after calibration | 8/8 | 183.5 ms | 171–280 ms |

The initial question gave an unperformed required lookup a 0.54 probability
of needing more work. An asymmetric cutoff treated that as a stop. We clarified
the positive criterion and made the threshold symmetric. With the revised
policy, 0.54 defers to the working model. Luna returned 1.0 for that lookup
on the revised calibration run. The holdout covered partial exports,
cancellation, stale output, missing input, uncertain remote state, verified
checksums, conflicting reports and exact formatting. No holdout example was
used to adjust the threshold.

## Scope

- The matrix simulates provider errors, OAuth, unavailable classifiers, late
  responses, duplicate checks, steering, cancellation, small context windows
  and session changes. The real subscription path was not exercised.
- The packaged fallback tests register a synthetic Gemini Decision 2 classifier
  and intercept HTTP responses for Pi's real TypeSafe adapter.
  Neither pinned Pi version lists the exact Google classifier in its stock
  catalog. An unavailable classifier is skipped. No live calls were made to
  Google or TypeSafe.
- The formal checks cover the abstract protocol and selected TypeScript
  transitions. They do not prove that a model always chooses the right action,
  a provider always responds, or these timings generalize.
