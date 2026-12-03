import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";

import { fakeVerify, hashPassword, verifyPassword } from "../../src/auth/passwords.js";
import { TokenService, bearerToken } from "../../src/auth/tokens.js";

const FAST = { N: 1 << 10, r: 8, p: 1 };

describe("passwords", () => {
  it("verifies the right password only", async () => {
    const hash = await hashPassword("hunter2hunter2", FAST);
    expect(hash).toMatch(/^scrypt\$1024\$8\$1\$/);
    await expect(verifyPassword("hunter2hunter2", hash)).resolves.toBe(true);
    await expect(verifyPassword("hunter2hunter3", hash)).resolves.toBe(false);
  });

  it("salts every hash", async () => {
    expect(await hashPassword("same", FAST)).not.toBe(await hashPassword("same", FAST));
  });

  it("normalizes unicode so equivalent forms match", async () => {
    const hash = await hashPassword("caf\u00e9-password", FAST);
    await expect(verifyPassword("cafe\u0301-password", hash)).resolves.toBe(true);
  });

  it("rejects malformed stored hashes", async () => {
    for (const bad of ["", "bcrypt$x", "scrypt$a$b$c$d$e", "scrypt$1024$8$1$c2FsdA$c2hvcnQ"]) {
      await expect(verifyPassword("x", bad)).resolves.toBe(false);
    }
  });

  it("fakeVerify always fails", async () => {
    await expect(fakeVerify("anything")).resolves.toBe(false);
  });
});

describe("tokens", () => {
  const secret = "s".repeat(40);
  const tokens = new TokenService(secret, 60);

  it("round-trips claims", async () => {
    const { token, expiresAt } = await tokens.issue({ userId: "u1", username: "ana" });
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now());
    await expect(tokens.verify(token)).resolves.toEqual({ userId: "u1", username: "ana" });
  });

  it("rejects tampered, foreign and expired tokens", async () => {
    const { token } = await tokens.issue({ userId: "u1", username: "ana" });
    const [h, p, s] = token.split(".");
    await expect(tokens.verify(`${h}.${p}x.${s}`)).resolves.toBeNull();
    await expect(new TokenService("o".repeat(40), 60).verify(token)).resolves.toBeNull();
    await expect(tokens.verify("garbage")).resolves.toBeNull();

    const expired = await new SignJWT({ username: "ana" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("u1")
      .setIssuer("compose-chat")
      .setAudience("compose-chat-clients")
      .setExpirationTime(Math.floor(Date.now() / 1000) - 10)
      .sign(new TextEncoder().encode(secret));
    await expect(tokens.verify(expired)).resolves.toBeNull();
  });

  it("parses bearer headers", () => {
    expect(bearerToken("Bearer abc")).toBe("abc");
    expect(bearerToken("bearer abc")).toBe("abc");
    expect(bearerToken("Basic abc")).toBeNull();
    expect(bearerToken("Bearer")).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
  });
});
