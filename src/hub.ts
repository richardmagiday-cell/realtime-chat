import { randomBytes } from "node:crypto";
import { parseClientMessage, type ClientMessage, type ErrorCode, type ServerMessage } from "./protocol.ts";
import { TokenBucket } from "./rate-limit.ts";
import { Room } from "./room.ts";

/** What the hub needs from a connection. The WebSocket server provides one per socket. */
export interface Transport {
  send(message: ServerMessage): void;
  close(code: number, reason: string): void;
}

export interface HubOptions {
  /** messages kept per room for late joiners and reconnects */
  historyLength?: number;
  /** most rooms held in memory; the least recently used empty room is dropped first */
  maxRooms?: number;
  /** messages a connection may send in a burst ... */
  burst?: number;
  /** ... and per second after that */
  perSecond?: number;
  now?: () => number;
  /** identifies this server run; message ids only mean something within one epoch */
  epoch?: string;
}

/** WebSocket close code (4000-4999 are free for applications) sent to a replaced connection. */
export const CLOSE_REPLACED = 4000;

const TYPING_REPEAT_MS = 2_000;

export class Hub {
  readonly epoch: string;
  readonly now: () => number;
  private readonly rooms = new Map<string, Room<Session>>();
  private readonly sessions = new Set<Session>();
  readonly options: Required<Omit<HubOptions, "now" | "epoch">>;

  constructor(options: HubOptions = {}) {
    this.epoch = options.epoch ?? randomBytes(6).toString("base64url");
    this.now = options.now ?? Date.now;
    this.options = {
      historyLength: options.historyLength ?? 200,
      maxRooms: options.maxRooms ?? 1_000,
      burst: options.burst ?? 5,
      perSecond: options.perSecond ?? 1,
    };
  }

  connect(transport: Transport): Session {
    const session = new Session(this, transport);
    this.sessions.add(session);
    return session;
  }

  stats(): { rooms: number; connections: number } {
    return { rooms: this.rooms.size, connections: this.sessions.size };
  }

  /** Gets or creates a room, keeping the map in least-recently-used order. */
  room(name: string): Room<Session> | null {
    const existing = this.rooms.get(name);
    if (existing !== undefined) {
      this.rooms.delete(name);
      this.rooms.set(name, existing);
      return existing;
    }
    if (this.rooms.size >= this.options.maxRooms) {
      const idle = [...this.rooms.values()].find((r) => r.members.size === 0);
      if (idle === undefined) return null;
      this.rooms.delete(idle.name);
    }
    const created = new Room<Session>(name, this.options.historyLength);
    this.rooms.set(name, created);
    return created;
  }

  forget(session: Session): void {
    this.sessions.delete(session);
  }
}

export class Session {
  name = "";
  token: string | undefined;
  room: Room<Session> | null = null;
  private readonly hub: Hub;
  private readonly transport: Transport;
  private readonly bucket: TokenBucket;
  private typing = false;
  private typingSentAt = -Infinity;
  private closed = false;

  constructor(hub: Hub, transport: Transport) {
    this.hub = hub;
    this.transport = transport;
    this.bucket = new TokenBucket(hub.options.burst, hub.options.perSecond, hub.now);
  }

  receive(raw: string): void {
    if (this.closed) return;
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      this.error(parsed.code, parsed.message, parsed.clientId);
      return;
    }
    const message = parsed.message;
    switch (message.type) {
      case "join":
        this.join(message);
        break;
      case "say":
        this.say(message.text, message.clientId);
        break;
      case "typing":
        this.setTyping(message.active);
        break;
    }
  }

  /** Called when the connection ends, for whatever reason. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.leave(true);
    this.hub.forget(this);
  }

  private send(message: ServerMessage): void {
    if (!this.closed) this.transport.send(message);
  }

  private error(code: ErrorCode, message: string, clientId?: string): void {
    this.send(clientId === undefined ? { type: "error", code, message } : { type: "error", code, message, clientId });
  }

  private broadcast(message: ServerMessage, options: { exceptSelf?: boolean } = {}): void {
    if (this.room === null) return;
    for (const member of this.room.members) {
      if (options.exceptSelf && member === this) continue;
      member.send(message);
    }
  }

  private join(message: Extract<ClientMessage, { type: "join" }>): void {
    const room = this.hub.room(message.room);
    if (room === null) {
      this.error("room-limit", "The server is holding as many rooms as it can; try an existing room");
      return;
    }
    if (this.room === room && this.name.toLocaleLowerCase() === message.name.toLocaleLowerCase()) {
      // Repeated join for the same room and name: resend the welcome, change nothing else.
      this.welcome(message);
      return;
    }
    this.leave(true);

    const { name, evict } = room.claimName(message.name, message.token);
    let reclaimed = false;
    if (evict !== undefined) {
      evict.replaced();
      reclaimed = true;
    }
    this.name = name;
    this.token = message.token;
    this.room = room;
    room.members.add(this);

    this.welcome(message);
    if (!reclaimed) {
      this.broadcast({ type: "presence", event: "joined", name, members: room.memberNames() }, { exceptSelf: true });
    }
  }

  private welcome(message: Extract<ClientMessage, { type: "join" }>): void {
    const room = this.room!;
    // Ids from another server run mean nothing here, so such a client starts fresh.
    const since = message.epoch === this.hub.epoch ? message.since : undefined;
    const replay = room.since(since);
    this.send({
      type: "welcome",
      name: this.name,
      room: room.name,
      epoch: this.hub.epoch,
      members: room.memberNames(),
      history: replay.messages,
      gap: replay.gap,
    });
  }

  /** The same tab reconnected on a new socket: hand over quietly and close this one. */
  private replaced(): void {
    this.error("replaced", "You connected again from this tab");
    this.leave(false);
    this.transport.close(CLOSE_REPLACED, "replaced");
    this.close();
  }

  private leave(announce: boolean): void {
    const room = this.room;
    if (room === null) return;
    room.members.delete(this);
    this.room = null;
    this.typing = false;
    if (announce) {
      const left: ServerMessage = { type: "presence", event: "left", name: this.name, members: room.memberNames() };
      for (const member of room.members) member.send(left);
    }
  }

  private say(text: string, clientId: string): void {
    const room = this.room;
    if (room === null) {
      this.error("not-joined", "Join a room first", clientId);
      return;
    }
    if (!this.bucket.tryTake()) {
      const seconds = Math.max(1, Math.ceil(this.bucket.retryAfterMs() / 1000));
      this.error("rate-limited", `Slow down: try again in ${seconds}s`, clientId);
      return;
    }
    const { message, duplicate } = room.append(this.name, text, this.hub.now(), clientId);
    this.typing = false;
    if (duplicate) {
      this.send({ type: "message", message }); // only the resender needs its confirmation
    } else {
      this.broadcast({ type: "message", message });
    }
  }

  private setTyping(active: boolean): void {
    if (this.room === null) {
      this.error("not-joined", "Join a room first");
      return;
    }
    const now = this.hub.now();
    // Clients repeat "typing: true" while typing; pass on a repeat at most every 2s.
    if (active === this.typing && (!active || now - this.typingSentAt < TYPING_REPEAT_MS)) return;
    this.typing = active;
    this.typingSentAt = now;
    this.broadcast({ type: "typing", name: this.name, active }, { exceptSelf: true });
  }
}
