# Pi Context Management

Make the agent hand its work over to a fresh context in time, so it can keep working on the user's task. The agent chooses the moment while there is room. Once the window is nearly full, Pi blocks other tools until it clears. It can look up earlier evidence afterwards.

## Install

Requires Pi and Node.js 22.19 or later. After publication, install with:

```sh
pi install npm:@nothumanwork/pi-context-management
```

From this monorepo you can use `pi install ./pi-context-management`. The extension runs locally using Pi’s session history. It needs no additional credentials. Configuration is optional.

## With persistent reasoning

During a task managed by `pi-persistent-reasoning`, the default rollover
policy yields to same-session compaction. This avoids using pre-compaction
token counts to insist on another clear. Notes, evidence lookup and explicit
`clear_context` calls remain available. The usual policy resumes when the
task ends. An explicit `PI_CONTEXT_CLEAR_AT` setting takes precedence.

## Continue across a context clear

Usage notices escalate in three steps. The percentages are of the model's context window:

| Usage | What the agent is told | What Pi does |
|---|---|---|
| 25%, 50% | Estimated usage. | Nothing. |
| 70%, 75%, 80% | Clear at the next natural boundary: when the current unit of work is verified, or before starting another. The notice gives the tokens left before the handoff becomes required. | When a new request or event starts a run, a cue names it as that boundary. |
| 85% and above | A handoff is required now. | Blocks every tool call except `clear_context`, the lookup tools, and reading or writing notes under `.pi/brain/`. Each blocked call tells the agent to clear. |

To clear, the agent calls `clear_context` as the only tool call in its message. Pi starts the fresh session with the supplied notes and the agent takes the next unfinished action, so a blocked call is carried over as the next step. A reply that needs no tools is never blocked.

Models seldom clear on a usage notice alone, because each next step looks small enough to fit. That is why the last step is enforced. On a small window the lines move down so the handoff comes before Pi's automatic compaction: 83% for a 200,000-token model and 74% for 128,000, never below 50%. The earlier lines stay 15, 10 and 5 points below. Automatic compaction remains the fallback if one large result overshoots.

Set `PI_CONTEXT_CLEAR_AT` to a whole percentage from 50 to 95 to move the required line, or to `off` to keep the notices without blocking. Sessions that cannot clear, such as print runs, get the usage readings only.

The agent can pass the state it needs directly in the call, for example:

```js
clear_context({ handoff: "Export one row per active account. Preserve the sample headers. Header and quoting tests pass. The empty-account test still returns one row. Fix skipEmpty in src/export.ts, rerun that test, then run the export suite." })
```

If `.pi/brain/handoff.md` already contains the current state, `clear_context({})` sends that file instead. Writing it leaves the current session running. When the agent writes the file for a clear, its next call is `clear_context({})`. Use a regular Markdown file of up to 32 KiB. An empty or heading-only file fails before the session changes.

An inline `handoff` takes precedence and also works in saved sessions without a project brain. Optional `message_ids` carry selected current-branch messages in chronological order. User messages keep their role. Other entries appear as labeled history. The original transcript stays on disk. Pi reports a skipped clear if new input supersedes it. If another extension cancels the new session, Pi lifts the requirement for that session so the agent can keep working.

In a trusted project, a saved interactive or RPC session creates `.pi/brain/` for working notes. `meta.json` records the session owner and transcript path. Pi archives the outgoing notes under `.pi/brain/archive/<session_id>/` and carries the live files forward. One session owns the writable notes at a time. Print and unsaved sessions cannot replace the session or take ownership of the notes.

## Recover evidence

1. Call `search_context({"query":"skipEmpty empty-account","sessions_back":1})` to search the branch as it stood at the last clear. Omit `sessions_back` to search the active branch. Use `2` for two clears back. A role filter such as `"user"` or `"tool"` distinguishes a user requirement from a test result.
2. Pass a hit’s `id` as `entry_id`, together with its `offset` and the result’s `session_id`, to `read_context`. The session ID stays valid across further clears. Use `previous_entry_id` and `next_entry_id` to check surrounding messages for corrections. For a tool result, follow `call_entry_id` to the command that produced it. Each read returns up to 3,000 characters with a continuation offset when needed.
3. Verify a changeable fact against the current work. Keep the session and entry IDs if you will need to find that evidence again.

Search ranks exact phrases, coverage of distinctive words and nearby matches. Ties favor later entries. Results include up to ten short excerpts and can include partial matches. Search covers messages, tool calls and output, and summaries, including material from before compaction. It follows branch-local edits and omits removed content, private thinking and image bytes. A saved clear records its source branch, so later work in the parent cannot change which branch the child searches.

Previous-session lookup requires a trusted project and a chain of clears recorded by this version. For older sessions or an unrelated earlier task, consult the archived `meta.json` transcript pointer. `get_transcript_path` returns the active session file for direct inspection. Raw JSONL also contains other branches and unedited originals.

## Verify locally

From the monorepo root:

```sh
npm run check --workspace @nothumanwork/pi-context-management
npm test --workspace @nothumanwork/pi-context-management
npm run test:integration --workspace @nothumanwork/pi-context-management
npm run publish:package -- pi-context-management --dry-run
```

The integration test uses Python 3.10+ and the workspace Pi CLI with a local fixture provider. It checks what the replacement session actually receives and retrieves, without a paid model call.
