import { createHash } from "node:crypto";
import { estimateTokens, type CompactionResult, type ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import type { Limits } from "./limits.ts";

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

const size = (messages: Messages) => messages.reduce((sum, message) => sum + estimateTokens(message), 0);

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

export function planCheckpoint(view: View): Plan | undefined {
  // The projection is authoritative for edits, omissions and earlier compactions.
  // A trailing tool result always stays with its assistant call.
  let kept = 0;
  for (let cut = view.entries.length - 1; cut > 0; cut--) {
    const entry = view.entries[cut]!;
    kept += size(entry.messages);
    const role = entry.messages[0]?.role;
    if (kept < view.keep || (role !== "user" && role !== "assistant" && role !== "custom")) continue;
    const prior = view.entries.slice(0, cut).flatMap(item => item.messages);
    const previous = prior.find(message => message.role === "compactionSummary")?.summary;
    const messages = prior.filter(message => message.role !== "system" && message.role !== "compactionSummary");
    const coveredTokens = size(messages) + Math.ceil((previous?.length ?? 0) / 4);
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
  const tail = view.entries.slice(cut).reduce((total, entry) => total + size(entry.messages), 0);
  const system = view.entries.slice(0, cut).reduce((total, entry) =>
    total + size(entry.messages.filter(message => message.role === "system")), 0);
  if (!summary.text.trim() || tokens >= plan.coveredTokens || system + tail + tokens >= view.threshold * 0.8) return;
  return {
    firstKeptEntryId: plan.firstKeptEntryId,
    tokensBefore: view.tokens,
    summary: summary.text,
    usage: summary.usage,
    details: { source: "pi-persistent-reasoning" },
  };
}
