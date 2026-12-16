"""Run with python3 test.py; requires Pi but no model credentials."""
import json
import os
import subprocess
import tempfile
import threading
import queue
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

EXTENSION = Path(__file__).resolve().with_name("index.ts")
WINDOW = 500_000
# Below 25%, exactly 25%, still in that band, jump past 50%, 70% and 75% to 80%, stay there.
TOKEN_TOTALS = [124_999, 125_000, 126_000, 401_000, 410_000]


class FixtureProvider(BaseHTTPRequestHandler):
    """Record what Pi sends; reply with deterministic OpenAI-compatible usage."""

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        requests = self.server.requests
        total, reply = self.server.replies[len(requests)]
        requests.append(request["messages"])
        delta = {"role": "assistant", "content": reply}
        finish = "stop"
        if isinstance(reply, tuple):
            name, args = reply
            assert any(t.get("function", {}).get("name") == name for t in request["tools"]), name
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": f"call_{len(requests)}", "type": "function",
                     "function": {"name": name, "arguments": json.dumps(args)}}]}
            finish = "tool_calls"
        chunk = {
            "id": "test", "model": "fixture", "object": "chat.completion.chunk",
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
            "usage": {"prompt_tokens": total - 1, "completion_tokens": 1, "total_tokens": total},
        }
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n".encode())

    def log_message(self, *args):
        pass


def fixture_env(root):
    env = {**os.environ, "PI_CODING_AGENT_DIR": str(root)}
    env.pop("PI_CONTEXT_CLEAR_AT", None)
    return env


def pi_command(root, server, loaded_first=()):
    provider = {
        "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
        "api": "openai-completions", "apiKey": "fixture",
        "models": [{"id": "fixture", "contextWindow": WINDOW}],
    }
    (root / "models.json").write_text(json.dumps({"providers": {"local-test": provider}}))
    return [
        "pi", "--offline", "--no-mcp",
        "--no-extensions", *loaded_first, "-e", str(EXTENSION), "--model", "local-test/fixture",
    ]


def check_session(root, server):
    server.replies = [(n, "OK") for n in TOKEN_TOTALS]
    transcript = root / "session.jsonl"
    command = pi_command(root, server) + ["--session", str(transcript), "-p"]
    # Restart on the same transcript each turn: deduplication must survive a resume.
    for turn in range(len(TOKEN_TOTALS)):
        run = subprocess.run(command + [f"prompt {turn}"], cwd=root, env=fixture_env(root), capture_output=True, text=True, timeout=15)
        assert run.returncode == 0, run.stderr + run.stdout
        assert len(server.requests) == turn + 1, "a checkpoint must not trigger a turn"

    entries = map(json.loads, transcript.read_text().splitlines())
    notices = [entry for entry in entries if entry.get("customType") == "context-usage-checkpoint"]
    readings = [(n["details"]["checkpoint"], n["details"]["tokens"]) for n in notices]
    assert readings == [(25, 125_000), (80, 401_000)], readings

    for notice, next_turn, percent in zip(notices, [2, 4], ["25.0", "80.2"], strict=True):
        content = notice["content"]
        assert f"{percent}% used" in content and "500,000 tokens" in content, content
        assert "clear_context" not in content, "a print run cannot clear, so it must only get the reading"
        assert any(
            message["role"] == "user" and content in json.dumps(message["content"])
            for message in server.requests[next_turn]
        ), f"notice missing from turn {next_turn}"


@contextmanager
def rpc_session(root, server, old_file, loaded_first=(), env=None):
    server.requests = []
    command = pi_command(root, server, loaded_first) + ["--approve", "--session", str(old_file), "--mode", "rpc"]
    with subprocess.Popen(command, cwd=root, env={**fixture_env(root), **(env or {})}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as pi:
        events = queue.Queue()
        def read_events():
            for line in pi.stdout:
                events.put(json.loads(line))
        reader = threading.Thread(target=read_events, daemon=True)
        reader.start()

        def until(match):
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                event = events.get(timeout=max(.01, deadline - time.monotonic()))
                assert event.get("type") != "extension_error", event
                if match(event):
                    return event
            raise AssertionError("timed out waiting for Pi")

        def rpc(kind, **args):
            pi.stdin.write(json.dumps({"type": kind, **args}) + "\n")
            pi.stdin.flush()
            response = until(lambda e: e.get("command") == kind)
            assert response["success"], response
            return response.get("data")

        def prompt(text):
            rpc("prompt", message=text)
            until(lambda e: e["type"] == "agent_settled")

        try:
            yield rpc, prompt
        finally:
            pi.terminate()
            try:
                pi.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pi.kill()
                pi.wait()
            reader.join(timeout=2)


def replacement(rpc, old_id):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        state = rpc("get_state")
        if state["sessionId"] != old_id and not state["isStreaming"]:
            return Path(state["sessionFile"])
        time.sleep(.05)
    raise AssertionError("Pi did not settle in the replacement session")


def check_required_handoff(root, server):
    """At the required line other tools are blocked until the agent clears; the work continues in the fresh session."""
    old_file = root / "high-usage.jsonl"
    handoff = "Next: check the export and save the result."
    server.replies = [(350_000, ("write", {"path": "progress.txt", "content": "Step one."})),
                      (430_000, ("write", {"path": "result.txt", "content": "Too late."})),
                      (431_000, ("search_context", {"query": "export"})),
                      (432_000, ("write", {"path": ".pi/brain/handoff.md", "content": handoff})),
                      (433_000, ("clear_context", {})),
                      (1_000, ("write", {"path": "result.txt", "content": "Checked the export."})),
                      (1_100, "Checked the export.")]
    with rpc_session(root, server, old_file) as (rpc, prompt):
        old_id = rpc("get_state")["sessionId"]
        prompt("Check the export and save the result.")
        new_file = replacement(rpc, old_id)
        eventually(lambda: len(server.requests) == 7, "the fresh session did not finish the task")

        plan = json.dumps(server.requests[1])
        assert (root / "progress.txt").read_text() == "Step one.", "a call below the required line must run"
        assert "70% checkpoint" in plan and "required at 85%" in plan and "next natural boundary" in plan, plan

        blocked = json.dumps(server.requests[2])
        assert "Not run: context is at 86.0% and a handoff is required at 85%" in blocked, server.requests[2][-2:]
        assert "Pi context handoff required (85% limit reached)" in blocked, server.requests[2][-2:]
        old = old_file.read_text()
        assert "Too late." in old, "the blocked call stays on record"
        assert tool_details(old_file, "search_context")["total"] >= 1, "lookups must work while other tools are blocked"
        assert "Successfully wrote" in json.dumps(server.requests[4][-1]), "handoff notes must stay writable"

        incoming = [m for m in server.requests[5] if m["role"] not in ("system", "developer")]
        assert len(incoming) == 1 and handoff in json.dumps(incoming[0]["content"]), incoming
        assert (root / "result.txt").read_text() == "Checked the export.", "only the fresh session may run the blocked work"
        assert json.loads(new_file.read_text().splitlines()[0])["parentSession"] == str(old_file)


def check_boundary_cue(root, server):
    """A request that arrives in the plan band or above is pointed at as the boundary to clear at."""
    project = root / "boundary"
    project.mkdir()
    server.replies = [(380_000, "Finished the first review."), (381_000, "Answered here."),
                      (440_000, "Finished the second review."),
                      (441_000, ("clear_context", {"handoff": "Handle the third event."})), (1_000, "Handled.")]
    with rpc_session(project, server, project / "events.jsonl") as (rpc, prompt):
        old_id = rpc("get_state")["sessionId"]
        prompt("First event")
        assert "Pi context is at" not in json.dumps(server.requests[0]), "no cue below the plan line"
        prompt("Follow-up question")
        cue = json.dumps(server.requests[1])
        assert "Pi context is at 76.0% and this request starts a new unit of work" in cue, server.requests[1][-2:]
        prompt("Second event")
        assert rpc("get_state")["sessionId"] == old_id, "a cue must not clear context"
        prompt("Third event")
        assert "A handoff is required at 85% and other tools are blocked" in json.dumps(server.requests[3]), server.requests[3][-2:]
        replacement(rpc, old_id)
        eventually(lambda: len(server.requests) == 5, "the fresh session did not take the event")
        assert "Handle the third event." in json.dumps(server.requests[4][-1])


def check_enforcement_off(root, server):
    """PI_CONTEXT_CLEAR_AT=off keeps the notices and never blocks."""
    project = root / "advisory"
    project.mkdir()
    server.replies = [(430_000, ("write", {"path": "a.txt", "content": "one"})),
                      (460_000, ("write", {"path": "b.txt", "content": "two"})), (461_000, "Done")]
    with rpc_session(project, server, project / "advisory.jsonl", env={"PI_CONTEXT_CLEAR_AT": "off"}) as (rpc, prompt):
        prompt("Write both files")
        assert (project / "b.txt").read_text() == "two", "advisory mode must not block"
        notice = json.dumps(server.requests[1])
        assert "85% checkpoint" in notice and "next natural boundary" in notice and "blocked" not in notice, notice


def check_tools(root, server, keep):
    old_file = root / f"tools-{keep}.jsonl"
    handoff = "Continue by checking the widget."
    server.replies = [(400, ("get_transcript_path", {})), (500, "Verified blue widget.")]
    with rpc_session(root, server, old_file) as (rpc, prompt):
        old_id = rpc("get_state")["sessionId"]
        prompt("Widget must be blue.")
        entries = [e for line in old_file.read_text().splitlines() if (e := json.loads(line))["type"] == "message"]
        by_role = {e["message"]["role"]: e["id"] for e in entries}
        assert entries[-2]["message"]["details"]["path"] == str(old_file)
        assert str(old_file) in json.dumps(server.requests[1][-1])
        args = {"handoff": handoff}
        if keep == "selected":
            args["message_ids"] = [by_role["assistant"], by_role["user"], by_role["user"]]
        elif keep == "tool-result":
            args["message_ids"] = [by_role["toolResult"]]
        elif keep == "empty":
            args["message_ids"] = []
        elif keep == "invalid":
            args["message_ids"] = [by_role["user"], "missing-id"]
        elif keep == "blank":
            args["handoff"] = "  "
        server.replies.extend([(600, ("clear_context", args)), (300, "Acknowledged")])
        prompt("Original final request: switch sessions.")
        if keep in ("invalid", "blank"):
            assert rpc("get_state")["sessionId"] == old_id
            error = "missing-id" if keep == "invalid" else "blank"
            assert error in json.dumps(server.requests[3][-1])
            return
        new_file = replacement(rpc, old_id)
        messages = [m for m in server.requests[3] if m["role"] not in ("system", "developer")]
        payload = json.dumps(messages)
        assert handoff in json.dumps(messages[-1]["content"]), messages
        assert "Original final request" not in payload, messages
        if keep != "tool-result":
            assert str(old_file) not in payload
        if keep == "selected":
            assert payload.count("Widget must be blue.") == 1
            assert payload.index("Widget must be blue.") < payload.index("Verified blue widget.") < payload.index(handoff)
        elif keep == "tool-result":
            assert str(old_file) in payload and "tool result (get_transcript_path)" in payload
            assert all(m["role"] != "tool" and not m.get("tool_calls") for m in messages)
        else:
            assert len(messages) == 1, messages
        assert json.loads(new_file.read_text().splitlines()[0])["parentSession"] == str(old_file)
        assert "Original final request" in old_file.read_text()


def eventually(check, message):
    deadline = time.monotonic() + 5
    while not check():
        assert time.monotonic() < deadline, message
        time.sleep(.05)


def check_handoff_retrieval(root, server):
    project = root / "long-task"
    project.mkdir()
    parent = project / "original.jsonl"
    source = project / "src/export.ts"
    source.parent.mkdir()
    source.write_text("export const skipEmpty = false;\n")
    handoff = ("Deliver the CSV export with the user's exact header.\n"
               "Verified: header order passes tests/export.test.ts. Keep the streaming writer for large files.\n"
               "Open: the empty-row case failed (expected 0, got 1). No fix has been verified.\n"
               "Next: fix skipEmpty in src/export.ts and rerun the empty-row test, then the export suite.")
    task = "The original reference XQ-417 requires the column name Créé."
    server.replies = [(100, ("clear_context", {})), (100, "Preparing the handoff")]
    with rpc_session(project, server, parent) as (rpc, prompt):
        original = rpc("get_state")["sessionId"]
        prompt(task)
        assert rpc("get_state")["sessionId"] == original
        assert "only headings" in json.dumps(server.requests[-1][-1])
        entries = [json.loads(line) for line in parent.read_text().splitlines()]
        source_id = next(e["id"] for e in entries if task in json.dumps(e.get("message", {}).get("content"), ensure_ascii=False))

        # Exercise the same write and clear calls that the agent uses. The first
        # prompt of the replacement must contain the complete authored handoff.
        server.replies.extend([(100, ("write", {"path": ".pi/brain/handoff.md", "content": handoff})),
                               (100, ("clear_context", {})),
                               (100, ("edit", {"path": "src/export.ts", "edits": [{"oldText": "false", "newText": "true"}]})),
                               (100, "Updated skipEmpty")])
        prompt("Checkpoint and continue in a fresh session")
        first = replacement(rpc, original)
        assert source.read_text() == "export const skipEmpty = true;\n", "the fresh session must take the next task action"
        incoming = [m for m in server.requests[-2] if m["role"] not in ("system", "developer")]
        assert len(incoming) == 1, incoming
        content = incoming[0]["content"]
        text = content if isinstance(content, str) else "".join(b.get("text", "") for b in content)
        assert "Resume the same task now" in text and text.endswith(handoff), text
        assert (project / ".pi/brain/archive" / original / "handoff.md").read_text() == handoff

        # A later edit to the parent must not change the history the child can see.
        old_leaf = json.loads(parent.read_text().splitlines()[-1])
        with parent.open("a") as f:
            f.write(json.dumps({**old_leaf, "id": "otherleaf", "parentId": old_leaf["id"],
                                "message": {"role": "user", "content": "XQ-417 requires the WRONG column."}}) + "\n")

        # Generated handoffs remain identifiable when looking for literal user instructions.
        server.replies.extend([(100, ("search_context", {"query": "skipEmpty", "role": "user"})), (100, "Checked")])
        prompt("Find the original author")
        assert tool_details(first, "search_context")["total"] == 0

        server.replies.extend([(100, ("clear_context", {"handoff": "Confirm the original header before editing."})),
                               (100, "Ready")])
        first_id = rpc("get_state")["sessionId"]
        prompt("Continue verification")
        second = replacement(rpc, first_id)
        server.replies.extend([(100, ("search_context", {"query": "XQ-417", "role": "user", "sessions_back": 2})),
                               (100, "Found original")])
        prompt("Look up the header")
        search = tool_details(second, "search_context")
        assert search["session_id"] == original and search["total"] == 1, search
        hit, = search["hits"]
        assert hit["id"] == source_id and task in hit["excerpt"], hit
        server.replies.extend([(100, ("read_context", {"entry_id": hit["id"], "offset": hit["offset"], "sessions_back": 2})),
                               (100, "Confirmed")])
        prompt("Verify against that entry")
        receipt = tool_details(second, "read_context")
        assert receipt["text"] == task and receipt["session_id"] == original and receipt["next_offset"] is None
        assert receipt["previous_entry_id"] is None and receipt["next_entry_id"], receipt

        server.replies.extend([(100, ("search_context", {"query": "Successfully wrote", "role": "tool", "sessions_back": 2})),
                               (100, "Found the successful write")])
        prompt("Find the recorded write result")
        hit, = tool_details(second, "search_context")["hits"]
        server.replies.extend([(100, ("read_context", {"entry_id": hit["call_entry_id"], "session_id": search["session_id"]})),
                               (100, "Verified the command")])
        prompt("Verify what the write changed")
        command = tool_details(second, "read_context")
        assert command["sessions_back"] == 2 and command["session_id"] == original
        assert command["role"] == "assistant" and "Tool call: write(" in command["text"], command
        assert command["next_entry_id"] == hit["id"] and ".pi/brain/handoff.md" in command["text"], command


def tool_details(path, name):
    for line in reversed(path.read_text().splitlines()):
        m = json.loads(line).get("message", {})
        if m.get("role") == "toolResult" and m.get("toolName") == name:
            assert not m.get("isError"), m.get("content")
            return m["details"]
    raise AssertionError(f"Missing result for {name}")


def check_brain(root, server):
    """A one-shot run must not take the brain, and a bad meta.json edit must not disable it."""
    project = root / "brain"
    project.mkdir()
    meta = project / ".pi/brain/meta.json"
    broken = '{"sources": ['
    server.replies = [(100, "Started"), (100, "Side answer"), (100, "Told to repair"),
                      (100, ("clear_context", {"handoff": "Carry on."})), (100, "Repairing")]
    with rpc_session(project, server, project / "owner.jsonl") as (rpc, prompt):
        owner = rpc("get_state")["sessionId"]
        prompt("Start")
        side = subprocess.run(pi_command(project, server) + ["-p", "Side question"], cwd=project, env=fixture_env(project),
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=15)
        assert side.returncode == 0, side.stderr + side.stdout
        assert json.loads(meta.read_text())["session_id"] == owner, "a print run took the brain"
        assert not list(project.glob(".pi/brain/archive/*")), "a print run archived the brain"

        meta.write_text(broken)
        prompt("Continue")
        assert "meta.json is unreadable" in json.dumps(server.requests[-1]), "no repair instruction in the prompt"
        prompt("Clear")
        assert "meta.json is unreadable" in json.dumps(server.requests[-1][-1]), server.requests[-1][-1]
        assert rpc("get_state")["sessionId"] == owner

    server.replies = [(100, "Fresh")]
    with rpc_session(project, server, project / "next.jsonl") as (rpc, prompt):
        prompt("Start again")
        assert "Manage your context so you can finish" in json.dumps(server.requests[-1]), "the brain stayed disabled"
        fresh = json.loads(meta.read_text())
        assert fresh["session_id"] == rpc("get_state")["sessionId"]
        assert (project / ".pi/brain" / fresh["unreadable_previous_meta"]).read_text() == broken


def check_superseded_clear(root, server):
    """Input queued at the idle boundary supersedes a staged clear; the model must hear that."""
    project = root / "superseded"
    project.mkdir()
    old_file = project / "old.jsonl"
    rival = project / "rival.ts"
    rival.write_text("""export default pi => {
      let runs = 0;
      pi.on("agent_settled", () => { if (++runs === 2) pi.sendUserMessage("Queued elsewhere"); });
    };""")
    server.replies = [(100, "Started"), (100, ("clear_context", {"handoff": "Carry on."})),
                      (100, "Answered"), (100, "Understood")]
    with rpc_session(project, server, old_file, ["-e", str(rival)]) as (rpc, prompt):
        old_id = rpc("get_state")["sessionId"]
        prompt("Start")
        prompt("Clear")
        eventually(lambda: "context-clear-skipped" in old_file.read_text(), "a superseded clear was not reported")
        assert rpc("get_state")["sessionId"] == old_id
        prompt("Next")
        assert "clear_context did not run" in json.dumps(server.requests[-1]), server.requests[-1]


def check_persistent_context(root, server):
    """At 86% of a real RPC window, retain evidence tools and honor an explicit rollover setting."""
    persistent = EXTENSION.parent.parent / "pi-persistent-reasoning" / "index.ts"
    for forced in (False, True):
        project = root / ("explicit" if forced else "persistent")
        project.mkdir()
        session = project / "work.jsonl"
        server.replies = [(430_000, ("write", {"path": "report.txt", "content": "recorded"})),
                          (431_000, ("search_context", {"query": "evidence"})),
                          (2000, "Done"), (2100, "Confirmed")]
        extra = ["-e", str(persistent), "--persistent"]
        env = {"PI_CONTEXT_CLEAR_AT": "85"} if forced else {}
        with rpc_session(project, server, session, loaded_first=extra, env=env) as (rpc, prompt):
            before = rpc("get_state")["sessionId"]
            prompt("Check the evidence and write the report.")
            assert rpc("get_state")["sessionId"] == before
            assert (project / "report.txt").exists() == (not forced)
            assert ("Pi context handoff required" in json.dumps(server.requests[1])) == forced
            assert tool_details(session, "search_context")["total"] >= 1


def test_checkpoints():
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), FixtureProvider) as server:
        server.requests = []
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            root = Path(tmp)
            check_session(root, server)
            check_required_handoff(root, server)
            check_boundary_cue(root, server)
            check_enforcement_off(root, server)
            for keep in ("omitted", "empty", "selected", "tool-result", "invalid", "blank"):
                check_tools(root, server, keep)
            check_handoff_retrieval(root, server)
            check_brain(root, server)
            check_superseded_clear(root, server)
            check_persistent_context(root, server)
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    test_checkpoints()
    print("PASS: checkpoints, required handoff blocks other tools, boundary cue, advisory mode, transcript path, selective clear, handoff-only clear, rejected arguments, "
          "handoff.md delivered, evidence recovered across two clears, brain ownership, superseded clear reported")
