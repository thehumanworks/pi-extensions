"""Run with python3 test.py; requires Pi but no model credentials."""
import json
import subprocess
import tempfile
import threading
import queue
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

EXTENSION = Path(__file__).resolve().with_name("index.ts")
WINDOW = 500_000
# Below 25%, exactly 25%, still in that band, jump past 50% to 75%, stay there.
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


def pi_command(root, server, loaded_first=()):
    provider = {
        "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
        "api": "openai-completions", "apiKey": "fixture",
        "models": [{"id": "fixture", "contextWindow": WINDOW}],
    }
    (root / "models.json").write_text(json.dumps({"providers": {"local-test": provider}}))
    return [
        "pi", "--offline", "--agent-dir", str(root), "--no-mcp",
        "--no-extensions", *loaded_first, "-e", str(EXTENSION), "--model", "local-test/fixture",
    ]


def check_session(root, server):
    server.replies = [(n, "OK") for n in TOKEN_TOTALS]
    transcript = root / "session.jsonl"
    command = pi_command(root, server) + ["--session", str(transcript), "-p"]
    # Restart on the same transcript each turn: deduplication must survive a resume.
    for turn in range(len(TOKEN_TOTALS)):
        run = subprocess.run(command + [f"prompt {turn}"], cwd=root, capture_output=True, text=True, timeout=15)
        assert run.returncode == 0, run.stderr + run.stdout
        assert len(server.requests) == turn + 1, "a checkpoint must not trigger a turn"

    entries = map(json.loads, transcript.read_text().splitlines())
    notices = [entry for entry in entries if entry.get("customType") == "context-usage-checkpoint"]
    readings = [(n["details"]["checkpoint"], n["details"]["tokens"]) for n in notices]
    assert readings == [(25, 125_000), (75, 401_000)], readings

    for notice, next_turn, percent in zip(notices, [2, 4], ["25.0", "80.2"], strict=True):
        content = notice["content"]
        assert f"{percent}% used" in content and "500,000 tokens" in content, content
        assert any(
            message["role"] == "user" and content in json.dumps(message["content"])
            for message in server.requests[next_turn]
        ), f"notice missing from turn {next_turn}"


@contextmanager
def rpc_session(root, server, old_file, loaded_first=()):
    server.requests = []
    command = pi_command(root, server, loaded_first) + ["--approve", "--session", str(old_file), "--mode", "rpc"]
    with subprocess.Popen(command, cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as pi:
        events = queue.Queue()
        def read_events():
            for line in pi.stdout:
                events.put(json.loads(line))
        threading.Thread(target=read_events, daemon=True).start()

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


def replacement(rpc, old_id):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        state = rpc("get_state")
        if state["sessionId"] != old_id and not state["isStreaming"]:
            return Path(state["sessionFile"])
        time.sleep(.05)
    raise AssertionError("Pi did not settle in the replacement session")


def check_high_usage(root, server):
    old_file = root / "high-usage.jsonl"
    server.replies = [(450_000, "At 90%"), (475_000, "At 95%"), (475_001, "Still here")]
    with rpc_session(root, server, old_file) as (rpc, prompt):
        old_id = rpc("get_state")["sessionId"]
        (root / ".pi/brain/handoff.md").write_text("A complete handoff is available.")
        prompt("Original task")
        for checkpoint in (90, 95):
            prompt(f"Continue after {checkpoint}%")
            payload = json.dumps(server.requests[-1])
            assert f"{checkpoint}% checkpoint" in payload and "Original task" in payload, payload
            assert rpc("get_state")["sessionId"] == old_id, "a checkpoint must not clear context"
        assert len(server.requests) == 3, "a checkpoint must not request another turn"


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
        side = subprocess.run(pi_command(project, server) + ["-p", "Side question"], cwd=project,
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
        assert "Keep project working memory" in json.dumps(server.requests[-1]), "the brain stayed disabled"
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


def test_checkpoints():
    with tempfile.TemporaryDirectory() as tmp, HTTPServer(("127.0.0.1", 0), FixtureProvider) as server:
        server.requests = []
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            root = Path(tmp)
            check_session(root, server)
            check_high_usage(root, server)
            for keep in ("omitted", "empty", "selected", "tool-result", "invalid", "blank"):
                check_tools(root, server, keep)
            check_brain(root, server)
            check_superseded_clear(root, server)
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    test_checkpoints()
    print("PASS: informational checkpoints through 95%, transcript path, selective clear, handoff-only clear, rejected arguments, "
          "brain kept from one-shot runs and bad meta.json, superseded clear reported")
