import type { PublicUser } from "../domain.js";
import type { BusEvent, ServerEvent } from "../protocol.js";

export interface SocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

const OPEN = 1;
// A client this far behind is not reading; dropping it protects gateway memory.
const MAX_BUFFERED_BYTES = 1 << 20;

export class Connection {
  readonly channels = new Set<string>();

  constructor(
    readonly id: string,
    readonly user: PublicUser,
    private readonly socket: SocketLike,
  ) {}

  send(event: ServerEvent): boolean {
    if (this.socket.readyState !== OPEN) return false;
    if (this.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.socket.close(1013, "slow consumer");
      return false;
    }
    this.socket.send(JSON.stringify(event));
    return true;
  }

  close(code: number, reason: string) {
    this.socket.close(code, reason);
  }
}

/** Tracks the connections attached to this gateway instance and routes bus events to them. */
export class Hub {
  private readonly byChannel = new Map<string, Set<Connection>>();
  private readonly byUser = new Map<string, Set<Connection>>();

  get size(): number {
    let n = 0;
    for (const set of this.byUser.values()) n += set.size;
    return n;
  }

  connectionsOf(userId: string): number {
    return this.byUser.get(userId)?.size ?? 0;
  }

  add(conn: Connection, channelIds: Iterable<string>) {
    addTo(this.byUser, conn.user.id, conn);
    for (const id of channelIds) this.join(conn, id);
  }

  remove(conn: Connection) {
    removeFrom(this.byUser, conn.user.id, conn);
    for (const id of conn.channels) removeFrom(this.byChannel, id, conn);
    conn.channels.clear();
  }

  join(conn: Connection, channelId: string) {
    conn.channels.add(channelId);
    addTo(this.byChannel, channelId, conn);
  }

  leave(conn: Connection, channelId: string) {
    conn.channels.delete(channelId);
    removeFrom(this.byChannel, channelId, conn);
  }

  dispatch(event: BusEvent) {
    switch (event.kind) {
      case "channel":
        for (const conn of this.byChannel.get(event.channelId) ?? []) {
          if (conn.user.id !== event.exceptUserId) conn.send(event.event);
        }
        return;
      case "user":
        for (const conn of this.byUser.get(event.userId) ?? []) conn.send(event.event);
        return;
      case "membership":
        for (const conn of [...(this.byUser.get(event.userId) ?? [])]) {
          if (event.joined) {
            this.join(conn, event.channelId);
            if (event.channel) conn.send({ type: "channel.joined", channel: event.channel });
          } else {
            this.leave(conn, event.channelId);
            conn.send({ type: "channel.left", channelId: event.channelId });
          }
        }
        return;
      case "presence": {
        const seen = new Set<Connection>();
        for (const channelId of event.channelIds) {
          for (const conn of this.byChannel.get(channelId) ?? []) {
            if (seen.has(conn) || conn.user.id === event.userId) continue;
            seen.add(conn);
            conn.send({ type: "presence", userId: event.userId, status: event.status });
          }
        }
        return;
      }
    }
  }

  closeAll(code: number, reason: string) {
    for (const set of this.byUser.values()) for (const conn of set) conn.close(code, reason);
  }
}

function addTo<K>(map: Map<K, Set<Connection>>, key: K, conn: Connection) {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(conn);
}

function removeFrom<K>(map: Map<K, Set<Connection>>, key: K, conn: Connection) {
  const set = map.get(key);
  if (!set) return;
  set.delete(conn);
  if (set.size === 0) map.delete(key);
}
