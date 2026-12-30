// The daemon's owner connection to one session's binding. Keeps the latest conversation, title,
// attention and readiness, reconnecting while the PTY lives (the binding comes up a moment after
// the harness starts, and after a daemon restart the harness is still running under tmux).
import { BindingClient, type SnapshotResult } from "harness-bridge";

export type BridgeState = {
  conversationId: string | null;
  /** Reason of the last conversation change, when it was observed as an event. */
  reason?: string;
  title: string | null;
  /** The oldest open attention, if any. */
  attention: { kind: "approval" | "question"; since: number } | null;
  ready: boolean;
  profile: string | null;
  /** The last turn's failure, until the next turn starts (a task reports it as stalled). */
  stall?: { stopReason: string; message: string | null; at: number } | null;
};

export type OwnerOptions = {
  socket: string;
  /** Opens the socket of a sandboxed task, whose folder the task controls (sandbox/profile.ts openOwnSocket). */
  open?(): { path: string; close(): void };
  label: string;
  /** Called after every state change. */
  onChange(state: BridgeState): void;
  /** Called when a turn is seen: starting, ending, or under way when the connection was made. */
  onTurn?(): void;
  /** Stop reconnecting once this is false (the PTY exited). */
  alive(): boolean;
};

const RETRY_MS = [100, 200, 400, 800, 1500, 3000];

export class BridgeOwner {
  #client: BindingClient | null = null;
  #closed = false;
  #attempt = 0;
  #attention = new Map<string, { kind: "approval" | "question"; since: number }>();
  state: BridgeState = { conversationId: null, title: null, attention: null, ready: false, profile: null };
  readonly #opts: OwnerOptions;

  constructor(opts: OwnerOptions) {
    this.#opts = opts;
    void this.#connect();
  }

  get connected(): boolean { return this.#client !== null; }
  get client(): BindingClient | null { return this.#client; }

  close(): void {
    this.#closed = true;
    this.#client?.close();
    this.#client = null;
  }

  async #connect(): Promise<void> {
    while (!this.#closed && this.#opts.alive()) {
      let client: BindingClient | null = null;
      try {
        const opened = this.#opts.open?.();
        try { client = await BindingClient.connect(opened?.path ?? this.#opts.socket, { client: "switchboard", role: "owner", timeoutMs: 3000 }); }
        finally { opened?.close(); }
        if (this.#closed) { client.close(); return; }
        this.#client = client;
        this.#attempt = 0;
        const live = client;
        client.onEvent((e) => this.#event(e.type, e.data as Record<string, unknown>));
        client.onResync((s) => this.#snapshot(s));
        client.onClose(() => {
          if (this.#client !== live) return;
          this.#client = null;
          if (!this.#closed) setTimeout(() => void this.#connect(), RETRY_MS[0]).unref();
        });
        const sub = await client.subscribe();
        // A fresh subscription carries no history: start from the binding's current state.
        this.#snapshot(sub.snapshot ?? (await client.snapshot()));
        if (this.#attempt === 0) console.log(`[${this.#opts.label}] bridge binding connected`);
        return;
      } catch (err) {
        // A client that connected but failed to subscribe is dropped here, before its onClose can
        // schedule a second loop beside this one, and so a delivery never picks it up.
        if (client) {
          if (this.#client === client) this.#client = null;
          client.close();
        }
        if (this.#closed || !this.#opts.alive()) return;
        const delay = RETRY_MS[Math.min(this.#attempt++, RETRY_MS.length - 1)]!;
        if (this.#attempt === RETRY_MS.length) console.log(`[${this.#opts.label}] bridge binding not reachable yet: ${err instanceof Error ? err.message : String(err)}`);
        await new Promise((r) => setTimeout(r, delay).unref());
      }
    }
  }

  #snapshot(s: SnapshotResult): void {
    this.#attention = new Map(s.attention.map((a) => [a.key, { kind: a.kind, since: Date.parse(a.since) }]));
    this.state = { ...this.state, conversationId: s.conversationId, title: s.title, ready: s.ready, profile: s.profile ?? null, attention: this.#oldest() };
    this.#opts.onChange(this.state);
    if (s.turn === "busy") this.#opts.onTurn?.();
  }

  #oldest(): BridgeState["attention"] {
    let best: BridgeState["attention"] = null;
    for (const a of this.#attention.values()) if (!best || a.since < best.since) best = a;
    return best;
  }

  #event(type: string, d: Record<string, unknown>): void {
    switch (type) {
      case "conversation.changed":
        this.state = { ...this.state, conversationId: String(d.conversationId), reason: String(d.reason) };
        break;
      case "title.changed":
        this.state = { ...this.state, title: typeof d.title === "string" ? d.title : null };
        break;
      case "attention.requested":
        this.#attention.set(String(d.key), { kind: d.kind === "approval" ? "approval" : "question", since: Date.parse(String(d.since)) || Date.now() });
        this.state = { ...this.state, attention: this.#oldest() };
        break;
      case "attention.resolved":
        this.#attention.delete(String(d.key));
        this.state = { ...this.state, attention: this.#oldest() };
        break;
      case "turn.completed":
        this.#opts.onTurn?.();
        return;
      case "turn.failed": {
        const e = (d.error ?? {}) as { code?: unknown; message?: unknown };
        this.state = { ...this.state, stall: { stopReason: String(e.code ?? "error").slice(0, 32), message: typeof e.message === "string" && e.message.trim() ? e.message.slice(0, 1000) : null, at: Date.now() } };
        break;
      }
      case "turn.started":
        this.#opts.onTurn?.();
        if (!this.state.stall) return;
        this.state = { ...this.state, stall: null };
        break;
      case "ready.changed":
        this.state = { ...this.state, ready: d.ready === true };
        break;
      default:
        return;
    }
    this.#opts.onChange(this.state);
  }
}
