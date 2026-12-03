import { describe, expect, it } from "vitest";

import { BASE_URL, GATEWAY_URL, HISTORY_URL, INTERNAL_TOKEN, MODERATION_URL } from "../src/env.js";

describe("stack health", () => {
  it("serves the web client through nginx", async () => {
    const res = await fetch(`${BASE_URL}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<div id="root">');
    const deep = await fetch(`${BASE_URL}/channels/some/client/route`);
    expect(deep.status).toBe(200);
  });

  it("reports every dependency ready", async () => {
    const gateway = await (await fetch(`${GATEWAY_URL}/readyz`)).json();
    expect(gateway).toMatchObject({ postgres: "ok", redis: "ok" });
    const history = await (await fetch(`${HISTORY_URL}/readyz`)).json();
    expect(history).toEqual({ postgres: "ok", consumer: "ok" });
  });

  it("protects internal service APIs with the internal token", async () => {
    expect((await fetch(`${HISTORY_URL}/v1/stats`)).status).toBe(401);
    const stats = await fetch(`${HISTORY_URL}/v1/stats`, {
      headers: { authorization: `Bearer ${INTERNAL_TOKEN}` },
    });
    expect(stats.status).toBe(200);
    const rules = await fetch(`${MODERATION_URL}/v1/rules`, {
      headers: { authorization: `Bearer ${INTERNAL_TOKEN}` },
    });
    expect(((await rules.json()) as { custom_rules: string[] }).custom_rules).toContain(
      "card-number",
    );
  });
});
