// End-to-end check against a running server: node scripts/smoke.mjs http://localhost:3000
// Joins a room over a real WebSocket, sends a message and waits for it to come back.
const base = process.argv[2] ?? "http://localhost:3000";

const health = await fetch(`${base}/healthz`).then((r) => r.json());
if (health.ok !== true) throw new Error(`unhealthy: ${JSON.stringify(health)}`);
const page = await fetch(base).then((r) => r.text());
if (!page.includes("<title>Realtime Chat</title>")) throw new Error("index.html not served");

const ws = new WebSocket(base.replace(/^http/, "ws") + "/ws");
/** @type {unknown[]} */
const frames = [];
const timer = setTimeout(() => {
  console.error("timed out; frames so far:", frames);
  process.exit(1);
}, 5000);

ws.addEventListener("open", () => ws.send(JSON.stringify({ type: "join", name: "smoke", room: "ci" })));
ws.addEventListener("message", (event) => {
  const frame = JSON.parse(event.data);
  frames.push(frame);
  if (frame.type === "welcome") ws.send(JSON.stringify({ type: "say", text: "hello from CI", clientId: "smoke-1" }));
  if (frame.type === "message" && frame.message.clientId === "smoke-1") {
    console.log(`ok: message ${frame.message.id} came back over the socket`);
    clearTimeout(timer);
    ws.close();
  }
});
