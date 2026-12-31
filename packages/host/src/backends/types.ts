import type { Session } from "../types.js";
import type { TerminalSnapshot } from "../platform/tmux-display.js";

export type SpawnRequest = {
  session: Session;
  executable: string;
  args: string[];
  env: Record<string, string>;
  /**
   * SWITCHBOARD_MCP_TOKEN for a Bridge task launch. Kept out of argv and the tmux protocol: the
   * tmux backend writes it to the gate's private file and the start script exports it, along with
   * the ready-made SWITCHBOARD_MCP_AUTHORIZATION header value.
   */
  mcpToken?: string;
  /**
   * Limits on everything the session runs together, which includes what it writes to a tmpfs.
   * A session with limits also gets a smaller share of a busy CPU.
   */
  limits?: { memoryGB: number; tasks: number };
};

/** PTY ownership differs from attachment ownership on persistent backends. */
export interface SessionHandle {
  readonly pid: number;
  onData(callback: (bytes: Buffer) => void): void;
  onExit(callback: (exitCode: number | null) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  snapshot?(): Promise<TerminalSnapshot>;
  signal(force: boolean): void;
  /** Release only the daemon's transport, never the persistent workload. */
  disconnect(): void;
}

export interface SessionBackend {
  readonly name: "direct" | "tmux";
  readonly persistent: boolean;
  create(request: SpawnRequest): SessionHandle;
  recover?(): { session: Session; handle: SessionHandle }[];
  /**
   * The terminal title the workload has set for itself, when the backend tracks one.
   * Cosmetic and optional: a backend that does not know simply omits this.
   */
  displayTitle?(sessionId: string): string | undefined;
  save?(session: Session): void;
  forget?(id: string): void;
  close?(): void;
}
