import { createHash } from "node:crypto";
import { estimateTokens, type CompactionResult, type ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import type { Limits } from "./limits.ts";
import { CLOCK } from "./local.ts";

export const CHECKPOINT = "persistent_checkpoint";

export interface View extends Limits {
  session: string;
  model: string;
  tokens: number;
  entries: ProjectedSessionEntry[];
}

type Messages = ProjectedSessionEntry["messages"];
export interface Plan {
  digest: string;
  firstKeptEntryId: string;
  messages: Messages;
  previous?: string;
  coveredTokens: number;
}

export const estimatedSize = (messages: Messages) => messages.reduce((sum, message) => sum + estimateTokens(message), 0);

// Hash only the prefix being replaced. Later tools and steering are allowed to
// append to the branch while the summarizer is working.
function digest(view: View, cut: number) {
  const { session, model, threshold, keep } = view;
  const hash = createHash("sha256").update(JSON.stringify([session, model, threshold, keep]));
  for (const { sourceEntry, messages } of view.entries.slice(0, cut)) {
    hash.update(JSON.stringify([sourceEntry.id, messages]));
  }
  return hash.digest("hex");
}

// A custom message can fall between a call and its result. Walk backward
// across both when choosing a cut, then recheck the suffix at adoption.
function visit(entry: ProjectedSessionEntry, pending: Set<string>) {
  for (const message of entry.messages.toReversed()) {
    if (message.role === "toolResult") pending.add(message.toolCallId);
    if (message.role === "assistant") {
      for (const part of message.content) if (part.type === "toolCall") pending.delete(part.id);
    }
  }
}

export function planCheckpoint(view: View): Plan | undefined {
  // The projection is authoritative for edits, omissions and earlier compactions.
  // A handoff or review can itself fill a small tail budget. Keep the last
  // external result and all later steering even if the summary omits them.
  const evidence = view.entries.findLastIndex(entry =>
    entry.messages.some(message => message.role === "toolResult" &&
      message.toolName !== CHECKPOINT && message.toolName !== CLOCK));
  const pending = new Set<string>();
  let kept = 0;
  for (let cut = view.entries.length - 1; cut > 0; cut--) {
    const entry = view.entries[cut]!;
    kept += estimatedSize(entry.messages);
    visit(entry, pending);
    if (evidence >= 0 && cut > evidence) continue;
    const role = entry.messages[0]?.role;
    if (pending.size || kept < view.keep || (role !== "user" && role !== "assistant" && role !== "custom")) continue;
    const prior = view.entries.slice(0, cut).flatMap(item => item.messages);
    const previous = prior.find(message => message.role === "compactionSummary")?.summary;
    const messages = prior.filter(message => message.role !== "system" && message.role !== "compactionSummary");
    const coveredTokens = estimatedSize(messages) + Math.ceil((previous?.length ?? 0) / 4);
    if (!messages.length || coveredTokens < view.threshold * 0.1 || kept >= view.threshold * 0.8) return;
    return { firstKeptEntryId: entry.sourceEntry.id, digest: digest(view, cut), messages, previous, coveredTokens };
  }
}

export type Summary = { text: string; usage?: CompactionResult["usage"] };

export function validatedCheckpoint(view: View, plan: Plan, summary: Summary): CompactionResult | undefined {
  const cut = view.entries.findIndex(entry => entry.sourceEntry.id === plan.firstKeptEntryId);
  if (cut <= 0 || digest(view, cut) !== plan.digest) return;
  const role = view.entries[cut]?.messages[0]?.role;
  if (role !== "user" && role !== "assistant" && role !== "custom") return;
  const tokens = Math.ceil(summary.text.length / 4);
  const pending = new Set<string>();
  let tail = 0;
  for (let index = view.entries.length - 1; index >= cut; index--) {
    const entry = view.entries[index]!;
    visit(entry, pending);
    tail += estimatedSize(entry.messages);
  }
  if (pending.size) return;
  const system = view.entries.slice(0, cut).reduce((total, entry) =>
    total + estimatedSize(entry.messages.filter(message => message.role === "system")), 0);
  if (!summary.text.trim() || tokens >= plan.coveredTokens || system + tail + tokens >= view.threshold * 0.8) return;
  return {
    firstKeptEntryId: plan.firstKeptEntryId,
    tokensBefore: view.tokens,
    summary: summary.text,
    usage: summary.usage,
    details: { source: "pi-persistent-reasoning" },
  };
}
