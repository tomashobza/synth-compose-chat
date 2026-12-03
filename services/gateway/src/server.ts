import { Redis } from "ioredis";
import pg from "pg";

import { buildApp } from "./app.js";
import { TokenService } from "./auth/tokens.js";
import { HttpHistoryClient } from "./clients/history.js";
import { FailPolicyModeration, HttpModerationClient } from "./clients/moderation.js";
import { loadConfig } from "./config.js";
import { RedisEventBus } from "./realtime/bus.js";
import { RedisPresence } from "./realtime/presence.js";
import { RedisRateLimiter } from "./realtime/ratelimit.js";
import { RedisMessageStream } from "./realtime/stream.js";
import { PgChannelRepo, PgUserRepo } from "./repos/pg.js";

async function main() {
  const config = loadConfig();
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 3 });
  // A subscribed ioredis connection cannot issue normal commands, so pub/sub gets its own.
  const subscriber = new Redis(config.redisUrl);

  const app = await buildApp(
    {
      config,
      users: new PgUserRepo(pool),
      channels: new PgChannelRepo(pool),
      history: new HttpHistoryClient({
        baseUrl: config.historyUrl,
        token: config.internalToken,
        timeoutMs: config.historyTimeoutMs,
        service: "history",
      }),
      moderation: new FailPolicyModeration(
        new HttpModerationClient({
          baseUrl: config.moderationUrl,
          token: config.internalToken,
          timeoutMs: config.moderationTimeoutMs,
          service: "moderation",
        }),
        config.moderationFailMode,
        (err) => app.log.warn({ err }, "moderation call failed"),
      ),
      stream: new RedisMessageStream(redis, config.streamKey, config.streamMaxLen),
      bus: new RedisEventBus(redis, subscriber, config.eventsChannel, (err) =>
        app.log.error({ err }, "bad bus event"),
      ),
      rateLimiter: new RedisRateLimiter(redis),
      presence: new RedisPresence(redis, config.presenceTtlMs),
      tokens: new TokenService(config.jwtSecret, config.tokenTtlSeconds),
      checks: {
        postgres: () => pool.query("SELECT 1"),
        redis: () => redis.ping(),
      },
    },
    { logger: { level: config.logLevel } },
  );

  app.addHook("onClose", async () => {
    await pool.end();
    subscriber.disconnect();
    redis.disconnect();
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      app.log.info({ signal }, "shutting down");
      app.close().then(
        () => process.exit(0),
        (err: unknown) => {
          app.log.error({ err }, "shutdown failed");
          process.exit(1);
        },
      );
    });
  }

  await app.listen({ port: config.port, host: config.host });
}

main().catch((err: unknown) => {
  process.stderr.write(
    `gateway failed to start: ${err instanceof Error ? err.stack : String(err)}\n`,
  );
  process.exit(1);
});
