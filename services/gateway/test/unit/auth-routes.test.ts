import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { api, register, startApp, type TestApp } from "../support/harness.js";

let t: TestApp;
beforeEach(async () => {
  t = await startApp({ config: { loginRate: { limit: 3, windowMs: 60_000 } } });
});
afterEach(() => t.close());

describe("auth routes", () => {
  it("registers and returns a usable token", async () => {
    const res = await api<{ token: string; user: { username: string; displayName: string } }>(
      t,
      null,
      "POST",
      "/api/auth/register",
      { username: "Ana", password: "longenough", displayName: "Ana K" },
    );
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ username: "Ana", displayName: "Ana K" });
    const me = await api<{ user: { username: string } }>(
      t,
      { token: res.body.token, user: res.body.user as never },
      "GET",
      "/api/auth/me",
    );
    expect(me.body.user.username).toBe("Ana");
  });

  it("defaults displayName to the username", async () => {
    const s = await register(t, "bobby");
    expect(s.user.displayName).toBe("bobby");
  });

  it("rejects duplicate usernames case-insensitively", async () => {
    await register(t, "carol");
    const res = await api(t, null, "POST", "/api/auth/register", {
      username: "CAROL",
      password: "longenough",
    });
    expect(res.status).toBe(409);
  });

  it("validates input", async () => {
    for (const payload of [
      { username: "x", password: "longenough" },
      { username: "has space", password: "longenough" },
      { username: "okname", password: "short" },
      {},
    ]) {
      const res = await api<{ error: { code: string } }>(
        t,
        null,
        "POST",
        "/api/auth/register",
        payload,
      );
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("bad_request");
    }
  });

  it("logs in with the right password only", async () => {
    await register(t, "dana");
    const ok = await api<{ token: string }>(t, null, "POST", "/api/auth/login", {
      username: "DANA",
      password: "correct horse battery",
    });
    expect(ok.status).toBe(200);
    expect(ok.body.token).toBeTruthy();
    const bad = await api(t, null, "POST", "/api/auth/login", {
      username: "dana",
      password: "wrong-password",
    });
    expect(bad.status).toBe(401);
    const unknown = await api(t, null, "POST", "/api/auth/login", {
      username: "nobody",
      password: "whatever1",
    });
    expect(unknown.status).toBe(401);
  });

  it("rate limits login attempts per username", async () => {
    await register(t, "eve");
    const attempt = () =>
      api(t, null, "POST", "/api/auth/login", { username: "eve", password: "wrong-password" });
    for (let i = 0; i < 3; i++) expect((await attempt()).status).toBe(401);
    const limited = await t.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "eve", password: "correct horse battery" },
    });
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("requires a valid token for protected routes", async () => {
    expect((await api(t, null, "GET", "/api/channels")).status).toBe(401);
    const forged = { token: "not.a.jwt", user: { id: "", username: "", displayName: "" } };
    expect((await api(t, forged, "GET", "/api/auth/me")).status).toBe(401);
  });

  it("rejects tokens of deleted users", async () => {
    const s = await register(t, "frank");
    t.shared.users.rows.delete(s.user.id);
    expect((await api(t, s, "GET", "/api/auth/me")).status).toBe(401);
  });

  it("serves health and readiness", async () => {
    expect((await api(t, null, "GET", "/healthz")).status).toBe(200);
    const ready = await api<{ memory: string; connections: number }>(t, null, "GET", "/readyz");
    expect(ready.body).toEqual({ memory: "ok", connections: 0 });
  });

  it("returns JSON 404s for unknown routes", async () => {
    const res = await api<{ error: { code: string } }>(t, null, "GET", "/nope");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("not_found");
  });
});
