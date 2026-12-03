import { describe, expect, it } from "vitest";

import {
  initialState,
  lastMessageIds,
  mergeMessages,
  reducer,
  typingNames,
  type ChatState,
} from "./state";
import type { Message, ServerEvent } from "./types";

const alice = { id: "a", username: "alice", displayName: "Alice" };
const bob = { id: "b", username: "bob", displayName: "Bob" };

function msg(id: string, createdAt: string, extra: Partial<Message> = {}): Message {
  return {
    id,
    channelId: "c1",
    authorId: "a",
    author: alice,
    body: id,
    flagged: false,
    createdAt,
    editedAt: null,
    deletedAt: null,
    reactions: [],
    ...extra,
  };
}

const ev = (state: ChatState, event: ServerEvent, now = 0) =>
  reducer(state, { type: "event", event, now });

describe("mergeMessages", () => {
  it("orders by time then id and replaces duplicates", () => {
    const merged = mergeMessages(
      [msg("b", "2026-01-01T00:00:01Z"), msg("c", "2026-01-01T00:00:02Z")],
      [msg("a", "2026-01-01T00:00:01Z"), msg("c", "2026-01-01T00:00:02Z", { body: "edited" })],
    );
    expect(merged.map((m) => m.id)).toEqual(["a", "b", "c"]);
    expect(merged[2]!.body).toBe("edited");
  });
});

describe("reducer", () => {
  it("records the user on hello", () => {
    expect(
      ev(initialState, { type: "hello", connectionId: "x", user: alice, channelIds: [] }).me,
    ).toEqual(alice);
  });

  it("moves pending messages to the timeline on ack", () => {
    let s = reducer(initialState, {
      type: "send",
      pending: { clientMsgId: "p1", channelId: "c1", body: "hi" },
    });
    s = ev(s, {
      type: "message.ack",
      clientMsgId: "p1",
      message: msg("m1", "2026-01-01T00:00:00Z"),
    });
    expect(s.pending).toEqual([]);
    expect(s.messages.c1!.map((m) => m.id)).toEqual(["m1"]);
    // The fan-out copy of the same message must not duplicate it.
    s = ev(s, { type: "message.new", message: msg("m1", "2026-01-01T00:00:00Z") });
    expect(s.messages.c1).toHaveLength(1);
  });

  it("keeps rejected messages with their error", () => {
    let s = reducer(initialState, {
      type: "send",
      pending: { clientMsgId: "p1", channelId: "c1", body: "bad" },
    });
    s = ev(s, {
      type: "message.rejected",
      clientMsgId: "p1",
      code: "blocked",
      message: "blocked by moderation",
    });
    expect(s.pending[0]).toMatchObject({ body: "bad", error: "blocked by moderation" });
  });

  it("applies edits, deletions and reactions", () => {
    let s = ev(initialState, { type: "message.new", message: msg("m1", "2026-01-01T00:00:00Z") });
    s = ev(s, {
      type: "message.updated",
      message: msg("m1", "2026-01-01T00:00:00Z", { body: "v2", author: null }),
    });
    expect(s.messages.c1![0]).toMatchObject({ body: "v2", author: alice });
    const reactions = [{ emoji: "👍", count: 1, userIds: ["b"] }];
    s = ev(s, { type: "reaction.updated", channelId: "c1", messageId: "m1", reactions });
    expect(s.messages.c1![0]!.reactions).toEqual(reactions);
    s = ev(s, { type: "message.deleted", channelId: "c1", messageId: "m1" }, Date.UTC(2026, 0, 2));
    expect(s.messages.c1![0]).toMatchObject({
      body: "",
      reactions: [],
      deletedAt: "2026-01-02T00:00:00.000Z",
    });
  });

  it("ignores updates for unknown channels", () => {
    const s = ev(initialState, { type: "message.deleted", channelId: "nope", messageId: "m" });
    expect(s).toBe(initialState);
  });

  it("expires typing indicators and clears them when the typist posts", () => {
    let s = ev(initialState, { type: "hello", connectionId: "x", user: alice, channelIds: [] });
    s = ev(s, { type: "typing", channelId: "c1", user: bob }, 1000);
    s = ev(s, { type: "typing", channelId: "c1", user: alice }, 1000);
    expect(typingNames(s, "c1", 2000)).toEqual(["Bob"]);
    expect(typingNames(s, "c1", 7000)).toEqual([]);
    s = ev(
      s,
      { type: "message.new", message: msg("m1", "2026-01-01T00:00:00Z", { authorId: "b" }) },
      2000,
    );
    expect(typingNames(s, "c1", 2000)).toEqual([]);
  });

  it("tracks membership and presence", () => {
    const channel = { id: "c1", name: "general", topic: "", isPrivate: false };
    let s = ev(initialState, { type: "channel.joined", channel });
    expect(s.channels.c1!.isMember).toBe(true);
    s = ev(s, { type: "channel.left", channelId: "c1" });
    expect(s.channels.c1!.isMember).toBe(false);
    s = ev(s, { type: "presence", userId: "b", status: "online" });
    expect(s.online.b).toBe(true);
  });

  it("merges backfill but ignores failed backfills", () => {
    let s = ev(initialState, {
      type: "backfill",
      channelId: "c1",
      messages: [msg("m2", "2026-01-01T00:00:02Z")],
      hasMore: false,
    });
    s = ev(s, {
      type: "backfill",
      channelId: "c1",
      messages: [],
      hasMore: false,
      error: "not_found",
    });
    expect(s.messages.c1!.map((m) => m.id)).toEqual(["m2"]);
  });

  it("only overwrites the older cursor when paging back", () => {
    let s = reducer(initialState, {
      type: "history.loaded",
      channelId: "c1",
      messages: [],
      olderCursor: "p1",
      prepend: false,
    });
    s = reducer(s, {
      type: "history.loaded",
      channelId: "c1",
      messages: [],
      olderCursor: "ignored",
      prepend: false,
    });
    expect(s.olderCursor.c1).toBe("p1");
    s = reducer(s, {
      type: "history.loaded",
      channelId: "c1",
      messages: [],
      olderCursor: null,
      prepend: true,
    });
    expect(s.olderCursor.c1).toBeNull();
  });
});

describe("lastMessageIds", () => {
  it("reports the newest message per joined channel", () => {
    let s = reducer(initialState, {
      type: "channels.loaded",
      channels: [
        { id: "c1", name: "a", topic: "", isPrivate: false, isMember: true },
        { id: "c2", name: "b", topic: "", isPrivate: false, isMember: true },
        { id: "c3", name: "c", topic: "", isPrivate: false, isMember: false },
      ],
    });
    s = ev(s, { type: "message.new", message: msg("m1", "2026-01-01T00:00:01Z") });
    s = ev(s, { type: "message.new", message: msg("m0", "2026-01-01T00:00:00Z") });
    expect(lastMessageIds(s)).toEqual([
      { channelId: "c1", lastMessageId: "m1" },
      { channelId: "c2" },
    ]);
  });
});
