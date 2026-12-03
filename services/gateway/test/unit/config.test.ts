import { describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config.js";

const base = {
  DATABASE_URL: "postgres://x",
  JWT_SECRET: "x".repeat(32),
  HISTORY_URL: "http://history:8080",
  MODERATION_URL: "http://moderation:8000",
};

describe("loadConfig", () => {
  it("applies defaults", () => {
    const c = loadConfig(base);
    expect(c.port).toBe(3000);
    expect(c.moderationFailMode).toBe("closed");
    expect(c.messageRate).toEqual({ limit: 20, windowMs: 10_000 });
    expect(c.streamKey).toBe("chat:messages");
  });

  it("coerces numeric env vars", () => {
    const c = loadConfig({ ...base, PORT: "9201", RATE_LIMIT_MESSAGES: "5" });
    expect(c.port).toBe(9201);
    expect(c.messageRate.limit).toBe(5);
  });

  it("reports every invalid field", () => {
    expect(() =>
      loadConfig({ ...base, JWT_SECRET: "short", PORT: "-1", HISTORY_URL: "nope" }),
    ).toThrow(/JWT_SECRET[\s\S]*PORT|PORT[\s\S]*JWT_SECRET/);
  });

  it("rejects unknown fail modes", () => {
    expect(() => loadConfig({ ...base, MODERATION_FAIL_MODE: "maybe" })).toThrow(
      /MODERATION_FAIL_MODE/,
    );
  });
});
