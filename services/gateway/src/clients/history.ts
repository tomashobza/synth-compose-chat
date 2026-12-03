import type { Message, Reaction } from "../domain.js";
import { requestJson, type HttpOptions } from "./http.js";

export type MessagePage = {
  messages: Message[];
  olderCursor: string | null;
  newerCursor: string | null;
};

export type PageQuery = { before?: string; after?: string; afterId?: string; limit?: number };

export type SearchResult = {
  results: (Message & { headline: string })[];
  nextCursor: string | null;
};

export interface HistoryClient {
  list(channelId: string, query: PageQuery): Promise<MessagePage>;
  get(messageId: string): Promise<Message>;
  edit(messageId: string, actorId: string, body: string, flagged: boolean): Promise<Message>;
  remove(messageId: string, actorId: string, privileged: boolean): Promise<Message>;
  edits(messageId: string): Promise<{ previousBody: string; editedAt: string }[]>;
  react(messageId: string, userId: string, emoji: string, add: boolean): Promise<Reaction[]>;
  search(
    q: string,
    channelIds: string[],
    opts: { before?: string; limit?: number },
  ): Promise<SearchResult>;
}

function qs(params: Record<string, string | number | undefined | string[]>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    for (const item of Array.isArray(v) ? v : [v]) sp.append(k, String(item));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

export class HttpHistoryClient implements HistoryClient {
  constructor(private readonly opts: HttpOptions) {}

  list(channelId: string, q: PageQuery) {
    return requestJson<MessagePage>(
      this.opts,
      "GET",
      `/v1/channels/${channelId}/messages${qs({ before: q.before, after: q.after, afterId: q.afterId, limit: q.limit })}`,
    );
  }

  get(messageId: string) {
    return requestJson<Message>(this.opts, "GET", `/v1/messages/${messageId}`);
  }

  edit(messageId: string, actorId: string, body: string, flagged: boolean) {
    return requestJson<Message>(this.opts, "PATCH", `/v1/messages/${messageId}`, {
      actorId,
      body,
      flagged,
    });
  }

  remove(messageId: string, actorId: string, privileged: boolean) {
    return requestJson<Message>(
      this.opts,
      "DELETE",
      `/v1/messages/${messageId}${qs({ actorId, privileged: String(privileged) })}`,
    );
  }

  async edits(messageId: string) {
    const res = await requestJson<{ edits: { previousBody: string; editedAt: string }[] }>(
      this.opts,
      "GET",
      `/v1/messages/${messageId}/edits`,
    );
    return res.edits;
  }

  async react(messageId: string, userId: string, emoji: string, add: boolean) {
    const path = `/v1/messages/${messageId}/reactions`;
    const res = add
      ? await requestJson<{ reactions: Reaction[] }>(this.opts, "PUT", path, { userId, emoji })
      : await requestJson<{ reactions: Reaction[] }>(
          this.opts,
          "DELETE",
          path + qs({ userId, emoji }),
        );
    return res.reactions;
  }

  search(q: string, channelIds: string[], opts: { before?: string; limit?: number }) {
    return requestJson<SearchResult>(
      this.opts,
      "GET",
      `/v1/search${qs({ q, channelId: channelIds, before: opts.before, limit: opts.limit })}`,
    );
  }
}
