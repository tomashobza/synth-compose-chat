import { afterEach, describe, expect, it } from "vitest";

import { ChatClient, createChannel, join, registerUser, sendRest } from "../src/client.js";

const clients: ChatClient[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

describe("moderation", () => {
  it("blocks a message before anyone receives it", async () => {
    const alice = await registerUser("alice");
    const bob = await registerUser("bob");
    const channel = await createChannel(alice);
    await join(bob, channel.id);
    const a = await ChatClient.connect(alice);
    const b = await ChatClient.connect(bob);
    clients.push(a, b);

    a.send({
      type: "message.send",
      channelId: channel.id,
      body: "free stuff at https://malware.test/download",
      clientMsgId: "bad",
    });
    const rejected = await a.next("message.rejected");
    expect(rejected).toMatchObject({ clientMsgId: "bad", code: "blocked" });
    expect((rejected.reasons as { rule: string }[]).map((r) => r.rule)).toContain(
      "links.blocked_domain",
    );
    await b.none("message.new");

    a.send({
      type: "message.send",
      channelId: channel.id,
      body: "sorry, normal message",
      clientMsgId: "ok",
    });
    expect(((await b.next("message.new")).message as { body: string }).body).toBe(
      "sorry, normal message",
    );
  });

  it("masks profanity and flags shortened links", async () => {
    const s = await registerUser("mod");
    const channel = await createChannel(s);
    const masked = await sendRest(s, channel.id, "well damn, the build broke");
    expect(masked.status).toBe(201);
    expect(masked.body.message.body).toBe("well d***, the build broke");

    const flagged = await sendRest(s, channel.id, "details at bit.ly/xyz");
    expect(flagged.body.message.flagged).toBe(true);

    const card = await sendRest(s, channel.id, "my card 4111 1111 1111 1111");
    expect(card.status).toBe(422);
    expect(card.body.error?.code).toBe("blocked");
  });
});
