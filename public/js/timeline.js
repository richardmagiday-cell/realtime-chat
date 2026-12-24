// The client's view of one room: confirmed messages from the server plus the
// messages this tab has sent that the server has not confirmed yet.
// No DOM here, so it can be unit-tested in Node.

/** @typedef {import("../../src/protocol.ts").ChatMessage} ChatMessage */
/**
 * @typedef {object} Pending
 * @property {string} clientId
 * @property {string} text
 * @property {number} at
 * @property {"sending" | "failed"} state
 * @property {string} [error]
 */

export class Timeline {
  constructor() {
    /** @type {Map<number, ChatMessage>} */
    this.confirmed = new Map();
    /** @type {Map<string, Pending>} */
    this.pending = new Map();
    /** clientIds this tab created, to recognise its own messages */
    /** @type {Set<string>} */
    this.sent = new Set();
    /** @type {string | null} */
    this.epoch = null;
    this.lastId = 0;
    /** id of the first message after a stretch that could not be replayed */
    /** @type {number | null} */
    this.gapBefore = null;
    /** set when the server restarted while we were in the room, losing its history */
    this.restarted = false;
  }

  /** What to send with a join so the server replays only what we missed. */
  resumeFields() {
    return this.epoch === null ? {} : { since: this.lastId, epoch: this.epoch };
  }

  /**
   * Applies a welcome. A new epoch means the server restarted and its ids
   * start again, so confirmed messages are dropped; unconfirmed ones stay and
   * will be resent.
   * @param {string} epoch
   * @param {ChatMessage[]} history
   * @param {boolean} gap
   */
  welcome(epoch, history, gap) {
    if (this.epoch !== epoch) {
      if (this.epoch !== null) this.restarted = true;
      this.confirmed.clear();
      this.lastId = 0;
      this.gapBefore = null;
    }
    this.epoch = epoch;
    const first = history[0];
    if (gap && first !== undefined) this.gapBefore = first.id;
    for (const message of history) this.add(message);
  }

  /** @param {ChatMessage} message */
  add(message) {
    this.confirmed.set(message.id, message);
    if (message.id > this.lastId) this.lastId = message.id;
    if (message.clientId !== undefined) this.pending.delete(message.clientId);
  }

  /**
   * @param {string} clientId
   * @param {string} text
   * @param {number} at
   */
  queue(clientId, text, at) {
    this.sent.add(clientId);
    this.pending.set(clientId, { clientId, text, at, state: "sending" });
  }

  /**
   * @param {string} clientId
   * @param {string} error
   * @returns {boolean} whether the clientId was one of ours
   */
  fail(clientId, error) {
    const entry = this.pending.get(clientId);
    if (entry === undefined) return false;
    entry.state = "failed";
    entry.error = error;
    return true;
  }

  /** @param {string} clientId */
  retry(clientId) {
    const entry = this.pending.get(clientId);
    if (entry === undefined) return undefined;
    entry.state = "sending";
    delete entry.error;
    return entry;
  }

  /** @param {string} clientId */
  discard(clientId) {
    this.pending.delete(clientId);
  }

  /** Messages to (re)send after connecting, oldest first. */
  outbox() {
    return [...this.pending.values()].filter((p) => p.state === "sending");
  }

  /**
   * @param {ChatMessage} message
   * @param {string} myName
   */
  isMine(message, myName) {
    return (message.clientId !== undefined && this.sent.has(message.clientId)) || message.from === myName;
  }

  /** Confirmed messages in id order, then pending ones in the order they were typed. */
  items() {
    const confirmed = [...this.confirmed.values()].sort((a, b) => a.id - b.id);
    return { confirmed, pending: [...this.pending.values()] };
  }
}

/**
 * Delay before reconnect attempt `attempt` (0-based): exponential with
 * "equal jitter", so a server restart isn't hit by every client at the same
 * instant, yet no client retries instantly in a tight loop.
 * @param {number} attempt
 * @param {() => number} [random]
 * @param {number} [base]
 * @param {number} [cap]
 */
export function backoffDelay(attempt, random = Math.random, base = 500, cap = 15_000) {
  const ceiling = Math.min(cap, base * 2 ** Math.min(attempt, 20));
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}
