import { describe, expect, it } from "vitest";

import {
  ChatClient,
  createChannel,
  eventually,
  history,
  join,
  registerUser,
  sendRest,
  type Message,
} from "../src/client.js";

describe("reconnect", () => {
  it("backfills messages missed while disconnected", async () => {
    const alice = await registerUser("alice");
    const bob = await registerUser("bob");
    const channel = await createChannel(alice);
    await join(bob, channel.id);

    const first = await ChatClient.connect(bob);
    const seen = await sendRest(alice, channel.id, "before the outage");
    const lastSeen = (await first.next("message.new")).message as Message;
    expect(lastSeen.id).toBe(seen.body.message.id);
    await first.close();

    for (const body of ["missed one", "missed two", "missed three"])
      await sendRest(alice, channel.id, body);
    await eventually(
      () => history(alice, channel.id),
      (r) => r.body.messages.length === 4,
    );

    const second = await ChatClient.connect(bob);
    try {
      second.send({
        type: "sync",
        channels: [{ channelId: channel.id, lastMessageId: lastSeen.id }],
      });
      const backfill = await second.next("backfill");
      expect(backfill.error).toBeUndefined();
      expect((backfill.messages as Message[]).map((m) => m.body)).toEqual([
        "missed one",
        "missed two",
        "missed three",
      ]);
      expect(backfill.hasMore).toBe(false);

      await sendRest(alice, channel.id, "live again");
      expect(((await second.next("message.new")).message as Message).body).toBe("live again");
    } finally {
      await second.close();
    }
  });
});
