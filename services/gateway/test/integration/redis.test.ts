import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { BusEvent } from "../../src/protocol.js";
import { RedisEventBus } from "../../src/realtime/bus.js";
import { RedisPresence } from "../../src/realtime/presence.js";
import { RedisRateLimiter } from "../../src/realtime/ratelimit.js";
import { RedisMessageStream } from "../../src/realtime/stream.js";
import { redis, uniq } from "./env.js";

let r: Redis;
beforeAll(() => {
  r = redis();
});
afterAll(() => r.quit());

describe("RedisRateLimiter", () => {
  it("allows up to the limit per window then reports retry time", async () => {
    const rl = new RedisRateLimiter(r, uniq("rl") + ":");
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await rl.hit("k", 3, 1000));
    expect(results.map((x) => x.allowed)).toEqual([true, true, true, false]);
    expect(results[2]!.remaining).toBe(0);
    expect(results[3]!.retryAfterMs).toBeGreaterThan(0);
    expect(results[3]!.retryAfterMs).toBeLessThanOrEqual(1000);
  });

  it("resets after the window", async () => {
    const rl = new RedisRateLimiter(r, uniq("rl") + ":");
    await rl.hit("k", 1, 100);
    expect((await rl.hit("k", 1, 100)).allowed).toBe(false);
    await new Promise((res) => setTimeout(res, 150));
    expect((await rl.hit("k", 1, 100)).allowed).toBe(true);
  });
});

describe("RedisPresence", () => {
  it("tracks online state across multiple connections", async () => {
    const p = new RedisPresence(r, 5000);
    const user = uniq("user");
    expect(await p.connect(user, "c1")).toBe(true);
    expect(await p.connect(user, "c2")).toBe(false);
    expect([...(await p.online([user, uniq("other")]))]).toEqual([user]);
    expect(await p.disconnect(user, "c1")).toBe(false);
    expect(await p.disconnect(user, "c2")).toBe(true);
    expect((await p.online([user])).size).toBe(0);
  });

  it("expires connections that stop heartbeating", async () => {
    let now = Date.now();
    const p = new RedisPresence(r, 1000, () => now);
    const user = uniq("user");
    await p.connect(user, "stale");
    now += 2000;
    expect((await p.online([user])).size).toBe(0);
    // The stale connection must not count, so this one brings the user back online.
    expect(await p.connect(user, "fresh")).toBe(true);
    now += 800;
    await p.heartbeat(user, "fresh");
    now += 800;
    expect((await p.online([user])).size).toBe(1);
  });
});

describe("RedisEventBus", () => {
  it("delivers published events to every subscriber", async () => {
    const channel = uniq("events");
    const subs = [redis(), redis()];
    const received: BusEvent[][] = [[], []];
    const buses = subs.map((s) => new RedisEventBus(r, s, channel));
    await Promise.all(buses.map((b, i) => b.subscribe((e) => received[i]!.push(e))));
    const event: BusEvent = { kind: "user", userId: "u", event: { type: "pong", ts: 1 } };
    await buses[0]!.publish(event);
    await expect.poll(() => received.map((x) => x.length)).toEqual([1, 1]);
    expect(received[1]![0]).toEqual(event);
    await Promise.all(buses.map((b) => b.close()));
    subs.forEach((s) => s.disconnect());
  });

  it("reports malformed payloads instead of crashing", async () => {
    const channel = uniq("events");
    const sub = redis();
    const errors: unknown[] = [];
    const bus = new RedisEventBus(r, sub, channel, (e) => errors.push(e));
    await bus.subscribe(() => {});
    await r.publish(channel, "{oops");
    await expect.poll(() => errors.length).toBe(1);
    await bus.close();
    sub.disconnect();
  });
});

describe("RedisMessageStream", () => {
  it("appends JSON payloads the history consumer can read", async () => {
    const key = uniq("stream");
    const s = new RedisMessageStream(r, key, 1000);
    const m = {
      id: crypto.randomUUID(),
      channelId: crypto.randomUUID(),
      authorId: crypto.randomUUID(),
      body: "hello",
      flagged: false,
      createdAt: new Date().toISOString(),
    };
    const id = await s.append(m);
    const entries = await r.xrange(key, "-", "+");
    expect(entries).toHaveLength(1);
    const [entryId, fields] = entries[0]!;
    expect(entryId).toBe(id);
    expect(fields[0]).toBe("payload");
    expect(JSON.parse(fields[1]!)).toEqual(m);
    await r.del(key);
  });
});
