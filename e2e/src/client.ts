import WebSocket from "ws";

import { BASE_URL, WS_URL } from "./env.js";

export type User = { id: string; username: string; displayName: string };
export type Session = { token: string; user: User };
export type Reaction = { emoji: string; count: number; userIds: string[] };
export type Message = {
  id: string;
  channelId: string;
  authorId: string;
  author: User | null;
  body: string;
  flagged: boolean;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
  reactions: Reaction[];
};
export type Event = { type: string } & Record<string, unknown>;

export const uniq = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

export async function http<T = unknown>(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(BASE_URL + path, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

export async function registerUser(prefix = "user"): Promise<Session> {
  const res = await http<Session>("POST", "/api/auth/register", {
    body: { username: uniq(prefix), password: "e2e-password-123" },
  });
  if (res.status !== 201)
    throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function createChannel(owner: Session, opts: { isPrivate?: boolean } = {}) {
  const res = await http<{ channel: { id: string; name: string } }>("POST", "/api/channels", {
    token: owner.token,
    body: { name: uniq("e2e"), isPrivate: opts.isPrivate ?? false },
  });
  if (res.status !== 201) throw new Error(`create channel failed: ${res.status}`);
  return res.body.channel;
}

export async function join(s: Session, channelId: string) {
  const res = await http("POST", `/api/channels/${channelId}/join`, { token: s.token });
  if (res.status !== 200) throw new Error(`join failed: ${res.status}`);
}

export async function sendRest(s: Session, channelId: string, body: string) {
  return http<{ message: Message; error?: { code: string } }>(
    "POST",
    `/api/channels/${channelId}/messages`,
    {
      token: s.token,
      body: { body },
    },
  );
}

export async function history(s: Session, channelId: string, query = "") {
  return http<{ messages: Message[]; olderCursor: string | null; newerCursor: string | null }>(
    "GET",
    `/api/channels/${channelId}/messages${query}`,
    { token: s.token },
  );
}

/** Persistence is asynchronous (Redis stream to history), so reads poll until they converge. */
export async function eventually<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  for (;;) {
    last = await fn();
    if (ok(last)) return last;
    if (Date.now() > deadline)
      throw new Error(`condition not met in ${timeoutMs}ms: ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export class ChatClient {
  readonly events: Event[] = [];
  private waiters: { match: (e: Event) => boolean; resolve: (e: Event) => void }[] = [];
  readonly closed: Promise<number>;
  hello!: Event;

  private constructor(private readonly ws: WebSocket) {
    ws.on("message", (data: Buffer) => {
      const event = JSON.parse(data.toString()) as Event;
      const i = this.waiters.findIndex((w) => w.match(event));
      if (i >= 0) this.waiters.splice(i, 1)[0]!.resolve(event);
      else this.events.push(event);
    });
    this.closed = new Promise((resolve) => ws.on("close", (code) => resolve(code)));
  }

  static async connect(s: Session): Promise<ChatClient> {
    const ws = new WebSocket(`${WS_URL}?token=${encodeURIComponent(s.token)}`);
    const client = new ChatClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    client.hello = await client.next("hello");
    return client;
  }

  send(frame: object) {
    this.ws.send(JSON.stringify(frame));
  }

  next(type: string, pred: (e: Event) => boolean = () => true, timeoutMs = 5000): Promise<Event> {
    const match = (e: Event) => e.type === type && pred(e);
    const i = this.events.findIndex(match);
    if (i >= 0) return Promise.resolve(this.events.splice(i, 1)[0]!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.resolve !== done);
        reject(
          new Error(`timed out waiting for ${type}; buffered: ${JSON.stringify(this.events)}`),
        );
      }, timeoutMs);
      const done = (e: Event) => {
        clearTimeout(timer);
        resolve(e);
      };
      this.waiters.push({ match, resolve: done });
    });
  }

  async none(type: string, pred: (e: Event) => boolean = () => true, ms = 500) {
    await new Promise((r) => setTimeout(r, ms));
    const found = this.events.find((e) => e.type === type && pred(e));
    if (found) throw new Error(`unexpected ${type}: ${JSON.stringify(found)}`);
  }

  close() {
    this.ws.close();
    return this.closed;
  }
}
