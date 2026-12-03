import { AppError } from "../errors.js";
import { requestJson, type HttpOptions } from "./http.js";

export type ModerationAction = "allow" | "mask" | "flag" | "block";

export type ModerationReason = { rule: string; action: ModerationAction; detail: string };

export type Verdict = { action: ModerationAction; text: string; reasons: ModerationReason[] };

export interface ModerationClient {
  classify(input: { text: string; userId: string; channelId: string }): Promise<Verdict>;
}

export class HttpModerationClient implements ModerationClient {
  constructor(private readonly opts: HttpOptions) {}

  async classify(input: { text: string; userId: string; channelId: string }): Promise<Verdict> {
    const res = await requestJson<Verdict>(this.opts, "POST", "/v1/classify", {
      text: input.text,
      user_id: input.userId,
      channel_id: input.channelId,
    });
    return { action: res.action, text: res.text, reasons: res.reasons };
  }
}

/**
 * Applies the configured failure policy: "open" lets messages through
 * unmoderated while moderation is down, "closed" rejects them.
 */
export class FailPolicyModeration implements ModerationClient {
  constructor(
    private readonly inner: ModerationClient,
    private readonly mode: "open" | "closed",
    private readonly onFailure: (err: unknown) => void,
  ) {}

  async classify(input: { text: string; userId: string; channelId: string }): Promise<Verdict> {
    try {
      return await this.inner.classify(input);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      this.onFailure(err);
      if (this.mode === "open") return { action: "allow", text: input.text, reasons: [] };
      throw new AppError("upstream_unavailable", "moderation is unavailable, try again shortly");
    }
  }
}
