import WebSocket from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CLOSE } from "../../src/routes/ws.js";
import {
  Client,
  api,
  createChannel,
  register,
  sharedState,
  startApp,
  type Session,
  type TestApp,
} from "../support/harness.js";

let t: TestApp;
let alice: Session;
let bob: Session;
let channel: string;
const open: Client[] = [];

async function connect(s: Session, app = t) {
  const c = await Client.connect(app, s.token);
  open.push(c);
  return c;
}

beforeEach(async () => {
  t = await startApp({
    config: { messageRate: { limit: 3, windowMs: 10_000 }, maxConnectionsPerUser: 2 },
  });
  alice = await register(t);
  bob = await register(t);
  channel = await createChannel(t, alice, "general");
  await api(t, bob, "POST", `/api/channels/${channel}/join`);
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
  await t.close();
});

describe("websocket gateway", () => {
  it("rejects connections without a valid token", async () => {
    const ws = new WebSocket(`${t.url.replace("http", "ws")}/ws?token=bad`);
    const status = await new Promise<number>((resolve) =>
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)),
    );
    expect(status).toBe(401);
  });

  it("greets with the user's channels", async () => {
    const c = await Client.connect(t, bob.token);
    open.push(c);
    expect(t.shared.channels.members.get(channel)?.has(bob.user.id)).toBe(true);
    // hello was consumed by connect(); a fresh ping proves the session is live.
    c.send({ type: "ping", ts: 42 });
    expect((await c.next("pong")).ts).toBe(42);
  });

  it("delivers messages between two clients", async () => {
    const a = await connect(alice);
    const b = await connect(bob);
    a.send({ type: "message.send", channelId: channel, body: "hi bob", clientMsgId: "m1" });
    const ack = await a.next("message.ack");
    expect(ack.clientMsgId).toBe("m1");
    const got = await b.next("message.new");
    expect(got.message).toMatchObject({
      id: ack.message.id,
      body: "hi bob",
      author: { username: alice.user.username },
    });
    b.send({ type: "message.send", channelId: channel, body: "hey alice", clientMsgId: "m2" });
    expect(
      (await a.next("message.new", (e) => e.message.body === "hey alice")).message.authorId,
    ).toBe(bob.user.id);
  });

  it("keeps per-connection ordering", async () => {
    const a = await connect(alice);
    const b = await connect(bob);
    for (let i = 0; i < 3; i++)
      a.send({ type: "message.send", channelId: channel, body: `n${i}`, clientMsgId: `c${i}` });
    const bodies = [];
    for (let i = 0; i < 3; i++) bodies.push((await b.next("message.new")).message.body);
    expect(bodies).toEqual(["n0", "n1", "n2"]);
  });

  it("rejects blocked messages without delivering them", async () => {
    const a = await connect(alice);
    const b = await connect(bob);
    a.send({ type: "message.send", channelId: channel, body: "BLOCKME", clientMsgId: "x" });
    const rejected = await a.next("message.rejected");
    expect(rejected).toMatchObject({ clientMsgId: "x", code: "blocked" });
    expect(rejected.reasons?.[0]?.rule).toBe("custom.test");
    await b.none("message.new");
  });

  it("reports rate limiting with retryAfter", async () => {
    const a = await connect(alice);
    for (let i = 0; i < 4; i++)
      a.send({ type: "message.send", channelId: channel, body: `r${i}`, clientMsgId: `r${i}` });
    const rejected = await a.next("message.rejected");
    expect(rejected.code).toBe("rate_limited");
    expect(rejected.retryAfterMs).toBeGreaterThan(0);
  });

  it("rejects sends to channels the user is not in", async () => {
    const carol = await register(t);
    const c = await connect(carol);
    c.send({ type: "message.send", channelId: channel, body: "let me in", clientMsgId: "z" });
    expect((await c.next("message.rejected")).code).toBe("not_member");
  });

  it("reports invalid frames", async () => {
    const a = await connect(alice);
    a.send("{not json");
    expect((await a.next("error")).code).toBe("invalid_json");
    a.send({ type: "dance" });
    expect((await a.next("error")).code).toBe("invalid_frame");
    a.send({ type: "message.send", channelId: channel, body: "   ", clientMsgId: "empty" });
    expect(await a.next("message.rejected")).toMatchObject({
      clientMsgId: "empty",
      code: "invalid",
    });
  });

  it("broadcasts typing to others, throttled", async () => {
    const a = await connect(alice);
    const b = await connect(bob);
    a.send({ type: "typing", channelId: channel });
    a.send({ type: "typing", channelId: channel });
    const typing = await b.next("typing");
    expect(typing.user.id).toBe(alice.user.id);
    await b.none("typing");
    await a.none("typing");
  });

  it("announces presence changes to channel peers", async () => {
    const b = await connect(bob);
    const a = await connect(alice);
    expect(await b.next("presence")).toEqual({
      type: "presence",
      userId: alice.user.id,
      status: "online",
    });
    const members = await api<{ members: { id: string; online: boolean }[] }>(
      t,
      bob,
      "GET",
      `/api/channels/${channel}/members`,
    );
    expect(members.body.members.every((m) => m.online)).toBe(true);
    await a.close();
    expect(await b.next("presence")).toEqual({
      type: "presence",
      userId: alice.user.id,
      status: "offline",
    });
  });

  it("only goes offline when the last connection closes", async () => {
    const b = await connect(bob);
    const a1 = await connect(alice);
    const a2 = await connect(alice);
    await b.next("presence");
    await a1.close();
    await b.none("presence");
    await a2.close();
    expect((await b.next("presence")).status).toBe("offline");
  });

  it("limits connections per user", async () => {
    await connect(alice);
    await connect(alice);
    const ws = new WebSocket(`${t.url.replace("http", "ws")}/ws?token=${alice.token}`);
    const code = await new Promise<number>((resolve) => ws.on("close", (c) => resolve(c)));
    expect(code).toBe(CLOSE.tooManyConnections);
  });

  it("subscribes live connections when the user joins a channel", async () => {
    const b = await connect(bob);
    const other = await createChannel(t, alice, "later");
    await api(t, bob, "POST", `/api/channels/${other}/join`);
    expect((await b.next("channel.joined")).channel.id).toBe(other);
    await api(t, alice, "POST", `/api/channels/${other}/messages`, { body: "welcome" });
    expect((await b.next("message.new")).message.channelId).toBe(other);
    await api(t, bob, "POST", `/api/channels/${other}/leave`);
    expect((await b.next("channel.left")).channelId).toBe(other);
    await api(t, alice, "POST", `/api/channels/${other}/messages`, { body: "gone?" });
    await b.none("message.new");
  });

  it("pushes edits, deletions and reactions", async () => {
    const b = await connect(bob);
    const sent = await api<{ message: { id: string } }>(
      t,
      alice,
      "POST",
      `/api/channels/${channel}/messages`,
      { body: "v1" },
    );
    const id = sent.body.message.id;
    await b.next("message.new");
    await api(t, alice, "PATCH", `/api/messages/${id}`, { body: "v2" });
    expect((await b.next("message.updated")).message.body).toBe("v2");
    await api(t, alice, "PUT", `/api/messages/${id}/reactions/${encodeURIComponent("🎉")}`);
    expect((await b.next("reaction.updated")).reactions[0]?.emoji).toBe("🎉");
    await api(t, alice, "DELETE", `/api/messages/${id}`);
    expect((await b.next("message.deleted")).messageId).toBe(id);
  });

  it("backfills missed messages on sync after reconnect", async () => {
    const b1 = await connect(bob);
    const a = await connect(alice);
    a.send({ type: "message.send", channelId: channel, body: "seen", clientMsgId: "s" });
    const seen = await b1.next("message.new");
    await b1.close();
    for (const body of ["missed 1", "missed 2"]) {
      a.send({ type: "message.send", channelId: channel, body, clientMsgId: body });
      await a.next("message.ack");
    }
    const b2 = await connect(bob);
    b2.send({ type: "sync", channels: [{ channelId: channel, lastMessageId: seen.message.id }] });
    const fill = await b2.next("backfill");
    expect(fill.messages.map((m) => m.body)).toEqual(["missed 1", "missed 2"]);
    expect(fill.hasMore).toBe(false);
    expect(fill.messages[0]!.author?.id).toBe(alice.user.id);
  });

  it("reports backfill problems per channel", async () => {
    const b = await connect(bob);
    const foreign = crypto.randomUUID();
    b.send({
      type: "sync",
      channels: [
        { channelId: foreign },
        { channelId: channel, lastMessageId: crypto.randomUUID() },
      ],
    });
    expect(await b.next("backfill")).toMatchObject({ channelId: foreign, error: "not_member" });
    expect(await b.next("backfill")).toMatchObject({ channelId: channel, error: "not_found" });
  });

  it("fans out across gateway instances sharing a bus", async () => {
    const shared = sharedState();
    const one = await startApp({ shared });
    const two = await startApp({ shared });
    try {
      const x = await register(one);
      const y = await register(two);
      const ch = await createChannel(one, x, "cluster");
      await api(two, y, "POST", `/api/channels/${ch}/join`);
      const cx = await connect(x, one);
      const cy = await connect(y, two);
      cx.send({ type: "message.send", channelId: ch, body: "across", clientMsgId: "q" });
      expect((await cy.next("message.new")).message.body).toBe("across");
      await Promise.all([cx.close(), cy.close()]);
    } finally {
      await Promise.all([one.close(), two.close()]);
    }
  });

  it("closes sockets on shutdown", async () => {
    const solo = await startApp();
    const s = await register(solo);
    const c = await Client.connect(solo, s.token);
    await solo.close();
    expect((await c.closed).code).toBe(CLOSE.shutdown);
  });
});
