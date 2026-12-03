import { z } from "zod";

import type { Channel, MessageView, PublicUser, Reaction } from "./domain.js";
import { bodySchema, uuidSchema } from "./domain.js";
import type { ModerationReason } from "./clients/moderation.js";

/** Frames a client may send over the WebSocket. */
export const clientFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("message.send"),
    channelId: uuidSchema,
    body: bodySchema,
    clientMsgId: z.string().min(1).max(64),
  }),
  z.object({ type: z.literal("typing"), channelId: uuidSchema }),
  z.object({
    type: z.literal("sync"),
    channels: z
      .array(z.object({ channelId: uuidSchema, lastMessageId: uuidSchema.optional() }))
      .max(200),
  }),
  z.object({ type: z.literal("ping"), ts: z.number().optional() }),
]);

export type ClientFrame = z.infer<typeof clientFrameSchema>;

export type RejectCode =
  "blocked" | "rate_limited" | "not_member" | "invalid" | "upstream_unavailable";

/** Events the gateway pushes to clients. */
export type ServerEvent =
  | { type: "hello"; connectionId: string; user: PublicUser; channelIds: string[] }
  | { type: "message.new"; message: MessageView }
  | { type: "message.ack"; clientMsgId: string; message: MessageView }
  | {
      type: "message.rejected";
      clientMsgId: string;
      code: RejectCode;
      message: string;
      reasons?: ModerationReason[];
      retryAfterMs?: number;
    }
  | { type: "message.updated"; message: MessageView }
  | { type: "message.deleted"; channelId: string; messageId: string }
  | { type: "reaction.updated"; channelId: string; messageId: string; reactions: Reaction[] }
  | { type: "typing"; channelId: string; user: PublicUser }
  | { type: "presence"; userId: string; status: "online" | "offline" }
  | { type: "channel.joined"; channel: Channel }
  | { type: "channel.left"; channelId: string }
  | { type: "channel.updated"; channel: Channel }
  | { type: "member.joined"; channelId: string; user: PublicUser }
  | { type: "member.left"; channelId: string; userId: string }
  | {
      type: "backfill";
      channelId: string;
      messages: MessageView[];
      hasMore: boolean;
      error?: string;
    }
  | { type: "error"; code: string; message: string }
  | { type: "pong"; ts: number };

/** Envelopes carried over the cross-instance bus. */
export type BusEvent =
  | { kind: "channel"; channelId: string; event: ServerEvent; exceptUserId?: string }
  | { kind: "user"; userId: string; event: ServerEvent }
  | { kind: "membership"; userId: string; channelId: string; joined: boolean; channel?: Channel }
  | { kind: "presence"; userId: string; status: "online" | "offline"; channelIds: string[] };
