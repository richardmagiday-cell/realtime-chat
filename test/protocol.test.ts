import { test } from "node:test";
import assert from "node:assert/strict";
import { normaliseName, normaliseRoom, normaliseText, parseClientMessage } from "../src/protocol.ts";

const parse = (value: unknown) => parseClientMessage(JSON.stringify(value));

test("names are trimmed, collapsed and limited to safe characters", () => {
  assert.equal(normaliseName("  Ada   Lovelace "), "Ada Lovelace");
  assert.equal(normaliseName("josé_92"), "josé_92");
  assert.equal(normaliseName("渡辺"), "渡辺");
  assert.equal(normaliseName(""), null);
  assert.equal(normaliseName("   "), null);
  assert.equal(normaliseName("<script>"), null);
  assert.equal(normaliseName("-dash-first"), null);
  assert.equal(normaliseName("x".repeat(25)), null);
  assert.equal(normaliseName("x".repeat(24)), "x".repeat(24));
});

test("bidi overrides and control characters are stripped from names", () => {
  assert.equal(normaliseName("ad\u202Emin"), "admin");
  assert.equal(normaliseName("bob\u0007"), "bob");
});

test("rooms become lowercase slugs", () => {
  assert.equal(normaliseRoom("General"), "general");
  assert.equal(normaliseRoom("  Study Group_3 "), "study-group-3");
  assert.equal(normaliseRoom("a--b--"), "a-b");
  assert.equal(normaliseRoom("café"), null);
  assert.equal(normaliseRoom("-lobby"), null);
  assert.equal(normaliseRoom(""), null);
  assert.equal(normaliseRoom("r".repeat(33)), null);
});

test("message text keeps line breaks but not control characters", () => {
  assert.equal(normaliseText("  hi\r\nthere  "), "hi\nthere");
  assert.equal(normaliseText("a\n\n\n\n\nb"), "a\n\nb");
  assert.equal(normaliseText("tab\tok\u0000"), "tab\tok");
});

test("join is normalised and optional resume fields are checked", () => {
  assert.deepEqual(parse({ type: "join", name: " Sam ", room: "Lobby" }), {
    ok: true,
    message: { type: "join", name: "Sam", room: "lobby" },
  });
  assert.deepEqual(parse({ type: "join", name: "Sam", room: "lobby", since: 41, epoch: "e1", token: "t-1" }), {
    ok: true,
    message: { type: "join", name: "Sam", room: "lobby", since: 41, epoch: "e1", token: "t-1" },
  });
  assert.equal(parse({ type: "join", name: "Sam", room: "lobby", since: -1 }).ok, false);
  assert.equal(parse({ type: "join", name: "Sam", room: "lobby", since: 1.5 }).ok, false);
  assert.equal(parse({ type: "join", name: "Sam", room: "lobby", token: "has spaces" }).ok, false);
});

test("join reports which field is wrong", () => {
  const badName = parse({ type: "join", name: "<b>", room: "lobby" });
  assert.equal(badName.ok, false);
  assert.equal(!badName.ok && badName.code, "invalid-name");

  const badRoom = parse({ type: "join", name: "Sam", room: "!!" });
  assert.equal(!badRoom.ok && badRoom.code, "invalid-room");
});

test("say needs a clientId, which is echoed back on errors", () => {
  assert.deepEqual(parse({ type: "say", text: " hello ", clientId: "c1" }), {
    ok: true,
    message: { type: "say", text: "hello", clientId: "c1" },
  });
  assert.equal(parse({ type: "say", text: "hello" }).ok, false);

  const empty = parse({ type: "say", text: " \n ", clientId: "c2" });
  assert.deepEqual(empty, { ok: false, code: "empty-message", message: "Message is empty", clientId: "c2" });

  const long = parse({ type: "say", text: "a".repeat(2001), clientId: "c3" });
  assert.equal(!long.ok && long.code, "too-long");
  assert.equal(!long.ok && long.clientId, "c3");
});

test("the length limit counts characters, not UTF-16 units", () => {
  const emoji = "😀".repeat(2000); // 4000 UTF-16 units
  assert.equal(parse({ type: "say", text: emoji, clientId: "c" }).ok, true);
});

test("typing must carry a boolean", () => {
  assert.equal(parse({ type: "typing", active: true }).ok, true);
  assert.equal(parse({ type: "typing", active: "yes" }).ok, false);
});

test("malformed frames are rejected, not thrown", () => {
  for (const raw of ["", "not json", "[]", "null", "42", '{"no":"type"}', '{"type":"shout"}']) {
    const result = parseClientMessage(raw);
    assert.equal(result.ok, false, raw);
    assert.equal(!result.ok && result.code, "bad-message", raw);
  }
});
