// A held response forces real overlap. A blocking implementation cannot
// make its second foreground request and fails the test.
import { appendFileSync } from "node:fs";

export function rollover(scenario) {
  const nextRequest = Promise.withResolvers();
  let foreground = 0;
  let summaries = 0;
  function chunk(delta, finish_reason, tokens = 1000) {
    return [{
      id: "fixture", choices: [{ index: 0, delta, finish_reason }],
      usage: { prompt_tokens: tokens, completion_tokens: 10, total_tokens: tokens + 10 },
    }];
  }
  function tool(name, args, tokens) {
    const call = { index: 0, id: "tool_" + foreground, type: "function",
      function: { name, arguments: JSON.stringify(args) } };
    return chunk({ role: "assistant", tool_calls: [call] }, "tool_calls", tokens);
  }

  return async (body, signal) => {
    if (JSON.stringify(body.messages).includes("context summarization assistant")) {
      if (++summaries === 1) {
        if (scenario === "rollover-late") {
          await new Promise(resolve => {
            signal.addEventListener("abort", () => {
              appendFileSync("cancelled", "aborted");
              resolve();
            }, { once: true });
          });
          return chunk({ role: "assistant", content: "UNSAFE-PARTIAL-SUMMARY" }, "stop");
        }
        let timer;
        try {
          await Promise.race([nextRequest.promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Summary blocked the foreground")), 5000);
          })]);
        } finally { clearTimeout(timer); }
        if (scenario === "rollover-failure") {
          return chunk({ role: "assistant", content: "UNSAFE-PARTIAL-SUMMARY" }, "length");
        }
        return chunk({ role: "assistant", content: "BACKGROUND-VERIFIED" }, "stop");
      }
      const evidence = JSON.stringify(body.messages).includes("only-this-tool-result") ? "only-this-tool-result" : "";
      return chunk({ role: "assistant", content: `PI-RECOVERED ${evidence}` }, "stop");
    }
    foreground++;
    if (foreground === 1) return tool("read", { path: "evidence.txt" }, scenario === "rollover-control" ? 6800 : 8200);
    if (scenario === "rollover-check" && foreground === 2) {
      return tool("persistent_check", {
        criterion: "Correct totals", evidence: "First round complete", nextCheck: "Compare both rounds",
      }, 8500);
    }
    if ((scenario === "rollover-control" && foreground === 2) || (scenario === "rollover-check" && foreground === 3)) {
      return tool("persistent_checkpoint", {
        goal: "Complete the scheduling report", constraints: "Use UTC and preserve evidence",
        progress: "Checked round one", next: "Verify the remaining rounds",
      }, 7900);
    }
    if (foreground === 2) {
      nextRequest.resolve();
      await new Promise(resolve => setImmediate(resolve));
      return tool("read", { path: "tail.txt" }, ["rollover-failure", "rollover-late"].includes(scenario) ? 14700 : 11500);
    }
    return chunk({ role: "assistant", content: "verified" }, "stop");
  };
}
