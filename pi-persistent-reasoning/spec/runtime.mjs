// Embed the actual TypeScript decisions as finite proof obligations for TLC.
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
console.log("====");
