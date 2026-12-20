"""Launch the installed Vibe TUI and observe its own app-server connection."""
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from delivery import Deliveries


SELECTIONS = {
    "session/start": "startup",
    "session/resume": "resume",
    "session/continue": "resume",
    "session/fork": "fork",
    "session/history/clear": "clear",
}


def report_title(session_id, source):
    file = os.environ.get("SWITCHBOARD_TITLE_FILE")
    if not file:
        return
    tmp = f"{file}.{os.getpid()}.tmp"
    try:
        profile = str(Path(os.environ.get("VIBE_HOME") or Path.home() / ".vibe").expanduser().resolve())
        record = {"harness": "vibe", "profile": profile, "id": session_id, "source": source}
        with open(tmp, "w", opener=lambda name, flags: os.open(name, flags, 0o600)) as out:
            json.dump(record, out)
        os.replace(tmp, file)
    except OSError:
        pass  # Cosmetic: keep forwarding the TUI response.


def relay(server_args, observe_only, session_mode=False):
    server = subprocess.Popen(server_args, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    deliveries = None if observe_only else Deliveries()
    write_lock = threading.Lock()
    session = None
    opening = {}
    selected = None
    injected = set()

    def write(line):
        with write_lock:
            server.stdin.write(line)
            server.stdin.flush()

    def from_tui():
        for line in sys.stdin.buffer:
            message = json.loads(line)
            method = message.get("method")
            params = message.get("params") or {}
            if method in SELECTIONS and params.get("attach") is not False and params.get("kind") != "ephemeral":
                if session and deliveries and not session_mode:
                    deliveries.retired = True  # a managed task delivers to its own conversation only
                opening[message["id"]] = SELECTIONS[method]
            write(line)
        server.stdin.close()

    def enqueue(item):
        entry_id = item["id"]
        rpc_id = "switchboard-" + entry_id
        injected.add(rpc_id)
        write(json.dumps({"jsonrpc":"2.0", "id":rpc_id, "method":"session/turn/enqueue",
                          "params":{"sessionId":session, "idempotencyKey":entry_id, "entries":[
                              {"entryId":entry_id, "role":"user", "content":[{"type":"text","text":item["content"]}]}]}}).encode() + b"\n")

    threading.Thread(target=from_tui, daemon=True).start()
    if deliveries:
        threading.Thread(target=deliveries.poll, args=(lambda: session and not deliveries.retired, enqueue), daemon=True).start()
    for line in server.stdout:
        message = json.loads(line)
        rpc_id = message.get("id")
        if rpc_id in injected:
            injected.remove(rpc_id)
            if "error" in message:
                deliveries.confirm(rpc_id.removeprefix("switchboard-"), "failed")
            continue
        if rpc_id in opening:
            source = opening.pop(rpc_id)
            target = message.get("result", {}).get("state", {}).get("session", {}).get("id")
            if isinstance(target, str) and target and target != selected:
                report_title(target, "new" if source == "startup" and selected else source)
                selected = target
            if target and (not session or session_mode):
                session = target  # an operator PTY delivers to the conversation on screen
        params = message.get("params", {})
        method = message.get("method")
        if deliveries and session and method in ("turn/started", "turn/completed"):
            turn = params.get("turn") or {}
            if (turn.get("sessionId") or params.get("sessionId")) == session:
                if method == "turn/started":
                    deliveries.report(False)
                elif turn.get("status") == "failed":
                    deliveries.report(True, (turn.get("error") or {}).get("message"))
        if deliveries and method == "history/entryAdded" and params.get("sessionId") == session:
            entry = params.get("entry", {})
            if entry.get("role") == "user":
                deliveries.confirm(entry.get("id"))
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()
    return server.wait()


if __name__ == "__main__":
    args = sys.argv[1:]
    observe_only = args[:1] == ["--observe-only"]
    session_mode = args[:1] == ["--session"]
    if observe_only or session_mode:
        args = args[1:]
    if args[:1] == ["--relay"]:
        sys.exit(relay(args[1:], observe_only, session_mode))
    from vibe.cli.launcher import exec_rust_cli
    server = Path(sys.executable).with_name("vibe-app-server")
    relay_args = ["--observe-only"] if observe_only else ["--session"] if session_mode else []
    exec_rust_cli(args, app_server_cmd=[sys.executable, "-I", str(Path(__file__).resolve()), *relay_args, "--relay", str(server)])
