import { test } from "node:test";
import assert from "node:assert/strict";
import { Room, type Member } from "../src/room.ts";

const member = (name: string, token?: string): Member => ({ name, token });

test("ids increase by one and lastId tracks them", () => {
  const room = new Room("lobby");
  assert.equal(room.lastId, 0);
  assert.equal(room.append("a", "one", 1).message.id, 1);
  assert.equal(room.append("b", "two", 2).message.id, 2);
  assert.equal(room.lastId, 2);
});

test("a new client gets the whole buffer", () => {
  const room = new Room("lobby");
  room.append("a", "one", 1);
  room.append("a", "two", 2);
  assert.deepEqual(room.since(undefined).messages.map((m) => m.text), ["one", "two"]);
});

test("a reconnecting client gets only what it missed", () => {
  const room = new Room("lobby");
  for (let i = 1; i <= 5; i++) room.append("a", `m${i}`, i);
  assert.deepEqual(room.since(3), { messages: room.since(undefined).messages.slice(3), gap: false });
  assert.deepEqual(room.since(5), { messages: [], gap: false });
  assert.deepEqual(room.since(99), { messages: [], gap: false });
});

test("history is bounded and a gap is reported once messages are lost", () => {
  const room = new Room("lobby", 3);
  for (let i = 1; i <= 6; i++) room.append("a", `m${i}`, i);
  assert.deepEqual(room.since(undefined).messages.map((m) => m.id), [4, 5, 6]);
  assert.equal(room.since(3).gap, false, "message 4 is the next one and is still held");
  assert.equal(room.since(2).gap, true, "message 3 was dropped");
  assert.deepEqual(room.since(2).messages.map((m) => m.id), [4, 5, 6]);
});

test("a repeated clientId returns the stored message instead of a duplicate", () => {
  const room = new Room("lobby");
  const first = room.append("a", "hello", 1, "c-1");
  const again = room.append("a", "hello", 2, "c-1");
  assert.equal(first.duplicate, false);
  assert.equal(again.duplicate, true);
  assert.equal(again.message, first.message);
  assert.equal(room.lastId, 1);
});

test("clientIds are forgotten when their message leaves the buffer", () => {
  const room = new Room("lobby", 1);
  room.append("a", "old", 1, "c-1");
  room.append("a", "new", 2, "c-2");
  assert.equal(room.append("a", "old again", 3, "c-1").duplicate, false);
});

test("names are unique per room, ignoring case", () => {
  const room = new Room("lobby");
  room.members.add(member("Sam"));
  room.members.add(member("Sam 2"));
  assert.deepEqual(room.claimName("Alex", undefined), { name: "Alex" });
  assert.deepEqual(room.claimName("sam", undefined), { name: "sam 3" });
});

test("the same token reclaims a name and evicts the stale connection", () => {
  const room = new Room("lobby");
  const stale = member("Sam", "tok");
  room.members.add(stale);
  assert.deepEqual(room.claimName("sam", "tok"), { name: "Sam", evict: stale });
  assert.deepEqual(room.claimName("Sam", "other"), { name: "Sam 2" });
});

test("member names are listed alphabetically", () => {
  const room = new Room("lobby");
  for (const name of ["zoe", "Adam", "mia"]) room.members.add(member(name));
  assert.deepEqual(room.memberNames(), ["Adam", "mia", "zoe"]);
});
