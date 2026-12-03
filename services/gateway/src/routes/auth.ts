import { randomUUID } from "node:crypto";

import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { fakeVerify, hashPassword, verifyPassword } from "../auth/passwords.js";
import type { TokenService } from "../auth/tokens.js";
import type { Config } from "../config.js";
import { toPublic, usernameSchema } from "../domain.js";
import { AppError } from "../errors.js";
import { authHook, currentUser, parse } from "../http.js";
import type { RateLimiter } from "../realtime/ratelimit.js";
import type { UserRepo } from "../repos/types.js";

const passwordSchema = z.string().min(8).max(128);

const registerSchema = z.object({
  username: usernameSchema,
  password: passwordSchema,
  displayName: z.string().trim().min(1).max(64).optional(),
});

const loginSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(128),
});

export function authRoutes(
  app: FastifyInstance,
  deps: {
    users: UserRepo;
    tokens: TokenService;
    rateLimiter: RateLimiter;
    loginRate: Config["loginRate"];
  },
) {
  const { users, tokens, rateLimiter, loginRate } = deps;

  async function throttle(key: string) {
    const rate = await rateLimiter.hit(key, loginRate.limit, loginRate.windowMs);
    if (!rate.allowed) {
      throw new AppError("rate_limited", "too many attempts, slow down", {
        retryAfterMs: rate.retryAfterMs,
      });
    }
  }

  app.post("/api/auth/register", async (req, reply) => {
    const input = parse(registerSchema, req.body);
    await throttle(`register:${req.ip}`);
    const user = await users.create({
      id: randomUUID(),
      username: input.username,
      displayName: input.displayName ?? input.username,
      passwordHash: await hashPassword(input.password),
    });
    if (!user) throw new AppError("conflict", "username is already taken");
    const session = await tokens.issue({ userId: user.id, username: user.username });
    return reply.status(201).send({ ...session, user: toPublic(user) });
  });

  app.post("/api/auth/login", async (req) => {
    const input = parse(loginSchema, req.body);
    await throttle(`login:${req.ip}:${input.username.toLowerCase()}`);
    const user = await users.findByUsername(input.username);
    const ok = user
      ? await verifyPassword(input.password, user.passwordHash)
      : await fakeVerify(input.password);
    if (!user || !ok) throw new AppError("unauthorized", "invalid username or password");
    const session = await tokens.issue({ userId: user.id, username: user.username });
    return { ...session, user: toPublic(user) };
  });

  app.get("/api/auth/me", { preHandler: authHook(tokens, users) }, (req) => ({
    user: currentUser(req),
  }));
}
