import type { ClientFrame, ServerEvent } from "./types";

export type SocketStatus = "connecting" | "open" | "reconnecting" | "closed";

type WebSocketLike = {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  send(data: string): void;
  close(code?: number): void;
};

export type SocketOptions = {
  url: string;
  token: string;
  onEvent: (event: ServerEvent) => void;
  onStatus?: (status: SocketStatus) => void;
  /** Last message id seen per channel, used to request a backfill after reconnecting. */
  cursors: () => { channelId: string; lastMessageId?: string }[];
  create?: (url: string) => WebSocketLike;
  setTimer?: (fn: () => void, ms: number) => unknown;
  random?: () => number;
};

// Close codes the gateway uses for conditions a retry will not fix.
const FATAL_CODES = new Set([4401, 4429]);

/** WebSocket wrapper with jittered exponential backoff and catch-up on reconnect. */
export class ChatSocket {
  private ws: WebSocketLike | null = null;
  private attempts = 0;
  private stopped = false;
  private hasConnected = false;
  private readonly outbox: ClientFrame[] = [];

  constructor(private readonly opts: SocketOptions) {}

  start() {
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    this.ws?.close(1000);
    this.opts.onStatus?.("closed");
  }

  /** Frames sent while disconnected are queued and flushed on the next open. */
  send(frame: ClientFrame) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(frame));
    else if (frame.type === "message.send") this.outbox.push(frame);
  }

  backoffMs(attempt: number): number {
    const base = Math.min(30_000, 500 * 2 ** attempt);
    return base / 2 + (this.opts.random ?? Math.random)() * (base / 2);
  }

  private open() {
    const create =
      this.opts.create ?? ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
    this.opts.onStatus?.(this.hasConnected ? "reconnecting" : "connecting");
    const ws = create(`${this.opts.url}?token=${encodeURIComponent(this.opts.token)}`);
    this.ws = ws;
    ws.onopen = () => {
      this.attempts = 0;
      this.opts.onStatus?.("open");
      if (this.hasConnected) {
        ws.send(
          JSON.stringify({ type: "sync", channels: this.opts.cursors() } satisfies ClientFrame),
        );
      }
      this.hasConnected = true;
      for (const frame of this.outbox.splice(0)) ws.send(JSON.stringify(frame));
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        this.opts.onEvent(JSON.parse(ev.data) as ServerEvent);
      } catch {
        // Ignore malformed frames rather than tearing down the connection.
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.stopped || FATAL_CODES.has(ev.code)) {
        this.opts.onStatus?.("closed");
        return;
      }
      const delay = this.backoffMs(this.attempts++);
      this.opts.onStatus?.("reconnecting");
      (this.opts.setTimer ?? setTimeout)(() => {
        if (!this.stopped) this.open();
      }, delay);
    };
  }
}
