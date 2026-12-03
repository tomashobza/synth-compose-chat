import { Redis } from "ioredis";
import pg from "pg";

export const DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://chat:chat@localhost:5437/chat";
export const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:6381/0";

export function pool() {
  return new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
}

export function redis() {
  return new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
}

export const uniq = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
