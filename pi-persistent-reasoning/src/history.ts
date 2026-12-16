import { isDeepStrictEqual } from "node:util";
import { isItem, type Item } from "./responses.ts";

// Pi projects these into assistant content. Other items (including hosted tool
// pairs) need to travel beside their original neighbours on stateless replay.
const PROJECTED = new Set(["message", "reasoning", "function_call", "custom_tool_call"]);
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

/** One instance per native turn. Never write response contents into a second session log. */
export class NativeHistory {
  private readonly anchors = new Map<string, Anchor>();
  private deadline?: Item;
  private responseId?: string;
  private readonly pending = new Map<number, Item>();
  private outcome?: Outcome;

  prepare(input: unknown[]): unknown[] {
    this.responseId = undefined;
    this.pending.clear();
    this.outcome = undefined;
    const present = new Set(input.map(key).filter(id => id !== undefined));
    const result: unknown[] = [];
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
    if (this.deadline && !result.some(item => isItem(item) && item.type === "reasoning_deadline")) {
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
    let last: Anchor | undefined;
    let before: Item[] = [];
    for (const item of outcome.items) {
      if (item.type === "reasoning_deadline" && typeof item.deadline === "string") {
        const value = Date.parse(item.deadline);
        cutoff = Math.min(cutoff ?? Infinity, value);
        if (!this.deadline || value < Date.parse(String(this.deadline.deadline))) this.deadline = item;
      }
      if (typeof item.id === "string" && PROJECTED.has(String(item.type))) {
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
