import { useState, type FormEvent } from "react";

import type { Channel } from "../types";

type Props = {
  channels: Channel[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onJoin: (id: string) => void;
  onCreate: (name: string) => void;
};

export function ChannelList({ channels, activeId, onSelect, onJoin, onCreate }: Props) {
  const [name, setName] = useState("");
  const joined = channels.filter((c) => c.isMember);
  const others = channels.filter((c) => !c.isMember);

  function create(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    onCreate(name.trim().toLowerCase());
    setName("");
  }

  return (
    <nav className="channels" aria-label="Channels">
      <h2>Channels</h2>
      <ul>
        {joined.map((c) => (
          <li key={c.id}>
            <button
              aria-current={c.id === activeId ? "page" : undefined}
              onClick={() => onSelect(c.id)}
            >
              {c.isPrivate ? "🔒" : "#"} {c.name}
            </button>
          </li>
        ))}
      </ul>
      {others.length > 0 && (
        <>
          <h3>Browse</h3>
          <ul>
            {others.map((c) => (
              <li key={c.id}>
                <button onClick={() => onJoin(c.id)}>Join #{c.name}</button>
              </li>
            ))}
          </ul>
        </>
      )}
      <form onSubmit={create}>
        <input
          aria-label="New channel name"
          placeholder="new-channel"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <button type="submit">Create</button>
      </form>
    </nav>
  );
}
