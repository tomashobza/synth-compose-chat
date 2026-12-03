import { afterEach, describe, expect, it } from "vitest";

import { ChatClient, createChannel, http, join, registerUser } from "../src/client.js";

const clients: ChatClient[] = [];
async function connect(...args: Parameters<typeof ChatClient.connect>) {
  const c = await ChatClient.connect(...args);
  clients.push(c);
  return c;
}
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

describe("real-time messaging", () => {
  it("exchanges messages between two WebSocket clients", async () => {
    const alice = await registerUser("alice");
    const bob = await registerUser("bob");
    const channel = await createChannel(alice);
    await join(bob, channel.id);

    const a = await connect(alice);
    const b = await connect(bob);
    expect(b.hello.channelIds).toContain(channel.id);

    a.send({
      type: "message.send",
      channelId: channel.id,
      body: "hello from alice",
      clientMsgId: "a1",
    });
    const ack = await a.next("message.ack");
    const received = await b.next(
      "message.new",
      (e) => (e.message as { body: string }).body === "hello from alice",
    );
    expect(received.message).toMatchObject({
      id: (ack.message as { id: string }).id,
      authorId: alice.user.id,
    });

    b.send({ type: "message.send", channelId: channel.id, body: "hi alice", clientMsgId: "b1" });
    const reply = await a.next(
      "message.new",
      (e) => (e.message as { body: string }).body === "hi alice",
    );
    expect((reply.message as { author: { username: string } }).author.username).toBe(
      bob.user.username,
    );
  });

  it("delivers typing indicators and presence", async () => {
    const alice = await registerUser("alice");
    const bob = await registerUser("bob");
    const channel = await createChannel(alice);
    await join(bob, channel.id);

    const b = await connect(bob);
    const a = await connect(alice);
    expect(await b.next("presence", (e) => e.userId === alice.user.id)).toMatchObject({
      status: "online",
    });

    a.send({ type: "typing", channelId: channel.id });
    expect((await b.next("typing")).user).toMatchObject({ id: alice.user.id });

    const members = await http<{ members: { id: string; online: boolean }[] }>(
      "GET",
      `/api/channels/${channel.id}/members`,
      { token: bob.token },
    );
    expect(members.body.members.every((m) => m.online)).toBe(true);

    await a.close();
    expect(await b.next("presence", (e) => e.userId === alice.user.id)).toMatchObject({
      status: "offline",
    });
  });

  it("subscribes open sockets to channels joined later", async () => {
    const alice = await registerUser("alice");
    const bob = await registerUser("bob");
    const channel = await createChannel(alice);
    const b = await connect(bob);
    await join(bob, channel.id);
    expect(((await b.next("channel.joined")).channel as { id: string }).id).toBe(channel.id);
    await http("POST", `/api/channels/${channel.id}/messages`, {
      token: alice.token,
      body: { body: "welcome bob" },
    });
    expect(((await b.next("message.new")).message as { body: string }).body).toBe("welcome bob");
  });

  it("rate limits bursts from one user", async () => {
    const spammer = await registerUser("spammer");
    const channel = await createChannel(spammer);
    const c = await connect(spammer);
    for (let i = 0; i < 35; i++) {
      c.send({
        type: "message.send",
        channelId: channel.id,
        body: `burst ${i}`,
        clientMsgId: `r${i}`,
      });
    }
    const rejected = await c.next("message.rejected", (e) => e.code === "rate_limited");
    expect(rejected.retryAfterMs).toBeGreaterThan(0);
  });
});
