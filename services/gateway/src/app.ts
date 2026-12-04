import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";

import type { TokenService } from "./auth/tokens.js";
import type { HistoryClient } from "./clients/history.js";
import type { ModerationClient } from "./clients/moderation.js";
import type { Config } from "./config.js";
import { authHook, installErrorHandler } from "./http.js";
import type { EventBus } from "./realtime/bus.js";
import { Hub } from "./realtime/hub.js";
import type { Presence } from "./realtime/presence.js";
import type { RateLimiter } from "./realtime/ratelimit.js";
import type { MessageStream } from "./realtime/stream.js";
import type { ChannelRepo, UserRepo } from "./repos/types.js";
import { authRoutes } from "./routes/auth.js";
import { channelRoutes } from "./routes/channels.js";
import { messageRoutes } from "./routes/messages.js";
import { CLOSE, wsRoutes } from "./routes/ws.js";
import { ChannelService } from "./services/channels.js";
import { MessageService } from "./services/messages.js";

export type AppConfig = Pick<
  Config,
  "messageRate" | "loginRate" | "maxConnectionsPerUser" | "heartbeatMs" | "typingThrottleMs"
>;

export type Deps = {
  config: AppConfig;
  users: UserRepo;
  channels: ChannelRepo;
  history: HistoryClient;
  moderation: ModerationClient;
  stream: MessageStream;
  bus: EventBus;
  rateLimiter: RateLimiter;
  presence: Presence;
  tokens: TokenService;
  /** Readiness probes for this instance's own dependencies. */
  checks: Record<string, () => Promise<unknown>>;
};

export async function buildApp(
  deps: Deps,
  opts: FastifyServerOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({ bodyLimit: 64 * 1024, trustProxy: true, ...opts });
  app.decorateRequest("user", null);
  installErrorHandler(app);
  const hub = new Hub();
  await app.register(websocket, {
    options: { maxPayload: 64 * 1024 },
    // Replaces the plugin's default, which closes sockets without a close code.
    preClose: (done) => {
      hub.closeAll(CLOSE.shutdown, "server shutting down");
      done();
    },
  });

  const channels = new ChannelService(deps.channels, deps.users, deps.bus, deps.presence);
  const messages = new MessageService({ ...deps, channels, messageRate: deps.config.messageRate });

  await deps.bus.subscribe((event) => hub.dispatch(event));

  app.get("/healthz", () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    const results = await Promise.all(
      Object.entries(deps.checks).map(async ([name, check]) => {
        try {
          await check();
          return [name, "ok"] as const;
        } catch (err) {
          return [name, err instanceof Error ? err.message : String(err)] as const;
        }
      }),
    );
    const ok = results.every(([, v]) => v === "ok");
    return reply
      .status(ok ? 200 : 503)
      .send({ ...Object.fromEntries(results), connections: hub.size });
  });

  authRoutes(app, { ...deps, loginRate: deps.config.loginRate });
  wsRoutes(app, { ...deps, hub, messages, config: deps.config });

  await app.register((authed, _opts, done) => {
    authed.addHook("preHandler", authHook(deps.tokens, deps.users));
    channelRoutes(authed, { channels, messages });
    messageRoutes(authed, { messages });
    done();
  });

  app.addHook("onClose", async () => {
    await deps.bus.close();
  });
  return app;
}

// bench: 1796405879838
