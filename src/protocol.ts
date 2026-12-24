// Wire protocol: every frame is one JSON object with a "type" field.
// Client frames are untrusted, so parseClientMessage() checks each one fully
// and returns either a normalised message or the reason it was rejected.

export const LIMITS = {
  name: 24,
  room: 32,
  text: 2000,
  token: 64,
  clientId: 64,
} as const;

export type ClientMessage =
  | {
      type: "join";
      name: string;
      room: string;
      /** id of the last message this client saw, to resume after a reconnect */
      since?: number;
      /** server epoch the `since` id belongs to */
      epoch?: string;
      /** per-tab secret that lets a reconnecting client reclaim its name */
      token?: string;
    }
  | { type: "say"; text: string; clientId: string }
  | { type: "typing"; active: boolean };

export interface ChatMessage {
  id: number;
  from: string;
  text: string;
  at: number;
  clientId?: string;
}

export type ErrorCode =
  | "bad-message"
  | "invalid-name"
  | "invalid-room"
  | "empty-message"
  | "too-long"
  | "not-joined"
  | "rate-limited"
  | "replaced"
  | "room-limit";

export type ServerMessage =
  | {
      type: "welcome";
      name: string;
      room: string;
      epoch: string;
      members: string[];
      history: ChatMessage[];
      /** true when messages after `since` were dropped from history and cannot be replayed */
      gap: boolean;
    }
  | { type: "message"; message: ChatMessage }
  | { type: "presence"; event: "joined" | "left"; name: string; members: string[] }
  | { type: "typing"; name: string; active: boolean }
  | { type: "error"; code: ErrorCode; message: string; clientId?: string };

export type ParseResult =
  | { ok: true; message: ClientMessage }
  | { ok: false; code: ErrorCode; message: string; clientId?: string };

const fail = (code: ErrorCode, message: string, clientId?: string): ParseResult =>
  clientId === undefined ? { ok: false, code, message } : { ok: false, code, message, clientId };

// C0/C1 control characters except tab and newline, plus bidi overrides that
// can make a message render differently from what was typed.
const UNSAFE_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u;
const ROOM_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

const codePoints = (s: string): number => [...s].length;

export function normaliseName(raw: string): string | null {
  const name = raw.replace(UNSAFE_CHARS, "").trim().replace(/\s+/g, " ");
  if (name.length === 0 || codePoints(name) > LIMITS.name || !NAME_PATTERN.test(name)) return null;
  return name;
}

export function normaliseRoom(raw: string): string | null {
  const room = raw.trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/-+/g, "-").replace(/-$/, "");
  if (room.length === 0 || room.length > LIMITS.room || !ROOM_PATTERN.test(room)) return null;
  return room;
}

export function normaliseText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(UNSAFE_CHARS, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalId(value: unknown, max: number): string | undefined | false {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max || !ID_PATTERN.test(value)) return false;
  return value;
}

export function parseClientMessage(raw: string): ParseResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return fail("bad-message", "Frames must be JSON");
  }
  if (!isRecord(data) || typeof data.type !== "string") {
    return fail("bad-message", "Expected an object with a type");
  }

  switch (data.type) {
    case "join": {
      if (typeof data.name !== "string" || typeof data.room !== "string") {
        return fail("bad-message", "join needs a name and a room");
      }
      const name = normaliseName(data.name);
      if (name === null) {
        return fail(
          "invalid-name",
          `Names are 1-${LIMITS.name} letters, digits, spaces, dots, dashes or underscores`,
        );
      }
      const room = normaliseRoom(data.room);
      if (room === null) {
        return fail("invalid-room", `Rooms are 1-${LIMITS.room} lowercase letters, digits or dashes`);
      }
      const message: ClientMessage = { type: "join", name, room };
      if (data.since !== undefined) {
        if (typeof data.since !== "number" || !Number.isSafeInteger(data.since) || data.since < 0) {
          return fail("bad-message", "since must be a non-negative integer");
        }
        message.since = data.since;
      }
      const epoch = optionalId(data.epoch, LIMITS.token);
      const token = optionalId(data.token, LIMITS.token);
      if (epoch === false || token === false) return fail("bad-message", "Malformed epoch or token");
      if (epoch !== undefined) message.epoch = epoch;
      if (token !== undefined) message.token = token;
      return { ok: true, message };
    }

    case "say": {
      const clientId = optionalId(data.clientId, LIMITS.clientId);
      if (clientId === undefined || clientId === false) {
        return fail("bad-message", "say needs a clientId");
      }
      if (typeof data.text !== "string") return fail("bad-message", "say needs text", clientId);
      const text = normaliseText(data.text);
      if (text.length === 0) return fail("empty-message", "Message is empty", clientId);
      if (codePoints(text) > LIMITS.text) {
        return fail("too-long", `Messages are at most ${LIMITS.text} characters`, clientId);
      }
      return { ok: true, message: { type: "say", text, clientId } };
    }

    case "typing":
      if (typeof data.active !== "boolean") return fail("bad-message", "typing needs active: boolean");
      return { ok: true, message: { type: "typing", active: data.active } };

    default:
      return fail("bad-message", `Unknown message type "${data.type.slice(0, 20)}"`);
  }
}
