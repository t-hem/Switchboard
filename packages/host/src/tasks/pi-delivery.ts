// Use Pi's chat boundary. Terminal text and escape sequences never enter the editor.
type Context = {
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  ui: { getEditorText(): string };
};
export type PiDeliveryApi = {
  on(event: "session_start", fn: (event: { reason: string }, ctx: Context) => void): void;
  on(event: "session_shutdown", fn: (event: { reason: string }) => Promise<void>): void;
  on(event: "ui_prompt_start" | "ui_prompt_end", fn: () => void): void;
  on(
    event: "message_end",
    fn: (event: {
      message: { role: string; customType?: string; details?: { deliveryId?: string } };
    }) => void,
  ): void;
  on(event: "agent_start", fn: () => void): void;
  on(event: "agent_end", fn: (event: { messages: { role: string; stopReason?: string; errorMessage?: string }[] }) => void): void;
  on(event: "agent_settled", fn: (event: { aborted: boolean }) => void): void;
  sendMessage(
    message: { customType: string; content: string; details: { deliveryId: string }; display: boolean },
    options: { triggerTurn: true; deliverAs: "steer" | "followUp" },
  ): void;
};
type Receipt = { id: string; receipt: string; outcome: "delivered" | "deferred" };
export function registerPiDelivery(pi: PiDeliveryApi, origin: string, token: string, interval = 1200) {
  let context: Context | undefined,
    prompts = 0,
    polling = false,
    timer: NodeJS.Timeout | undefined;
  const pending = new Map<string, string>(),
    receipts: Receipt[] = [];
  // A settled run that ended on a model error leaves Pi idle at its prompt with the process alive.
  let failure: { stopReason: string; message?: string } | undefined,
    stalled = false,
    turn: { stopReason: string | null; message?: string } | undefined;
  async function post(route: string, body: unknown) {
    return fetch(new URL("/task-delivery/" + route, origin), {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
  }
  const editing = (ctx: Context) => prompts > 0 || !!ctx.ui.getEditorText() || ctx.hasPendingMessages();
  async function tick() {
    if (polling || !context) return;
    polling = true;
    try {
      if (turn) {
        const response = await post("turn", turn);
        if (!response.ok && response.status < 400) return;
        turn = undefined;
      }
      while (receipts.length) {
        const response = await post("ack", receipts[0]);
        if (!response.ok && response.status !== 409) return;
        receipts.shift();
      }
      const ctx = context;
      if (!ctx || editing(ctx)) return;
      const response = await post("claim", { idle: ctx.isIdle() });
      if (response.status !== 200) return;
      const { id, receipt, content, interrupt } = (await response.json()) as {
        id: string;
        receipt: string;
        content: string;
        interrupt: boolean;
      };
      if (ctx !== context || editing(ctx) || (!ctx.isIdle() && !interrupt)) {
        // No harness write happened, even if readiness changed during the HTTP round trip.
        receipts.push({ id, receipt, outcome: "deferred" });
        return;
      }
      pending.set(id, receipt);
      pi.sendMessage(
        { customType: "switchboard-context", content, details: { deliveryId: id }, display: true },
        { triggerTurn: true, deliverAs: interrupt ? "steer" : "followUp" },
      );
    } catch {
      /* A claim or harness write may have succeeded. Only receipts can be retried. */
    } finally {
      polling = false;
    }
  }
  pi.on("session_start", (event, ctx) => {
    if (event.reason !== "startup") return;
    context = ctx;
    timer = setInterval(() => void tick(), interval).unref();
  });
  pi.on("agent_start", () => {
    failure = undefined;
    if (stalled) {
      stalled = false;
      turn = { stopReason: null };
      void tick();
    }
  });
  pi.on("agent_end", ({ messages }) => {
    const last = messages.filter((m) => m.role === "assistant").at(-1);
    failure = last?.stopReason === "error" ? { stopReason: "error", message: last.errorMessage } : undefined;
  });
  pi.on("agent_settled", ({ aborted }) => {
    // Settled means no automatic retry, compaction or queued continuation will follow.
    if (aborted || !failure) return;
    stalled = true;
    turn = failure;
    void tick();
  });
  pi.on("ui_prompt_start", () => {
    prompts++;
  });
  pi.on("ui_prompt_end", () => {
    prompts = Math.max(0, prompts - 1);
  });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "custom" || message.customType !== "switchboard-context") return;
    const id = message.details?.deliveryId,
      receipt = id && pending.get(id);
    if (id && receipt) {
      pending.delete(id);
      receipts.push({ id, receipt, outcome: "delivered" });
      void tick();
    }
  });
  pi.on("session_shutdown", async (event) => {
    clearInterval(timer);
    context = undefined;
    if (event.reason !== "quit") {
      try {
        await post("retire", {});
      } catch {
        /* A disconnected old chat cannot claim future work. */
      }
    }
  });
}
