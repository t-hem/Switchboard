"""Launch the installed Vibe TUI and observe its own app-server connection."""
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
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


class Attention:
    """Approvals and questions the TUI is showing and waiting on, by callback entry.

    Vibe streams each one as a history entry of type "callback" that opens with state
    "open" and is patched to answered, cancelled or expired. The file at
    SWITCHBOARD_ATTENTION_FILE lists the open ones; it is cosmetic, so failures pass.
    """

    KINDS = {"approval": "approval", "user_input": "question"}

    def __init__(self):
        self.file = os.environ.get("SWITCHBOARD_ATTENTION_FILE")
        self.open = {}  # entry id -> (session id, report)

    def write(self):
        if not self.file:
            return
        try:
            if not self.open:
                Path(self.file).unlink(missing_ok=True)
                return
            tmp = f"{self.file}.{os.getpid()}.tmp"
            with open(tmp, "w", opener=lambda name, flags: os.open(name, flags, 0o600)) as out:
                json.dump({k: v[1] for k, v in self.open.items()}, out)
            os.replace(tmp, self.file)
        except OSError:
            pass

    def entry(self, session_id, entry):
        if not isinstance(entry, dict) or entry.get("type") != "callback":
            return False
        entry_id = entry.get("id")
        state = (entry.get("state") or {}).get("status")
        kind = self.KINDS.get((entry.get("detail") or {}).get("kind"))
        if state == "open" and kind and entry_id not in self.open:
            self.open[entry_id] = (session_id, {"kind": kind, "at": int(time.time() * 1000)})
            return True
        if state != "open" and entry_id in self.open:
            del self.open[entry_id]
            return True
        return False

    def observe(self, method, params, result):
        changed = False
        if method == "history/entryAdded":
            changed = self.entry(params.get("sessionId"), params.get("entry"))
        elif method == "history/entryUpdated" and params.get("entryId") in self.open:
            for op in params.get("patch") or []:
                value = op.get("value")
                status = value.get("status") if op.get("path") == "/state" and isinstance(value, dict) else \
                    value if op.get("path") == "/state/status" else None
                if status and status != "open":
                    del self.open[params["entryId"]]
                    changed = True
                    break
        elif method == "turn/completed":
            # A turn that ends, however it ends, is no longer waiting on anything.
            session_id = (params.get("turn") or {}).get("sessionId") or params.get("sessionId")
            for entry_id in [k for k, v in self.open.items() if v[0] == session_id]:
                del self.open[entry_id]
                changed = True
        # A snapshot (or a session/* response) restates the session's open callbacks.
        state = params.get("state") if method == "session/snapshot" else (result or {}).get("state")
        if isinstance(state, dict) and isinstance(state.get("session"), dict):
            session_id = state["session"].get("id")
            listed = {c.get("id") for c in state.get("activeCallbacks") or [] if isinstance(c, dict)}
            for entry_id in [k for k, v in self.open.items() if v[0] == session_id and k not in listed]:
                del self.open[entry_id]
                changed = True
            for callback in state.get("activeCallbacks") or []:
                changed = self.entry(session_id, callback) or changed
        if changed:
            self.write()


def relay(server_args, observe_only, session_mode=False):
    server = subprocess.Popen(server_args, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    deliveries = None if observe_only else Deliveries()
    write_lock = threading.Lock()
    session = None
    opening = {}
    selected = None
    injected = set()
    attention = Attention()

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
        try:
            attention.observe(method, params if isinstance(params, dict) else {}, message.get("result") if isinstance(message.get("result"), dict) else None)
        except Exception:
            pass  # Cosmetic: never interrupt the relay.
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
    attention.open.clear()
    attention.write()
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
