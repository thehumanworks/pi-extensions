// Embed the actual TypeScript decisions as finite proof obligations for TLC.
import { decide, policy, verdict } from "../src/decision.ts";
import { transition } from "../src/state.ts";

console.log("---- MODULE Runtime ----\nEXTENDS Completion");
for (const gate of ["open", "pending", "spent"]) {
  const state = { phase: "running", route: "local", deadline: 2, gate };
  for (const type of ["claim", "resolve", "evidence"]) {
    const next = transition(state, { type }, 1);
    if (next.phase !== "running" || next.deadline !== 2 || next.route !== "local") throw Error("Unexpected state");
    console.log(`ASSUME Gate("${gate}", "${type}") = "${next.gate}"`);
  }
}
const candidates = new Map([
  ["openai/gpt-6-luna", "luna"],
  ["google/gemini-decision-2", "gemini"],
  ["typesafe/jev-latest", "jev"],
]);
for (let mask = 0; mask < 8; mask++) {
  const enabled = [...candidates].filter((_, i) => mask & (1 << i));
  const registry = {
    findOfType: () => true,
    getAvailableOfType: (_, provider) => enabled.map(([name]) => {
      const [owner, id] = name.split("/");
      return { provider: owner, id };
    }).filter(model => model.provider === provider),
    classify: () => ({ stopReason: "stop", answers: { proceed: { type: "bool", probability: 1 } } }),
  };
  const result = await decide(registry, {}, {}, new AbortController().signal, 100, () => 0);
  const available = enabled.map(([, tag]) => JSON.stringify(tag)).join(",");
  const selected = result.model ? candidates.get(result.model) : "self";
  console.log(`ASSUME Choose({${available}}) = "${selected}"`);
}
const { threshold } = policy({});
for (let p = 0; p <= 100; p++) {
  console.log(`ASSUME Verdict(${p}) = "${verdict(p / 100, threshold)}"`);
}
console.log("====");
