/** Per user+channel throttle so a client firing keystroke events produces at most one broadcast per window. */
export class TypingThrottle {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  allow(userId: string, channelId: string): boolean {
    const key = `${userId}:${channelId}`;
    const t = this.now();
    const prev = this.last.get(key);
    if (prev !== undefined && t - prev < this.windowMs) return false;
    this.last.set(key, t);
    if (this.last.size > 10_000) this.prune(t);
    return true;
  }

  private prune(t: number) {
    for (const [key, at] of this.last) if (t - at >= this.windowMs) this.last.delete(key);
  }
}
