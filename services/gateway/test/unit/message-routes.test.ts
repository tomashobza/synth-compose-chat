import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { MessageView } from "../../src/domain.js";
import {
  api,
  createChannel,
  register,
  startApp,
  type Session,
  type TestApp,
} from "../support/harness.js";

let t: TestApp;
let alice: Session;
let bob: Session;
let channel: string;

async function send(s: Session, body: string, ch = channel) {
  return api<{ message: MessageView; error: { code: string; details: { reasons?: unknown[] } } }>(
    t,
    s,
    "POST",
    `/api/channels/${ch}/messages`,
    { body },
  );
}

beforeEach(async () => {
  t = await startApp({ config: { messageRate: { limit: 5, windowMs: 10_000 } } });
  alice = await register(t);
  bob = await register(t);
  channel = await createChannel(t, alice, "general");
  await api(t, bob, "POST", `/api/channels/${channel}/join`);
});
afterEach(() => t.close());

describe("sending over REST", () => {
  it("stores the message and fans it out", async () => {
    const res = await send(alice, "hello");
    expect(res.status).toBe(201);
    expect(res.body.message).toMatchObject({
      body: "hello",
      flagged: false,
      author: { id: alice.user.id },
    });
    expect(t.shared.history.messages).toHaveLength(1);
    expect(t.shared.bus.published.at(-1)).toMatchObject({
      kind: "channel",
      event: { type: "message.new" },
    });
  });

  it("applies moderation verdicts", async () => {
    expect((await send(alice, "well darn")).body.message.body).toBe("well d***");
    expect((await send(alice, "FLAGME please")).body.message.flagged).toBe(true);
    const blocked = await send(alice, "BLOCKME now");
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.code).toBe("blocked");
    expect(blocked.body.error.details.reasons).toHaveLength(1);
    expect(t.shared.history.messages).toHaveLength(2);
  });

  it("rejects non-members and bad bodies", async () => {
    const carol = await register(t);
    expect((await send(carol, "hi")).status).toBe(403);
    expect((await send(alice, "   ")).status).toBe(400);
    expect((await send(alice, "x".repeat(4001))).status).toBe(400);
  });

  it("rate limits per user", async () => {
    for (let i = 0; i < 5; i++) expect((await send(alice, `m${i}`)).status).toBe(201);
    const limited = await send(alice, "one too many");
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("rate_limited");
    expect((await send(bob, "bob is fine")).status).toBe(201);
  });

  it("fails closed when moderation is down", async () => {
    t.shared.moderation.down = true;
    const res = await send(alice, "hello?");
    expect(res.status).toBe(503);
    expect(t.shared.history.messages).toHaveLength(0);
  });
});

describe("fail-open moderation", () => {
  it("lets messages through unmoderated", async () => {
    const open = await startApp({ failMode: "open" });
    try {
      const s = await register(open);
      const ch = await createChannel(open, s, "open");
      open.shared.moderation.down = true;
      const res = await api<{ message: MessageView }>(
        open,
        s,
        "POST",
        `/api/channels/${ch}/messages`,
        { body: "darn" },
      );
      expect(res.status).toBe(201);
      expect(res.body.message.body).toBe("darn");
    } finally {
      await open.close();
    }
  });
});

describe("history", () => {
  it("pages through messages with authors attached", async () => {
    for (let i = 1; i <= 4; i++) await send(i % 2 ? alice : bob, `m${i}`);
    const first = await api<{ messages: MessageView[]; olderCursor: string | null }>(
      t,
      bob,
      "GET",
      `/api/channels/${channel}/messages?limit=3`,
    );
    expect(first.body.messages.map((m) => m.body)).toEqual(["m2", "m3", "m4"]);
    expect(first.body.messages[0]!.author?.username).toBe(bob.user.username);
    const older = await api<{ messages: MessageView[] }>(
      t,
      bob,
      "GET",
      `/api/channels/${channel}/messages?limit=3&before=${first.body.olderCursor}`,
    );
    expect(older.body.messages.map((m) => m.body)).toEqual(["m1"]);
  });

  it("validates paging parameters", async () => {
    expect((await api(t, bob, "GET", `/api/channels/${channel}/messages?limit=0`)).status).toBe(
      400,
    );
    expect(
      (await api(t, bob, "GET", `/api/channels/${channel}/messages?before=a&after=b`)).status,
    ).toBe(400);
  });

  it("surfaces history outages as 503", async () => {
    t.shared.history.down = true;
    const res = await api<{ error: { code: string } }>(
      t,
      bob,
      "GET",
      `/api/channels/${channel}/messages`,
    );
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("upstream_unavailable");
  });
});

describe("edits, deletes and reactions", () => {
  let id: string;
  beforeEach(async () => {
    id = (await send(alice, "frist")).body.message.id;
  });

  it("lets authors edit, re-running moderation", async () => {
    const res = await api<{ message: MessageView }>(t, alice, "PATCH", `/api/messages/${id}`, {
      body: "first darn",
    });
    expect(res.body.message).toMatchObject({ body: "first d***", author: { id: alice.user.id } });
    expect(res.body.message.editedAt).not.toBeNull();
    expect((await api(t, alice, "PATCH", `/api/messages/${id}`, { body: "BLOCKME" })).status).toBe(
      422,
    );
    expect((await api(t, bob, "PATCH", `/api/messages/${id}`, { body: "mine" })).status).toBe(403);
    const edits = await api<{ edits: { previousBody: string }[] }>(
      t,
      bob,
      "GET",
      `/api/messages/${id}/edits`,
    );
    expect(edits.body.edits.map((e) => e.previousBody)).toEqual(["frist"]);
  });

  it("lets authors and owners delete, others not", async () => {
    const bobs = (await send(bob, "bob says")).body.message.id;
    expect((await api(t, bob, "DELETE", `/api/messages/${id}`)).status).toBe(403);
    expect((await api(t, alice, "DELETE", `/api/messages/${bobs}`)).status).toBe(204);
    expect((await api(t, alice, "DELETE", `/api/messages/${bobs}`)).status).toBe(204);
    const deletes = t.shared.bus.published.filter(
      (e) => e.kind === "channel" && e.event.type === "message.deleted",
    );
    expect(deletes).toHaveLength(1);
    expect((await api(t, bob, "PATCH", `/api/messages/${bobs}`, { body: "undo" })).status).toBe(
      409,
    );
  });

  it("adds and removes reactions", async () => {
    const enc = encodeURIComponent("👍");
    await api(t, alice, "PUT", `/api/messages/${id}/reactions/${enc}`);
    const res = await api<{ reactions: { count: number }[] }>(
      t,
      bob,
      "PUT",
      `/api/messages/${id}/reactions/${enc}`,
    );
    expect(res.body.reactions[0]!.count).toBe(2);
    const after = await api<{ reactions: unknown[] }>(
      t,
      bob,
      "DELETE",
      `/api/messages/${id}/reactions/${enc}`,
    );
    expect(after.body.reactions).toHaveLength(1);
    expect((await api(t, bob, "PUT", `/api/messages/${id}/reactions/a%20b`)).status).toBe(400);
  });

  it("hides messages in channels you cannot see", async () => {
    const carol = await register(t);
    expect((await api(t, carol, "PATCH", `/api/messages/${id}`, { body: "x" })).status).toBe(403);
    expect((await api(t, carol, "GET", `/api/messages/${crypto.randomUUID()}/edits`)).status).toBe(
      404,
    );
  });
});

describe("search", () => {
  it("searches only channels the user belongs to", async () => {
    const other = await createChannel(t, alice, "private-stuff", true);
    await send(alice, "deploy at noon");
    await send(alice, "deploy secrets", other);
    const bobs = await api<{ results: { body: string; author: { id: string } }[] }>(
      t,
      bob,
      "GET",
      "/api/search?q=deploy",
    );
    expect(bobs.body.results.map((r) => r.body)).toEqual(["deploy at noon"]);
    expect(bobs.body.results[0]!.author.id).toBe(alice.user.id);
    const alices = await api<{ results: unknown[] }>(t, alice, "GET", "/api/search?q=deploy");
    expect(alices.body.results).toHaveLength(2);
    expect((await api(t, bob, "GET", `/api/search?q=deploy&channelId=${other}`)).status).toBe(404);
    expect((await api(t, bob, "GET", "/api/search?q=")).status).toBe(400);
  });
});
