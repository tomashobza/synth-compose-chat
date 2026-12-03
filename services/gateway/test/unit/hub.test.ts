import { describe, expect, it } from "vitest";

import { Connection, Hub, type SocketLike } from "../../src/realtime/hub.js";
import { TypingThrottle } from "../../src/realtime/typing.js";

class FakeSocket implements SocketLike {
  readyState = 1;
  bufferedAmount = 0;
  sent: { type: string }[] = [];
  closedWith: number | null = null;
  send(data: string) {
    this.sent.push(JSON.parse(data) as { type: string });
  }
  close(code?: number) {
    this.closedWith = code ?? 1000;
    this.readyState = 3;
  }
}

function conn(id: string, userId: string) {
  const socket = new FakeSocket();
  return {
    socket,
    conn: new Connection(id, { id: userId, username: userId, displayName: userId }, socket),
  };
}

const ping = { type: "pong", ts: 1 } as const;

describe("Hub", () => {
  it("routes channel events to subscribers, honouring exceptUserId", () => {
    const hub = new Hub();
    const a = conn("c1", "alice");
    const b = conn("c2", "bob");
    const c = conn("c3", "carol");
    hub.add(a.conn, ["general"]);
    hub.add(b.conn, ["general", "random"]);
    hub.add(c.conn, ["random"]);

    hub.dispatch({ kind: "channel", channelId: "general", event: ping, exceptUserId: "alice" });
    expect(a.socket.sent).toHaveLength(0);
    expect(b.socket.sent).toHaveLength(1);
    expect(c.socket.sent).toHaveLength(0);
    expect(hub.size).toBe(3);
  });

  it("routes user events to every connection of that user", () => {
    const hub = new Hub();
    const a1 = conn("c1", "alice");
    const a2 = conn("c2", "alice");
    hub.add(a1.conn, []);
    hub.add(a2.conn, []);
    hub.dispatch({ kind: "user", userId: "alice", event: ping });
    expect(a1.socket.sent).toHaveLength(1);
    expect(a2.socket.sent).toHaveLength(1);
    expect(hub.connectionsOf("alice")).toBe(2);
  });

  it("applies membership changes to live subscriptions", () => {
    const hub = new Hub();
    const a = conn("c1", "alice");
    hub.add(a.conn, []);
    const channel = {
      id: "x",
      name: "x",
      topic: "",
      isPrivate: false,
      createdBy: "bob",
      createdAt: "",
    };
    hub.dispatch({ kind: "membership", userId: "alice", channelId: "x", joined: true, channel });
    expect(a.conn.channels.has("x")).toBe(true);
    hub.dispatch({ kind: "channel", channelId: "x", event: ping });
    hub.dispatch({ kind: "membership", userId: "alice", channelId: "x", joined: false });
    hub.dispatch({ kind: "channel", channelId: "x", event: ping });
    expect(a.socket.sent.map((e) => e.type)).toEqual(["channel.joined", "pong", "channel.left"]);
  });

  it("sends presence once per connection sharing any channel, never to the user", () => {
    const hub = new Hub();
    const a = conn("c1", "alice");
    const b = conn("c2", "bob");
    const d = conn("c3", "dave");
    hub.add(a.conn, ["one", "two"]);
    hub.add(b.conn, ["one", "two"]);
    hub.add(d.conn, ["three"]);
    hub.dispatch({
      kind: "presence",
      userId: "alice",
      status: "online",
      channelIds: ["one", "two"],
    });
    expect(a.socket.sent).toHaveLength(0);
    expect(b.socket.sent).toEqual([{ type: "presence", userId: "alice", status: "online" }]);
    expect(d.socket.sent).toHaveLength(0);
  });

  it("forgets removed connections", () => {
    const hub = new Hub();
    const a = conn("c1", "alice");
    hub.add(a.conn, ["general"]);
    hub.remove(a.conn);
    hub.dispatch({ kind: "channel", channelId: "general", event: ping });
    expect(a.socket.sent).toHaveLength(0);
    expect(hub.size).toBe(0);
  });

  it("drops slow consumers instead of buffering forever", () => {
    const a = conn("c1", "alice");
    a.socket.bufferedAmount = 2 << 20;
    expect(a.conn.send(ping)).toBe(false);
    expect(a.socket.closedWith).toBe(1013);
  });

  it("does not write to closed sockets", () => {
    const a = conn("c1", "alice");
    a.socket.readyState = 3;
    expect(a.conn.send(ping)).toBe(false);
    expect(a.socket.sent).toHaveLength(0);
  });
});

describe("TypingThrottle", () => {
  it("allows one event per user and channel per window", () => {
    let now = 0;
    const t = new TypingThrottle(1000, () => now);
    expect(t.allow("u", "c")).toBe(true);
    expect(t.allow("u", "c")).toBe(false);
    expect(t.allow("u", "other")).toBe(true);
    expect(t.allow("v", "c")).toBe(true);
    now = 1000;
    expect(t.allow("u", "c")).toBe(true);
  });
});
