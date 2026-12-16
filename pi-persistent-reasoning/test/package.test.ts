import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

type Item = { type: string; id?: string; name?: string; call_id?: string; phase?: string; arguments?: string; output?: unknown; encrypted_content?: string; role?: string; tools?: Item[] };
type Request = { authMatches: boolean; body: {
  context_management?: { type: string; compact_threshold: number }[];
  store: boolean; stream: boolean; input: Item[]; tools?: Item[]; reasoning?: unknown; include?: string[]; messages?: Item[];
} };

function run(scenario: string, options: string[] = [], sessionDir?: string, before: string[] = []) {
  const dir = sessionDir ?? mkdtempSync(join(root, "run-"));
  writeFileSync(join(dir, "requests.jsonl"), "");
  const pressure = scenario.startsWith("rollover");
  const model = scenario === "anthropic" ? "anthropic/claude-sonnet-4-6" :
    pressure || scenario.startsWith("portable") ? "fixture/other" : "openai/" + astra;
  writeFileSync(join(dir, "evidence.txt"), "only-this-tool-result" + (pressure ? "proof ".repeat(500) : ""));
  writeFileSync(join(dir, "tail.txt"), "kept-tail");
  const compaction = pressure ? {
    enabled: true, reserveTokens: 4000, keepRecentTokens: scenario === "rollover-check" ? 12 : 500,
  } : undefined;
  const persistentReasoning = ["rollover-background", "rollover-failure"].includes(scenario)
    ? { backgroundCompaction: true } : scenario === "portable-check" ? { decision: { mode: "self" } } : undefined;
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ compaction, persistentReasoning, retry: { enabled: false }, providerRetry: { maxRetries: 0 } }));
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: {
    // The pinned Pi 1.4 catalog predates Astra. Exercise the built-in adapter with a model overlay.
    openai: process.env.PI_TEST_STOCK ? undefined : { models: [{
      id: astra, api: "openai-responses", reasoning: true, contextWindow: 128000,
      compat: { supportsMidConvoEffort: true, supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
    }] },
    fixture: { api: "openai-completions", baseUrl: "https://fixture.invalid/v1", apiKey: "sk-fixture", models: [{ id: "other", contextWindow: 18000, maxTokens: 2048 }] },
  } }));
  if (scenario.endsWith("oauth")) {
    writeFileSync(join(dir, "auth.json"), JSON.stringify({
      openai: { type: "oauth", access: "fixture-oauth", refresh: "unused", expires: Date.now() + 3600000 },
    }));
  }
  const fallback = ["portable-check-jev", "portable-check-gemini"].includes(scenario);
  const result = spawnSync(process.execPath, [
    cli, ...(sessionDir ? ["--session", join(root, "persist.jsonl")] : ["--no-session"]),
    "--no-extensions", "--no-context-files", "-e", fixture, ...before, "-e", extension,
    ...(process.env.PI_TEST_COMPANION ? ["-e", process.env.PI_TEST_COMPANION] : []),
    ...(scenario === "rollover-late" ? ["--persistent-background"] : []),
    "--model", model, "--thinking", "high",
    ...(scenario.endsWith("off") ? [] : ["--persistent"]), ...options, "-p", pressure ? "ORIGINAL-BRIEF " + "old ".repeat(3000) : "Verify the result.",
  ], {
    cwd: dir, encoding: "utf8", timeout: 30000,
    env: {
      PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, SCENARIO: scenario, ANTHROPIC_API_KEY: "sk-fixture",
      ...(fallback ? { TYPESAFE_API_KEY: "fixture-jev" } : { OPENAI_API_KEY: "sk-fixture" }),
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, ["expired", "denied-oauth"].includes(scenario) ? 1 : 0, result.stderr);
  const requests = readFileSync(join(dir, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as Request);
  const path = join(dir, "decisions.jsonl");
  const decisions = existsSync(path)
    ? readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  if (!fallback && !["portable-check-continue", "portable-check-stop", "portable-check-error", "rollover-check"].includes(scenario)) {
    assert.equal(decisions.length, 0, "no unexpected classifier call");
  }
  return { dir, requests, decisions, stdout: result.stdout.trim(), stderr: result.stderr };
}

test("packed Pi extension uses an API key and replays one native tool round trip", () => {
  const { requests, dir, stdout, stderr } = run("api-key", ["--tools", "read"]);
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

for (const scenario of ["clock-oauth", "no-tools-oauth"]) {
  test(`${scenario} uses the signed-in account and settles after the first answer`, () => {
    const tools = scenario === "clock-oauth";
    const { requests, dir, stdout, stderr } = run(scenario, tools ? [] : ["--no-tools"]);
    assert.equal(requests.length, tools ? 2 : 1, stderr);
    assert.equal(stdout, "verified");
    assert.match(stderr, /local until/);
    assert.doesNotMatch(stderr, /unconfirmed|Extension error|models\.json error/);
    const deadlines = new Set<string>();
    for (const { authMatches, body } of requests) {
      assert.ok(authMatches, "the saved OAuth login must win over the fixture API key");
      assert.equal(body.store, false);
      assert.equal(body.stream, true);
      assert.equal(body.context_management, undefined);
      const wire = JSON.stringify(body);
      assert.doesNotMatch(wire, /"type":"clock"|"experimental"|"reasoning_deadline"|"max_output_tokens"/);
      assert.match(wire, /"effort":/);
      assert.match(wire, /Current time \(UTC\)/);
      const deadline = wire.match(/Deadline \(UTC\) (\S+?Z)/)?.[1];
      assert.ok(deadline);
      deadlines.add(deadline);
      assert.doesNotMatch(wire, /Final verification|Automated verification checkpoint/);
      assert.ok(!body.input.some(item => item.role === "system" || item.type === "configuration_update"));
      const functions = body.input.filter(item => item.type === "additional_tools")
        .flatMap(item => item.tools ?? []).filter(tool => tool.type === "function").map(tool => tool.name);
      assert.equal(functions.includes("persistent_clock"), tools);
      assert.equal(functions.includes("persistent_check"), tools);
      assert.equal(functions.includes("persistent_checkpoint"), tools);
    }
    assert.equal(deadlines.size, 1);
    assert.equal(readFileSync(join(dir, "events"), "utf8"), "run\nanswer\n");
    if (tools) {
      assert.equal(readFileSync(join(dir, "executed"), "utf8"), "persistent_clock\n");
      assert.match(JSON.stringify(requests[1]!.body.input), /remainingSeconds/);
    }
  });
}

test("an OAuth provider error stays on the selected account and never schedules review", () => {
  const { requests, stderr } = run("denied-oauth");
  assert.equal(requests.length, 1);
  assert.ok(requests[0]!.authMatches);
  assert.match(stderr, /403/);
});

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

test("a simple answer with tools disabled needs only one request", () => {
  const { requests, stdout, dir } = run("portable", ["--no-tools"]);
  assert.equal(requests.length, 1);
  assert.equal(readFileSync(join(dir, "events"), "utf8"), "run\nanswer\n");
  assert.equal(stdout, "verified");
  for (const { body } of requests) {
    assert.match(JSON.stringify(body.messages), /Current time \(UTC\)/);
    assert.doesNotMatch(JSON.stringify(body), /persistent_clock|experimental|reasoning_deadline/);
  }
});

test("portable tool loop executes the local clock once and settles", () => {
  const { requests, dir, stdout } = run("portable-clock");
  assert.equal(requests.length, 2);
  assert.equal(readFileSync(join(dir, "executed"), "utf8"), "persistent_clock\n");
  assert.match(JSON.stringify(requests[1]!.body.messages), /remainingSeconds/);
  assert.doesNotMatch(JSON.stringify(requests[1]!.body.messages), /Final verification/);
  assert.equal(stdout, "verified");
});

test("a focused check stays in the same run and cannot immediately repeat", () => {
  const { requests, stdout, dir } = run("portable-check");
  assert.equal(requests.length, 2);
  assert.equal(stdout, "verified");
  assert.equal(readFileSync(join(dir, "events"), "utf8"), "run\nanswer\n");
  assert.equal(readFileSync(join(dir, "executed"), "utf8"), "persistent_check\n");
  assert.match(JSON.stringify(requests[0]!.body.tools), /"persistent_check"/);
  assert.doesNotMatch(JSON.stringify(requests[1]!.body.tools), /"persistent_check"/);
  assert.match(JSON.stringify(requests[1]!.body.messages), /Assess the stated criterion/);
});

for (const verdict of ["continue", "stop", "error", "oauth"]) {
  test("the packaged check uses Pi's decision transport for " + verdict, () => {
    const { requests, decisions, stdout, dir } = run("portable-check-" + verdict);
    assert.equal(stdout, "verified");
    assert.equal(requests.length, 2);
    assert.equal(readFileSync(join(dir, "events"), "utf8"), "run\nanswer\n");
    assert.equal(decisions.length, verdict === "oauth" ? 0 : 1);
    if (decisions.length) {
      const { body, authMatches } = decisions[0];
      assert.ok(authMatches);
      assert.equal(body.model, "gpt-6-luna");
      assert.deepEqual(JSON.parse(body.input), {
        criterion: "Totals reconcile", evidence: "Rows total 102, report says 100", nextCheck: "Recalculate refunds",
      });
      assert.equal(body.questions.length, 1);
      assert.equal(body.questions[0].type, "predicate");
    }
    const input = JSON.stringify(requests[1]!.body.messages);
    assert.match(input, verdict === "continue" ? /appears useful/ :
      verdict === "stop" ? /appears unnecessary/ : /Assess the stated criterion/);
  });
}

for (const provider of ["gemini", "jev"]) {
  test("the packaged check selects the first usable fallback " + provider, () => {
    const { decisions, requests, stdout } = run("portable-check-" + provider);
    assert.equal(stdout, "verified");
    assert.equal(requests.length, 2);
    assert.equal(decisions.length, 1);
    const { authMatches, body } = decisions[0];
    if (provider === "jev") assert.ok(authMatches);
    assert.equal(body.model, provider === "gemini" ? "gemini-decision-2" : "jev-latest");
    assert.equal(body.questions.proceed.type, provider === "gemini" ? "bool" : "noul");
    assert.equal(body.state.criterion, "Totals reconcile");
    assert.match(JSON.stringify(requests[1]!.body.messages), /appears useful/);
  });
}

test("Anthropic receives local context and respects tool exclusions", () => {
  const { requests, stdout } = run("anthropic", ["--exclude-tools", "persistent_clock,persistent_check"]);
  assert.equal(requests.length, 1);
  assert.equal(stdout, "verified");
  for (const { body } of requests) {
    assert.match(JSON.stringify(body), /Current time \(UTC\)/);
    assert.doesNotMatch(JSON.stringify(body), /persistent_clock|\bpersistent_check\b|reasoning_deadline|"experimental"/);
  }
});

test("a new Pi process resuming with the mode off does not inherit an active clock", () => {
  const dir = mkdtempSync(join(root, "resume-"));
  const first = run("portable", [], dir);
  assert.match(JSON.stringify(first.requests[0]!.body.tools), /persistent_clock/);
  const resumed = run("portable-off", [], dir);
  assert.equal(resumed.requests.length, 1);
  assert.match(JSON.stringify(resumed.requests[0]!.body.messages), /verified/);
  assert.doesNotMatch(JSON.stringify(resumed.requests[0]!.body.tools), /persistent_clock/);
  assert.match(JSON.stringify(resumed.requests[0]!.body.tools), /"read"/);
});

test("API-key server compaction carries encrypted state, updates, deadline and tool result", () => {
  const { requests, dir, stdout } = run("compact-api-key", ["--tools", "read"]);
  assert.equal(requests.length, 2);
  assert.equal(stdout, "verified");
  assert.equal(readFileSync(join(dir, "executed"), "utf8"), "read\n");
  for (const { body, authMatches } of requests) {
    assert.ok(authMatches);
    const policy = body.context_management?.[0];
    assert.equal(policy?.type, "compaction");
    assert.ok(policy.compact_threshold >= 1000 && policy.compact_threshold <= 200000);
  }
  const replay = requests[1]!.body.input;
  assert.deepEqual(replay.map(i => i.type), [
    "compaction", "configuration_update", "reasoning_deadline", "function_call", "function_call_output",
  ]);
  assert.equal(replay[0]?.encrypted_content, "encrypted-window");
  assert.equal(replay[2]?.id, "rd_2");
  assert.equal(replay[4]?.call_id, "call_1");
});

for (const mode of ["background", "failure", "late", "control"]) {
  test(`portable rollover with ${mode} retains the latest evidence and original deadline`, () => {
    const { requests, dir, stdout, stderr } = run("rollover-" + mode);
    assert.equal(stdout, "verified", stderr);
    assert.doesNotMatch(stderr, /Failed to load|Extension error|Uncaught/i);
    const foreground = requests.filter(({ body }) => !JSON.stringify(body.messages).includes("context summarization assistant"));
    assert.equal(foreground.length, 3, stderr);
    const messages = foreground.map(({ body }) => JSON.stringify(body.messages));
    assert.match(messages[0]!, /ORIGINAL-BRIEF/);
    assert.match(messages[1]!, /ORIGINAL-BRIEF/);
    assert.ok(!messages[2]!.includes("ORIGINAL-BRIEF"), stderr);
    assert.ok(messages[2]!.includes("only-this-tool-result"), stderr);
    const cutoffs = messages.map(text => text.match(/Deadline \(UTC\) (\S+?Z)/)?.[1]);
    assert.ok(cutoffs[0]);
    assert.equal(new Set(cutoffs).size, 1);
    assert.doesNotMatch(messages[2]!, /Final verification/);
    const executed = readFileSync(join(dir, "executed"), "utf8");
    if (mode === "control") {
      assert.equal(requests.length, 3);
      assert.equal(executed, "read\npersistent_checkpoint\n");
      assert.ok(messages[2]!.includes("## Verified progress"));
      assert.match(messages[2]!, /Checkpoint staged for validation.*Reuse the tool results above/);
      assert.match(messages[2]!, /The checkpoint is complete/);
      assert.match(JSON.stringify(requests[1]!.body.tools), /persistent_checkpoint/);
      for (const request of requests.slice(2)) {
        assert.doesNotMatch(JSON.stringify(request.body.tools), /persistent_checkpoint/);
        assert.match(JSON.stringify(request.body.tools), /persistent_clock/);
      }
    } else {
      assert.equal(executed, "read\nread\n");
      assert.ok(messages[2]!.includes("kept-tail"));
      assert.ok(!messages[2]!.includes("UNSAFE-PARTIAL-SUMMARY"));
      if (mode === "late") assert.equal(readFileSync(join(dir, "cancelled"), "utf8"), "aborted");
      assert.ok(messages[2]!.includes(mode === "background" ? "BACKGROUND-VERIFIED" : "PI-RECOVERED"), stderr);
      assert.equal(requests.length, mode === "background" ? 4 : 5);
      const plan = requests[1]!.body;
      assert.ok(JSON.stringify(plan.messages).includes("context summarization assistant"));
      assert.equal(plan.tools?.length ?? 0, 0);
    }
  });
}

test("a checkpoint after a focused check keeps the latest evidence even when the handoff omits it", () => {
  const { requests, dir, stderr, stdout, decisions } = run("rollover-check");
  assert.equal(decisions.length, 1, "one check, no reclassification after compaction");
  assert.doesNotMatch(JSON.stringify(decisions[0].body), /ORIGINAL-BRIEF|only-this-tool-result/);
  assert.equal(stdout, "verified", stderr);
  assert.equal(requests.length, 4);
  assert.equal(readFileSync(join(dir, "executed"), "utf8"), "read\npersistent_check\npersistent_checkpoint\n");
  const prompts = requests.map(request => JSON.stringify(request.body.messages));
  const final = prompts[3]!;
  assert.doesNotMatch(final, /ORIGINAL-BRIEF/);
  assert.match(final, /## Verified progress/);
  assert.doesNotMatch(JSON.stringify(requests[3]!.body.tools), /"persistent_check"/);
  assert.match(final, /Do not repeat completed actions unless fresh evidence is needed/);
  assert.match(final, /The checkpoint is complete/);
  assert.doesNotMatch(JSON.stringify(requests[3]!.body.tools), /persistent_checkpoint/);
  assert.ok(final.includes("only-this-tool-result"), "lost previous tool result");
  const cutoff = prompts[0]!.match(/Deadline \(UTC\) (\S+?Z)/)?.[1];
  assert.ok(cutoff && prompts.every(text => text.includes(cutoff)));
});

test("at high pressure the default route offers a checkpoint without starting a second model request", () => {
  const { requests, stdout, stderr } = run("rollover-default");
  assert.equal(stdout, "verified", stderr);
  assert.equal(requests.length, 3);
  for (const { body } of requests) {
    const prompt = JSON.stringify(body.messages);
    assert.ok(prompt.includes("ORIGINAL-BRIEF"));
    assert.ok(!prompt.includes("context summarization assistant"));
  }
  const second = JSON.stringify(requests[1]!.body.messages);
  assert.ok(second.includes("persistent_checkpoint"));
  assert.ok(!second.includes("Background summary is"));
});

test("Pi context management cannot insert stale window notices after a server checkpoint in either load order", () => {
  const companion = ["-e", fileURLToPath(new URL("../../pi-context-management/index.ts", import.meta.url))];
  for (const first of [true, false]) {
    const { requests, stderr } = run("compact-api-key", first ? [] : companion, undefined, first ? companion : []);
    assert.doesNotMatch(stderr, /Failed to load|Extension error/i);
    const body = requests[1]!.body;
    assert.ok(JSON.stringify(requests[0]!.body).includes("search_context"));
    assert.deepEqual(body.input.map(item => item.type), [
      "compaction", "configuration_update", "reasoning_deadline", "function_call", "function_call_output",
    ]);
  }
});

for (const scenario of ["ordinary-follow-up", "compact-follow-up"]) {
  test(`${scenario} keeps the full server prefix without repeating local tools`, () => {
    const { requests, dir, stderr } = run(scenario, ["--tools", "read"]);
    assert.equal(requests.length, 3, stderr);
    assert.doesNotMatch(stderr, /unconfirmed|failed to load/i);
    const last = requests[2]!.body.input;
    const prefix = requests[1]!.body.input;
    if (scenario === "compact-follow-up") assert.equal(last[0]?.type, "compaction");
    else assert.ok(prefix.some(item => item.type === "clock_call_output"));
    assert.equal(last.length, prefix.length + 2);
    assert.deepEqual(last.slice(0, prefix.length), prefix);
    assert.equal(last.at(-2)?.phase, "final_answer");
    assert.match(JSON.stringify(last.at(-1)), /New user task/);
    assert.equal(readFileSync(join(dir, "executed"), "utf8"), "read\n");
  });
}
