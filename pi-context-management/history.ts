import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ContextEditEntry, ExtensionContext, FileEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

export const CLEAR_SOURCE = "context-clear-source";
export const HANDOFF_PREFIX = "Continuation handoff from the previous agent. Check it against the latest user instructions and current evidence.";
type Source = { sessionId: string; leafId: string };
type Branch = { sessionId: string; parentFile?: string; entries: SessionEntry[] };

// A parent transcript may have been resumed or branched after the clear. Stop at the
// recorded leaf, then follow parent IDs. Never open a writable Pi session to read it.
async function readParent(file: string, source: Source, cwd: string, signal?: AbortSignal): Promise<Branch> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("Parent transcript must be a regular file.");
    const byId = new Map<string, SessionEntry>();
    let header: Extract<FileEntry, { type: "session" }> | undefined;
    for await (const line of handle.readLines({ signal })) {
      if (!line.trim()) continue;
      const entry: FileEntry = JSON.parse(line);
      if (!header) {
        if (entry.type !== "session" || entry.id !== source.sessionId || entry.cwd !== cwd) {
          throw new Error("Parent transcript does not match the recorded session and project.");
        }
        header = entry;
        continue;
      }
      if (entry.type === "session") throw new Error("Unexpected second session header in the parent transcript.");
      byId.set(entry.id, entry);
      if (entry.id !== source.leafId) continue;
      const entries = [];
      let id: string | null = entry.id;
      while (id !== null) {
        const ancestor = byId.get(id);
        if (!ancestor) throw new Error("Incomplete parent branch at " + id);
        entries.push(ancestor);
        byId.delete(id);
        id = ancestor.parentId;
      }
      return { sessionId: header.id, parentFile: header.parentSession, entries: entries.reverse() };
    }
    throw new Error("The recorded clear entry is missing from the parent transcript.");
  } finally {
    await handle.close();
  }
}

type HistoryScope = { sessions_back?: number; session_id?: string };

export async function historyBranch(ctx: ExtensionContext, scope: HistoryScope, signal?: AbortSignal) {
  const { sessions_back: distance, session_id: target } = scope;
  if (distance !== undefined && target !== undefined) throw new Error("Choose either session_id or sessions_back.");
  const sm = ctx.sessionManager;
  let branch: Branch = { sessionId: sm.getSessionId(), entries: sm.getBranch(), parentFile: sm.getHeader()?.parentSession };
  const visited = new Set([branch.sessionId]);
  let depth = 0;
  while (target !== undefined ? branch.sessionId !== target : depth < (distance ?? 0)) {
    if (!ctx.isProjectTrusted()) throw new Error("Reading previous sessions requires a trusted project.");
    signal?.throwIfAborted();
    const marker = branch.entries.find(e => e.type === "custom" && e.customType === CLEAR_SOURCE);
    const source = marker?.type === "custom" ? marker.data as Partial<Source> | undefined : undefined;
    if (!branch.parentFile || !source || typeof source.sessionId !== "string" || typeof source.leafId !== "string") {
      throw new Error(`No recorded clear before session ${branch.sessionId}. For older sessions, look up the archived .pi/brain/meta.json transcript pointer.`);
    }
    if (visited.has(source.sessionId)) throw new Error("Cycle in recorded clear history.");
    visited.add(source.sessionId);
    branch = await readParent(branch.parentFile, { sessionId: source.sessionId, leafId: source.leafId }, sm.getCwd(), signal);
    depth++;
  }
  return { ...branch, depth };
}

export type HistoryItem = {
  id: string;
  timestamp: string;
  role: "user" | "assistant" | "tool" | "custom" | "summary" | "bash" | "handoff";
  label: string;
  callEntryId?: string;
  content: (TextContent | ImageContent)[];
};

const lookupTools = new Set(["search_context", "read_context", "get_transcript_path", "clear_context"]);
// This extension's own notices are not evidence about the task.
const notices = new Set(["context-usage-checkpoint", "context-boundary-cue", "context-clear-skipped"]);

// Use the whole branch, including pre-compaction evidence. Apply its latest
// edits before either lookup or retention so an omitted original cannot return.
export function* historyItems(entries: SessionEntry[], wanted?: Set<string>, forLookup = false): Generator<HistoryItem> {
  const edits = new Map<string, ContextEditEntry["replacement"]>();
  for (const e of entries) if (e.type === "context_edit") edits.set(e.targetId, e.replacement);
  const calls = new Map<string, string>();
  let afterClear = false;
  for (const e of entries) {
    if (e.type === "custom" && e.customType === CLEAR_SOURCE) afterClear = true;
    let handoff = false;
    if (afterClear && e.type === "message" && e.message.role === "user") {
      const raw = e.message.content;
      const first = typeof raw === "string" ? raw : raw.find(b => b.type === "text")?.text;
      handoff = first?.startsWith(HANDOFF_PREFIX) ?? false;
      afterClear = false;
    }
    const edit = edits.get(e.id);
    if (edit === null) continue;
    if (e.type === "message" && e.message.role === "assistant") {
      const blocks = edit?.content ?? e.message.content;
      if (Array.isArray(blocks)) for (const block of blocks) {
        if (block.type === "toolCall") calls.set(block.id, e.id);
      }
    }
    if (wanted && !wanted.has(e.id)) continue;
    const base = { id: e.id, timestamp: e.timestamp };
    if (e.type === "compaction" || e.type === "branch_summary") {
      yield { ...base, role: "summary", label: e.type, content: [{ type: "text", text: e.summary }] };
      continue;
    }
    const m = e.type === "custom_message" ? { ...e, role: "custom" as const } : e.type === "message" ? e.message : undefined;
    if (!m) continue;
    if (m.role === "bashExecution" && !m.excludeFromContext) {
      const status = m.cancelled ? "cancelled" : `exit ${m.exitCode ?? "unknown"}`;
      yield { ...base, role: "bash", label: `bash (${status})`, content: [{ type: "text", text: `$ ${m.command}\n${m.output}` }] };
      continue;
    }
    if (m.role !== "user" && m.role !== "assistant" && m.role !== "toolResult" && m.role !== "custom") continue;
    if (forLookup && ((m.role === "toolResult" && lookupTools.has(m.toolName)) ||
        (m.role === "custom" && notices.has(m.customType)))) continue;
    const raw = edit?.content ?? m.content;
    const content: HistoryItem["content"] = [];
    if (typeof raw === "string") content.push({ type: "text", text: raw });
    else for (const block of raw) {
      if (block.type === "text") content.push({ type: "text", text: block.text });
      if (block.type === "image") content.push(block);
      if (block.type === "toolCall" && !(forLookup && lookupTools.has(block.name))) {
        content.push({ type: "text", text: `Tool call: ${block.name}(${JSON.stringify(block.arguments)})` });
      }
    }
    if (!content.length) continue;
    if (m.role === "toolResult") {
      const label = `tool result (${m.toolName})${m.isError ? " [error]" : ""}`;
      yield { ...base, role: "tool", label, callEntryId: calls.get(m.toolCallId), content };
    } else {
      yield { ...base, role: handoff ? "handoff" : m.role, label: handoff ? "agent handoff" : m.role, content };
    }
  }
}

export const historyText = (item: HistoryItem) =>
  item.content.map(b => b.type === "text" ? b.text : "[image]").join("\n");
