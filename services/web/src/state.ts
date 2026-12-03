import type { Channel, Message, ServerEvent, User } from "./types";

export type Pending = { clientMsgId: string; channelId: string; body: string; error?: string };

export type ChatState = {
  me: User | null;
  channels: Record<string, Channel>;
  messages: Record<string, Message[]>;
  olderCursor: Record<string, string | null>;
  pending: Pending[];
  typing: Record<string, Record<string, { name: string; until: number }>>;
  online: Record<string, boolean>;
  notice: string | null;
};

export const initialState: ChatState = {
  me: null,
  channels: {},
  messages: {},
  olderCursor: {},
  pending: [],
  typing: {},
  online: {},
  notice: null,
};

export type Action =
  | { type: "event"; event: ServerEvent; now: number }
  | { type: "channels.loaded"; channels: Channel[] }
  | {
      type: "history.loaded";
      channelId: string;
      messages: Message[];
      olderCursor: string | null;
      prepend: boolean;
    }
  | { type: "send"; pending: Pending }
  | { type: "notice.clear" };

const TYPING_MS = 5000;

/** Inserts messages keeping (createdAt, id) order and replacing ones already present. */
export function mergeMessages(existing: Message[], incoming: Message[]): Message[] {
  const byId = new Map(existing.map((m) => [m.id, m]));
  for (const m of incoming) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) =>
    a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt.localeCompare(b.createdAt),
  );
}

function updateMessage(
  state: ChatState,
  channelId: string,
  id: string,
  fn: (m: Message) => Message,
): ChatState {
  const list = state.messages[channelId];
  if (!list) return state;
  return {
    ...state,
    messages: { ...state.messages, [channelId]: list.map((m) => (m.id === id ? fn(m) : m)) },
  };
}

function addMessages(state: ChatState, channelId: string, incoming: Message[]): ChatState {
  return {
    ...state,
    messages: {
      ...state.messages,
      [channelId]: mergeMessages(state.messages[channelId] ?? [], incoming),
    },
  };
}

function onEvent(state: ChatState, event: ServerEvent, now: number): ChatState {
  switch (event.type) {
    case "hello":
      return { ...state, me: event.user };
    case "message.new": {
      const typing = { ...state.typing[event.message.channelId] };
      delete typing[event.message.authorId];
      const next = addMessages(state, event.message.channelId, [event.message]);
      return { ...next, typing: { ...next.typing, [event.message.channelId]: typing } };
    }
    case "message.ack":
      return addMessages(
        { ...state, pending: state.pending.filter((p) => p.clientMsgId !== event.clientMsgId) },
        event.message.channelId,
        [event.message],
      );
    case "message.rejected":
      return {
        ...state,
        pending: state.pending.map((p) =>
          p.clientMsgId === event.clientMsgId ? { ...p, error: event.message } : p,
        ),
      };
    case "message.updated":
      return updateMessage(state, event.message.channelId, event.message.id, (m) => ({
        ...event.message,
        author: event.message.author ?? m.author,
      }));
    case "message.deleted":
      return updateMessage(state, event.channelId, event.messageId, (m) => ({
        ...m,
        body: "",
        deletedAt: new Date(now).toISOString(),
        reactions: [],
      }));
    case "reaction.updated":
      return updateMessage(state, event.channelId, event.messageId, (m) => ({
        ...m,
        reactions: event.reactions,
      }));
    case "typing":
      return {
        ...state,
        typing: {
          ...state.typing,
          [event.channelId]: {
            ...state.typing[event.channelId],
            [event.user.id]: { name: event.user.displayName, until: now + TYPING_MS },
          },
        },
      };
    case "presence":
      return { ...state, online: { ...state.online, [event.userId]: event.status === "online" } };
    case "channel.joined":
    case "channel.updated":
      return {
        ...state,
        channels: {
          ...state.channels,
          [event.channel.id]: {
            ...state.channels[event.channel.id],
            ...event.channel,
            isMember: true,
          },
        },
      };
    case "channel.left": {
      const channel = state.channels[event.channelId];
      if (!channel) return state;
      return {
        ...state,
        channels: { ...state.channels, [event.channelId]: { ...channel, isMember: false } },
      };
    }
    case "backfill":
      return event.error ? state : addMessages(state, event.channelId, event.messages);
    case "error":
      return { ...state, notice: event.message };
    case "member.joined":
    case "member.left":
    case "pong":
      return state;
  }
}

export function reducer(state: ChatState, action: Action): ChatState {
  switch (action.type) {
    case "event":
      return onEvent(state, action.event, action.now);
    case "channels.loaded":
      return { ...state, channels: Object.fromEntries(action.channels.map((c) => [c.id, c])) };
    case "history.loaded": {
      const next = addMessages(state, action.channelId, action.messages);
      const keepCursor = !action.prepend && state.olderCursor[action.channelId] !== undefined;
      return keepCursor
        ? next
        : { ...next, olderCursor: { ...next.olderCursor, [action.channelId]: action.olderCursor } };
    }
    case "send":
      return { ...state, pending: [...state.pending, action.pending] };
    case "notice.clear":
      return { ...state, notice: null };
  }
}

export function typingNames(state: ChatState, channelId: string, now: number): string[] {
  return Object.entries(state.typing[channelId] ?? {})
    .filter(([id, t]) => t.until > now && id !== state.me?.id)
    .map(([, t]) => t.name)
    .sort();
}

export function lastMessageIds(state: ChatState): { channelId: string; lastMessageId?: string }[] {
  return Object.values(state.channels)
    .filter((c) => c.isMember)
    .map((c) => {
      const last = state.messages[c.id]?.at(-1);
      return last ? { channelId: c.id, lastMessageId: last.id } : { channelId: c.id };
    });
}
