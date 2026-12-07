# Pi Context Management

Keep a long task moving across fresh Pi sessions. The agent maintains a short project handoff, looks up earlier evidence on the relevant conversation branch, and chooses when to clear its context.

## Install

Requires Pi and Node.js 22.19 or later. After publication, install with:

```sh
pi install npm:@nothumanwork/pi-context-management
```

From this monorepo you can use `pi install ./pi-context-management`. The extension runs locally using Pi’s session history. It needs no additional credentials or configuration.

## Resume a task

In a trusted project, a saved interactive or RPC session creates `.pi/brain/`. The agent keeps the goal and completion criteria in `goal.md`, the task ledger in `tasks.md`, reusable lessons in `learnings.md`, and a standalone continuation brief in `handoff.md`. The extension records the session owner and transcript path in `meta.json`. Only one session at a time owns the writable notes for a working directory.

A useful handoff tells the next agent what it can do immediately and how to check the result. For example:

> Export one CSV row per active account. Preserve the header names from the user’s sample. The streaming writer is in `src/export.ts` because the input exceeds memory on large accounts. The header and quoting tests pass. The empty-account test still returns one row. Next, fix `skipEmpty`, rerun that test, then run the full export suite. The large-file case still needs verification.

Once the brief is current, the agent calls `clear_context({})` as its only tool call. The extension takes the text of `handoff.md` at that point and sends it as the first prompt of the fresh session, labeled as the previous agent’s account. It archives the outgoing notes under `.pi/brain/archive/<session_id>/` and carries the live files forward. Use a regular Markdown file of up to 32 KiB. An empty or heading-only saved handoff fails before the session changes.

An inline `handoff` string also works, including in saved sessions without a project brain. It takes precedence for that clear. Optional `message_ids` carry selected current-branch messages in chronological order. User messages keep their role. Other entries appear as labeled history. The original transcript stays on disk. Pi reports a skipped clear if new input supersedes it.

The 25%, 50%, 75%, 90% and 95% usage checkpoints report the highest band reached. The agent can clear at any usage level. Print and unsaved sessions cannot replace the session or take ownership of the project notes.

## Recover evidence

1. Call `search_context({"query":"skipEmpty empty-account","sessions_back":1})` to search the branch as it stood at the last clear. Omit `sessions_back` to search the active branch. Use `2` for two clears back. A role filter such as `"user"` or `"tool"` distinguishes a user requirement from a test result.
2. Pass a hit’s `id` as `entry_id`, together with its `offset` and the result’s `session_id`, to `read_context`. The session ID stays valid across further clears. Use `previous_entry_id` and `next_entry_id` to check surrounding messages for corrections. For a tool result, follow `call_entry_id` to the command that produced it. Each read returns up to 3,000 characters with a continuation offset when needed.
3. Verify a changeable fact against the current work. Keep the session and entry IDs with the evidence in the handoff if someone will need to find it again.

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
