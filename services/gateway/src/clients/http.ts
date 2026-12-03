import { AppError, type ErrorCode } from "../errors.js";

export type HttpOptions = { baseUrl: string; token: string; timeoutMs: number; service: string };

type UpstreamError = { error?: { code?: string; message?: string } };

const PASSTHROUGH: Record<number, ErrorCode> = {
  400: "bad_request",
  403: "forbidden",
  404: "not_found",
};

/** Small JSON-over-HTTP helper shared by the internal service clients. */
export async function requestJson<T>(
  opts: HttpOptions,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(new URL(path, opts.baseUrl), {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    throw new AppError("upstream_unavailable", `${opts.service} unavailable`, {
      cause: err instanceof Error ? err.message : String(err),
    });
  }
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (res.ok) return parsed as T;

  const upstream = (parsed ?? {}) as UpstreamError;
  const message = upstream.error?.message ?? `${opts.service} returned ${res.status}`;
  if (res.status === 409 && upstream.error?.code === "message_deleted") {
    throw new AppError("message_deleted", message);
  }
  const code = PASSTHROUGH[res.status];
  if (code) throw new AppError(code, message);
  throw new AppError("upstream_unavailable", `${opts.service} error: ${message}`, {
    status: res.status,
  });
}
