import type { AddressInfo } from "node:net";

import type { FastifyInstance } from "fastify";
import WebSocket from "ws";

import { buildApp, type AppConfig } from "../../src/app.js";
import { TokenService } from "../../src/auth/tokens.js";
import { FailPolicyModeration } from "../../src/clients/moderation.js";
import type { PublicUser } from "../../src/domain.js";
import type { ServerEvent } from "../../src/protocol.js";
import {
  FakeHistory,
  FakeModeration,
  MemoryBus,
  MemoryChannelRepo,
  MemoryPresence,
  MemoryRateLimiter,
  MemoryUserRepo,
} from "./fakes.js";

export const SECRET = "test-secret-that-is-at-least-32-characters-long";

export type Shared = {
  users: MemoryUserRepo;
  channels: MemoryChannelRepo;
  bus: MemoryBus;
  presence: MemoryPresence;
  history: FakeHistory;
  moderation: FakeModeration;
  rateLimiter: MemoryRateLimiter;
};

export function sharedState(): Shared {
  const users = new MemoryUserRepo();
  return {
    users,
    channels: new MemoryChannelRepo(users),
    bus: new MemoryBus(),
    presence: new MemoryPresence(),
    history: new FakeHistory(),
    moderation: new FakeModeration(),
    rateLimiter: new MemoryRateLimiter(),
  };
}

export type TestApp = {
  app: FastifyInstance;
  url: string;
  shared: Shared;
  close(): Promise<void>;
};

export async function startApp(
  opts: { shared?: Shared; config?: Partial<AppConfig>; failMode?: "open" | "closed" } = {},
): Promise<TestApp> {
  const shared = opts.shared ?? sharedState();
  const config: AppConfig = {
    messageRate: { limit: 50, windowMs: 10_000 },
    loginRate: { limit: 50, windowMs: 60_000 },
    maxConnectionsPerUser: 5,
    heartbeatMs: 60_000,
    typingThrottleMs: 1_000,
    ...opts.config,
  };
  const app = await buildApp({
    config,
    users: shared.users,
    channels: shared.channels,
    history: shared.history,
    stream: shared.history,
    moderation: new FailPolicyModeration(shared.moderation, opts.failMode ?? "closed", () => {}),
    bus: shared.bus,
    rateLimiter: shared.rateLimiter,
    presence: shared.presence,
    tokens: new TokenService(SECRET, 3600),
    checks: { memory: () => Promise.resolve() },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as AddressInfo;
  return { app, url: `http://127.0.0.1:${port}`, shared, close: () => app.close() };
}

export type Session = { token: string; user: PublicUser };

let counter = 0;

export async function register(t: TestApp, username = `user${++counter}`): Promise<Session> {
  const res = await t.app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { username, password: "correct horse battery" },
  });
  if (res.statusCode !== 201) throw new Error(`register failed: ${res.statusCode} ${res.body}`);
  return res.json<Session>();
}

export async function api<T = unknown>(
  t: TestApp,
  session: Session | null,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  url: string,
  payload?: object,
): Promise<{ status: number; body: T }> {
  const res = await t.app.inject({
    method,
    url,
    ...(payload && { payload }),
    headers: session ? { authorization: `Bearer ${session.token}` } : {},
  });
  return { status: res.statusCode, body: (res.body ? res.json() : null) as T };
}

export async function createChannel(t: TestApp, s: Session, name: string, isPrivate = false) {
  const res = await api<{ channel: { id: string } }>(t, s, "POST", "/api/channels", {
    name,
    isPrivate,
  });
  if (res.status !== 201) throw new Error(`create channel failed: ${res.status}`);
  return res.body.channel.id;
}

/** WebSocket test client that buffers events so tests can await them in order. */
export class Client {
  readonly events: ServerEvent[] = [];
  private waiters: { pred: (e: ServerEvent) => boolean; resolve: (e: ServerEvent) => void }[] = [];
  closed: Promise<{ code: number; reason: string }>;

  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data: Buffer) => {
      const event = JSON.parse(data.toString()) as ServerEvent;
      this.events.push(event);
      this.waiters = this.waiters.filter((w) => {
        if (!w.pred(event)) return true;
        w.resolve(event);
        return false;
      });
    });
    this.closed = new Promise((resolve) =>
      ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
    );
  }

  static async connect(t: TestApp, token: string): Promise<Client> {
    const ws = new WebSocket(
      `${t.url.replace("http", "ws")}/ws?token=${encodeURIComponent(token)}`,
    );
    const client = new Client(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    await client.next("hello");
    return client;
  }

  send(frame: unknown) {
    this.ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  next<K extends ServerEvent["type"]>(
    type: K,
    pred: (e: Extract<ServerEvent, { type: K }>) => boolean = () => true,
    timeoutMs = 2000,
  ): Promise<Extract<ServerEvent, { type: K }>> {
    type E = Extract<ServerEvent, { type: K }>;
    const match = (e: ServerEvent): e is E => e.type === type && pred(e as E);
    const existing = this.events.find(match);
    if (existing) {
      this.events.splice(this.events.indexOf(existing), 1);
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${type}`)), timeoutMs);
      this.waiters.push({
        pred: match,
        resolve: (e) => {
          clearTimeout(timer);
          this.events.splice(this.events.indexOf(e), 1);
          resolve(e as E);
        },
      });
    });
  }

  /** Asserts nothing matching arrives within the window. */
  async none(type: ServerEvent["type"], ms = 150): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
    const found = this.events.find((e) => e.type === type);
    if (found) throw new Error(`unexpected ${type}: ${JSON.stringify(found)}`);
  }

  close() {
    this.ws.close();
    return this.closed;
  }
}
