import type { Channel, ChannelSummary, Member, PublicUser, Role, User } from "../domain.js";

export type UserWithHash = User & { passwordHash: string };

export interface UserRepo {
  /** Returns null when the username (case-insensitive) is taken. */
  create(input: {
    id: string;
    username: string;
    displayName: string;
    passwordHash: string;
  }): Promise<User | null>;
  findByUsername(username: string): Promise<UserWithHash | null>;
  findById(id: string): Promise<User | null>;
  findByIds(ids: readonly string[]): Promise<PublicUser[]>;
}

export interface ChannelRepo {
  /** Creates the channel with the creator as owner; null when the name is taken. */
  create(input: Omit<Channel, "createdAt">): Promise<Channel | null>;
  findById(id: string): Promise<Channel | null>;
  listVisible(userId: string): Promise<ChannelSummary[]>;
  updateTopic(id: string, topic: string): Promise<Channel | null>;
  roleOf(channelId: string, userId: string): Promise<Role | null>;
  /** Returns false if the user was already a member. */
  addMember(channelId: string, userId: string, role: Role): Promise<boolean>;
  /** Returns false if the user was not a member. */
  removeMember(channelId: string, userId: string): Promise<boolean>;
  listMembers(channelId: string): Promise<Member[]>;
  channelIdsOf(userId: string): Promise<string[]>;
}
