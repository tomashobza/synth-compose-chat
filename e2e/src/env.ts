/** The public entry point (nginx), so every test also exercises the reverse proxy. */
export const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:9200";
export const WS_URL = BASE_URL.replace(/^http/, "ws") + "/ws";
export const GATEWAY_URL = process.env.E2E_GATEWAY_URL ?? "http://localhost:9201";
export const HISTORY_URL = process.env.E2E_HISTORY_URL ?? "http://localhost:9202";
export const MODERATION_URL = process.env.E2E_MODERATION_URL ?? "http://localhost:9203";
export const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN ?? "dev-internal-token";
