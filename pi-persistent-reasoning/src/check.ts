import { createHash } from "node:crypto";
import { Type } from "typebox";

const field = Type.String({ minLength: 1, maxLength: 768 });
export const checkParameters = Type.Object({
  criterion: field, evidence: field, nextCheck: field,
}, { additionalProperties: false });

export const checkDescription = "Only before a final answer, request a focused check of one material unresolved question. " +
  "Prefer direct answers and ordinary tools. Call alone. Give a user requirement, brief public facts and a specific next check. " +
  "Never include secrets or private deliberation.";

export function selfCheck() {
  return {
    content: [{ type: "text" as const, text: "Assess the stated criterion against the evidence now. Perform the proposed check only if it can resolve a material gap. Otherwise finish or explain the blocker." }],
    details: { decision: "self" },
  };
}

/** Remember only content fingerprints. Replaying an old result under a new call ID is not progress. */
export class Evidence {
  private readonly seen = new Set<string>();

  record(source: string, content: unknown) {
    const text = JSON.stringify(content);
    if (!text || text === "[]" || text === '""') return false;
    const key = createHash("sha256").update(source).update("\0").update(text).digest("hex");
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }
}
