import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { bodySchema, emojiSchema, uuidSchema } from "../domain.js";
import { currentUser, parse } from "../http.js";
import type { MessageService } from "../services/messages.js";

const idParams = z.object({ id: uuidSchema });
const reactionParams = z.object({ id: uuidSchema, emoji: emojiSchema });
const searchSchema = z.object({
  q: z.string().trim().min(1).max(256),
  channelId: uuidSchema.optional(),
  before: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export function messageRoutes(app: FastifyInstance, deps: { messages: MessageService }) {
  const { messages } = deps;

  app.patch("/api/messages/:id", async (req) => {
    const { id } = parse(idParams, req.params);
    const { body } = parse(z.object({ body: bodySchema }), req.body);
    return { message: await messages.edit(currentUser(req), id, body) };
  });

  app.delete("/api/messages/:id", async (req, reply) => {
    const { id } = parse(idParams, req.params);
    await messages.remove(currentUser(req), id);
    return reply.status(204).send();
  });

  app.get("/api/messages/:id/edits", async (req) => {
    const { id } = parse(idParams, req.params);
    return { edits: await messages.edits(currentUser(req), id) };
  });

  app.put("/api/messages/:id/reactions/:emoji", async (req) => {
    const { id, emoji } = parse(reactionParams, req.params);
    return { reactions: await messages.react(currentUser(req), id, emoji, true) };
  });

  app.delete("/api/messages/:id/reactions/:emoji", async (req) => {
    const { id, emoji } = parse(reactionParams, req.params);
    return { reactions: await messages.react(currentUser(req), id, emoji, false) };
  });

  app.get("/api/search", async (req) => {
    const { q, ...opts } = parse(searchSchema, req.query);
    return messages.search(currentUser(req), q, opts);
  });
}
