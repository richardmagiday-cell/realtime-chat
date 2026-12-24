import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, posix, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { Hub, type HubOptions } from "./hub.ts";

export interface ServerOptions extends HubOptions {
  port?: number;
  host?: string;
  publicDir?: string;
  /** extra origins allowed to open sockets, besides the page's own */
  allowedOrigins?: string[];
  /** how often to ping clients; a client that misses one ping is dropped */
  heartbeatMs?: number;
  /** largest frame accepted, in bytes */
  maxPayload?: number;
}

export interface ChatServer {
  url: string;
  hub: Hub;
  close(): Promise<void>;
}

const DEFAULT_PUBLIC = fileURLToPath(new URL("../public", import.meta.url));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

/** Resolves a URL path inside `root`, or null if it would escape it. */
export function resolveStatic(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath.split("?")[0] ?? "/");
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const relative = decoded.endsWith("/") ? `${decoded}index.html` : decoded;
  const base = resolve(root);
  // URL paths are POSIX-style; normalising them that way gives the same result on every OS.
  // The containment check below is what actually guards the root (e.g. against "..\\" on Windows).
  const full = resolve(base, "." + posix.normalize("/" + relative.replace(/^\/+/, "")));
  return full === base || full.startsWith(base + sep) ? full : null;
}

/**
 * Browsers always send Origin on WebSocket handshakes, and any page on the web
 * may try to open a socket to this server. Accept the page's own origin and any
 * configured ones; tools without an Origin header (curl, scripts) are fine.
 */
export function originAllowed(origin: string | undefined, host: string | undefined, allowed: string[]): boolean {
  if (origin === undefined) return true;
  if (allowed.includes(origin)) return true;
  try {
    return host !== undefined && new URL(origin).host === host;
  } catch {
    return false;
  }
}

function sendText(res: ServerResponse, status: number, body: string, type = "text/plain; charset=utf-8"): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

async function serveStatic(root: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("allow", "GET, HEAD");
    sendText(res, 405, "Method not allowed");
    return;
  }
  const path = resolveStatic(root, req.url ?? "/");
  if (path === null) {
    sendText(res, 400, "Bad path");
    return;
  }
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new Error("not a file");
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "content-type": TYPES[extname(path)] ?? "application/octet-stream",
      "content-length": info.size,
      "cache-control": "no-cache",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(path).pipe(res);
  } catch {
    sendText(res, 404, "Not found");
  }
}

export async function startServer(options: ServerOptions = {}): Promise<ChatServer> {
  const hub = new Hub(options);
  const root = options.publicDir ?? DEFAULT_PUBLIC;
  const allowed = options.allowedOrigins ?? [];
  const heartbeatMs = options.heartbeatMs ?? 30_000;

  const http = createServer((req, res) => {
    if (req.url === "/healthz") {
      sendText(res, 200, JSON.stringify({ ok: true, ...hub.stats() }), TYPES[".json"]);
      return;
    }
    void serveStatic(root, req, res);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: options.maxPayload ?? 16 * 1024 });
  const alive = new WeakSet<WebSocket>();

  http.on("upgrade", (req, socket, head) => {
    const path = (req.url ?? "").split("?")[0];
    if (path !== "/ws" || !originAllowed(req.headers.origin, req.headers.host, allowed)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws: WebSocket) => {
    alive.add(ws);
    const session = hub.connect({
      send: (message) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
      },
      close: (code, reason) => ws.close(code, reason),
    });
    ws.on("pong", () => alive.add(ws));
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        ws.close(1003, "text frames only");
        return;
      }
      session.receive(data.toString());
    });
    ws.on("close", () => session.close());
    ws.on("error", () => ws.terminate());
  });

  // A socket whose peer vanished (laptop lid shut, network dropped) may never
  // report a close. Ping everyone; whoever hasn't answered the last ping is gone.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.has(ws)) {
        ws.terminate();
        continue;
      }
      alive.delete(ws);
      ws.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();

  await new Promise<void>((done, fail) => {
    http.once("error", fail);
    http.listen(options.port ?? 3000, options.host ?? "127.0.0.1", () => done());
  });
  const address = http.address() as AddressInfo;
  const shownHost = address.family === "IPv6" ? `[${address.address}]` : address.address;

  return {
    url: `http://${shownHost}:${address.port}`,
    hub,
    close: () =>
      new Promise<void>((done) => {
        clearInterval(heartbeat);
        for (const ws of wss.clients) ws.close(1001, "server shutting down");
        wss.close();
        http.close(() => done());
        http.closeAllConnections();
      }),
  };
}
