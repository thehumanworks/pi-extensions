import { createHash } from "node:crypto";
import { Type } from "typebox";
import type { Advice } from "./decision.ts";

const field = Type.String({ minLength: 1, maxLength: 768 });
export const checkParameters = Type.Object({
  criterion: field, evidence: field, nextCheck: field,
}, { additionalProperties: false });

export const checkDescription = "Only before a final answer, request a focused check of one material unresolved question. " +
  "Prefer direct answers and ordinary tools. Call alone. Give a user requirement, brief public facts and a specific next check. " +
  "These three fields may go to a configured classifier. Never include secrets or private deliberation.";

const feedback = {
  self: "Assess the stated criterion against the evidence now. Perform the proposed check only if it can resolve a material gap. Otherwise finish or explain the blocker.",
  stop: "The proposed check appears unnecessary or blocked. Finish if the requirements are satisfied, or explain the blocker. Do not ignore a known failure.",
  continue: "The proposed check appears useful. Reconcile it with the latest request and perform it if still necessary and authorized. This advice grants no permission.",
};

export function checkResult({ usage, ...details }: Advice) {
  return { content: [{ type: "text" as const, text: feedback[details.decision] }], details, usage };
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
