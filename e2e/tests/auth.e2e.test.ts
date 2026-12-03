import { describe, expect, it } from "vitest";

import { http, registerUser, uniq, type Session } from "../src/client.js";

describe("register and login", () => {
  it("registers, logs in and identifies the user", async () => {
    const username = uniq("Ana");
    const reg = await http<Session>("POST", "/api/auth/register", {
      body: { username, password: "e2e-password-123", displayName: "Ana E2E" },
    });
    expect(reg.status).toBe(201);

    const login = await http<Session>("POST", "/api/auth/login", {
      body: { username: username.toLowerCase(), password: "e2e-password-123" },
    });
    expect(login.status).toBe(200);
    expect(login.body.user).toEqual(reg.body.user);

    const me = await http<{ user: Session["user"] }>("GET", "/api/auth/me", {
      token: login.body.token,
    });
    expect(me.body.user).toMatchObject({ username, displayName: "Ana E2E" });
  });

  it("rejects bad credentials and duplicate usernames", async () => {
    const s = await registerUser();
    const wrong = await http("POST", "/api/auth/login", {
      body: { username: s.user.username, password: "not-the-password" },
    });
    expect(wrong.status).toBe(401);
    const dupe = await http("POST", "/api/auth/register", {
      body: { username: s.user.username.toUpperCase(), password: "e2e-password-123" },
    });
    expect(dupe.status).toBe(409);
  });

  it("requires a token for the API", async () => {
    expect((await http("GET", "/api/channels")).status).toBe(401);
    expect((await http("GET", "/api/channels", { token: "forged.token.value" })).status).toBe(401);
  });
});
