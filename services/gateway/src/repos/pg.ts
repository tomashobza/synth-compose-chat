import type pg from "pg";

import type { Channel, ChannelSummary, Member, PublicUser, Role, User } from "../domain.js";
import type { ChannelRepo, UserRepo, UserWithHash } from "./types.js";

const UNIQUE_VIOLATION = "23505";

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === UNIQUE_VIOLATION;
}

type UserRow = {
  id: string;
  username: string;
  display_name: string;
  created_at: Date;
  password_hash: string;
};

const toUser = (r: UserRow): User => ({
  id: r.id,
  username: r.username,
  displayName: r.display_name,
  createdAt: r.created_at.toISOString(),
});

export class PgUserRepo implements UserRepo {
  constructor(private readonly pool: pg.Pool) {}

  async create(input: { id: string; username: string; displayName: string; passwordHash: string }) {
    try {
      const { rows } = await this.pool.query<UserRow>(
        `INSERT INTO users (id, username, display_name, password_hash)
         VALUES ($1, $2, $3, $4)
         RETURNING id, username, display_name, created_at, password_hash`,
        [input.id, input.username, input.displayName, input.passwordHash],
      );
      return toUser(rows[0]!);
    } catch (err) {
      if (isUniqueViolation(err)) return null;
      throw err;
    }
  }

  async findByUsername(username: string): Promise<UserWithHash | null> {
    const { rows } = await this.pool.query<UserRow>(
      `SELECT id, username, display_name, created_at, password_hash FROM users WHERE lower(username) = lower($1)`,
      [username],
    );
    const row = rows[0];
    return row ? { ...toUser(row), passwordHash: row.password_hash } : null;
  }

  async findById(id: string): Promise<User | null> {
    const { rows } = await this.pool.query<UserRow>(
      `SELECT id, username, display_name, created_at, password_hash FROM users WHERE id = $1`,
      [id],
    );
    return rows[0] ? toUser(rows[0]) : null;
  }

  async findByIds(ids: readonly string[]): Promise<PublicUser[]> {
    if (ids.length === 0) return [];
    const { rows } = await this.pool.query<UserRow>(
      `SELECT id, username, display_name FROM users WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    return rows.map((r) => ({ id: r.id, username: r.username, displayName: r.display_name }));
  }
}

type ChannelRow = {
  id: string;
  name: string;
  topic: string;
  is_private: boolean;
  created_by: string;
  created_at: Date;
};

const toChannel = (r: ChannelRow): Channel => ({
  id: r.id,
  name: r.name,
  topic: r.topic,
  isPrivate: r.is_private,
  createdBy: r.created_by,
  createdAt: r.created_at.toISOString(),
});

const CHANNEL_COLUMNS = "c.id, c.name, c.topic, c.is_private, c.created_by, c.created_at";

export class PgChannelRepo implements ChannelRepo {
  constructor(private readonly pool: pg.Pool) {}

  async create(input: Omit<Channel, "createdAt">): Promise<Channel | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<ChannelRow>(
        `INSERT INTO channels AS c (id, name, topic, is_private, created_by)
         VALUES ($1, $2, $3, $4, $5) RETURNING ${CHANNEL_COLUMNS}`,
        [input.id, input.name, input.topic, input.isPrivate, input.createdBy],
      );
      await client.query(
        `INSERT INTO channel_members (channel_id, user_id, role) VALUES ($1, $2, 'owner')`,
        [input.id, input.createdBy],
      );
      await client.query("COMMIT");
      return toChannel(rows[0]!);
    } catch (err) {
      await client.query("ROLLBACK");
      if (isUniqueViolation(err)) return null;
      throw err;
    } finally {
      client.release();
    }
  }

  async findById(id: string): Promise<Channel | null> {
    const { rows } = await this.pool.query<ChannelRow>(
      `SELECT ${CHANNEL_COLUMNS} FROM channels c WHERE c.id = $1`,
      [id],
    );
    return rows[0] ? toChannel(rows[0]) : null;
  }

  async listVisible(userId: string): Promise<ChannelSummary[]> {
    const { rows } = await this.pool.query<
      ChannelRow & { member_count: number; is_member: boolean }
    >(
      `SELECT ${CHANNEL_COLUMNS},
              (SELECT count(*)::int FROM channel_members m WHERE m.channel_id = c.id) AS member_count,
              EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = $1) AS is_member
       FROM channels c
       WHERE NOT c.is_private
          OR EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = $1)
       ORDER BY lower(c.name)`,
      [userId],
    );
    return rows.map((r) => ({
      ...toChannel(r),
      memberCount: r.member_count,
      isMember: r.is_member,
    }));
  }

  async updateTopic(id: string, topic: string): Promise<Channel | null> {
    const { rows } = await this.pool.query<ChannelRow>(
      `UPDATE channels c SET topic = $2 WHERE c.id = $1 RETURNING ${CHANNEL_COLUMNS}`,
      [id, topic],
    );
    return rows[0] ? toChannel(rows[0]) : null;
  }

  async roleOf(channelId: string, userId: string): Promise<Role | null> {
    const { rows } = await this.pool.query<{ role: Role }>(
      `SELECT role FROM channel_members WHERE channel_id = $1 AND user_id = $2`,
      [channelId, userId],
    );
    return rows[0]?.role ?? null;
  }

  async addMember(channelId: string, userId: string, role: Role): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `INSERT INTO channel_members (channel_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [channelId, userId, role],
    );
    return rowCount === 1;
  }

  async removeMember(channelId: string, userId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `DELETE FROM channel_members WHERE channel_id = $1 AND user_id = $2`,
      [channelId, userId],
    );
    return rowCount === 1;
  }

  async listMembers(channelId: string): Promise<Member[]> {
    const { rows } = await this.pool.query<{
      id: string;
      username: string;
      display_name: string;
      role: Role;
      joined_at: Date;
    }>(
      `SELECT u.id, u.username, u.display_name, m.role, m.joined_at
       FROM channel_members m JOIN users u ON u.id = m.user_id
       WHERE m.channel_id = $1
       ORDER BY m.joined_at, u.id`,
      [channelId],
    );
    return rows.map((r) => ({
      id: r.id,
      username: r.username,
      displayName: r.display_name,
      role: r.role,
      joinedAt: r.joined_at.toISOString(),
    }));
  }

  async channelIdsOf(userId: string): Promise<string[]> {
    const { rows } = await this.pool.query<{ channel_id: string }>(
      `SELECT channel_id FROM channel_members WHERE user_id = $1`,
      [userId],
    );
    return rows.map((r) => r.channel_id);
  }
}
