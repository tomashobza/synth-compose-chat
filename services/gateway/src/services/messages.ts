import { randomUUID } from "node:crypto";

import type { HistoryClient, PageQuery } from "../clients/history.js";
import type { ModerationClient, ModerationReason } from "../clients/moderation.js";
import type { Config } from "../config.js";
import type { Message, MessageView, PublicUser, Reaction } from "../domain.js";
import { AppError, forbidden } from "../errors.js";
import type { RejectCode } from "../protocol.js";
import type { EventBus } from "../realtime/bus.js";
import type { RateLimiter } from "../realtime/ratelimit.js";
import type { MessageStream } from "../realtime/stream.js";
import type { UserRepo } from "../repos/types.js";
import type { ChannelService } from "./channels.js";

export type SendResult =
  | { ok: true; message: MessageView }
  | {
      ok: false;
      code: RejectCode;
      message: string;
      reasons?: ModerationReason[];
      retryAfterMs?: number;
    };

export type PageView = {
  messages: MessageView[];
  olderCursor: string | null;
  newerCursor: string | null;
};

export class MessageService {
  constructor(
    private readonly deps: {
      channels: ChannelService;
      users: UserRepo;
      history: HistoryClient;
      moderation: ModerationClient;
      stream: MessageStream;
      bus: EventBus;
      rateLimiter: RateLimiter;
      messageRate: Config["messageRate"];
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  /** Rejections are values, not exceptions: the WebSocket layer reports them to the sender. */
  async send(actor: PublicUser, channelId: string, body: string): Promise<SendResult> {
    const { channels, rateLimiter, messageRate, moderation, stream, bus } = this.deps;
    try {
      await channels.requireMember(channelId, actor.id);
    } catch (err) {
      if (err instanceof AppError && (err.code === "forbidden" || err.code === "not_found")) {
        return { ok: false, code: "not_member", message: "you are not a member of this channel" };
      }
      throw err;
    }

    const rate = await rateLimiter.hit(`msg:${actor.id}`, messageRate.limit, messageRate.windowMs);
    if (!rate.allowed) {
      return {
        ok: false,
        code: "rate_limited",
        message: "you are sending messages too quickly",
        retryAfterMs: rate.retryAfterMs,
      };
    }

    let verdict;
    try {
      verdict = await moderation.classify({ text: body, userId: actor.id, channelId });
    } catch (err) {
      if (err instanceof AppError && err.code === "upstream_unavailable") {
        return { ok: false, code: "upstream_unavailable", message: err.message };
      }
      throw err;
    }
    if (verdict.action === "block") {
      return {
        ok: false,
        code: "blocked",
        message: "message blocked by moderation",
        reasons: verdict.reasons,
      };
    }

    const message: Message = {
      id: randomUUID(),
      channelId,
      authorId: actor.id,
      body: verdict.text,
      flagged: verdict.action === "flag",
      createdAt: this.now().toISOString(),
      editedAt: null,
      deletedAt: null,
      reactions: [],
    };
    await stream.append(message);
    const view: MessageView = { ...message, author: actor };
    await bus.publish({
      kind: "channel",
      channelId,
      event: { type: "message.new", message: view },
    });
    return { ok: true, message: view };
  }

  async page(actor: PublicUser, channelId: string, query: PageQuery): Promise<PageView> {
    await this.deps.channels.requireMember(channelId, actor.id);
    const page = await this.deps.history.list(channelId, query);
    return { ...page, messages: await this.withAuthors(page.messages) };
  }

  async edit(actor: PublicUser, messageId: string, body: string): Promise<MessageView> {
    const current = await this.deps.history.get(messageId);
    await this.deps.channels.requireMember(current.channelId, actor.id);
    if (current.authorId !== actor.id) throw forbidden("you can only edit your own messages");
    const verdict = await this.deps.moderation.classify({
      text: body,
      userId: actor.id,
      channelId: current.channelId,
    });
    if (verdict.action === "block") {
      throw new AppError("blocked", "edit blocked by moderation", { reasons: verdict.reasons });
    }
    const updated = await this.deps.history.edit(
      messageId,
      actor.id,
      verdict.text,
      verdict.action === "flag",
    );
    const view: MessageView = { ...updated, author: actor };
    await this.deps.bus.publish({
      kind: "channel",
      channelId: updated.channelId,
      event: { type: "message.updated", message: view },
    });
    return view;
  }

  async remove(actor: PublicUser, messageId: string): Promise<void> {
    const current = await this.deps.history.get(messageId);
    const { role } = await this.deps.channels.requireMember(current.channelId, actor.id);
    if (current.deletedAt) return;
    await this.deps.history.remove(messageId, actor.id, role === "owner");
    await this.deps.bus.publish({
      kind: "channel",
      channelId: current.channelId,
      event: { type: "message.deleted", channelId: current.channelId, messageId },
    });
  }

  async edits(actor: PublicUser, messageId: string) {
    const current = await this.deps.history.get(messageId);
    await this.deps.channels.requireMember(current.channelId, actor.id);
    return this.deps.history.edits(messageId);
  }

  async react(
    actor: PublicUser,
    messageId: string,
    emoji: string,
    add: boolean,
  ): Promise<Reaction[]> {
    const current = await this.deps.history.get(messageId);
    await this.deps.channels.requireMember(current.channelId, actor.id);
    const reactions = await this.deps.history.react(messageId, actor.id, emoji, add);
    await this.deps.bus.publish({
      kind: "channel",
      channelId: current.channelId,
      event: { type: "reaction.updated", channelId: current.channelId, messageId, reactions },
    });
    return reactions;
  }

  async search(
    actor: PublicUser,
    q: string,
    opts: { channelId?: string; before?: string; limit?: number },
  ) {
    let channelIds: string[];
    if (opts.channelId) {
      await this.deps.channels.requireMember(opts.channelId, actor.id);
      channelIds = [opts.channelId];
    } else {
      channelIds = (await this.deps.channels.list(actor.id))
        .filter((c) => c.isMember)
        .map((c) => c.id);
    }
    if (channelIds.length === 0) return { results: [], nextCursor: null };
    const res = await this.deps.history.search(q, channelIds, opts);
    const authors = await this.authorMap(res.results);
    return {
      results: res.results.map((m) => ({ ...m, author: authors.get(m.authorId) ?? null })),
      nextCursor: res.nextCursor,
    };
  }

  /** Messages after lastMessageId (or the latest page) for reconnect catch-up. */
  async backfill(
    actor: PublicUser,
    channelId: string,
    lastMessageId: string | undefined,
    limit: number,
  ) {
    return this.page(
      actor,
      channelId,
      lastMessageId ? { afterId: lastMessageId, limit } : { limit },
    );
  }

  private async authorMap(messages: readonly Message[]): Promise<Map<string, PublicUser>> {
    const ids = [...new Set(messages.map((m) => m.authorId))];
    const users = await this.deps.users.findByIds(ids);
    return new Map(users.map((u) => [u.id, u]));
  }

  private async withAuthors(messages: Message[]): Promise<MessageView[]> {
    const authors = await this.authorMap(messages);
    return messages.map((m) => ({ ...m, author: authors.get(m.authorId) ?? null }));
  }
}
