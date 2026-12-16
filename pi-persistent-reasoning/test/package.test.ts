import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = process.env.PI_TEST_CLI ?? fileURLToPath(new URL("./bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
const fixture = fileURLToPath(new URL("./fixtures/transport.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "pi-persistent-"));
const extension = join(root, "node_modules/@nothumanwork/pi-persistent-reasoning");
const astra = "gpt-6.3-astra";

before(() => {
  mkdirSync(extension, { recursive: true });
  const filename = execFileSync("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", root], {
    cwd: new URL("../", import.meta.url), encoding: "utf8",
  }).trim();
  execFileSync("tar", ["-xzf", join(root, filename), "-C", extension, "--strip-components=1"]);
});
after(() => rmSync(root, { recursive: true, force: true }));

type Item = { type: string; name?: string; call_id?: string; phase?: string; arguments?: string; output?: unknown; encrypted_content?: string };
type Request = { authMatches: boolean; body: {
  store: boolean; input: Item[]; tools?: Item[]; reasoning?: unknown; include?: string[]; messages?: Item[];
} };

function run(scenario: string, options: string[] = [], sessionDir?: string) {
  const dir = sessionDir ?? mkdtempSync(join(root, "run-"));
  writeFileSync(join(dir, "requests.jsonl"), "");
  const model = scenario === "anthropic" ? "anthropic/claude-sonnet-4-6" :
    scenario.startsWith("portable") ? "fixture/other" : "openai/" + astra;
  writeFileSync(join(dir, "evidence.txt"), "only-this-tool-result");
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ retry: { enabled: false }, providerRetry: { maxRetries: 0 } }));
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: {
    // The pinned Pi 1.4 catalog predates Astra. Exercise the built-in adapter with a model overlay.
    openai: process.env.PI_TEST_STOCK ? {} : { models: [{ id: astra, api: "openai-responses", reasoning: true, compat: { supportsMidConvoEffort: true } }] },
    fixture: { api: "openai-completions", baseUrl: "https://fixture.invalid/v1", apiKey: "sk-fixture", models: [{ id: "other" }] },
  } }));
  if (scenario === "oauth") {
    writeFileSync(join(dir, "auth.json"), JSON.stringify({
      openai: { type: "oauth", access: "fixture-oauth", refresh: "unused", expires: Date.now() + 3600000 },
    }));
  }
  const result = spawnSync(process.execPath, [
    cli, ...(sessionDir ? ["--session", join(root, "persist.jsonl")] : ["--no-session"]),
    "--no-extensions", "--no-context-files", "-e", fixture, "-e", extension,
    "--model", model, "--thinking", "high",
    ...(scenario.endsWith("off") ? [] : ["--persistent"]), ...options, "-p", "Verify the result.",
  ], {
    cwd: dir, encoding: "utf8", timeout: 30000,
    env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, OPENAI_API_KEY: "sk-fixture", ANTHROPIC_API_KEY: "sk-fixture", SCENARIO: scenario },
  });
  assert.ifError(result.error);
  assert.equal(result.status, scenario === "expired" ? 1 : 0, result.stderr);
  const requests = readFileSync(join(dir, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as Request);
  return { dir, requests, stdout: result.stdout.trim(), stderr: result.stderr };
}

for (const route of ["api-key", "oauth"]) {
  test(`packed Pi extension uses ${route} and replays one native tool round trip`, () => {
    const { requests, dir, stdout, stderr } = run(route, ["--tools", "read"]);
    assert.equal(requests.length, 2);
    assert.equal(stdout, "verified");
    assert.doesNotMatch(stderr, /unconfirmed/);
    assert.equal(readFileSync(join(dir, "executed"), "utf8"), "read\n");
    for (const { authMatches, body } of requests) {
      assert.ok(authMatches);
      assert.equal(body.store, false);
      assert.deepEqual(body.reasoning, { summary: "auto", experimental: { persistent: { deadline: "24h" } } });
      assert.ok(body.include?.includes("reasoning.encrypted_content"));
      assert.equal(body.tools?.filter(item => item.type === "clock").length, 1);
      assert.ok(!body.input.some(item => item.type === "configuration_update"));
      assert.doesNotMatch(JSON.stringify(body), /persistent_clock|verification checkpoint/);
    }
    const first = requests[0]!.body.input;
    const next = requests[1]!.body.input;
    assert.deepEqual(next.slice(0, first.length), first);
    const appended = next.slice(first.length);
    assert.deepEqual(appended.map(item => item.type), [
      "reasoning_deadline", "current_time_reminder", "reasoning", "clock_call", "clock_call_output",
      "message", "function_call", "function_call_output",
    ]);
    assert.equal(appended[2]?.encrypted_content, "test-ciphertext");
    assert.equal(appended[5]?.phase, "commentary");
    assert.equal(appended[6]?.arguments, '{ "path": "evidence.txt" }');
    assert.equal(appended[7]?.call_id, "call_1");
    assert.match(JSON.stringify(appended[7]?.output), /only-this-tool-result/);
  });
}

test("server deadline expiry ends Pi with an error and no extra request", () => {
  const { requests, stderr } = run("expired");
  assert.equal(requests.length, 1);
  assert.match(stderr, /reasoning_deadline_exceeded/);
});

test("disabled extension leaves ordinary Pi effort and tool use alone", () => {
  const { requests } = run("off", ["--tools", "read"]);
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[0]!.body.reasoning), /effort/);
  for (const { body } of requests) {
    assert.ok(!body.tools?.some(tool => tool.type === "clock" || tool.name === "persistent_clock"));
    assert.ok(!body.input.some(item => item.type === "reasoning_deadline"));
    assert.doesNotMatch(JSON.stringify(body.reasoning), /persistent/);
  }
});

test("portable route verifies a draft even with tools disabled", () => {
  const { requests, stdout } = run("portable", ["--no-tools"]);
  assert.equal(requests.length, 2);
  assert.equal(stdout, "rechecked");
  for (const { body } of requests) {
    assert.match(JSON.stringify(body.messages), /Current time \(UTC\)/);
    assert.doesNotMatch(JSON.stringify(body), /persistent_clock|experimental|reasoning_deadline/);
  }
  assert.match(JSON.stringify(requests[1]!.body.messages), /Final verification/);
});

test("portable tool loop executes the local clock once before bounded review", () => {
  const { requests, dir, stdout } = run("portable-clock");
  assert.equal(requests.length, 3);
  assert.equal(readFileSync(join(dir, "executed"), "utf8"), "persistent_clock\n");
  assert.match(JSON.stringify(requests[1]!.body.messages), /remainingSeconds/);
  assert.doesNotMatch(JSON.stringify(requests[1]!.body.messages), /Final verification/);
  assert.match(JSON.stringify(requests[2]!.body.messages), /Final verification/);
  assert.equal(stdout, "rechecked");
});

test("Anthropic receives local context and respects tool exclusions", () => {
  const { requests, stdout } = run("anthropic", ["--exclude-tools", "persistent_clock"]);
  assert.equal(requests.length, 2);
  assert.equal(stdout, "rechecked");
  for (const { body } of requests) {
    assert.match(JSON.stringify(body), /Current time \(UTC\)/);
    assert.doesNotMatch(JSON.stringify(body), /persistent_clock|reasoning_deadline|"experimental"/);
  }
});

test("a new Pi process resuming with the mode off does not inherit an active clock", () => {
  const dir = mkdtempSync(join(root, "resume-"));
  const first = run("portable", [], dir);
  assert.match(JSON.stringify(first.requests[0]!.body.tools), /persistent_clock/);
  const resumed = run("portable-off", [], dir);
  assert.equal(resumed.requests.length, 1);
  assert.match(JSON.stringify(resumed.requests[0]!.body.messages), /rechecked/);
  assert.doesNotMatch(JSON.stringify(resumed.requests[0]!.body.tools), /persistent_clock/);
  assert.match(JSON.stringify(resumed.requests[0]!.body.tools), /"read"/);
});
