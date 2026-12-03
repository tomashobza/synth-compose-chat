import type { Redis } from "ioredis";

import type { BusEvent } from "../protocol.js";

export interface EventBus {
  publish(event: BusEvent): Promise<void>;
  /** Registers the single local handler; every gateway instance receives every event. */
  subscribe(handler: (event: BusEvent) => void): Promise<void>;
  close(): Promise<void>;
}

export class RedisEventBus implements EventBus {
  constructor(
    private readonly pub: Redis,
    private readonly sub: Redis,
    private readonly channel: string,
    private readonly onError: (err: unknown) => void = () => {},
  ) {}

  async publish(event: BusEvent): Promise<void> {
    await this.pub.publish(this.channel, JSON.stringify(event));
  }

  async subscribe(handler: (event: BusEvent) => void): Promise<void> {
    this.sub.on("message", (channel: string, raw: string) => {
      if (channel !== this.channel) return;
      try {
        handler(JSON.parse(raw) as BusEvent);
      } catch (err) {
        this.onError(err);
      }
    });
    await this.sub.subscribe(this.channel);
  }

  async close(): Promise<void> {
    await this.sub.unsubscribe(this.channel);
  }
}
