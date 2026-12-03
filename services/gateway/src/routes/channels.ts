import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { bodySchema, channelNameSchema, uuidSchema } from "../domain.js";
import { currentUser, parse } from "../http.js";
import type { ChannelService } from "../services/channels.js";
import type { MessageService } from "../services/messages.js";

const idParams = z.object({ id: uuidSchema });
const createSchema = z.object({
  name: channelNameSchema,
  topic: z.string().max(250).default(""),
  isPrivate: z.boolean().default(false),
});
const topicSchema = z.object({ topic: z.string().max(250) });
const inviteSchema = z.object({ username: z.string().min(1).max(64) });
const pageSchema = z
  .object({
    before: z.string().max(200).optional(),
    after: z.string().max(200).optional(),
    afterId: uuidSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .refine((q) => [q.before, q.after, q.afterId].filter(Boolean).length <= 1, {
    message: "use only one of before, after, afterId",
  });
const sendSchema = z.object({ body: bodySchema });

export function channelRoutes(
  app: FastifyInstance,
  deps: { channels: ChannelService; messages: MessageService },
) {
  const { channels, messages } = deps;

  app.get("/api/channels", async (req) => ({ channels: await channels.list(currentUser(req).id) }));

  app.post("/api/channels", async (req, reply) => {
    const input = parse(createSchema, req.body);
    const channel = await channels.create(currentUser(req), input);
    return reply.status(201).send({ channel });
  });

  app.get("/api/channels/:id", async (req) => {
    const { id } = parse(idParams, req.params);
    const { channel, role } = await channels.getVisible(id, currentUser(req).id);
    return { channel, role };
  });

  app.patch("/api/channels/:id", async (req) => {
    const { id } = parse(idParams, req.params);
    const { topic } = parse(topicSchema, req.body);
    return { channel: await channels.updateTopic(currentUser(req), id, topic) };
  });

  app.post("/api/channels/:id/join", async (req) => {
    const { id } = parse(idParams, req.params);
    return { channel: await channels.join(currentUser(req), id) };
  });

  app.post("/api/channels/:id/leave", async (req, reply) => {
    const { id } = parse(idParams, req.params);
    await channels.leave(currentUser(req), id);
    return reply.status(204).send();
  });

  app.get("/api/channels/:id/members", async (req) => {
    const { id } = parse(idParams, req.params);
    return { members: await channels.members(currentUser(req), id) };
  });

  app.post("/api/channels/:id/members", async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const { username } = parse(inviteSchema, req.body);
    const user = await channels.invite(currentUser(req), id, username);
    return reply.status(201).send({ user });
  });

  app.delete("/api/channels/:id/members/:userId", async (req, reply) => {
    const { id, userId } = parse(z.object({ id: uuidSchema, userId: uuidSchema }), req.params);
    await channels.kick(currentUser(req), id, userId);
    return reply.status(204).send();
  });

  app.get("/api/channels/:id/messages", async (req) => {
    const { id } = parse(idParams, req.params);
    const query = parse(pageSchema, req.query);
    return messages.page(currentUser(req), id, query);
  });

  app.post("/api/channels/:id/messages", async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const { body } = parse(sendSchema, req.body);
    const result = await messages.send(currentUser(req), id, body);
    if (result.ok) return reply.status(201).send({ message: result.message });
    const status = {
      blocked: 422,
      rate_limited: 429,
      not_member: 403,
      invalid: 400,
      upstream_unavailable: 503,
    }[result.code];
    if (result.retryAfterMs)
      void reply.header("retry-after", Math.ceil(result.retryAfterMs / 1000));
    return reply.status(status).send({
      error: { code: result.code, message: result.message, details: { reasons: result.reasons } },
    });
  });
}
