import type { ChatMessage } from "./protocol.ts";

/** Something that can sit in a room: the hub's sessions, or plain objects in tests. */
export interface Member {
  name: string;
  token: string | undefined;
}

export interface Replay {
  messages: ChatMessage[];
  /** true when some messages after `since` have already fallen out of the buffer */
  gap: boolean;
}

/**
 * One chat room: who is in it and a bounded history.
 *
 * Message ids increase by one per room, so a client that remembers the last
 * id it saw can ask for exactly the messages it missed while disconnected.
 */
export class Room<M extends Member = Member> {
  readonly name: string;
  readonly members = new Set<M>();
  private readonly history: ChatMessage[] = [];
  private readonly byClientId = new Map<string, ChatMessage>();
  private readonly capacity: number;
  private nextId = 1;

  constructor(name: string, capacity = 200) {
    if (capacity < 1) throw new RangeError("capacity must be at least 1");
    this.name = name;
    this.capacity = capacity;
  }

  get lastId(): number {
    return this.nextId - 1;
  }

  memberNames(): string[] {
    return [...this.members].map((m) => m.name).sort((a, b) => a.localeCompare(b));
  }

  find(name: string): M | undefined {
    const key = name.toLocaleLowerCase();
    for (const member of this.members) {
      if (member.name.toLocaleLowerCase() === key) return member;
    }
    return undefined;
  }

  /**
   * Picks the name a newcomer will use. Names are unique per room, ignoring
   * case. If the wanted name is taken by a member holding the same token, the
   * newcomer is the same tab reconnecting: that member is returned as `evict`
   * so the caller can drop the stale connection. Otherwise a number is added.
   */
  claimName(wanted: string, token: string | undefined): { name: string; evict?: M } {
    const holder = this.find(wanted);
    if (holder === undefined) return { name: wanted };
    if (token !== undefined && holder.token === token) return { name: holder.name, evict: holder };
    for (let n = 2; ; n++) {
      const candidate = `${wanted} ${n}`;
      if (this.find(candidate) === undefined) return { name: candidate };
    }
  }

  /**
   * Appends a message. A clientId the room has already seen returns the stored
   * message instead, so a client that resends after a dropped connection never
   * creates a duplicate.
   */
  append(from: string, text: string, at: number, clientId?: string): { message: ChatMessage; duplicate: boolean } {
    if (clientId !== undefined) {
      const existing = this.byClientId.get(clientId);
      if (existing !== undefined) return { message: existing, duplicate: true };
    }
    const message: ChatMessage = { id: this.nextId++, from, text, at };
    if (clientId !== undefined) {
      message.clientId = clientId;
      this.byClientId.set(clientId, message);
    }
    this.history.push(message);
    if (this.history.length > this.capacity) {
      const dropped = this.history.shift();
      if (dropped?.clientId !== undefined) this.byClientId.delete(dropped.clientId);
    }
    return { message, duplicate: false };
  }

  /** Messages after `since`, or the whole buffer for a new client (`since` undefined). */
  since(since: number | undefined): Replay {
    if (since === undefined) return { messages: [...this.history], gap: false };
    if (since >= this.lastId) return { messages: [], gap: false };
    const oldest = this.history[0]?.id ?? this.nextId;
    const gap = since < oldest - 1;
    return { messages: this.history.filter((m) => m.id > since), gap };
  }
}
