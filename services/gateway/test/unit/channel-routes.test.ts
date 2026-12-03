import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ChannelSummary } from "../../src/domain.js";
import {
  api,
  createChannel,
  register,
  startApp,
  type Session,
  type TestApp,
} from "../support/harness.js";

let t: TestApp;
let owner: Session;
let other: Session;

beforeEach(async () => {
  t = await startApp();
  owner = await register(t);
  other = await register(t);
});
afterEach(() => t.close());

describe("channel routes", () => {
  it("creates a channel owned by the creator", async () => {
    const res = await api<{ channel: { id: string; name: string; isPrivate: boolean } }>(
      t,
      owner,
      "POST",
      "/api/channels",
      {
        name: "general",
        topic: "all hands",
      },
    );
    expect(res.status).toBe(201);
    expect(res.body.channel).toMatchObject({ name: "general", isPrivate: false });
    const detail = await api<{ role: string }>(
      t,
      owner,
      "GET",
      `/api/channels/${res.body.channel.id}`,
    );
    expect(detail.body.role).toBe("owner");
  });

  it("rejects duplicate and invalid names", async () => {
    await createChannel(t, owner, "dupe");
    expect((await api(t, other, "POST", "/api/channels", { name: "dupe" })).status).toBe(409);
    expect((await api(t, owner, "POST", "/api/channels", { name: "Has Caps" })).status).toBe(400);
    expect((await api(t, owner, "POST", "/api/channels", { name: "x" })).status).toBe(400);
  });

  it("lists public channels and only the private ones you belong to", async () => {
    await createChannel(t, owner, "open");
    await createChannel(t, owner, "secret", true);
    const mine = await api<{ channels: ChannelSummary[] }>(t, owner, "GET", "/api/channels");
    expect(mine.body.channels.map((c) => c.name)).toEqual(["open", "secret"]);
    const theirs = await api<{ channels: ChannelSummary[] }>(t, other, "GET", "/api/channels");
    expect(theirs.body.channels.map((c) => [c.name, c.isMember])).toEqual([["open", false]]);
  });

  it("joins and leaves public channels idempotently", async () => {
    const id = await createChannel(t, owner, "lobby");
    expect((await api(t, other, "POST", `/api/channels/${id}/join`)).status).toBe(200);
    expect((await api(t, other, "POST", `/api/channels/${id}/join`)).status).toBe(200);
    const members = await api<{ members: { username: string; role: string; online: boolean }[] }>(
      t,
      owner,
      "GET",
      `/api/channels/${id}/members`,
    );
    expect(members.body.members.map((m) => m.role)).toEqual(["owner", "member"]);
    expect(members.body.members.every((m) => m.online === false)).toBe(true);
    expect((await api(t, other, "POST", `/api/channels/${id}/leave`)).status).toBe(204);
    expect((await api(t, other, "POST", `/api/channels/${id}/leave`)).status).toBe(403);
  });

  it("hides private channels from non-members", async () => {
    const id = await createChannel(t, owner, "hidden", true);
    expect((await api(t, other, "GET", `/api/channels/${id}`)).status).toBe(404);
    expect((await api(t, other, "POST", `/api/channels/${id}/join`)).status).toBe(404);
    expect((await api(t, other, "GET", `/api/channels/${id}/messages`)).status).toBe(404);
  });

  it("lets owners invite to private channels", async () => {
    const id = await createChannel(t, owner, "inner", true);
    const res = await api<{ user: { id: string } }>(
      t,
      owner,
      "POST",
      `/api/channels/${id}/members`,
      {
        username: other.user.username,
      },
    );
    expect(res.status).toBe(201);
    expect(res.body.user.id).toBe(other.user.id);
    expect((await api(t, other, "GET", `/api/channels/${id}`)).status).toBe(200);
    const third = await register(t);
    expect(
      (
        await api(t, other, "POST", `/api/channels/${id}/members`, {
          username: third.user.username,
        })
      ).status,
    ).toBe(403);
    expect(
      (await api(t, owner, "POST", `/api/channels/${id}/members`, { username: "ghost" })).status,
    ).toBe(404);
  });

  it("lets owners kick members but not themselves", async () => {
    const id = await createChannel(t, owner, "kickable");
    await api(t, other, "POST", `/api/channels/${id}/join`);
    expect(
      (await api(t, other, "DELETE", `/api/channels/${id}/members/${owner.user.id}`)).status,
    ).toBe(403);
    expect(
      (await api(t, owner, "DELETE", `/api/channels/${id}/members/${owner.user.id}`)).status,
    ).toBe(400);
    expect(
      (await api(t, owner, "DELETE", `/api/channels/${id}/members/${other.user.id}`)).status,
    ).toBe(204);
    expect(
      (await api(t, owner, "DELETE", `/api/channels/${id}/members/${other.user.id}`)).status,
    ).toBe(404);
  });

  it("restricts topic changes to owners and broadcasts them", async () => {
    const id = await createChannel(t, owner, "topical");
    await api(t, other, "POST", `/api/channels/${id}/join`);
    expect(
      (await api(t, other, "PATCH", `/api/channels/${id}`, { topic: "mine now" })).status,
    ).toBe(403);
    const res = await api<{ channel: { topic: string } }>(
      t,
      owner,
      "PATCH",
      `/api/channels/${id}`,
      { topic: "Q3" },
    );
    expect(res.body.channel.topic).toBe("Q3");
    expect(
      t.shared.bus.published.some(
        (e) => e.kind === "channel" && e.event.type === "channel.updated",
      ),
    ).toBe(true);
  });

  it("validates ids", async () => {
    expect((await api(t, owner, "GET", "/api/channels/not-a-uuid")).status).toBe(400);
    expect((await api(t, owner, "GET", `/api/channels/${crypto.randomUUID()}`)).status).toBe(404);
  });
});
