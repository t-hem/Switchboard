"""Attempt-scoped delivery client. Only acknowledgement requests are replayed."""
import json
import os
import threading
from urllib.request import build_opener, HTTPRedirectHandler, ProxyHandler, Request


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class Deliveries:
    def __init__(self):
        self.origin = os.environ["SWITCHBOARD_DELIVERY_ORIGIN"]
        # Managed tasks use the attempt's MCP token; operator PTYs a session token (--session).
        self.path = os.environ.get("SWITCHBOARD_DELIVERY_PATH", "/task-delivery/")
        self.token = os.environ.get("SWITCHBOARD_DELIVERY_TOKEN") or os.environ["SWITCHBOARD_MCP_TOKEN"]
        self.http = build_opener(ProxyHandler({}), NoRedirect())
        self.lock = threading.Lock()
        self.pending = None
        self.outcome = None
        self.retired = False
        # A failed turn leaves the harness idle with its process alive; report it as a stall.
        self.turn = None
        self.stalled = False

    def post(self, operation, body):
        request = Request(self.origin + self.path + operation,
                          data=json.dumps(body).encode(), headers={
                              "Content-Type": "application/json",
                              "Authorization": "Bearer " + self.token})
        with self.http.open(request, timeout=4) as response:
            return json.load(response) if response.status == 200 else None

    def report(self, failed, message=None):
        with self.lock:
            if failed:
                self.turn = {"stopReason": "error", "message": message or ""}
            elif self.stalled or (self.turn and self.turn["stopReason"]):
                self.turn = {"stopReason": None}

    def send_turn(self):
        with self.lock:
            turn = self.turn
        if not turn:
            return
        self.post("turn", turn)
        with self.lock:
            if self.turn is turn:
                self.turn = None
            self.stalled = bool(turn["stopReason"])

    def confirm(self, delivery_id, outcome="delivered"):
        with self.lock:
            if self.pending and self.pending["id"] == delivery_id:
                self.outcome = outcome

    def poll(self, ready, deliver):
        while True:
            threading.Event().wait(1)
            try:
                self.send_turn()
                with self.lock:
                    pending, outcome = self.pending, self.outcome
                if pending and outcome:
                    self.post("ack", {"id":pending["id"], "receipt":pending["receipt"], "outcome":outcome})
                    with self.lock:
                        self.pending = self.outcome = None
                elif self.retired:
                    self.post("retire", {})
                    return
                elif not pending and ready():
                    item = self.post("claim", {"idle":True})
                    if item:
                        with self.lock:
                            self.pending = item
                        if not ready():
                            self.confirm(item["id"], "deferred")
                        else:
                            deliver(item)
            except (OSError, ValueError):
                # After an ambiguous send, keep the claim until the harness confirms it.
                continue
