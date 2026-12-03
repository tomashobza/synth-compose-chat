import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { PgChannelRepo, PgUserRepo } from "../../src/repos/pg.js";
import { pool, uniq } from "./env.js";

let db: pg.Pool;
let users: PgUserRepo;
let channels: PgChannelRepo;
const createdUsers: string[] = [];
const createdChannels: string[] = [];

async function user(name = uniq("u")) {
  const u = await users.create({
    id: crypto.randomUUID(),
    username: name,
    displayName: name,
    passwordHash: "h",
  });
  if (!u) throw new Error("user exists");
  createdUsers.push(u.id);
  return u;
}

async function channel(owner: string, isPrivate = false) {
  const c = await channels.create({
    id: crypto.randomUUID(),
    name: uniq("c"),
    topic: "",
    isPrivate,
    createdBy: owner,
  });
  if (!c) throw new Error("channel exists");
  createdChannels.push(c.id);
  return c;
}

beforeAll(() => {
  db = pool();
  users = new PgUserRepo(db);
  channels = new PgChannelRepo(db);
});

afterAll(async () => {
  await db.query("DELETE FROM channels WHERE id = ANY($1::uuid[])", [createdChannels]);
  await db.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUsers]);
  await db.end();
});

describe("PgUserRepo", () => {
  it("creates and finds users case-insensitively", async () => {
    const name = uniq("Mixed");
    const u = await user(name);
    expect(u.username).toBe(name);
    const found = await users.findByUsername(name.toUpperCase());
    expect(found).toMatchObject({ id: u.id, passwordHash: "h" });
    expect(await users.findById(u.id)).toMatchObject({ username: name });
    expect(await users.findById(crypto.randomUUID())).toBeNull();
  });

  it("returns null on a duplicate username", async () => {
    const u = await user();
    const dupe = await users.create({
      id: crypto.randomUUID(),
      username: u.username.toUpperCase(),
      displayName: "x",
      passwordHash: "h",
    });
    expect(dupe).toBeNull();
  });

  it("batch-loads public profiles", async () => {
    const a = await user();
    const b = await user();
    const found = await users.findByIds([a.id, b.id, crypto.randomUUID()]);
    expect(found.map((u) => u.id).sort()).toEqual([a.id, b.id].sort());
    expect(await users.findByIds([])).toEqual([]);
  });
});

describe("PgChannelRepo", () => {
  it("creates a channel with its creator as owner", async () => {
    const owner = await user();
    const c = await channel(owner.id);
    expect(await channels.roleOf(c.id, owner.id)).toBe("owner");
    expect(await channels.findById(c.id)).toMatchObject({ name: c.name, isPrivate: false });
  });

  it("rolls back on duplicate names", async () => {
    const owner = await user();
    const c = await channel(owner.id);
    const dupe = await channels.create({
      id: crypto.randomUUID(),
      name: c.name.toUpperCase(),
      topic: "",
      isPrivate: false,
      createdBy: owner.id,
    });
    expect(dupe).toBeNull();
  });

  it("manages membership idempotently", async () => {
    const owner = await user();
    const member = await user();
    const c = await channel(owner.id);
    expect(await channels.addMember(c.id, member.id, "member")).toBe(true);
    expect(await channels.addMember(c.id, member.id, "member")).toBe(false);
    expect((await channels.listMembers(c.id)).map((m) => [m.id, m.role])).toEqual([
      [owner.id, "owner"],
      [member.id, "member"],
    ]);
    expect(await channels.channelIdsOf(member.id)).toEqual([c.id]);
    expect(await channels.removeMember(c.id, member.id)).toBe(true);
    expect(await channels.removeMember(c.id, member.id)).toBe(false);
    expect(await channels.roleOf(c.id, member.id)).toBeNull();
  });

  it("lists public and joined private channels with counts", async () => {
    const owner = await user();
    const viewer = await user();
    const pub = await channel(owner.id);
    const priv = await channel(owner.id, true);
    const joinedPriv = await channel(owner.id, true);
    await channels.addMember(joinedPriv.id, viewer.id, "member");

    const visible = await channels.listVisible(viewer.id);
    const ids = visible.map((c) => c.id);
    expect(ids).toContain(pub.id);
    expect(ids).toContain(joinedPriv.id);
    expect(ids).not.toContain(priv.id);
    const jp = visible.find((c) => c.id === joinedPriv.id)!;
    expect(jp).toMatchObject({ memberCount: 2, isMember: true });
    expect(visible.find((c) => c.id === pub.id)).toMatchObject({ memberCount: 1, isMember: false });
  });

  it("updates topics", async () => {
    const owner = await user();
    const c = await channel(owner.id);
    expect((await channels.updateTopic(c.id, "new topic"))?.topic).toBe("new topic");
    expect(await channels.updateTopic(crypto.randomUUID(), "x")).toBeNull();
  });
});
