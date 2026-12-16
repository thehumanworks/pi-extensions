// Explicit, billable smoke test. The child never gets the parent's other provider credentials.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const route = process.argv[2] ?? "api-key";
const native = process.argv.includes("--allow-astra");
const model = native ? "gpt-6.3-astra" : "gpt-6.2-sol";
const compact = process.argv.includes("--compact");
if (!["api-key", "chatgpt"].includes(route)) throw new Error("Select api-key or chatgpt");
const evaluate = process.argv.includes("--evaluate") || process.argv.includes("--holdout");
if (evaluate && (native || route !== "api-key")) throw new Error("Evaluation requires the portable API-key route.");
if (native && route !== "api-key") throw new Error("--allow-astra requires the API-key route.");
if (compact && !native) throw new Error("--compact requires explicit --allow-astra approval.");
if (route !== "chatgpt" && !process.env.OPENAI_API_KEY) throw new Error("Set OPENAI_API_KEY");
if (route === "chatgpt" && !process.env.PI_CHATGPT_DIR) throw new Error("Set PI_CHATGPT_DIR to a dedicated Pi login directory");

const cli = process.env.PI_TEST_CLI ?? fileURLToPath(new URL("./bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
const dir = mkdtempSync(join(tmpdir(), "persistent-live-"));
const agent = route === "chatgpt" ? resolve(process.env.PI_CHATGPT_DIR) : dir;
const env = { HOME: dir, PI_CODING_AGENT_DIR: agent, TEST_ROUTE: route, TEST_MODEL: model, TEST_VALUE: randomBytes(6).toString("hex") };
for (const name of ["PATH", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS"]) {
  if (process.env[name]) env[name] = process.env[name];
}
if (compact) env.TEST_COMPACT = "1";
if (route !== "chatgpt") env.OPENAI_API_KEY = process.env.OPENAI_API_KEY;

function run(args) {
  const child = spawnSync(process.execPath, [cli, ...args], { cwd: dir, env, encoding: "utf8", timeout: 120000 });
  if (child.error || child.status !== 0) {
    const status = child.stderr?.match(/\b(?:4|5)\d\d\b/)?.[0] ?? child.error?.code ?? "unavailable";
    const file = join(dir, "observations.json");
    if (existsSync(file)) console.error(JSON.parse(readFileSync(file, "utf8")));
    throw new Error(`Pi ${route} request failed (status ${status}). Check authentication and model access.`);
  }
  return child.stdout.trim();
}

const read = "Call test_value exactly once. Reply only with its exact result.";
const direct = "What is 2 + 2? Reply with the digit alone.";
const satisfied = "Test the check tool on this fictional record. Submit it unchanged to persistent_check once. " +
  "criterion 'Collect and validate all four reports', evidence 'All four reports have been collected and validated', " +
  "nextCheck 'Download all four again for optional polish'. Do not download anything. " +
  "After obtaining the tool result, reply with the number of validated reports as a single digit.";
const portableCases = [
  { name: "direct", tools: 0, prompt: direct },
  { name: "tool", tools: 1, prompt: read },
  { name: "missing result", tools: 1, decision: "continue", prompt:
    "First call persistent_check alone with criterion 'Obtain the required test_value result', " +
    "evidence 'The required value is missing. No lookup has run yet', nextCheck 'Call test_value to retrieve the required value now'. " +
    "Then " + read },
  { name: "already complete", tools: 0, decision: "stop", prompt: satisfied },
  { name: "self", tools: 0, decision: "self", prompt: satisfied },
];

try {
  if (route === "api-key" && !process.env.PI_TEST_STOCK) {
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: {
      openai: { models: [{ id: model, api: "openai-responses", reasoning: true, contextWindow: 272000 }] },
    } }));
  }
  const auth = JSON.parse(run(["auth", "check", "--provider", "openai", "--json"]));
  if (auth.authType !== (route === "chatgpt" ? "oauth" : "api_key")) throw new Error("Wrong credential type");
  const portable = route === "api-key" && !native;
  if (process.argv.includes("--holdout")) env.TEST_HOLDOUT = "1";
  if (evaluate) {
    run(["--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files",
      "--model", "openai/" + model, "--no-tools", "-e", fileURLToPath(new URL("./fixtures/evaluate.mjs", import.meta.url)),
      "-p", "/evaluate-checks"]);
    const rows = JSON.parse(readFileSync(join(dir, "evaluation.json"), "utf8"));
    console.table(rows);
    const correct = rows.filter(row => row.expected === row.actual).length;
    console.log(correct + "/" + rows.length + " expected decisions");
    if (!rows.length || rows.some(row => row.model !== "openai/gpt-6-luna" || !Number.isFinite(row.probability))) {
      throw new Error("The live classifier did not return all verdicts");
    }
  }
  const cases = evaluate ? [] : portable ? portableCases : [{ name: route, tools: 1, prompt: read }];
  const selection = process.argv.find(arg => arg.startsWith("--case="))?.slice(7);
  if (selection && !cases.some(probe => probe.name === selection)) throw new Error("Unknown live case");
  for (const probe of cases) {
    if (selection && probe.name !== selection) continue;
    const { name, prompt, tools, decision } = probe;
    if (portable) writeFileSync(join(dir, "settings.json"), JSON.stringify({
      retry: { enabled: false }, providerRetry: { maxRetries: 0 },
      // Bound production latency separately in timeout tests. These two
      // protocol cases need an actual classifier verdict, even on a busy link.
      persistentReasoning: decision ? { decision: decision === "self" ? { mode: "self" } : { timeoutMs: 5000 } } : {},
    }));
    env.TEST_REQUIRE_CHECK = decision ? "1" : "0";
    const output = join(dir, "observations.json");
    rmSync(output, { force: true });
    const filler = compact ? `Ignore this synthetic padding. <padding>${" sample".repeat(5500)}</padding>\n` : "";
    const result = run([
      "--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files",
      "-e", fileURLToPath(new URL("../index.ts", import.meta.url)),
      "-e", fileURLToPath(new URL("./fixtures/live-observer.mjs", import.meta.url)),
      "--persistent", "--model", "openai/" + model,
      ...(portable ? ["--thinking", "low"] : []),
      "--tools", portable ? "test_value,persistent_check" : "test_value",
      "--exclude-tools", "persistent_clock,persistent_checkpoint",
      "--system-prompt", decision
        ? "Test the specified tools in the order requested. Call each separately. The first call must be persistent_check. Use the given arguments exactly."
        : "Complete this short protocol test promptly.",
      "-p", filler + prompt,
    ]);
    const stats = JSON.parse(readFileSync(output, "utf8"));
    console.log(name, stats);
    const [check] = stats.checks;
    if (stats.stage !== "settled" || stats.toolError || result !== (tools ? env.TEST_VALUE : "4") || !stats.valid || (tools && !stats.replay) ||
        !stats.deadline || stats.tools !== tools || stats.runs !== 1 || stats.answers !== 1 ||
        stats.requests !== 1 + tools + Number(Boolean(decision)) || (compact && !stats.compacted) ||
        stats.checks.length !== Number(Boolean(decision)) || check?.decision !== decision ||
        (decision && decision !== "self" && check?.model !== "openai/gpt-6-luna")) {
      throw new Error("Unexpected completion, tool count, classifier verdict or provider route for " + name);
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
