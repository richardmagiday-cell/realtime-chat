import { formatTime, groupMessages, linkify, typingLabel } from "./format.js";
import { backoffDelay, Timeline } from "./timeline.js";

/** @typedef {import("../../src/protocol.ts").ServerMessage} ServerMessage */
/** @typedef {import("../../src/protocol.ts").ChatMessage} ChatMessage */

const MAX_LENGTH = 2000;
const TYPING_SEND_EVERY_MS = 1500;
const TYPING_IDLE_MS = 3000;
const TYPING_SHOW_MS = 6000;
const CLOSE_REPLACED = 4000;

/**
 * @template {HTMLElement} T
 * @param {string} id
 * @returns {T}
 */
const $ = (id) => /** @type {T} */ (document.getElementById(id));

const els = {
  joinView: $("join-view"),
  joinForm: /** @type {HTMLFormElement} */ ($("join-form")),
  joinName: /** @type {HTMLInputElement} */ ($("join-name")),
  joinRoom: /** @type {HTMLInputElement} */ ($("join-room")),
  joinError: $("join-error"),
  chatView: $("chat-view"),
  roomName: $("room-name"),
  status: $("status"),
  copyLink: /** @type {HTMLButtonElement} */ ($("copy-link")),
  leave: /** @type {HTMLButtonElement} */ ($("leave")),
  memberCount: $("member-count"),
  memberList: $("member-list"),
  messages: $("messages"),
  jump: /** @type {HTMLButtonElement} */ ($("jump")),
  typing: $("typing"),
  sendForm: /** @type {HTMLFormElement} */ ($("send-form")),
  input: /** @type {HTMLTextAreaElement} */ ($("input")),
  counter: $("counter"),
};

// One token per tab: lets this tab reclaim its name after a reconnect.
const token = sessionStorage.getItem("chat-token") ?? crypto.randomUUID();
sessionStorage.setItem("chat-token", token);

const state = {
  /** name we asked for */
  wantedName: "",
  /** name the server gave us (may have a number added) */
  name: "",
  room: "",
  timeline: new Timeline(),
  /** @type {WebSocket | null} */
  socket: null,
  joined: false,
  attempt: 0,
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  retryTimer: undefined,
  /** @type {ReturnType<typeof setInterval> | undefined} */
  countdown: undefined,
  /** @type {string[]} */
  members: [],
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  typists: new Map(),
  typingSentAt: 0,
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  typingIdle: undefined,
  unread: 0,
};

// ---------------------------------------------------------------- connection

function socketUrl() {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}/ws`;
}

/**
 * @param {string} text
 * @param {"ok" | "warn" | "bad"} tone
 */
function setStatus(text, tone) {
  els.status.textContent = text;
  els.status.dataset.tone = tone;
}

function connect() {
  clearTimeout(state.retryTimer);
  clearInterval(state.countdown);
  state.joined = false;
  setStatus("Connecting…", "warn");

  const socket = new WebSocket(socketUrl());
  state.socket = socket;

  socket.addEventListener("open", () => {
    if (state.socket !== socket) return;
    send({ type: "join", name: state.wantedName, room: state.room, token, ...state.timeline.resumeFields() });
  });

  socket.addEventListener("message", (event) => {
    if (state.socket !== socket) return;
    /** @type {ServerMessage} */
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    handle(message);
  });

  socket.addEventListener("close", (event) => {
    if (state.socket !== socket) return; // an old socket we already replaced
    state.socket = null;
    state.joined = false;
    clearTyping();
    if (event.code === CLOSE_REPLACED) {
      setStatus("Opened again in another tab", "bad");
      return;
    }
    scheduleReconnect();
  });
}

function scheduleReconnect() {
  const delay = backoffDelay(state.attempt++);
  const until = Date.now() + delay;
  const tick = () => {
    const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
    setStatus(navigator.onLine ? `Reconnecting in ${seconds}s…` : "Offline: waiting for network", "bad");
  };
  tick();
  state.countdown = setInterval(tick, 500);
  state.retryTimer = setTimeout(connect, delay);
}

/** Skip the remaining backoff when there's reason to think we can connect now. */
function reconnectNow() {
  if (state.room !== "" && state.socket === null) {
    state.attempt = 0;
    connect();
  }
}

/** @param {object} frame */
function send(frame) {
  if (state.socket?.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify(frame));
    return true;
  }
  return false;
}

function flushOutbox() {
  for (const pending of state.timeline.outbox()) {
    send({ type: "say", text: pending.text, clientId: pending.clientId });
  }
}

// ---------------------------------------------------------------- protocol

/** @param {ServerMessage} message */
function handle(message) {
  // While switching rooms, frames from the old room can arrive before the new welcome.
  if (!state.joined && (message.type === "message" || message.type === "presence" || message.type === "typing")) return;
  switch (message.type) {
    case "welcome": {
      state.joined = true;
      state.attempt = 0;
      state.name = message.name;
      state.room = message.room;
      state.members = message.members;
      state.timeline.welcome(message.epoch, message.history, message.gap);
      setStatus("Connected", "ok");
      if (location.hash !== `#${message.room}`) history.replaceState(null, "", `#${message.room}`);
      els.roomName.textContent = message.room;
      document.title = `#${message.room} · Realtime Chat`;
      renderMembers();
      renderMessages({ forceScroll: true });
      flushOutbox();
      break;
    }
    case "message": {
      const atBottom = isNearBottom();
      state.timeline.add(message.message);
      stopShowingTyping(message.message.from);
      if (document.hidden && !state.timeline.isMine(message.message, state.name)) {
        state.unread++;
        document.title = `(${state.unread}) #${state.room} · Realtime Chat`;
      }
      renderMessages({ forceScroll: atBottom || state.timeline.isMine(message.message, state.name) });
      break;
    }
    case "presence":
      state.members = message.members;
      if (message.event === "left") stopShowingTyping(message.name);
      renderMembers();
      break;
    case "typing":
      if (message.active) showTyping(message.name);
      else stopShowingTyping(message.name);
      break;
    case "error":
      if (message.clientId !== undefined && state.timeline.fail(message.clientId, message.message)) {
        renderMessages({ forceScroll: false });
      } else if (message.code === "invalid-name" || message.code === "invalid-room" || message.code === "room-limit") {
        leaveRoom();
        showJoinError(message.message);
      } else if (message.code !== "replaced") {
        setStatus(message.message, "warn");
      }
      break;
  }
}

// ---------------------------------------------------------------- typing

/** @param {string} name */
function showTyping(name) {
  clearTimeout(state.typists.get(name));
  state.typists.set(
    name,
    setTimeout(() => stopShowingTyping(name), TYPING_SHOW_MS),
  );
  renderTyping();
}

/** @param {string} name */
function stopShowingTyping(name) {
  clearTimeout(state.typists.get(name));
  if (state.typists.delete(name)) renderTyping();
}

function clearTyping() {
  for (const timer of state.typists.values()) clearTimeout(timer);
  state.typists.clear();
  renderTyping();
}

function renderTyping() {
  els.typing.textContent = typingLabel([...state.typists.keys()].sort());
}

function noteTyping() {
  if (!state.joined) return;
  clearTimeout(state.typingIdle);
  if (els.input.value.trim() === "") {
    stopTyping();
    return;
  }
  const now = Date.now();
  if (now - state.typingSentAt > TYPING_SEND_EVERY_MS) {
    send({ type: "typing", active: true });
    state.typingSentAt = now;
  }
  state.typingIdle = setTimeout(stopTyping, TYPING_IDLE_MS);
}

function stopTyping() {
  clearTimeout(state.typingIdle);
  if (state.typingSentAt !== 0) send({ type: "typing", active: false });
  state.typingSentAt = 0;
}

// ---------------------------------------------------------------- rendering

function isNearBottom() {
  const list = els.messages;
  return list.scrollHeight - list.scrollTop - list.clientHeight < 80;
}

function scrollToBottom() {
  els.messages.scrollTop = els.messages.scrollHeight;
  els.jump.hidden = true;
}

/**
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** @param {string} text */
function messageBody(text) {
  const body = el("p", "text");
  for (const part of linkify(text)) {
    if ("href" in part) {
      const a = /** @type {HTMLAnchorElement} */ (el("a", "", part.text));
      a.href = part.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer nofollow";
      body.append(a);
    } else {
      body.append(part.text);
    }
  }
  return body;
}

/** @param {{ forceScroll: boolean }} options */
function renderMessages({ forceScroll }) {
  const wasNearBottom = isNearBottom();
  const { confirmed, pending } = state.timeline.items();
  const now = Date.now();
  const fragment = document.createDocumentFragment();

  if (state.timeline.restarted) {
    fragment.append(el("li", "notice", "The server restarted, so earlier messages are gone."));
  } else if (confirmed.length === 0 && pending.length === 0) {
    fragment.append(el("li", "empty", "No messages yet. Say hello!"));
  }

  const rows = groupMessages([
    ...confirmed.map((m) => ({ ...m, mine: state.timeline.isMine(m, state.name), pending: undefined })),
    ...pending.map((p) => ({ id: -1, from: state.name, text: p.text, at: p.at, mine: true, pending: p })),
  ]);

  for (const { message, startsGroup } of rows) {
    if (state.timeline.gapBefore !== null && message.id === state.timeline.gapBefore) {
      fragment.append(el("li", "notice", "Some messages from while you were away are no longer available."));
    }
    const li = el("li", "message");
    li.classList.toggle("mine", message.mine);
    li.classList.toggle("continued", !startsGroup);
    if (startsGroup) {
      const header = el("div", "meta");
      header.append(el("span", "author", message.mine ? `${message.from} (you)` : message.from));
      const time = /** @type {HTMLTimeElement} */ (el("time", "", formatTime(message.at, now)));
      time.dateTime = new Date(message.at).toISOString();
      header.append(time);
      li.append(header);
    }
    li.append(messageBody(message.text));

    const p = message.pending;
    if (p !== undefined) {
      li.classList.add(p.state);
      if (p.state === "sending") {
        li.append(el("span", "delivery", state.joined ? "Sending…" : "Waiting for connection…"));
      } else {
        const row = el("div", "delivery failed-row");
        row.append(el("span", "", `Not sent: ${p.error ?? "error"}`));
        const retry = el("button", "link", "Retry");
        retry.addEventListener("click", () => {
          state.timeline.retry(p.clientId);
          send({ type: "say", text: p.text, clientId: p.clientId });
          renderMessages({ forceScroll: false });
        });
        const discard = el("button", "link", "Delete");
        discard.addEventListener("click", () => {
          state.timeline.discard(p.clientId);
          renderMessages({ forceScroll: false });
        });
        row.append(retry, discard);
        li.append(row);
      }
    }
    fragment.append(li);
  }

  els.messages.replaceChildren(fragment);
  if (forceScroll || wasNearBottom) scrollToBottom();
  else els.jump.hidden = false;
}

function renderMembers() {
  els.memberCount.textContent = `(${state.members.length})`;
  els.memberList.replaceChildren(
    ...state.members.map((name) => el("li", name === state.name ? "me" : "", name === state.name ? `${name} (you)` : name)),
  );
}

// ---------------------------------------------------------------- views

/** @param {string} message */
function showJoinError(message) {
  els.joinError.textContent = message;
  els.joinError.hidden = false;
}

/**
 * @param {string} name
 * @param {string} room
 */
function enterRoom(name, room) {
  state.wantedName = name;
  state.name = name;
  state.room = room;
  state.timeline = new Timeline();
  state.members = [];
  state.unread = 0;
  localStorage.setItem("chat-name", name);
  els.joinError.hidden = true;
  els.joinView.hidden = true;
  els.chatView.hidden = false;
  els.roomName.textContent = room;
  renderMembers();
  renderMessages({ forceScroll: true });
  if (state.socket !== null) {
    // Switching rooms on an open socket: the server moves us over.
    state.joined = false;
    send({ type: "join", name, room, token });
  } else {
    connect();
  }
  els.input.focus();
}

function leaveRoom() {
  const socket = state.socket;
  state.socket = null;
  clearTimeout(state.retryTimer);
  clearInterval(state.countdown);
  socket?.close(1000, "left");
  state.room = "";
  clearTyping();
  els.chatView.hidden = true;
  els.joinView.hidden = false;
  document.title = "Realtime Chat";
  els.joinName.focus();
}

function roomFromHash() {
  return decodeURIComponent(location.hash.slice(1));
}

// ---------------------------------------------------------------- events

els.joinName.value = localStorage.getItem("chat-name") ?? "";
els.joinRoom.value = roomFromHash() || "lobby";

els.joinForm.addEventListener("submit", (event) => {
  event.preventDefault();
  enterRoom(els.joinName.value, els.joinRoom.value);
});

els.sendForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = els.input.value.trim();
  if (text === "" || text.length > MAX_LENGTH) return;
  const clientId = crypto.randomUUID();
  state.timeline.queue(clientId, text, Date.now());
  if (state.joined) send({ type: "say", text, clientId });
  stopTyping();
  els.input.value = "";
  resizeInput();
  updateCounter();
  renderMessages({ forceScroll: true });
});

els.input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    els.sendForm.requestSubmit();
  }
});

function resizeInput() {
  els.input.style.height = "auto";
  els.input.style.height = `${Math.min(els.input.scrollHeight, 160)}px`;
  els.input.style.overflowY = els.input.scrollHeight > 160 ? "auto" : "hidden";
}

function updateCounter() {
  const remaining = MAX_LENGTH - els.input.value.length;
  els.counter.hidden = remaining > 200;
  els.counter.textContent = `${remaining} characters left`;
}

els.input.addEventListener("input", () => {
  resizeInput();
  updateCounter();
  noteTyping();
});

els.messages.addEventListener("scroll", () => {
  if (isNearBottom()) els.jump.hidden = true;
});
els.jump.addEventListener("click", scrollToBottom);

els.leave.addEventListener("click", leaveRoom);

els.copyLink.addEventListener("click", async () => {
  const url = `${location.origin}${location.pathname}#${state.room}`;
  try {
    await navigator.clipboard.writeText(url);
    els.copyLink.textContent = "Copied!";
  } catch {
    els.copyLink.textContent = "Copy failed";
  }
  setTimeout(() => (els.copyLink.textContent = "Copy link"), 1500);
});

window.addEventListener("hashchange", () => {
  const room = roomFromHash();
  if (state.room !== "" && room !== "" && room !== state.room) enterRoom(state.wantedName, room);
});

window.addEventListener("online", reconnectNow);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  state.unread = 0;
  if (state.room !== "") document.title = `#${state.room} · Realtime Chat`;
  reconnectNow();
});
