import type { Pending } from "../state";
import type { Message } from "../types";

type Props = {
  messages: Message[];
  pending: Pending[];
  myId: string | undefined;
  canLoadOlder: boolean;
  onLoadOlder: () => void;
  onReact: (messageId: string, emoji: string, add: boolean) => void;
};

const QUICK_REACTIONS = ["👍", "🎉"];

export function MessageList({
  messages,
  pending,
  myId,
  canLoadOlder,
  onLoadOlder,
  onReact,
}: Props) {
  return (
    <ol className="messages" aria-label="Messages">
      {canLoadOlder && (
        <li>
          <button className="link" onClick={onLoadOlder}>
            Load older messages
          </button>
        </li>
      )}
      {messages.map((m) => (
        <li key={m.id} className={m.flagged ? "flagged" : undefined}>
          <strong>{m.author?.displayName ?? "unknown"}</strong>{" "}
          <time dateTime={m.createdAt}>{new Date(m.createdAt).toLocaleTimeString()}</time>
          {m.deletedAt ? (
            <p className="deleted">message deleted</p>
          ) : (
            <p>
              {m.body}
              {m.editedAt && <span className="edited"> (edited)</span>}
            </p>
          )}
          {!m.deletedAt && (
            <div className="reactions">
              {QUICK_REACTIONS.map((emoji) => {
                const r = m.reactions.find((x) => x.emoji === emoji);
                const mine = !!myId && !!r?.userIds.includes(myId);
                return (
                  <button
                    key={emoji}
                    aria-pressed={mine}
                    onClick={() => onReact(m.id, emoji, !mine)}
                  >
                    {emoji} {r?.count ?? ""}
                  </button>
                );
              })}
            </div>
          )}
        </li>
      ))}
      {pending.map((p) => (
        <li key={p.clientMsgId} className={p.error ? "failed" : "pending"}>
          <p>{p.body}</p>
          {p.error && <span role="alert">{p.error}</span>}
        </li>
      ))}
    </ol>
  );
}
