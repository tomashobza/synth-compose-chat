import type { Redis } from "ioredis";

import type { Message } from "../domain.js";

export type NewMessage = Pick<
  Message,
  "id" | "channelId" | "authorId" | "body" | "flagged" | "createdAt"
>;

/** Durable hand-off to the history service. */
export interface MessageStream {
  append(message: NewMessage): Promise<string>;
}

export class RedisMessageStream implements MessageStream {
  constructor(
    private readonly redis: Redis,
    private readonly key: string,
    private readonly maxLen: number,
  ) {}

  async append(m: NewMessage): Promise<string> {
    const payload = JSON.stringify({
      id: m.id,
      channelId: m.channelId,
      authorId: m.authorId,
      body: m.body,
      flagged: m.flagged,
      createdAt: m.createdAt,
    });
    const id = await this.redis.xadd(this.key, "MAXLEN", "~", this.maxLen, "*", "payload", payload);
    if (id === null) throw new Error("XADD returned no id");
    return id;
  }
}
