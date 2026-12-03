import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";

import type { PublicUser } from "./domain.js";
import { AppError, badRequest } from "./errors.js";
import { bearerToken, type TokenService } from "./auth/tokens.js";
import type { UserRepo } from "./repos/types.js";
import { toPublic } from "./domain.js";

declare module "fastify" {
  interface FastifyRequest {
    user: PublicUser | null;
  }
}

export function parse<S extends z.ZodType>(schema: S, data: unknown): z.infer<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw badRequest("invalid request", {
      issues: result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  return result.data;
}

export function currentUser(req: FastifyRequest): PublicUser {
  if (!req.user) throw new AppError("unauthorized", "authentication required");
  return req.user;
}

export async function resolveUser(
  tokens: TokenService,
  users: UserRepo,
  token: string | null,
): Promise<PublicUser | null> {
  if (!token) return null;
  const claims = await tokens.verify(token);
  if (!claims) return null;
  // A valid token for a deleted account must not authenticate.
  const user = await users.findById(claims.userId);
  return user ? toPublic(user) : null;
}

export function authHook(tokens: TokenService, users: UserRepo) {
  return async (req: FastifyRequest) => {
    req.user = await resolveUser(tokens, users, bearerToken(req.headers.authorization));
    if (!req.user) throw new AppError("unauthorized", "missing or invalid token");
  };
}

export function installErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((err: FastifyError | AppError, req: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof AppError) {
      if (err.code === "rate_limited" && typeof err.details?.retryAfterMs === "number") {
        void reply.header("retry-after", Math.ceil(err.details.retryAfterMs / 1000));
      }
      if (err.code === "upstream_unavailable") req.log.warn({ err }, "upstream failure");
      return reply
        .status(err.status)
        .send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (typeof err.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500) {
      return reply
        .status(err.statusCode)
        .send({ error: { code: "bad_request", message: err.message } });
    }
    req.log.error({ err }, "unhandled error");
    return reply.status(500).send({ error: { code: "internal", message: "internal error" } });
  });
  app.setNotFoundHandler((_req, reply) =>
    reply.status(404).send({ error: { code: "not_found", message: "route not found" } }),
  );
}
