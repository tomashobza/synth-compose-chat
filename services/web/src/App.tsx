import { useCallback, useMemo, useState } from "react";

import { Api, type Session } from "./api";
import { Chat } from "./components/Chat";
import { Login } from "./components/Login";

const STORAGE_KEY = "compose-chat.session";

function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}

export function App() {
  const [session, setSession] = useState<Session | null>(loadSession);
  const anonymous = useMemo(() => new Api(), []);
  const api = useMemo(
    () => (session ? anonymous.withToken(session.token) : anonymous),
    [anonymous, session],
  );

  const onSession = (s: Session) => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    setSession(s);
  };
  const logout = useCallback(() => {
    localStorage.removeItem(STORAGE_KEY);
    setSession(null);
  }, []);

  return session ? (
    <Chat api={api} session={session} onLogout={logout} />
  ) : (
    <Login api={anonymous} onSession={onSession} />
  );
}
