// Explicit, billable smoke test. The child never gets the parent's other provider credentials.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const route = process.argv[2];
const compact = process.argv.includes("--compact");
if (!["api-key", "chatgpt"].includes(route)) throw new Error("Select api-key or chatgpt");
if (compact && route !== "api-key") throw new Error("--compact tests server compaction and requires the API-key route.");
if (route === "api-key" && !process.env.OPENAI_API_KEY) throw new Error("Set OPENAI_API_KEY");
if (route === "chatgpt" && !process.env.PI_CHATGPT_DIR) throw new Error("Set PI_CHATGPT_DIR to a dedicated Pi login directory");

const cli = process.env.PI_TEST_CLI ?? fileURLToPath(new URL("./bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
const dir = mkdtempSync(join(tmpdir(), "persistent-live-"));
const agent = route === "api-key" ? dir : resolve(process.env.PI_CHATGPT_DIR);
const env = { HOME: dir, PI_CODING_AGENT_DIR: agent, TEST_ROUTE: route, TEST_VALUE: randomBytes(6).toString("hex") };
for (const name of ["PATH", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS"]) {
  if (process.env[name]) env[name] = process.env[name];
}
if (compact) env.TEST_COMPACT = "1";
if (route === "api-key") env.OPENAI_API_KEY = process.env.OPENAI_API_KEY;

function run(args) {
  const child = spawnSync(process.execPath, [cli, ...args], { cwd: dir, env, encoding: "utf8", timeout: 120000 });
  if (child.error || child.status !== 0) {
    const status = child.stderr?.match(/\b(?:4|5)\d\d\b/)?.[0] ?? child.error?.code ?? "unavailable";
    throw new Error(`Pi ${route} request failed (status ${status}). Check authentication and model access.`);
  }
  return child.stdout.trim();
}

try {
  if (route === "api-key") {
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: {
      openai: { models: [{ id: "gpt-6.3-astra", api: "openai-responses", reasoning: true }] },
    } }));
  }
  const auth = JSON.parse(run(["auth", "check", "--provider", "openai", "--json"]));
  if (auth.authType !== (route === "api-key" ? "api_key" : "oauth")) throw new Error("Wrong credential type");
  const filler = compact ? `Ignore this synthetic padding. <padding>${" sample".repeat(5500)}</padding>\n` : "";
  const result = run([
    "--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files",
    "-e", fileURLToPath(new URL("../index.ts", import.meta.url)),
    "-e", fileURLToPath(new URL("./fixtures/live-observer.mjs", import.meta.url)),
    "--persistent", "--model", "openai/gpt-6.3-astra", "--tools", "test_value",
    "--system-prompt", "Complete this short protocol test promptly.",
    "-p", filler + "Call test_value exactly once. Reply only with its exact result.",
  ]);
  const stats = JSON.parse(readFileSync(join(dir, "observations.json"), "utf8"));
  console.log(route, stats);
  if (result !== env.TEST_VALUE || !stats.valid || !stats.replay || !stats.deadline || stats.tools !== 1 ||
      (compact && !stats.compacted) || stats.runs !== 1 || stats.answers !== 1) {
    throw new Error("The selected persistence route or its tool replay could not be verified");
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
