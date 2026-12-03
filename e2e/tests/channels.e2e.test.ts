import { describe, expect, it } from "vitest";

import { createChannel, http, join, registerUser } from "../src/client.js";

type Listed = { channels: { id: string; isMember: boolean; memberCount: number }[] };

describe("channels", () => {
  it("lets a second user discover and join a public channel", async () => {
    const owner = await registerUser("owner");
    const guest = await registerUser("guest");
    const channel = await createChannel(owner);

    const before = await http<Listed>("GET", "/api/channels", { token: guest.token });
    expect(before.body.channels.find((c) => c.id === channel.id)).toMatchObject({
      isMember: false,
      memberCount: 1,
    });

    await join(guest, channel.id);
    const after = await http<Listed>("GET", "/api/channels", { token: guest.token });
    expect(after.body.channels.find((c) => c.id === channel.id)).toMatchObject({
      isMember: true,
      memberCount: 2,
    });

    const members = await http<{ members: { id: string; role: string }[] }>(
      "GET",
      `/api/channels/${channel.id}/members`,
      {
        token: owner.token,
      },
    );
    expect(members.body.members.map((m) => [m.id, m.role])).toEqual([
      [owner.user.id, "owner"],
      [guest.user.id, "member"],
    ]);
  });

  it("keeps private channels invisible until invited", async () => {
    const owner = await registerUser("owner");
    const outsider = await registerUser("outsider");
    const secret = await createChannel(owner, { isPrivate: true });

    const listed = await http<Listed>("GET", "/api/channels", { token: outsider.token });
    expect(listed.body.channels.some((c) => c.id === secret.id)).toBe(false);
    expect(
      (await http("POST", `/api/channels/${secret.id}/join`, { token: outsider.token })).status,
    ).toBe(404);

    const invite = await http("POST", `/api/channels/${secret.id}/members`, {
      token: owner.token,
      body: { username: outsider.user.username },
    });
    expect(invite.status).toBe(201);
    expect(
      (await http("GET", `/api/channels/${secret.id}`, { token: outsider.token })).status,
    ).toBe(200);
  });
});
