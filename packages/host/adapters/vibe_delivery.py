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


def relay(server_args):
    server = subprocess.Popen(server_args, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    deliveries = Deliveries()
    write_lock = threading.Lock()
    session = None
    opening = set()
    injected = set()

    def write(line):
        with write_lock:
            server.stdin.write(line)
            server.stdin.flush()

    def from_tui():
        for line in sys.stdin.buffer:
            message = json.loads(line)
            if message.get("method") in ("session/start", "session/resume", "session/fork"):
                if session:
                    deliveries.retired = True
                opening.add(message.get("id"))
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
            opening.remove(rpc_id)
            target = message.get("result", {}).get("state", {}).get("session", {}).get("id")
            if target and not session:
                session = target
        params = message.get("params", {})
        if message.get("method") == "history/entryAdded" and params.get("sessionId") == session:
            entry = params.get("entry", {})
            if entry.get("role") == "user":
                deliveries.confirm(entry.get("id"))
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()
    return server.wait()


if __name__ == "__main__":
    if sys.argv[1:2] == ["--relay"]:
        sys.exit(relay(sys.argv[2:]))
    from vibe.cli.launcher import exec_rust_cli
    server = Path(sys.executable).with_name("vibe-app-server")
    exec_rust_cli(sys.argv[1:], app_server_cmd=[sys.executable, "-I", str(Path(__file__).resolve()), "--relay", str(server)])
