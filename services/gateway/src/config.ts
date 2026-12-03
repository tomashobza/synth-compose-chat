import { z } from "zod";

const int = (fallback: number) => z.coerce.number().int().positive().default(fallback);

const schema = z.object({
  PORT: int(3000),
  HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default("redis://localhost:6379/0"),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  TOKEN_TTL_SECONDS: int(86_400),
  HISTORY_URL: z.url(),
  MODERATION_URL: z.url(),
  INTERNAL_TOKEN: z.string().default(""),
  MODERATION_TIMEOUT_MS: int(800),
  MODERATION_FAIL_MODE: z.enum(["open", "closed"]).default("closed"),
  HISTORY_TIMEOUT_MS: int(3000),
  RATE_LIMIT_MESSAGES: int(20),
  RATE_LIMIT_WINDOW_MS: int(10_000),
  RATE_LIMIT_LOGIN: int(20),
  RATE_LIMIT_LOGIN_WINDOW_MS: int(60_000),
  MAX_CONNECTIONS_PER_USER: int(10),
  STREAM_KEY: z.string().default("chat:messages"),
  STREAM_MAX_LEN: int(100_000),
  EVENTS_CHANNEL: z.string().default("chat:events"),
  PRESENCE_TTL_MS: int(45_000),
  HEARTBEAT_MS: int(15_000),
  TYPING_THROTTLE_MS: int(2_000),
});

export type Config = {
  port: number;
  host: string;
  logLevel: z.infer<typeof schema>["LOG_LEVEL"];
  databaseUrl: string;
  redisUrl: string;
  jwtSecret: string;
  tokenTtlSeconds: number;
  historyUrl: string;
  moderationUrl: string;
  internalToken: string;
  moderationTimeoutMs: number;
  moderationFailMode: "open" | "closed";
  historyTimeoutMs: number;
  messageRate: { limit: number; windowMs: number };
  loginRate: { limit: number; windowMs: number };
  maxConnectionsPerUser: number;
  streamKey: string;
  streamMaxLen: number;
  eventsChannel: string;
  presenceTtlMs: number;
  heartbeatMs: number;
  typingThrottleMs: number;
};

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`invalid configuration:\n  ${issues.join("\n  ")}`);
  }
  const e = parsed.data;
  return {
    port: e.PORT,
    host: e.HOST,
    logLevel: e.LOG_LEVEL,
    databaseUrl: e.DATABASE_URL,
    redisUrl: e.REDIS_URL,
    jwtSecret: e.JWT_SECRET,
    tokenTtlSeconds: e.TOKEN_TTL_SECONDS,
    historyUrl: e.HISTORY_URL,
    moderationUrl: e.MODERATION_URL,
    internalToken: e.INTERNAL_TOKEN,
    moderationTimeoutMs: e.MODERATION_TIMEOUT_MS,
    moderationFailMode: e.MODERATION_FAIL_MODE,
    historyTimeoutMs: e.HISTORY_TIMEOUT_MS,
    messageRate: { limit: e.RATE_LIMIT_MESSAGES, windowMs: e.RATE_LIMIT_WINDOW_MS },
    loginRate: { limit: e.RATE_LIMIT_LOGIN, windowMs: e.RATE_LIMIT_LOGIN_WINDOW_MS },
    maxConnectionsPerUser: e.MAX_CONNECTIONS_PER_USER,
    streamKey: e.STREAM_KEY,
    streamMaxLen: e.STREAM_MAX_LEN,
    eventsChannel: e.EVENTS_CHANNEL,
    presenceTtlMs: e.PRESENCE_TTL_MS,
    heartbeatMs: e.HEARTBEAT_MS,
    typingThrottleMs: e.TYPING_THROTTLE_MS,
  };
}
