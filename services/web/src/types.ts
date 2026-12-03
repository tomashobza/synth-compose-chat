// Mirrors the gateway protocol (services/gateway/src/protocol.ts); only the fields the UI reads.
export type User = { id: string; username: string; displayName: string };

export type Channel = {
  id: string;
  name: string;
  topic: string;
  isPrivate: boolean;
  isMember?: boolean;
  memberCount?: number;
};

export type Reaction = { emoji: string; count: number; userIds: string[] };

export type Message = {
  id: string;
  channelId: string;
  authorId: string;
  author: User | null;
  body: string;
  flagged: boolean;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
  reactions: Reaction[];
};

export type ServerEvent =
  | { type: "hello"; connectionId: string; user: User; channelIds: string[] }
  | { type: "message.new"; message: Message }
  | { type: "message.ack"; clientMsgId: string; message: Message }
  | {
      type: "message.rejected";
      clientMsgId: string;
      code: string;
      message: string;
      retryAfterMs?: number;
    }
  | { type: "message.updated"; message: Message }
  | { type: "message.deleted"; channelId: string; messageId: string }
  | { type: "reaction.updated"; channelId: string; messageId: string; reactions: Reaction[] }
  | { type: "typing"; channelId: string; user: User }
  | { type: "presence"; userId: string; status: "online" | "offline" }
  | { type: "channel.joined"; channel: Channel }
  | { type: "channel.left"; channelId: string }
  | { type: "channel.updated"; channel: Channel }
  | { type: "member.joined"; channelId: string; user: User }
  | { type: "member.left"; channelId: string; userId: string }
  | { type: "backfill"; channelId: string; messages: Message[]; hasMore: boolean; error?: string }
  | { type: "error"; code: string; message: string }
  | { type: "pong"; ts: number };

export type ClientFrame =
  | { type: "message.send"; channelId: string; body: string; clientMsgId: string }
  | { type: "typing"; channelId: string }
  | { type: "sync"; channels: { channelId: string; lastMessageId?: string }[] }
  | { type: "ping"; ts?: number };
