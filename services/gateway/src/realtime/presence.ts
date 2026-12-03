import type { Redis } from "ioredis";

export interface Presence {
  /** Returns true when this connection brought the user online. */
  connect(userId: string, connectionId: string): Promise<boolean>;
  heartbeat(userId: string, connectionId: string): Promise<void>;
  /** Returns true when this was the user's last live connection. */
  disconnect(userId: string, connectionId: string): Promise<boolean>;
  online(userIds: readonly string[]): Promise<Set<string>>;
}

// Each user has a sorted set of connection ids scored by expiry time, so
// connections from a crashed gateway age out without explicit cleanup.
// shortcut: those users go offline silently (no presence event); add a sweeper if clients need it.
const CONNECT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
local before = redis.call('ZCARD', KEYS[1])
redis.call('ZADD', KEYS[1], ARGV[2], ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
return before
`;

const DISCONNECT = `
redis.call('ZREM', KEYS[1], ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
return redis.call('ZCARD', KEYS[1])
`;

export class RedisPresence implements Presence {
  constructor(
    private readonly redis: Redis,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  private key(userId: string) {
    return `presence:${userId}`;
  }

  async connect(userId: string, connectionId: string): Promise<boolean> {
    const now = this.now();
    const before = (await this.redis.eval(
      CONNECT,
      1,
      this.key(userId),
      now,
      now + this.ttlMs,
      connectionId,
      this.ttlMs,
    )) as number;
    return before === 0;
  }

  async heartbeat(userId: string, connectionId: string): Promise<void> {
    await this.redis
      .multi()
      .zadd(this.key(userId), this.now() + this.ttlMs, connectionId)
      .pexpire(this.key(userId), this.ttlMs)
      .exec();
  }

  async disconnect(userId: string, connectionId: string): Promise<boolean> {
    const left = (await this.redis.eval(
      DISCONNECT,
      1,
      this.key(userId),
      this.now(),
      connectionId,
    )) as number;
    return left === 0;
  }

  async online(userIds: readonly string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const now = this.now();
    const pipeline = this.redis.pipeline();
    for (const id of userIds) pipeline.zcount(this.key(id), now, "+inf");
    const results = (await pipeline.exec()) ?? [];
    const online = new Set<string>();
    results.forEach(([err, count], i) => {
      if (!err && Number(count) > 0) online.add(userIds[i]!);
    });
    return online;
  }
}
