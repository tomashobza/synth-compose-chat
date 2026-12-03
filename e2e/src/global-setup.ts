import { BASE_URL, GATEWAY_URL, HISTORY_URL, MODERATION_URL } from "./env.js";

const TARGETS = [
  `${BASE_URL}/nginx-health`,
  `${GATEWAY_URL}/readyz`,
  `${HISTORY_URL}/readyz`,
  `${MODERATION_URL}/healthz`,
];

/** Fails fast with a clear message when the stack is not up, instead of 30 timeouts. */
export default async function setup() {
  const deadline = Date.now() + 60_000;
  for (const url of TARGETS) {
    for (;;) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
        if (res.ok) break;
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) {
        throw new Error(`${url} is not healthy; start the stack with \`make up\` first`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}
