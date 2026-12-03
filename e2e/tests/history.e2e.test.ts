import { describe, expect, it } from "vitest";

import {
  createChannel,
  eventually,
  history,
  http,
  join,
  registerUser,
  sendRest,
  type Message,
} from "../src/client.js";

describe("history", () => {
  it("paginates persisted messages in order", async () => {
    const s = await registerUser("pager");
    const channel = await createChannel(s);
    const total = 25;
    for (let i = 0; i < total; i++) {
      const res = await sendRest(s, channel.id, `message ${String(i).padStart(2, "0")}`);
      expect(res.status).toBe(201);
    }

    const first = await eventually(
      () => history(s, channel.id, "?limit=10"),
      (r) => r.body.messages.at(-1)?.body === `message ${total - 1}`,
    );
    const pages: Message[][] = [first.body.messages];
    let cursor = first.body.olderCursor;
    while (cursor) {
      const page = await history(s, channel.id, `?limit=10&before=${encodeURIComponent(cursor)}`);
      pages.unshift(page.body.messages);
      cursor = page.body.olderCursor;
    }
    expect(pages.map((p) => p.length)).toEqual([5, 10, 10]);
    const bodies = pages.flat().map((m) => m.body);
    expect(bodies).toEqual(
      Array.from({ length: total }, (_, i) => `message ${String(i).padStart(2, "0")}`),
    );
    expect(pages.flat().every((m) => m.author?.id === s.user.id)).toBe(true);

    const oldest = pages[0]![0]!;
    const newer = await history(s, channel.id, `?limit=3&afterId=${oldest.id}`);
    expect(newer.body.messages.map((m) => m.body)).toEqual([
      "message 01",
      "message 02",
      "message 03",
    ]);
    expect(newer.body.newerCursor).not.toBeNull();
  });

  it("edits, reacts to, deletes and searches messages", async () => {
    const alice = await registerUser("alice");
    const bob = await registerUser("bob");
    const channel = await createChannel(alice);
    await join(bob, channel.id);
    const word = `kumquat${Date.now()}`;
    const sent = await sendRest(alice, channel.id, `the ${word} deploy is done`);
    const id = sent.body.message.id;
    await eventually(
      () => history(bob, channel.id),
      (r) => r.body.messages.some((m) => m.id === id),
    );

    const edited = await http<{ message: Message }>("PATCH", `/api/messages/${id}`, {
      token: alice.token,
      body: { body: `the ${word} deploy is done (for real)` },
    });
    expect(edited.status).toBe(200);
    expect(edited.body.message.editedAt).not.toBeNull();
    expect(
      (await http("PATCH", `/api/messages/${id}`, { token: bob.token, body: { body: "nope" } }))
        .status,
    ).toBe(403);
    const edits = await http<{ edits: { previousBody: string }[] }>(
      "GET",
      `/api/messages/${id}/edits`,
      { token: bob.token },
    );
    expect(edits.body.edits.map((e) => e.previousBody)).toEqual([`the ${word} deploy is done`]);

    const thumbs = encodeURIComponent("👍");
    await http("PUT", `/api/messages/${id}/reactions/${thumbs}`, { token: alice.token });
    const reacted = await http<{ reactions: { emoji: string; count: number }[] }>(
      "PUT",
      `/api/messages/${id}/reactions/${thumbs}`,
      { token: bob.token },
    );
    expect(reacted.body.reactions).toEqual([
      { emoji: "👍", count: 2, userIds: [alice.user.id, bob.user.id] },
    ]);

    const found = await http<{ results: { id: string; headline: string }[] }>(
      "GET",
      `/api/search?q=${word}`,
      { token: bob.token },
    );
    expect(found.body.results.map((r) => r.id)).toEqual([id]);
    expect(found.body.results[0]!.headline).toContain(`**${word}**`);

    expect((await http("DELETE", `/api/messages/${id}`, { token: bob.token })).status).toBe(403);
    expect((await http("DELETE", `/api/messages/${id}`, { token: alice.token })).status).toBe(204);
    const after = await history(bob, channel.id);
    const tombstone = after.body.messages.find((m) => m.id === id)!;
    expect(tombstone).toMatchObject({ body: "", reactions: [] });
    expect(tombstone.deletedAt).not.toBeNull();
    const gone = await http<{ results: unknown[] }>("GET", `/api/search?q=${word}`, {
      token: bob.token,
    });
    expect(gone.body.results).toEqual([]);
  });
});
