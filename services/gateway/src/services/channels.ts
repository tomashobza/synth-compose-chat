import { randomUUID } from "node:crypto";

import type { Channel, ChannelSummary, Member, PublicUser, Role } from "../domain.js";
import { toPublic } from "../domain.js";
import { AppError, forbidden, notFound } from "../errors.js";
import type { EventBus } from "../realtime/bus.js";
import type { Presence } from "../realtime/presence.js";
import type { ChannelRepo, UserRepo } from "../repos/types.js";

export type MemberView = Member & { online: boolean };

export class ChannelService {
  constructor(
    private readonly channels: ChannelRepo,
    private readonly users: UserRepo,
    private readonly bus: EventBus,
    private readonly presence: Presence,
  ) {}

  list(userId: string): Promise<ChannelSummary[]> {
    return this.channels.listVisible(userId);
  }

  /** Private channels are reported as missing to non-members so their existence does not leak. */
  async getVisible(
    channelId: string,
    userId: string,
  ): Promise<{ channel: Channel; role: Role | null }> {
    const channel = await this.channels.findById(channelId);
    if (!channel) throw notFound("channel");
    const role = await this.channels.roleOf(channelId, userId);
    if (channel.isPrivate && !role) throw notFound("channel");
    return { channel, role };
  }

  async requireMember(
    channelId: string,
    userId: string,
  ): Promise<{ channel: Channel; role: Role }> {
    const { channel, role } = await this.getVisible(channelId, userId);
    if (!role) throw forbidden("join the channel first");
    return { channel, role };
  }

  async create(
    actor: PublicUser,
    input: { name: string; topic: string; isPrivate: boolean },
  ): Promise<Channel> {
    const channel = await this.channels.create({
      id: randomUUID(),
      name: input.name,
      topic: input.topic,
      isPrivate: input.isPrivate,
      createdBy: actor.id,
    });
    if (!channel) throw new AppError("conflict", `channel "${input.name}" already exists`);
    await this.bus.publish({
      kind: "membership",
      userId: actor.id,
      channelId: channel.id,
      joined: true,
      channel,
    });
    return channel;
  }

  async updateTopic(actor: PublicUser, channelId: string, topic: string): Promise<Channel> {
    const { role } = await this.requireMember(channelId, actor.id);
    if (role !== "owner") throw forbidden("only channel owners can change the topic");
    const channel = await this.channels.updateTopic(channelId, topic);
    if (!channel) throw notFound("channel");
    await this.bus.publish({
      kind: "channel",
      channelId,
      event: { type: "channel.updated", channel },
    });
    return channel;
  }

  async join(actor: PublicUser, channelId: string): Promise<Channel> {
    const { channel, role } = await this.getVisible(channelId, actor.id);
    if (role) return channel;
    if (channel.isPrivate) throw notFound("channel");
    await this.addMember(channel, actor);
    return channel;
  }

  async leave(actor: PublicUser, channelId: string): Promise<void> {
    await this.requireMember(channelId, actor.id);
    await this.removeMember(channelId, actor.id);
  }

  async invite(actor: PublicUser, channelId: string, username: string): Promise<PublicUser> {
    const { channel, role } = await this.requireMember(channelId, actor.id);
    if (channel.isPrivate && role !== "owner")
      throw forbidden("only owners can invite to private channels");
    const invitee = await this.users.findByUsername(username);
    if (!invitee) throw notFound("user");
    const user = toPublic(invitee);
    await this.addMember(channel, user);
    return user;
  }

  async kick(actor: PublicUser, channelId: string, userId: string): Promise<void> {
    const { role } = await this.requireMember(channelId, actor.id);
    if (role !== "owner") throw forbidden("only channel owners can remove members");
    if (userId === actor.id) throw new AppError("bad_request", "use leave to remove yourself");
    if (!(await this.removeMember(channelId, userId))) throw notFound("member");
  }

  async members(actor: PublicUser, channelId: string): Promise<MemberView[]> {
    await this.requireMember(channelId, actor.id);
    const members = await this.channels.listMembers(channelId);
    const online = await this.presence.online(members.map((m) => m.id));
    return members.map((m) => ({ ...m, online: online.has(m.id) }));
  }

  private async addMember(channel: Channel, user: PublicUser) {
    if (!(await this.channels.addMember(channel.id, user.id, "member"))) return;
    await this.bus.publish({
      kind: "membership",
      userId: user.id,
      channelId: channel.id,
      joined: true,
      channel,
    });
    await this.bus.publish({
      kind: "channel",
      channelId: channel.id,
      event: { type: "member.joined", channelId: channel.id, user },
      exceptUserId: user.id,
    });
  }

  private async removeMember(channelId: string, userId: string): Promise<boolean> {
    if (!(await this.channels.removeMember(channelId, userId))) return false;
    await this.bus.publish({ kind: "membership", userId, channelId, joined: false });
    await this.bus.publish({
      kind: "channel",
      channelId,
      event: { type: "member.left", channelId, userId },
    });
    return true;
  }
}
