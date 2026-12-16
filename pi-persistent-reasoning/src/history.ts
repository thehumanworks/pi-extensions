import { isDeepStrictEqual } from "node:util";
import { capturePrefix, captureWindow, matchesPrefix, projected, type Prefix, type Window } from "./native-window.ts";
import { isItem, type Item } from "./responses.ts";

// Pi projects these into assistant content. Other items (including hosted tool
// pairs) need to travel beside their original neighbours on stateless replay.
type Anchor = { before: Item[]; original: Item; after: Item[] };
type Outcome = { kind: "expired" } | { kind: "completed"; items: Item[] };

function key(item: unknown): string | undefined {
  return isItem(item) && typeof item.id === "string" ? item.id : undefined;
}

function text(item: Item) {
  if (!Array.isArray(item.content) || !item.content.every(isItem)) return;
  return item.content.map(part => part.text ?? part.refusal).join("");
}

// Pi joins text blocks and re-serializes JSON. Recover exact server formatting,
// but never undo a content edit made by the user or another extension.
function originalIfEquivalent(current: Item, original: Item): Item {
  if (current.type !== original.type) return current;
  if (current.type === "message" && current.role === original.role &&
      text(current) !== undefined && text(current) === text(original)) return original;
  if (current.type === "function_call" && current.namespace === original.namespace &&
      current.name === original.name && current.call_id === original.call_id) {
    try {
      if (isDeepStrictEqual(JSON.parse(String(current.arguments)), JSON.parse(String(original.arguments)))) return original;
    } catch { /* Preserve Pi's input if the arguments aren't comparable. */ }
  }
  return current;
}

/** One native task, plus an optional validated window for the next prompt in this session. */
export class NativeHistory {
  private readonly anchors = new Map<string, Anchor>();
  private deadline?: Item;
  private responseId?: string;
  private readonly pending = new Map<number, Item>();
  private outcome?: Outcome;
  private input: unknown[] = [];
  private window?: Window;
  private completed?: Prefix;
  justCompacted = false;

  // A final answer opens a new budget on the next user prompt. The previous
  // timing items remain part of history but cannot cap the new local guard.
  seal(): boolean {
    if (!this.completed) return false;
    this.deadline = undefined;
    this.pending.clear();
    this.responseId = undefined;
    return true;
  }

  invalidate(): void {
    this.completed = undefined;
    if (this.window) this.anchors.clear();
    this.window = undefined;
    this.justCompacted = false;
    // Pi may keep recent calls when it replaces an earlier prefix. Their
    // clock pairs still belong there, but no opaque summary may undo the cut.
    for (const anchor of this.anchors.values()) {
      anchor.before = anchor.before.filter(item => item.type !== "compaction");
      anchor.after = anchor.after.filter(item => item.type !== "compaction");
    }
  }

  prepare(input: unknown[]): unknown[] {
    this.responseId = undefined;
    this.pending.clear();
    this.outcome = undefined;
    this.input = input;
    this.justCompacted = false;
    // A user edit after settlement must invalidate the entire saved history,
    // including timing items attached to a later, unchanged assistant message.
    if (this.completed && !matchesPrefix(this.completed, input)) {
      this.anchors.clear();
      this.invalidate();
    }
    this.completed = undefined;
    if (this.window && !matchesPrefix(this.window, input)) this.invalidate();
    if (this.window) input = input.slice(this.window.length);
    const present = new Set(input.map(key).filter(id => id !== undefined));
    const result: unknown[] = this.window ? [...this.window.prefix] : [];
    for (const item of input) {
      const id = key(item);
      const anchor = id && this.anchors.get(id);
      if (!anchor || !isItem(item)) {
        result.push(item);
        continue;
      }
      for (const extra of anchor.before) if (!present.has(key(extra) ?? "")) result.push(extra);
      result.push(originalIfEquivalent(item, anchor.original));
      for (const extra of anchor.after) if (!present.has(key(extra) ?? "")) result.push(extra);
    }
    // A local compaction can remove the entire first response. Carry only
    // the cutoff across that gap, never resurrect compacted messages or tools.
    if (!this.window && this.deadline && !result.some(item => isItem(item) && item.type === "reasoning_deadline")) {
      result.push(this.deadline);
    }
    for (const id of this.anchors.keys()) if (!present.has(id)) this.anchors.delete(id);
    return result;
  }

  observe(data: unknown): void {
    if (!isItem(data)) return;
    const response = isItem(data.response) ? data.response : undefined;
    if (data.type === "response.created" && typeof response?.id === "string") {
      this.responseId = response.id;
      this.pending.clear();
      this.outcome = undefined;
    }
    if (!this.responseId || this.outcome) return;
    if (data.type === "response.output_item.done" && isItem(data.item) &&
        typeof data.output_index === "number" && (!data.response_id || data.response_id === this.responseId)) {
      this.pending.set(data.output_index, data.item);
    }
    if (response?.id !== this.responseId) return;
    if (data.type === "response.incomplete" && isItem(response.incomplete_details) &&
        response.incomplete_details.reason === "reasoning_deadline_exceeded") {
      this.outcome = { kind: "expired" };
    }
    if ((data.type === "response.completed" || data.type === "response.done") &&
        (!response.status || response.status === "completed")) {
      // The terminal array includes fields sometimes absent from output_item.done.
      const items = Array.isArray(response.output) && response.output.length
        ? response.output.filter(isItem)
        : [...this.pending].sort(([a], [b]) => a - b).map(([, item]) => item);
      this.outcome = { kind: "completed", items };
    }
  }

  /** Commit only the terminal response accepted by the Pi assistant message. */
  finish(responseId: string | undefined, success: boolean): number | "expired" | undefined {
    if (responseId !== this.responseId || !this.outcome) return;
    const outcome = this.outcome;
    this.outcome = undefined;
    if (outcome.kind === "expired") return "expired";
    if (!success) return;

    let cutoff: number | undefined;
    for (const item of outcome.items) {
      if (item.type === "reasoning_deadline" && typeof item.deadline === "string") {
        const value = Date.parse(item.deadline);
        cutoff = Math.min(cutoff ?? Infinity, value);
        if (!this.deadline || value < Date.parse(String(this.deadline.deadline))) this.deadline = item;
      }
    }

    if (outcome.items.some(item => item.type === "message" && item.phase === "final_answer") &&
        !outcome.items.some(item => item.type === "function_call" || item.type === "custom_tool_call")) {
      this.completed = capturePrefix([...this.input, ...outcome.items.filter(projected)]);
    }
    const compacted = captureWindow(this.input, outcome.items);
    this.input = [];
    if (compacted) {
      this.anchors.clear();
      this.window = compacted.window;
      this.justCompacted = true;
    }
    let last: Anchor | undefined;
    let before: Item[] = [];
    for (const item of compacted?.tail ?? outcome.items) {
      if (typeof item.id === "string" && projected(item)) {
        last = { before, original: item, after: [] };
        this.anchors.set(item.id, last);
        before = [];
      } else {
        before.push(item);
      }
    }
    if (last) last.after = before;
    return cutoff;
  }
}
