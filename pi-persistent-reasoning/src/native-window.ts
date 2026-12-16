import { createHash } from "node:crypto";
import { isItem, type Item } from "./responses.ts";

export function projected(item: Item): boolean {
  return typeof item.id === "string" &&
    ["message", "reasoning", "function_call", "custom_tool_call"].includes(String(item.type));
}

// Pi reconstructs assistant text as a single block and may omit status and
// annotations. Hash the visible content, not the SDK's presentation of it.
function fingerprint(items: unknown[]): string {
  const hash = createHash("sha256");
  for (const item of items) {
    const comparable = isItem(item) && item.type === "message" && item.role === "assistant" &&
      Array.isArray(item.content) && item.content.every(isItem)
      ? [item.id, item.phase, item.content.map(c => c.text ?? c.refusal).join("")]
      : item;
    hash.update(JSON.stringify(comparable) ?? "null").update("\n");
  }
  return hash.digest("hex");
}

export type Prefix = { length: number; digest: string };
export type Window = Prefix & { prefix: Item[] };

export function capturePrefix(items: unknown[]): Prefix {
  return { length: items.length, digest: fingerprint(items) };
}

export function matchesPrefix(prefix: Prefix, input: unknown[]) {
  return input.length >= prefix.length && fingerprint(input.slice(0, prefix.length)) === prefix.digest;
}

/** Only the automatic /responses stream permits dropping the previous prefix. */
export function captureWindow(input: unknown[], output: Item[]) {
  const index = output.findLastIndex(item => item.type === "compaction" &&
    typeof item.encrypted_content === "string" && item.encrypted_content.length > 0);
  if (index < 0) return;
  const covered = output.slice(0, index).filter(projected);
  // Never split a pending client call from the result Pi is about to append.
  // In that case normal ordered replay still carries the compaction in place.
  if (covered.some(item => item.type === "function_call" || item.type === "custom_tool_call")) return;
  const prefix = [...input, ...covered];
  let end = index + 1;
  while (end < output.length && !projected(output[end]!)) end++;
  const window: Window = { ...capturePrefix(prefix), prefix: output.slice(index, end) };
  return { window, tail: output.slice(end) };
}
