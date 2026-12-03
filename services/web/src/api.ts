import type { Channel, Message, User } from "./types";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type Session = { token: string; user: User };

export class Api {
  constructor(
    private readonly token: string | null = null,
    private readonly fetchImpl: typeof fetch = (...args) => fetch(...args),
  ) {}

  withToken(token: string) {
    return new Api(token, this.fetchImpl);
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.fetchImpl(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    if (!res.ok) {
      const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
      throw new ApiError(res.status, err?.code ?? "unknown", err?.message ?? res.statusText);
    }
    return data as T;
  }

  register(username: string, password: string) {
    return this.request<Session>("POST", "/api/auth/register", { username, password });
  }

  login(username: string, password: string) {
    return this.request<Session>("POST", "/api/auth/login", { username, password });
  }

  async channels() {
    return (await this.request<{ channels: Channel[] }>("GET", "/api/channels")).channels;
  }

  async createChannel(name: string) {
    return (await this.request<{ channel: Channel }>("POST", "/api/channels", { name })).channel;
  }

  async join(channelId: string) {
    return (await this.request<{ channel: Channel }>("POST", `/api/channels/${channelId}/join`))
      .channel;
  }

  history(channelId: string, before?: string) {
    const qs = new URLSearchParams({ limit: "50" });
    if (before) qs.set("before", before);
    return this.request<{ messages: Message[]; olderCursor: string | null }>(
      "GET",
      `/api/channels/${channelId}/messages?${qs}`,
    );
  }

  react(messageId: string, emoji: string, add: boolean) {
    return this.request(
      add ? "PUT" : "DELETE",
      `/api/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`,
    );
  }
}
