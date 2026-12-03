import { describe, expect, it } from "vitest";

import { ChatSocket, type SocketStatus } from "./socket";
import type { ServerEvent } from "./types";

class FakeWs {
  readyState = 0;
  sent: unknown[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
}

function setup() {
  const sockets: FakeWs[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const events: ServerEvent[] = [];
  const statuses: SocketStatus[] = [];
  const socket = new ChatSocket({
    url: "ws://chat/ws",
    token: "t k",
    onEvent: (e) => events.push(e),
    onStatus: (s) => statuses.push(s),
    cursors: () => [{ channelId: "c1", lastMessageId: "m9" }],
    create: (url) => {
      const ws = new FakeWs(url);
      sockets.push(ws);
      return ws;
    },
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    random: () => 0.5,
  });
  return { socket, sockets, timers, events, statuses };
}

describe("ChatSocket", () => {
  it("connects with the token and forwards parsed events", () => {
    const { socket, sockets, events } = setup();
    socket.start();
    expect(sockets[0]!.url).toBe("ws://chat/ws?token=t%20k");
    sockets[0]!.open();
    sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "pong", ts: 1 }) });
    sockets[0]!.onmessage?.({ data: "{garbage" });
    expect(events).toEqual([{ type: "pong", ts: 1 }]);
  });

  it("queues sends while disconnected and flushes on open", () => {
    const { socket, sockets } = setup();
    socket.start();
    socket.send({ type: "message.send", channelId: "c1", body: "early", clientMsgId: "x" });
    socket.send({ type: "typing", channelId: "c1" });
    sockets[0]!.open();
    expect(sockets[0]!.sent).toEqual([
      { type: "message.send", channelId: "c1", body: "early", clientMsgId: "x" },
    ]);
  });

  it("reconnects with backoff and asks for a backfill", () => {
    const { socket, sockets, timers, statuses } = setup();
    socket.start();
    sockets[0]!.open();
    expect(sockets[0]!.sent).toEqual([]);
    sockets[0]!.close(1006);
    expect(timers[0]!.ms).toBe(375);
    timers[0]!.fn();
    sockets[1]!.open();
    expect(sockets[1]!.sent).toEqual([
      { type: "sync", channels: [{ channelId: "c1", lastMessageId: "m9" }] },
    ]);
    expect(statuses).toEqual(["connecting", "open", "reconnecting", "reconnecting", "open"]);
  });

  it("grows the backoff and caps it", () => {
    const { socket } = setup();
    expect(socket.backoffMs(0)).toBe(375);
    expect(socket.backoffMs(3)).toBe(3000);
    expect(socket.backoffMs(20)).toBe(22_500);
  });

  it("gives up on auth failures and when stopped", () => {
    const { socket, sockets, timers, statuses } = setup();
    socket.start();
    sockets[0]!.close(4401);
    expect(timers).toHaveLength(0);
    expect(statuses.at(-1)).toBe("closed");

    const second = setup();
    second.socket.start();
    second.sockets[0]!.open();
    second.socket.stop();
    expect(second.timers).toHaveLength(0);
  });
});
