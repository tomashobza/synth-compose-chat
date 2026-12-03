import { z } from "zod";

export type User = {
  id: string;
  username: string;
  displayName: string;
  createdAt: string;
};

export type PublicUser = Pick<User, "id" | "username" | "displayName">;

export type Role = "owner" | "member";

export type Channel = {
  id: string;
  name: string;
  topic: string;
  isPrivate: boolean;
  createdBy: string;
  createdAt: string;
};

export type ChannelSummary = Channel & { memberCount: number; isMember: boolean };

export type Member = PublicUser & { role: Role; joinedAt: string };

export type Reaction = { emoji: string; count: number; userIds: string[] };

export type Message = {
  id: string;
  channelId: string;
  authorId: string;
  body: string;
  flagged: boolean;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
  reactions: Reaction[];
};

export type MessageView = Message & { author: PublicUser | null };

export const MAX_BODY_LENGTH = 4000;

export const usernameSchema = z
  .string()
  .min(3)
  .max(32)
  .regex(/^[a-zA-Z0-9_.-]+$/, "letters, digits, '_', '.', '-' only");

export const channelNameSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, "lowercase letters, digits, '_' and '-' only");

export const bodySchema = z
  .string()
  .max(MAX_BODY_LENGTH)
  .refine((s) => s.trim().length > 0, "message must not be empty");

export const emojiSchema = z
  .string()
  .min(1)
  .max(32)
  .refine((s) => !/[\s/]/u.test(s), "emoji must not contain whitespace or slashes");

export const uuidSchema = z.uuid();

export function toPublic(u: PublicUser): PublicUser {
  return { id: u.id, username: u.username, displayName: u.displayName };
}
