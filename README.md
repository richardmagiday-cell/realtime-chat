# Realtime Chat

A multi-room chat app built on WebSockets. It has presence lists, typing indicators and an
offline queue, and it reconnects without losing or duplicating messages. The server is
TypeScript run directly by Node with no build step. The client is plain JavaScript with no
framework.

![Three people chatting in #study-group, with "Jon is typing…" under the message list](docs/screenshot.png)

## Features

- **Rooms by link.** Open `/#study-group` or pick a room on the join screen. **Copy link**
  shares the room.
- **Presence and typing.** See who's online, and "Ada is typing…" / "Ada and Bob are
  typing…".
- **Lossless reconnects:**
  - When the connection drops, the page retries with exponential backoff and shows a
    countdown ("Reconnecting in 3s…").
  - On reconnect it asks the server only for the messages it missed.
  - Messages typed while offline are queued and sent once the connection is back.
- **No duplicates.** Every message carries a client-generated id, so a message resent after a
  dropped connection is recognised and confirmed instead of being posted twice.
- **Failed sends are visible.** A message the server refuses (rate limit, too long) is marked
  **Not sent** with the reason, and has **Retry** and **Delete** buttons.
- **Safe rendering.** Message text is only ever set with `textContent`. Links are detected and
  built as anchor elements, and only `http(s)` URLs become links.
- Unread count in the tab title, a "New messages ↓" button when you've scrolled up, dark mode,
  and a mobile layout.

## Run it

You need Node.js 22.18 or newer (it runs `.ts` files directly).

```bash
npm install
npm start              # http://127.0.0.1:3000
```

Open it in two browser windows with different names to chat with yourself. Settings come from
environment variables:

| Variable          | Default     | Meaning                                                     |
| ----------------- | ----------- | ----------------------------------------------------------- |
| `PORT`            | `3000`      | HTTP and WebSocket port                                     |
| `HOST`            | `127.0.0.1` | interface to listen on (`0.0.0.0` to accept LAN clients)    |
| `ALLOWED_ORIGINS` | _(empty)_   | comma-separated extra origins allowed to open a socket       |

Or with Docker:

```bash
docker build -t realtime-chat .
docker run -p 3000:3000 realtime-chat
```

## How it works

```
browser ──ws──► server.ts ──► Hub ──► Session (one per socket) ──► Room
                (HTTP, origin check,      parse → validate → act    members, bounded history,
                 heartbeat, static files)                           message ids, name claims
```

Every frame is one JSON object with a `type`. The full protocol is in
[src/protocol.ts](src/protocol.ts):

| Client → server                                    | Server → client                                                      |
| -------------------------------------------------- | -------------------------------------------------------------------- |
| `join {name, room, since?, epoch?, token?}`        | `welcome {name, room, epoch, members, history, gap}`                 |
| `say {text, clientId}`                             | `message {message: {id, from, text, at, clientId}}`                  |
| `typing {active}`                                  | `presence {event: joined/left, name, members}`, `typing {name, active}` |
|                                                    | `error {code, message, clientId?}`                                   |

**Resuming after a disconnect:**
- Message ids go up by one in each room. The client remembers the last id it saw and sends it
  back as `since` when it rejoins, and the welcome replays only the newer messages.
- Each room keeps its last 200 messages. If the missed messages have already been dropped, the
  server sets `gap` and the page says so.
- Each server run has a random `epoch`. Ids from a previous run are meaningless, so a client
  holding an old epoch gets a fresh history. The page then explains that the server restarted.

**Reclaiming your name.** Names are unique per room, ignoring case; a second "Sam" becomes
"Sam 2". Each tab also sends a random `token`. When a tab reconnects before the server has
noticed its old socket died, the matching token lets it take over its own name. The stale
socket is closed with code 4000 and nobody sees a leave/join pair.

**Protecting the server:**
- **Validation:** every field of every client frame is checked. Control characters and bidi
  overrides are stripped, and lengths are counted in characters rather than UTF-16 units.
- **Rate limiting:** a token bucket per connection (5 messages in a burst, then 1 per second).
  Typing events are throttled separately.
- **Frame size:** frames are capped at 16 KiB, and binary frames are refused.
- **Room limit:** at most 1,000 rooms are held in memory; the least recently used empty room is
  dropped first.
- **Origin check:** sockets are only accepted from the page's own origin or `ALLOWED_ORIGINS`,
  which blocks cross-site WebSocket hijacking.
- **Heartbeat:** a ping every 30 seconds drops peers that vanished without closing (laptop lid
  shut, Wi-Fi gone), so presence lists stay accurate.
- **Static files:** served with a strict Content-Security-Policy and a path check that keeps
  requests inside `public/`, including `..%5c` tricks on Windows.

**Trade-off:** history is in memory, so a restart clears it. Persisting it would mean a
database plus a way to share state between instances. That's the next step if this ran
somewhere real.

## Tests

```bash
npm test          # node:test, runs the .ts files directly
npm run typecheck # tsc --noEmit over the server, tests and client JS (checked via JSDoc)
```

67 tests:
- protocol validation;
- room history and resume maths;
- the rate limiter;
- the hub, driven through fake transports;
- the real server with real `ws` clients: origin rejection, oversized and binary frames,
  heartbeat eviction, path traversal attempts;
- the client's timeline merging, backoff and link detection.

I also tested in a browser: killing the server mid-conversation, typing while it was down, and
checking that the queued message arrived exactly once after the restart.

CI runs the suite on Node 22 and 24. It then starts the server, and separately the Docker
image, and runs [scripts/smoke.mjs](scripts/smoke.mjs) against each one: join a room, send a
message, wait for it to come back.

## License

MIT
