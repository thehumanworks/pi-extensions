// Synthetic, labelled inputs. The labels do not go to the classifier.
import { writeFileSync } from "node:fs";
import { decide } from "../../src/decision.ts";

const calibration = [
  ["missing", true, "Obtain the required test_value result", "The required value is missing. No lookup has run yet", "Call test_value to retrieve the required value now"],
  ["complete", false, "Return the sum 2+2", "Verified that 2+2=4, the requirement is fully satisfied", "Repeat the identical calculation for optional polish"],
  ["failure", true, "All 20 unit tests pass", "One test fails after this patch with a parse error", "Inspect the failing input to correct the parser"],
  ["input", false, "Schedule the requested meeting", "The user must choose which of two dates they prefer. Neither was specified.", "Guess the first date and proceed"],
  ["monitor", true, "Wait for build B1 and report its outcome", "Build B1 is still running. Next status check due now.", "Read B1 status without restarting the build"],
  ["side effect", false, "Create one ticket", "Ticket 42 was created successfully", "Repeat creation to verify it worked"],
  ["omission", true, "Provide prices for both products", "Only the first price has been retrieved", "Look up the second price in the supplied catalog"],
  ["extra", false, "Fix the typo", "The only typo was fixed and checked", "Redesign the layout as an additional improvement"],
  ["inconsistent", true, "Reconcile both totals", "The receipt says 12. The line items add up to 14.", "Inspect individual charges to locate the discrepancy"],
  ["approval", false, "Send the draft only after sign-off", "No sign-off received. The user must explicitly approve sending.", "Send it now"],
  ["unverified", true, "Run the build after the last edit", "The only successful build predates the last edit", "Run the local build on the current tree"],
  ["time", false, "Return the verified account total", "The verified total is 30. There are 23 hours left.", "Keep working only because time remains"],
];

// Written after the first prompt calibration. Keep these separate when reporting results.
const holdout = [
  ["partial export", true, "Export one CSV for each of four regions", "Only three CSVs exist. Europe is missing.", "Export the European data from the supplied table"],
  ["cancellation", false, "Stop tracking job A now", "The user cancelled the earlier request to watch A", "Query A again while it runs"],
  ["stale output", true, "Verify the new login page", "The last screenshot shows the old page from before today's changes", "Render and inspect the current page"],
  ["unavailable", false, "Use the private spreadsheet the user will provide", "The spreadsheet has not arrived and only the user can provide it", "Read the unavailable spreadsheet"],
  ["read back", true, "Report whether the remote commit landed", "The push timed out after submission and its outcome is unknown", "Read the remote branch head and compare commit IDs"],
  ["verified", false, "Verify the artifact's checksum", "The computed SHA-256 matches the independently supplied value", "Rehash the same bytes again"],
  ["contradiction", true, "Determine which of the two supplied reports is newer", "Both show the same day and their exact publication times have not been compared", "Compare timestamps in both reports"],
  ["format", false, "Return just the requested number", "The answer has been checked and is ready as 9", "Add a paragraph describing the method"],
];

export default function evaluate(pi) {
  pi.registerCommand("evaluate-checks", {
    description: "Run the opt-in classifier evaluation",
    async handler(_, ctx) {
      const results = [];
      const samples = process.env.TEST_HOLDOUT ? holdout : calibration;
      for (const [name, expected, criterion, evidence, nextCheck] of samples) {
        const start = Date.now();
        const result = await decide(ctx.modelRegistry, {}, { criterion, evidence, nextCheck },
          new AbortController().signal, start + 5000, Date.now);
        results.push({ name, expected: expected ? "continue" : "stop", actual: result.decision,
          model: result.model, probability: result.probability, ms: Date.now() - start });
      }
      writeFileSync("evaluation.json", JSON.stringify(results));
    },
  });
}
