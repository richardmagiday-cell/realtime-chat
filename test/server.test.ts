import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import type { ServerMessage } from "../src/protocol.ts";
import { originAllowed, resolveStatic, startServer, type ChatServer } from "../src/server.ts";

const root = mkdtempSync(join(tmpdir(), "chat-"));
const publicDir = join(root, "public");
mkdirSync(join(publicDir, "js"), { recursive: true });
writeFileSync(join(publicDir, "index.html"), "<!doctype html><title>chat</title>");
writeFileSync(join(publicDir, "js", "app.js"), "console.log(1)");
writeFileSync(join(root, "secret.txt"), "do not serve");

let server: ChatServer;
let wsUrl: string;

before(async () => {
  server = await startServer({ port: 0, publicDir, heartbeatMs: 200, epoch: "run-1" });
  wsUrl = server.url.replace("http", "ws") + "/ws";
});
after(() => server.close());

/** A real socket plus a queue of decoded frames to await one at a time. */
class Client {
  readonly ws: WebSocket;
  private queue: ServerMessage[] = [];
  private waiters: ((m: ServerMessage) => void)[] = [];

  constructor(headers: Record<string, string> = {}) {
    this.ws = new WebSocket(wsUrl, { headers });
    this.ws.on("message", (data) => {
      const message = JSON.parse(data.toString()) as ServerMessage;
      const waiter = this.waiters.shift();
      if (waiter) waiter(message);
      else this.queue.push(message);
    });
  }

  opened(): Promise<void> {
    return new Promise((done, fail) => {
      this.ws.once("open", () => done());
      this.ws.once("error", fail);
    });
  }

  next(): Promise<ServerMessage> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error("timed out waiting for a frame")), 2_000);
      this.waiters.push((m) => {
        clearTimeout(timer);
        done(m);
      });
    });
  }

  async until<T extends ServerMessage["type"]>(type: T): Promise<Extract<ServerMessage, { type: T }>> {
    for (;;) {
      const m = await this.next();
      if (m.type === type) return m as Extract<ServerMessage, { type: T }>;
    }
  }

  send(frame: object): void {
    this.ws.send(JSON.stringify(frame));
  }

  closed(): Promise<number> {
    return new Promise((done) => this.ws.once("close", (code) => done(code)));
  }
}

async function joined(name: string, room = "lobby", extra: object = {}) {
  const client = new Client();
  await client.opened();
  client.send({ type: "join", name, room, ...extra });
  const welcome = await client.until("welcome");
  return { client, welcome };
}

function get(path: string, method = "GET"): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((done, fail) => {
    const req = request(server.url + path, { method }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", fail);
    req.end();
  });
}

test("two clients chat in real time", async () => {
  const { client: ada } = await joined("Ada", "live");
  const { client: bob, welcome } = await joined("Bob", "live");
  assert.deepEqual(welcome.members, ["Ada", "Bob"]);
  assert.equal((await ada.until("presence")).name, "Bob");

  ada.send({ type: "say", text: "hi bob", clientId: "c-1" });
  const received = await bob.until("message");
  assert.equal(received.message.text, "hi bob");
  assert.equal(received.message.from, "Ada");
  assert.equal((await ada.until("message")).message.clientId, "c-1");

  bob.ws.close();
  const left = await ada.until("presence");
  assert.deepEqual([left.event, left.members], ["left", ["Ada"]]);
  ada.ws.close();
});

test("a client that reconnects with since gets exactly what it missed", async () => {
  const { client: ada } = await joined("Ada", "resume");
  for (const text of ["one", "two", "three"]) {
    ada.send({ type: "say", text, clientId: `c-${text}` });
    await ada.until("message");
  }
  const { welcome } = await joined("Bob", "resume", { since: 1, epoch: "run-1" });
  assert.deepEqual(welcome.history.map((m) => m.text), ["two", "three"]);
  ada.ws.close();
});

test("cross-site pages cannot open a socket", async () => {
  const evil = new WebSocket(wsUrl, { headers: { origin: "https://evil.example" } });
  const status = await new Promise<number>((done) => {
    evil.on("unexpected-response", (_req, res) => done(res.statusCode ?? 0));
    evil.on("error", () => done(-1));
  });
  assert.equal(status, 403);
});

test("the page's own origin may open a socket", async () => {
  const host = new URL(server.url).host;
  const own = new Client({ origin: `http://${host}` });
  await own.opened();
  own.ws.close();
});

test("binary frames close the connection", async () => {
  const { client } = await joined("Bin", "bin");
  const closed = client.closed();
  client.ws.send(Buffer.from([1, 2, 3]));
  assert.equal(await closed, 1003);
});

test("oversized frames are rejected by the socket layer", async () => {
  const { client } = await joined("Big", "big");
  const closed = client.closed();
  client.send({ type: "say", text: "x".repeat(20_000), clientId: "c" });
  assert.equal(await closed, 1009);
});

test("a client that stops answering pings is dropped", async () => {
  const { client: watcher } = await joined("Watcher", "heartbeat");
  const { client: ghost } = await joined("Ghost", "heartbeat");
  await watcher.until("presence");
  // Stop the ws library from answering pings automatically, as a dead peer would.
  // @ts-expect-error reaching into ws internals to simulate a frozen client
  ghost.ws._receiver.removeAllListeners("ping");
  const left = await watcher.until("presence");
  assert.deepEqual([left.event, left.name], ["left", "Ghost"]);
  watcher.ws.close();
});

test("static files are served with security headers", async () => {
  const index = await get("/");
  assert.equal(index.status, 200);
  assert.match(index.body, /<title>chat<\/title>/);
  assert.equal(index.headers["content-type"], "text/html; charset=utf-8");
  assert.match(String(index.headers["content-security-policy"]), /default-src 'self'/);
  assert.equal(index.headers["x-content-type-options"], "nosniff");

  const js = await get("/js/app.js");
  assert.equal(js.headers["content-type"], "text/javascript; charset=utf-8");

  const head = await get("/", "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
});

test("paths outside the public folder are never served", async () => {
  for (const path of ["/../secret.txt", "/%2e%2e/secret.txt", "/js/..%2f..%2fsecret.txt", "/..%5c..%5csecret.txt", "/%00"]) {
    const res = await get(path);
    assert.notEqual(res.status, 200, path);
    assert.doesNotMatch(res.body, /do not serve/, path);
  }
  assert.equal((await get("/missing.js")).status, 404);
  assert.equal((await get("/", "POST")).status, 405);
});

test("healthz reports rooms and connections", async () => {
  const res = await get("/healthz");
  const body = JSON.parse(res.body) as { ok: boolean; rooms: number; connections: number };
  assert.equal(body.ok, true);
  assert.equal(typeof body.connections, "number");
});

test("resolveStatic keeps every path inside the root", () => {
  const base = resolve("/srv/public");
  assert.equal(resolveStatic(base, "/"), join(base, "index.html"));
  assert.equal(resolveStatic(base, "/js/app.js?v=2"), join(base, "js", "app.js"));
  assert.equal(resolveStatic(base, "/../../etc/passwd"), join(base, "etc", "passwd"));
  assert.equal(resolveStatic(base, "/%E0%A4%A"), null, "malformed escapes are refused");
});

test("originAllowed compares against the Host header and an allow-list", () => {
  assert.equal(originAllowed(undefined, "chat.local:3000", []), true);
  assert.equal(originAllowed("http://chat.local:3000", "chat.local:3000", []), true);
  assert.equal(originAllowed("http://chat.local:3001", "chat.local:3000", []), false);
  assert.equal(originAllowed("https://app.example", "chat.local:3000", ["https://app.example"]), true);
  assert.equal(originAllowed("null", "chat.local:3000", []), false);
});
