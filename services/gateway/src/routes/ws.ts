import { randomUUID } from "node:crypto";

import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { WebSocket } from "ws";

import type { TokenService } from "../auth/tokens.js";
import type { Config } from "../config.js";
import type { PublicUser } from "../domain.js";
import { resolveUser } from "../http.js";
import { clientFrameSchema, type ClientFrame } from "../protocol.js";
import type { EventBus } from "../realtime/bus.js";
import { Connection, type Hub } from "../realtime/hub.js";
import type { Presence } from "../realtime/presence.js";
import { TypingThrottle } from "../realtime/typing.js";
import type { ChannelRepo, UserRepo } from "../repos/types.js";
import type { MessageService } from "../services/messages.js";

export const CLOSE = {
  unauthorized: 4401,
  tooManyConnections: 4429,
  flood: 4408,
  shutdown: 1001,
} as const;

const MAX_FRAME_BYTES = 16 * 1024;
const FLOOD_WINDOW_MS = 10_000;
const FLOOD_MAX_FRAMES = 120;
const BACKFILL_LIMIT = 100;

type WsDeps = {
  hub: Hub;
  bus: EventBus;
  presence: Presence;
  tokens: TokenService;
  users: UserRepo;
  channels: ChannelRepo;
  messages: MessageService;
  config: Pick<Config, "maxConnectionsPerUser" | "heartbeatMs" | "typingThrottleMs">;
};

export function wsRoutes(app: FastifyInstance, deps: WsDeps) {
  const typing = new TypingThrottle(deps.config.typingThrottleMs);

  app.get<{ Querystring: { token?: string } }>(
    "/ws",
    {
      websocket: true,
      // Browsers cannot set headers on WebSocket upgrades, so the token rides in the query string.
      preValidation: async (req, reply) => {
        req.user = await resolveUser(deps.tokens, deps.users, req.query.token ?? null);
        if (!req.user) {
          await reply
            .status(401)
            .send({ error: { code: "unauthorized", message: "invalid token" } });
        }
      },
    },
    (socket, req) => {
      const user = req.user!;
      if (deps.hub.connectionsOf(user.id) >= deps.config.maxConnectionsPerUser) {
        socket.close(CLOSE.tooManyConnections, "too many connections");
        return;
      }
      new Session(socket, user, deps, typing, req.log).start();
    },
  );
}

class Session {
  private readonly conn: Connection;
  private queue: Promise<void> = Promise.resolve();
  private heartbeat: NodeJS.Timeout | undefined;
  private alive = true;
  private frames = 0;
  private windowStart = Date.now();
  private closed = false;

  constructor(
    private readonly socket: WebSocket,
    private readonly user: PublicUser,
    private readonly deps: WsDeps,
    private readonly typing: TypingThrottle,
    private readonly log: FastifyBaseLogger,
  ) {
    this.conn = new Connection(randomUUID(), user, socket);
  }

  start() {
    // Listeners attach synchronously so frames sent right after the upgrade are queued, not lost.
    this.socket.on("message", (data, isBinary) => this.onFrame(data, isBinary));
    this.socket.on("pong", () => (this.alive = true));
    this.socket.on("close", () => this.enqueue(() => this.teardown()));
    this.socket.on("error", (err) => this.log.debug({ err }, "websocket error"));
    this.enqueue(() => this.setup());
  }

  private enqueue(task: () => Promise<void>) {
    // Frames from one client are handled strictly in order.
    this.queue = this.queue.then(task).catch((err: unknown) => {
      this.log.error({ err }, "websocket task failed");
      this.conn.send({ type: "error", code: "internal", message: "internal error" });
    });
  }

  private async setup() {
    const channelIds = await this.deps.channels.channelIdsOf(this.user.id);
    if (this.closed) return;
    this.deps.hub.add(this.conn, channelIds);
    const cameOnline = await this.deps.presence.connect(this.user.id, this.conn.id);
    if (cameOnline) {
      await this.deps.bus.publish({
        kind: "presence",
        userId: this.user.id,
        status: "online",
        channelIds,
      });
    }
    this.conn.send({ type: "hello", connectionId: this.conn.id, user: this.user, channelIds });
    this.heartbeat = setInterval(() => this.beat(), this.deps.config.heartbeatMs);
    this.heartbeat.unref();
  }

  private beat() {
    if (!this.alive) {
      this.socket.terminate();
      return;
    }
    this.alive = false;
    this.socket.ping();
    this.deps.presence.heartbeat(this.user.id, this.conn.id).catch((err: unknown) => {
      this.log.warn({ err }, "presence heartbeat failed");
    });
  }

  private async teardown() {
    this.closed = true;
    clearInterval(this.heartbeat);
    const channelIds = [...this.conn.channels];
    this.deps.hub.remove(this.conn);
    const wentOffline = await this.deps.presence.disconnect(this.user.id, this.conn.id);
    if (wentOffline) {
      await this.deps.bus.publish({
        kind: "presence",
        userId: this.user.id,
        status: "offline",
        channelIds,
      });
    }
  }

  private onFrame(data: unknown, isBinary: boolean) {
    const now = Date.now();
    if (now - this.windowStart > FLOOD_WINDOW_MS) {
      this.windowStart = now;
      this.frames = 0;
    }
    if (++this.frames > FLOOD_MAX_FRAMES) {
      this.socket.close(CLOSE.flood, "too many frames");
      return;
    }
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    if (isBinary || raw.length > MAX_FRAME_BYTES) {
      this.conn.send({
        type: "error",
        code: "invalid_frame",
        message: "frames must be JSON text under 16KiB",
      });
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw.toString("utf8"));
    } catch {
      this.conn.send({ type: "error", code: "invalid_json", message: "frame is not valid JSON" });
      return;
    }
    const parsed = clientFrameSchema.safeParse(json);
    if (!parsed.success) {
      const clientMsgId = (json as { clientMsgId?: unknown } | null)?.clientMsgId;
      if (
        (json as { type?: unknown } | null)?.type === "message.send" &&
        typeof clientMsgId === "string"
      ) {
        this.conn.send({
          type: "message.rejected",
          clientMsgId,
          code: "invalid",
          message: parsed.error.issues[0]?.message ?? "invalid message",
        });
        return;
      }
      this.conn.send({
        type: "error",
        code: "invalid_frame",
        message: parsed.error.issues[0]?.message ?? "invalid frame",
      });
      return;
    }
    this.enqueue(() => this.handle(parsed.data));
  }

  private async handle(frame: ClientFrame) {
    switch (frame.type) {
      case "ping":
        this.conn.send({ type: "pong", ts: frame.ts ?? Date.now() });
        return;
      case "typing":
        if (!this.conn.channels.has(frame.channelId)) return;
        if (!this.typing.allow(this.user.id, frame.channelId)) return;
        await this.deps.bus.publish({
          kind: "channel",
          channelId: frame.channelId,
          event: { type: "typing", channelId: frame.channelId, user: this.user },
          exceptUserId: this.user.id,
        });
        return;
      case "message.send": {
        const result = await this.deps.messages.send(this.user, frame.channelId, frame.body);
        if (result.ok) {
          this.conn.send({
            type: "message.ack",
            clientMsgId: frame.clientMsgId,
            message: result.message,
          });
        } else {
          this.conn.send({
            type: "message.rejected",
            clientMsgId: frame.clientMsgId,
            code: result.code,
            message: result.message,
            ...(result.reasons && { reasons: result.reasons }),
            ...(result.retryAfterMs !== undefined && { retryAfterMs: result.retryAfterMs }),
          });
        }
        return;
      }
      case "sync":
        for (const { channelId, lastMessageId } of frame.channels) {
          await this.backfill(channelId, lastMessageId);
        }
        return;
    }
  }

  private async backfill(channelId: string, lastMessageId: string | undefined) {
    if (!this.conn.channels.has(channelId)) {
      this.conn.send({
        type: "backfill",
        channelId,
        messages: [],
        hasMore: false,
        error: "not_member",
      });
      return;
    }
    try {
      const page = await this.deps.messages.backfill(
        this.user,
        channelId,
        lastMessageId,
        BACKFILL_LIMIT,
      );
      const hasMore = lastMessageId ? page.newerCursor !== null : false;
      this.conn.send({ type: "backfill", channelId, messages: page.messages, hasMore });
    } catch (err) {
      const code = err instanceof Error && "code" in err ? String(err.code) : "internal";
      this.conn.send({ type: "backfill", channelId, messages: [], hasMore: false, error: code });
    }
  }
}
