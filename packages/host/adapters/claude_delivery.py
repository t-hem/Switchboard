"""Wake the bound Claude conversation and confirm its read-only MCP tool result."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from delivery import Deliveries


def main():
    event = json.load(sys.stdin)
    client = Deliveries()
    root = Path(os.environ["SWITCHBOARD_CLAUDE_DIR"])
    if event.get("agent_id"):
        return
    if event.get("session_id") != os.environ["SWITCHBOARD_CLAUDE_ID"]:
        if event["hook_event_name"] == "SessionStart":
            client.post("retire", {})
        return

    pending = root / "claude-claim.json"
    confirmed = root / "claude-confirmed.json"
    stalled = root / "claude-stalled"
    name = event["hook_event_name"]
    if name == "StopFailure":
        # The turn ended on an API error after Claude Code's own retries; the process stays idle.
        message = event.get("last_assistant_message") or event.get("error_details") or event.get("error") or ""
        try:
            client.post("turn", {"stopReason": "error", "message": str(message)})
            stalled.touch()
        except OSError:
            pass
    elif name in ("UserPromptSubmit", "Stop") and stalled.exists():
        try:
            client.post("turn", {"stopReason": None})
            stalled.unlink(missing_ok=True)
        except OSError:
            pass
    if name == "UserPromptSubmit":
        return
    if name == "PostToolUse":
        if event.get("tool_name") != "mcp__switchboard__receive_followup" or not pending.exists():
            return
        item = json.loads(pending.read_text())
        if event.get("tool_input", {}).get("id") != item["id"]:
            return
        response = event.get("tool_response")
        if isinstance(response, dict):
            response = response.get("content")
        if not isinstance(response, list) or len(response) != 1:
            return
        block = response[0]
        if not isinstance(block, dict) or block.get("type") != "text" or not isinstance(block.get("text"), str):
            return
        if hashlib.sha256(block["text"].encode()).hexdigest() != item["digest"]:
            return
        # Persist observed consumption before acknowledging across the network.
        pending.replace(confirmed)
        return

    with (root / "claude-listener.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        while True:
            time.sleep(1)
            if confirmed.exists():
                ack = json.loads(confirmed.read_text())
                try:
                    client.post("ack", {"id":ack["id"], "receipt":ack["receipt"], "outcome":"delivered"})
                    confirmed.unlink()
                except OSError:
                    continue
            if pending.exists():
                continue
            try:
                item = client.post("claim", {"idle":True})
            except OSError as err:
                if getattr(err, "code", 0) in (401, 403):
                    return
                continue
            if item:
                temp = pending.with_suffix(".tmp")
                item["digest"] = hashlib.sha256(item.pop("content").encode()).hexdigest()
                temp.write_text(json.dumps(item))
                temp.replace(pending)
                print("A new user follow-up is waiting. Call mcp__switchboard__receive_followup"
                      " with id " + item["id"] + " and respond to the returned message.", file=sys.stderr)
                return 2


if __name__ == "__main__":
    sys.exit(main())
