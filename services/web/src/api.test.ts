import { describe, expect, it, vi } from "vitest";

import { Api, ApiError } from "./api";

describe("Api", () => {
  it("sends the bearer token and JSON bodies", async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify({ channel: { id: "c" } }), { status: 201 })),
    );
    const api = new Api(null, fetchImpl).withToken("tok");
    await expect(api.createChannel("general")).resolves.toEqual({ id: "c" });
    expect(fetchImpl).toHaveBeenCalledWith("/api/channels", {
      method: "POST",
      headers: { authorization: "Bearer tok", "content-type": "application/json" },
      body: JSON.stringify({ name: "general" }),
    });
  });

  it("builds history queries", async () => {
    const fetchImpl = vi.fn((_url: string | URL | Request, _init?: RequestInit) =>
      Promise.resolve(new Response(JSON.stringify({ messages: [], olderCursor: null }))),
    );
    await new Api("t", fetchImpl).history("c1", "cur");
    expect(fetchImpl.mock.calls[0]![0]).toBe("/api/channels/c1/messages?limit=50&before=cur");
  });

  it("raises ApiError with the server code", async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { code: "conflict", message: "taken" } }), {
          status: 409,
        }),
      ),
    );
    const err = await new Api(null, fetchImpl).register("a", "b").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 409, code: "conflict", message: "taken" });
  });

  it("handles empty and non-JSON responses", async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(new Response("bad gateway", { status: 502, statusText: "Bad Gateway" })),
    );
    await expect(new Api(null, fetchImpl).channels()).rejects.toMatchObject({
      status: 502,
      code: "unknown",
    });
  });
});
