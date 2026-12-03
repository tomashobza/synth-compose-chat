import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { HttpHistoryClient } from "../../src/clients/history.js";
import {
  FailPolicyModeration,
  HttpModerationClient,
  type ModerationClient,
} from "../../src/clients/moderation.js";
import { AppError } from "../../src/errors.js";

let upstream: FastifyInstance;
let baseUrl: string;
const seen: { method: string; url: string; auth?: string; body?: unknown }[] = [];

beforeAll(async () => {
  upstream = Fastify();
  upstream.addHook("onRequest", (req, _reply, done) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    done();
  });
  upstream.post("/v1/classify", (req) => {
    seen.at(-1)!.body = req.body;
    return { action: "mask", text: "d***", reasons: [], rules_version: "abc" };
  });
  upstream.get("/v1/messages/:id", (req, reply) => {
    const { id } = req.params as { id: string };
    if (id === "gone")
      return reply.status(409).send({ error: { code: "message_deleted", message: "deleted" } });
    if (id === "missing")
      return reply.status(404).send({ error: { code: "not_found", message: "nope" } });
    if (id === "boom") return reply.status(500).send("oops");
    if (id === "slow") return new Promise((r) => setTimeout(() => r({}), 500));
    return { id };
  });
  upstream.get("/v1/search", (req) => ({ results: [], nextCursor: null, url: req.url }));
  baseUrl = await upstream.listen({ port: 0, host: "127.0.0.1" });
});

afterAll(() => upstream.close());

const history = () =>
  new HttpHistoryClient({ baseUrl, token: "tok", timeoutMs: 200, service: "history" });

describe("HTTP clients", () => {
  it("sends the internal token and snake_case moderation payload", async () => {
    const client = new HttpModerationClient({
      baseUrl,
      token: "tok",
      timeoutMs: 500,
      service: "moderation",
    });
    const verdict = await client.classify({ text: "darn", userId: "u", channelId: "c" });
    expect(verdict).toEqual({ action: "mask", text: "d***", reasons: [] });
    const req = seen.at(-1)!;
    expect(req.auth).toBe("Bearer tok");
    expect(req.body).toEqual({ text: "darn", user_id: "u", channel_id: "c" });
  });

  it("maps upstream errors onto AppError codes", async () => {
    const codeOf = (p: Promise<unknown>) =>
      p.then(
        () => "ok",
        (e: AppError) => e.code,
      );
    await expect(codeOf(history().get("gone"))).resolves.toBe("message_deleted");
    await expect(codeOf(history().get("missing"))).resolves.toBe("not_found");
    await expect(codeOf(history().get("boom"))).resolves.toBe("upstream_unavailable");
    await expect(codeOf(history().get("slow"))).resolves.toBe("upstream_unavailable");
  });

  it("reports connection failures as upstream_unavailable", async () => {
    const dead = new HttpHistoryClient({
      baseUrl: "http://127.0.0.1:1",
      token: "",
      timeoutMs: 200,
      service: "history",
    });
    await expect(dead.get("x")).rejects.toMatchObject({ code: "upstream_unavailable" });
  });

  it("encodes repeated channel ids for search", async () => {
    await history().search("deploy now", ["a", "b"], { limit: 5 });
    expect(seen.at(-1)!.url).toBe("/v1/search?q=deploy+now&channelId=a&channelId=b&limit=5");
  });
});

describe("FailPolicyModeration", () => {
  const failing: ModerationClient = {
    classify: () => Promise.reject(new AppError("upstream_unavailable", "down")),
  };

  it("fails open by allowing the original text", async () => {
    const failures: unknown[] = [];
    const m = new FailPolicyModeration(failing, "open", (e) => failures.push(e));
    await expect(m.classify({ text: "hi", userId: "u", channelId: "c" })).resolves.toEqual({
      action: "allow",
      text: "hi",
      reasons: [],
    });
    expect(failures).toHaveLength(1);
  });

  it("fails closed by rejecting", async () => {
    const m = new FailPolicyModeration(failing, "closed", () => {});
    await expect(m.classify({ text: "hi", userId: "u", channelId: "c" })).rejects.toMatchObject({
      code: "upstream_unavailable",
    });
  });

  it("does not swallow programming errors", async () => {
    const broken: ModerationClient = { classify: () => Promise.reject(new TypeError("bug")) };
    const m = new FailPolicyModeration(broken, "open", () => {});
    await expect(m.classify({ text: "hi", userId: "u", channelId: "c" })).rejects.toBeInstanceOf(
      TypeError,
    );
  });
});
