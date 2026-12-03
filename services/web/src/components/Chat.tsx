import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";

import type { Api, Session } from "../api";
import { ChatSocket, type SocketStatus } from "../socket";
import { initialState, lastMessageIds, reducer, typingNames } from "../state";
import { ChannelList } from "./ChannelList";
import { Composer } from "./Composer";
import { MessageList } from "./MessageList";

function wsUrl() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/ws`;
}

export function Chat({
  api,
  session,
  onLogout,
}: {
  api: Api;
  session: Session;
  onLogout: () => void;
}) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [status, setStatus] = useState<SocketStatus>("connecting");
  const [now, setNow] = useState(() => Date.now());
  const stateRef = useRef(state);
  const socketRef = useRef<ChatSocket | null>(null);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    api.channels().then((channels) => dispatch({ type: "channels.loaded", channels }), onLogout);
    const socket = new ChatSocket({
      url: wsUrl(),
      token: session.token,
      onEvent: (event) => dispatch({ type: "event", event, now: Date.now() }),
      onStatus: setStatus,
      cursors: () => lastMessageIds(stateRef.current),
    });
    socketRef.current = socket;
    socket.start();
    return () => socket.stop();
  }, [api, session.token, onLogout]);

  const channels = useMemo(
    () => Object.values(state.channels).sort((a, b) => a.name.localeCompare(b.name)),
    [state.channels],
  );
  const active = activeId ?? channels.find((c) => c.isMember)?.id ?? null;

  useEffect(() => {
    if (!active || state.olderCursor[active] !== undefined) return;
    api.history(active).then(
      (page) =>
        dispatch({
          type: "history.loaded",
          channelId: active,
          messages: page.messages,
          olderCursor: page.olderCursor,
          prepend: false,
        }),
      () => {},
    );
  }, [api, active, state.olderCursor]);

  const loadOlder = useCallback(() => {
    const cursor = active && state.olderCursor[active];
    if (!active || !cursor) return;
    api.history(active, cursor).then(
      (page) =>
        dispatch({
          type: "history.loaded",
          channelId: active,
          messages: page.messages,
          olderCursor: page.olderCursor,
          prepend: true,
        }),
      () => {},
    );
  }, [api, active, state.olderCursor]);

  const send = (body: string) => {
    if (!active) return;
    const clientMsgId = crypto.randomUUID();
    dispatch({ type: "send", pending: { clientMsgId, channelId: active, body } });
    socketRef.current?.send({ type: "message.send", channelId: active, body, clientMsgId });
  };

  const typing = active ? typingNames(state, active, now) : [];

  return (
    <div className="chat">
      <aside>
        <p className="me">
          {session.user.displayName} <span className={`status ${status}`}>{status}</span>
          <button className="link" onClick={onLogout}>
            Sign out
          </button>
        </p>
        <ChannelList
          channels={channels}
          activeId={active}
          onSelect={setActiveId}
          onJoin={(id) =>
            api.join(id).then(
              () => setActiveId(id),
              () => {},
            )
          }
          onCreate={(name) =>
            api.createChannel(name).then(
              (c) => setActiveId(c.id),
              () => {},
            )
          }
        />
      </aside>
      <main>
        {state.notice && (
          <p role="status" className="notice" onClick={() => dispatch({ type: "notice.clear" })}>
            {state.notice}
          </p>
        )}
        {active ? (
          <>
            <header>
              <h2>#{state.channels[active]?.name}</h2>
              <p>{state.channels[active]?.topic}</p>
            </header>
            <MessageList
              messages={state.messages[active] ?? []}
              pending={state.pending.filter((p) => p.channelId === active)}
              myId={state.me?.id}
              canLoadOlder={!!state.olderCursor[active]}
              onLoadOlder={loadOlder}
              onReact={(id, emoji, add) => void api.react(id, emoji, add).catch(() => {})}
            />
            <p className="typing" aria-live="polite">
              {typing.length > 0 &&
                `${typing.join(", ")} ${typing.length === 1 ? "is" : "are"} typing…`}
            </p>
            <Composer
              onSend={send}
              onTyping={() => socketRef.current?.send({ type: "typing", channelId: active })}
              disabled={status !== "open"}
            />
          </>
        ) : (
          <p>Join or create a channel to start chatting.</p>
        )}
      </main>
    </div>
  );
}
