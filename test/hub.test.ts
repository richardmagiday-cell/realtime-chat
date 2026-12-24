import { test } from "node:test";
import assert from "node:assert/strict";
import { CLOSE_REPLACED, Hub, type Session } from "../src/hub.ts";
import type { ServerMessage } from "../src/protocol.ts";

class FakeClient {
  inbox: ServerMessage[] = [];
  closedWith: number | null = null;
  session: Session;

  constructor(hub: Hub) {
    this.session = hub.connect({
      send: (m) => this.inbox.push(structuredClone(m)),
      close: (code) => (this.closedWith = code),
    });
  }

  send(frame: object): this {
    this.session.receive(JSON.stringify(frame));
    return this;
  }

  join(name: string, room = "lobby", extra: object = {}): this {
    return this.send({ type: "join", name, room, ...extra });
  }

  say(text: string, clientId = Math.random().toString(36).slice(2)): this {
    return this.send({ type: "say", text, clientId });
  }

  of<T extends ServerMessage["type"]>(type: T): Extract<ServerMessage, { type: T }>[] {
    return this.inbox.filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);
  }

  last(): ServerMessage | undefined {
    return this.inbox.at(-1);
  }

  clear(): this {
    this.inbox = [];
    return this;
  }
}

function setup(options = {}) {
  let t = 1_000_000;
  const hub = new Hub({ epoch: "e1", now: () => t, ...options });
  return { hub, advance: (ms: number) => (t += ms), client: () => new FakeClient(hub) };
}

test("joining sends a welcome with members and history", () => {
  const { client } = setup();
  const ada = client().join("Ada");
  ada.say("first");
  const bob = client().join("Bob");

  const [welcome] = bob.of("welcome");
  assert.equal(welcome?.name, "Bob");
  assert.equal(welcome?.room, "lobby");
  assert.equal(welcome?.epoch, "e1");
  assert.deepEqual(welcome?.members, ["Ada", "Bob"]);
  assert.deepEqual(welcome?.history.map((m) => m.text), ["first"]);
  assert.equal(welcome?.gap, false);

  assert.deepEqual(ada.last(), { type: "presence", event: "joined", name: "Bob", members: ["Ada", "Bob"] });
});

test("messages reach everyone in the room, sender included, and nobody outside it", () => {
  const { client } = setup();
  const ada = client().join("Ada");
  const bob = client().join("Bob");
  const eve = client().join("Eve", "elsewhere");
  ada.clear();
  bob.clear();

  ada.say("hello", "c-1");
  for (const c of [ada, bob]) {
    assert.deepEqual(c.of("message").map((m) => [m.message.id, m.message.from, m.message.text, m.message.clientId]), [
      [1, "Ada", "hello", "c-1"],
    ]);
  }
  assert.equal(eve.of("message").length, 0);
});

test("leaving announces the new member list", () => {
  const { client } = setup();
  const ada = client().join("Ada");
  const bob = client().join("Bob");
  ada.clear();
  bob.session.close();
  assert.deepEqual(ada.inbox, [{ type: "presence", event: "left", name: "Bob", members: ["Ada"] }]);
});

test("switching rooms leaves the old one first", () => {
  const { client } = setup();
  const ada = client().join("Ada");
  const bob = client().join("Bob");
  ada.clear();
  bob.join("Bob", "games");
  assert.deepEqual(ada.inbox, [{ type: "presence", event: "left", name: "Bob", members: ["Ada"] }]);
  assert.equal(bob.of("welcome").at(-1)?.room, "games");
});

test("a reconnect with since and the same epoch replays only missed messages", () => {
  const { client } = setup();
  const ada = client().join("Ada");
  for (const text of ["one", "two", "three"]) ada.say(text);

  const back = client().join("Bob", "lobby", { since: 1, epoch: "e1" });
  assert.deepEqual(back.of("welcome")[0]?.history.map((m) => m.text), ["two", "three"]);
});

test("ids from another server run are ignored and the full history is sent", () => {
  const { client } = setup();
  const ada = client().join("Ada");
  for (const text of ["one", "two"]) ada.say(text);

  const stale = client().join("Bob", "lobby", { since: 2, epoch: "old-run" });
  const [welcome] = stale.of("welcome");
  assert.equal(welcome?.epoch, "e1");
  assert.deepEqual(welcome?.history.map((m) => m.text), ["one", "two"]);
});

test("a gap is reported when missed messages have left the buffer", () => {
  const { client } = setup({ historyLength: 2, burst: 10 });
  const ada = client().join("Ada");
  for (const text of ["1", "2", "3", "4"]) ada.say(text);
  const back = client().join("Bob", "lobby", { since: 1, epoch: "e1" });
  const [welcome] = back.of("welcome");
  assert.equal(welcome?.gap, true);
  assert.deepEqual(welcome?.history.map((m) => m.text), ["3", "4"]);
});

test("a taken name gets a number", () => {
  const { client } = setup();
  client().join("Sam");
  assert.equal(client().join("sam").of("welcome")[0]?.name, "sam 2");
});

test("the same tab reconnecting takes over its name and the stale socket is closed", () => {
  const { client } = setup();
  const ada = client().join("Ada");
  const old = client().join("Sam", "lobby", { token: "tab-1" });
  ada.clear();

  const fresh = client().join("Sam", "lobby", { token: "tab-1" });
  assert.equal(fresh.of("welcome")[0]?.name, "Sam");
  assert.deepEqual(fresh.of("welcome")[0]?.members, ["Ada", "Sam"]);
  assert.equal(old.closedWith, CLOSE_REPLACED);
  assert.equal(old.of("error")[0]?.code, "replaced");
  assert.deepEqual(ada.inbox, [], "nobody saw Sam leave and rejoin");
});

test("a resent clientId is confirmed to the sender without a second broadcast", () => {
  const { client } = setup();
  const ada = client().join("Ada");
  const bob = client().join("Bob");
  ada.say("only once", "c-9");
  bob.clear();
  ada.clear();

  ada.say("only once", "c-9");
  assert.deepEqual(ada.of("message").map((m) => m.message.id), [1]);
  assert.equal(bob.inbox.length, 0);
});

test("bursts beyond the limit are refused with the clientId, then allowed after refilling", () => {
  const { client, advance } = setup({ burst: 2, perSecond: 1 });
  const ada = client().join("Ada");
  ada.say("a", "c1").say("b", "c2").say("c", "c3");
  const [refused] = ada.of("error");
  assert.equal(refused?.code, "rate-limited");
  assert.equal(refused?.clientId, "c3");
  assert.match(refused?.message ?? "", /try again in 1s/);

  advance(1_000);
  ada.clear().say("c", "c3");
  assert.equal(ada.of("message")[0]?.message.text, "c");
});

test("typing is relayed to others and repeats are throttled", () => {
  const { client, advance } = setup();
  const ada = client().join("Ada");
  const bob = client().join("Bob");
  bob.clear();
  ada.clear();

  ada.send({ type: "typing", active: true });
  ada.send({ type: "typing", active: true });
  assert.deepEqual(bob.inbox, [{ type: "typing", name: "Ada", active: true }]);
  assert.equal(ada.inbox.length, 0, "no echo to the typist");

  advance(2_000);
  ada.send({ type: "typing", active: true });
  ada.send({ type: "typing", active: false });
  ada.send({ type: "typing", active: false });
  assert.equal(bob.inbox.length, 3);
  assert.deepEqual(bob.last(), { type: "typing", name: "Ada", active: false });
});

test("sending a message ends the typing state", () => {
  const { client } = setup();
  const ada = client().join("Ada");
  const bob = client().join("Bob");
  ada.send({ type: "typing", active: true }).say("done");
  bob.clear();
  ada.send({ type: "typing", active: true });
  assert.deepEqual(bob.inbox, [{ type: "typing", name: "Ada", active: true }], "a new typing run is relayed at once");
});

test("anything before joining is refused", () => {
  const { client } = setup();
  const c = client().say("hi", "c1");
  assert.deepEqual(c.of("error").map((e) => [e.code, e.clientId]), [["not-joined", "c1"]]);
});

test("invalid frames get an error and change nothing", () => {
  const { client } = setup();
  const c = client();
  c.session.receive("{oops");
  c.join("<b>bad</b>");
  assert.deepEqual(c.of("error").map((e) => e.code), ["bad-message", "invalid-name"]);
  assert.equal(c.of("welcome").length, 0);
});

test("the least recently used empty room is dropped when the room limit is reached", () => {
  const { hub, client } = setup({ maxRooms: 2 });
  const a = client().join("A", "one");
  a.say("kept?");
  a.join("A", "two"); // room "one" is now empty
  const b = client().join("B", "three"); // evicts "one"
  assert.equal(hub.stats().rooms, 2);
  b.session.close(); // frees "three" so "one" can be created again
  assert.deepEqual(client().join("C", "one").of("welcome")[0]?.history, [], "the old history is gone");
});

test("joins are refused when every room is occupied", () => {
  const { client } = setup({ maxRooms: 1 });
  client().join("A", "one");
  assert.equal(client().join("B", "two").of("error")[0]?.code, "room-limit");
});

test("stats count live connections", () => {
  const { hub, client } = setup();
  const a = client().join("A");
  client().join("B");
  a.session.close();
  assert.deepEqual(hub.stats(), { rooms: 1, connections: 1 });
});
