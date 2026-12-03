import type {
  HistoryClient,
  MessagePage,
  PageQuery,
  SearchResult,
} from "../../src/clients/history.js";
import type { ModerationClient, Verdict } from "../../src/clients/moderation.js";
import type {
  Channel,
  ChannelSummary,
  Member,
  Message,
  PublicUser,
  Reaction,
  Role,
} from "../../src/domain.js";
import { AppError } from "../../src/errors.js";
import type { BusEvent } from "../../src/protocol.js";
import type { EventBus } from "../../src/realtime/bus.js";
import type { Presence } from "../../src/realtime/presence.js";
import type { RateDecision, RateLimiter } from "../../src/realtime/ratelimit.js";
import type { MessageStream, NewMessage } from "../../src/realtime/stream.js";
import type { ChannelRepo, UserRepo, UserWithHash } from "../../src/repos/types.js";

export class MemoryUserRepo implements UserRepo {
  readonly rows = new Map<string, UserWithHash>();

  create(input: { id: string; username: string; displayName: string; passwordHash: string }) {
    const taken = [...this.rows.values()].some(
      (u) => u.username.toLowerCase() === input.username.toLowerCase(),
    );
    if (taken) return Promise.resolve(null);
    const row = { ...input, createdAt: new Date().toISOString() };
    this.rows.set(input.id, row);
    const { passwordHash: _hash, ...user } = row;
    return Promise.resolve(user);
  }

  findByUsername(username: string) {
    const u = [...this.rows.values()].find(
      (r) => r.username.toLowerCase() === username.toLowerCase(),
    );
    return Promise.resolve(u ?? null);
  }

  findById(id: string) {
    const u = this.rows.get(id);
    if (!u) return Promise.resolve(null);
    const { passwordHash: _hash, ...user } = u;
    return Promise.resolve(user);
  }

  findByIds(ids: readonly string[]): Promise<PublicUser[]> {
    return Promise.resolve(
      ids.flatMap((id) => {
        const u = this.rows.get(id);
        return u ? [{ id: u.id, username: u.username, displayName: u.displayName }] : [];
      }),
    );
  }
}

export class MemoryChannelRepo implements ChannelRepo {
  readonly channels = new Map<string, Channel>();
  readonly members = new Map<string, Map<string, { role: Role; joinedAt: string }>>();

  constructor(private readonly users: MemoryUserRepo) {}

  create(input: Omit<Channel, "createdAt">) {
    if (
      [...this.channels.values()].some((c) => c.name.toLowerCase() === input.name.toLowerCase())
    ) {
      return Promise.resolve(null);
    }
    const channel = { ...input, createdAt: new Date().toISOString() };
    this.channels.set(channel.id, channel);
    this.members.set(
      channel.id,
      new Map([[input.createdBy, { role: "owner" as const, joinedAt: channel.createdAt }]]),
    );
    return Promise.resolve(channel);
  }

  findById(id: string) {
    return Promise.resolve(this.channels.get(id) ?? null);
  }

  listVisible(userId: string): Promise<ChannelSummary[]> {
    const out: ChannelSummary[] = [];
    for (const c of this.channels.values()) {
      const m = this.members.get(c.id)!;
      if (c.isPrivate && !m.has(userId)) continue;
      out.push({ ...c, memberCount: m.size, isMember: m.has(userId) });
    }
    return Promise.resolve(out.sort((a, b) => a.name.localeCompare(b.name)));
  }

  updateTopic(id: string, topic: string) {
    const c = this.channels.get(id);
    if (!c) return Promise.resolve(null);
    c.topic = topic;
    return Promise.resolve({ ...c });
  }

  roleOf(channelId: string, userId: string) {
    return Promise.resolve(this.members.get(channelId)?.get(userId)?.role ?? null);
  }

  addMember(channelId: string, userId: string, role: Role) {
    const m = this.members.get(channelId)!;
    if (m.has(userId)) return Promise.resolve(false);
    m.set(userId, { role, joinedAt: new Date().toISOString() });
    return Promise.resolve(true);
  }

  removeMember(channelId: string, userId: string) {
    return Promise.resolve(this.members.get(channelId)?.delete(userId) ?? false);
  }

  async listMembers(channelId: string): Promise<Member[]> {
    const out: Member[] = [];
    for (const [userId, m] of this.members.get(channelId) ?? []) {
      const u = await this.users.findById(userId);
      if (u)
        out.push({
          id: u.id,
          username: u.username,
          displayName: u.displayName,
          role: m.role,
          joinedAt: m.joinedAt,
        });
    }
    return out;
  }

  channelIdsOf(userId: string) {
    return Promise.resolve([...this.members].filter(([, m]) => m.has(userId)).map(([id]) => id));
  }
}

/** In-process bus; share one instance between apps to simulate several gateway instances. */
export class MemoryBus implements EventBus {
  private readonly handlers = new Set<(e: BusEvent) => void>();
  readonly published: BusEvent[] = [];

  publish(event: BusEvent) {
    this.published.push(event);
    // Round-trip through JSON like Redis would, so nothing relies on shared object identity.
    const copy = JSON.parse(JSON.stringify(event)) as BusEvent;
    for (const h of this.handlers) h(copy);
    return Promise.resolve();
  }

  subscribe(handler: (e: BusEvent) => void) {
    this.handlers.add(handler);
    return Promise.resolve();
  }

  close() {
    this.handlers.clear();
    return Promise.resolve();
  }
}

export class MemoryRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  now = () => Date.now();

  hit(key: string, limit: number, windowMs: number): Promise<RateDecision> {
    const t = this.now();
    let w = this.windows.get(key);
    if (!w || w.resetAt <= t) this.windows.set(key, (w = { count: 0, resetAt: t + windowMs }));
    w.count++;
    const allowed = w.count <= limit;
    return Promise.resolve({
      allowed,
      remaining: Math.max(0, limit - w.count),
      retryAfterMs: allowed ? 0 : w.resetAt - t,
    });
  }
}

export class MemoryPresence implements Presence {
  private readonly conns = new Map<string, Set<string>>();

  connect(userId: string, connectionId: string) {
    const set = this.conns.get(userId) ?? new Set();
    this.conns.set(userId, set);
    const first = set.size === 0;
    set.add(connectionId);
    return Promise.resolve(first);
  }

  heartbeat() {
    return Promise.resolve();
  }

  disconnect(userId: string, connectionId: string) {
    const set = this.conns.get(userId);
    set?.delete(connectionId);
    return Promise.resolve(!set || set.size === 0);
  }

  online(userIds: readonly string[]) {
    return Promise.resolve(new Set(userIds.filter((id) => (this.conns.get(id)?.size ?? 0) > 0)));
  }
}

/** Behaves like history: stores what the stream delivers, pages by insertion order. */
export class FakeHistory implements HistoryClient, MessageStream {
  readonly messages: Message[] = [];
  readonly editLog = new Map<string, { previousBody: string; editedAt: string }[]>();
  down = false;

  append(m: NewMessage) {
    this.messages.push({ ...m, editedAt: null, deletedAt: null, reactions: [] });
    return Promise.resolve(`${this.messages.length}-0`);
  }

  private check() {
    if (this.down) throw new AppError("upstream_unavailable", "history unavailable");
  }

  private find(id: string): Message {
    const m = this.messages.find((x) => x.id === id);
    if (!m) throw new AppError("not_found", "message not found");
    return m;
  }

  list(channelId: string, q: PageQuery): Promise<MessagePage> {
    this.check();
    const all = this.messages.filter((m) => m.channelId === channelId);
    const limit = q.limit ?? 50;
    const pos = (cursor: string) => Number(cursor);
    let start: number;
    let end: number;
    if (q.afterId !== undefined) {
      const i = all.findIndex((m) => m.id === q.afterId);
      if (i < 0) throw new AppError("not_found", "message not found");
      start = i + 1;
      end = Math.min(all.length, start + limit);
    } else if (q.after !== undefined) {
      start = pos(q.after) + 1;
      end = Math.min(all.length, start + limit);
    } else {
      end = q.before !== undefined ? pos(q.before) : all.length;
      start = Math.max(0, end - limit);
    }
    return Promise.resolve({
      messages: structuredClone(all.slice(start, end)),
      olderCursor: start > 0 ? String(start) : null,
      newerCursor: end < all.length ? String(end - 1) : null,
    });
  }

  get(id: string) {
    this.check();
    return Promise.resolve(structuredClone(this.find(id)));
  }

  edit(id: string, actorId: string, body: string, flagged: boolean) {
    const m = this.find(id);
    if (m.deletedAt) throw new AppError("message_deleted", "message has been deleted");
    if (m.authorId !== actorId) throw new AppError("forbidden", "not yours");
    this.editLog.set(id, [
      ...(this.editLog.get(id) ?? []),
      { previousBody: m.body, editedAt: new Date().toISOString() },
    ]);
    Object.assign(m, { body, flagged, editedAt: new Date().toISOString() });
    return Promise.resolve(structuredClone(m));
  }

  remove(id: string, actorId: string, privileged: boolean) {
    const m = this.find(id);
    if (!privileged && m.authorId !== actorId) throw new AppError("forbidden", "not yours");
    Object.assign(m, {
      body: "",
      deletedAt: m.deletedAt ?? new Date().toISOString(),
      reactions: [],
    });
    return Promise.resolve(structuredClone(m));
  }

  edits(id: string) {
    this.find(id);
    return Promise.resolve(this.editLog.get(id) ?? []);
  }

  react(id: string, userId: string, emoji: string, add: boolean): Promise<Reaction[]> {
    const m = this.find(id);
    if (m.deletedAt) throw new AppError("message_deleted", "message has been deleted");
    let r = m.reactions.find((x) => x.emoji === emoji);
    if (add) {
      if (!r) m.reactions.push((r = { emoji, count: 0, userIds: [] }));
      if (!r.userIds.includes(userId)) {
        r.userIds.push(userId);
        r.count++;
      }
    } else if (r) {
      r.userIds = r.userIds.filter((u) => u !== userId);
      r.count = r.userIds.length;
      m.reactions = m.reactions.filter((x) => x.count > 0);
    }
    return Promise.resolve(structuredClone(m.reactions));
  }

  search(q: string, channelIds: string[], opts: { limit?: number }): Promise<SearchResult> {
    const hits = this.messages
      .filter((m) => channelIds.includes(m.channelId) && !m.deletedAt && m.body.includes(q))
      .reverse()
      .slice(0, opts.limit ?? 50)
      .map((m) => ({ ...structuredClone(m), headline: m.body }));
    return Promise.resolve({ results: hits, nextCursor: null });
  }
}

/** Mirrors the real rules loosely: "darn" is masked, "FLAGME" flagged, "BLOCKME" blocked. */
export class FakeModeration implements ModerationClient {
  down = false;
  calls: string[] = [];

  classify(input: { text: string }): Promise<Verdict> {
    this.calls.push(input.text);
    if (this.down)
      return Promise.reject(new AppError("upstream_unavailable", "moderation unavailable"));
    if (input.text.includes("BLOCKME")) {
      return Promise.resolve({
        action: "block",
        text: "",
        reasons: [{ rule: "custom.test", action: "block", detail: "test block" }],
      });
    }
    if (input.text.includes("FLAGME")) {
      return Promise.resolve({
        action: "flag",
        text: input.text,
        reasons: [{ rule: "spam.caps", action: "flag", detail: "x" }],
      });
    }
    if (input.text.includes("darn")) {
      return Promise.resolve({
        action: "mask",
        text: input.text.replaceAll("darn", "d***"),
        reasons: [{ rule: "profanity", action: "mask", detail: "1 word" }],
      });
    }
    return Promise.resolve({ action: "allow", text: input.text, reasons: [] });
  }
}
