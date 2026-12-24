import { test } from "node:test";
import assert from "node:assert/strict";
import { formatTime, groupMessages, linkify, typingLabel } from "../public/js/format.js";
import { backoffDelay, Timeline } from "../public/js/timeline.js";
import type { ChatMessage } from "../src/protocol.ts";

const msg = (id: number, from = "Ada", extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  from,
  text: `m${id}`,
  at: id * 1000,
  ...extra,
});

test("timeline asks to resume only once it has seen an epoch", () => {
  const t = new Timeline();
  assert.deepEqual(t.resumeFields(), {});
  t.welcome("e1", [msg(1), msg(2)], false);
  assert.deepEqual(t.resumeFields(), { since: 2, epoch: "e1" });
});

test("replayed and live messages merge without duplicates, in id order", () => {
  const t = new Timeline();
  t.welcome("e1", [msg(1), msg(2)], false);
  t.add(msg(4));
  t.welcome("e1", [msg(2), msg(3), msg(4)], false); // overlap after a reconnect
  assert.deepEqual(t.items().confirmed.map((m) => m.id), [1, 2, 3, 4]);
  assert.equal(t.lastId, 4);
});

test("a server restart (new epoch) drops old ids but keeps unsent messages", () => {
  const t = new Timeline();
  t.welcome("e1", [msg(7)], false);
  assert.equal(t.restarted, false, "the first welcome is not a restart");
  t.queue("c1", "still mine", 1);
  t.welcome("e2", [msg(1, "Bob")], false);
  assert.equal(t.restarted, true);
  assert.deepEqual(t.items().confirmed.map((m) => m.id), [1]);
  assert.deepEqual(t.outbox().map((p) => p.clientId), ["c1"]);
  assert.equal(t.lastId, 1);
});

test("a gap marks where missed messages could not be replayed", () => {
  const t = new Timeline();
  t.welcome("e1", [msg(1)], false);
  t.welcome("e1", [msg(250), msg(251)], true);
  assert.equal(t.gapBefore, 250);
});

test("confirmation replaces the pending copy", () => {
  const t = new Timeline();
  t.welcome("e1", [], false);
  t.queue("c1", "hello", 5);
  assert.equal(t.items().pending.length, 1);
  t.add(msg(1, "Ada", { clientId: "c1", text: "hello" }));
  assert.equal(t.items().pending.length, 0);
  assert.equal(t.items().confirmed[0]?.text, "hello");
});

test("failed messages leave the outbox until retried", () => {
  const t = new Timeline();
  t.queue("c1", "a", 1);
  t.queue("c2", "b", 2);
  assert.equal(t.fail("c1", "Slow down"), true);
  assert.equal(t.fail("unknown", "x"), false);
  assert.deepEqual(t.outbox().map((p) => p.clientId), ["c2"]);
  assert.equal(t.items().pending[0]?.error, "Slow down");

  t.retry("c1");
  assert.deepEqual(t.outbox().map((p) => p.clientId), ["c1", "c2"]);
  t.discard("c2");
  assert.deepEqual(t.outbox().map((p) => p.clientId), ["c1"]);
});

test("own messages are recognised by clientId or by name", () => {
  const t = new Timeline();
  t.queue("c1", "x", 1);
  assert.equal(t.isMine(msg(1, "Sam 2", { clientId: "c1" }), "Sam"), true);
  assert.equal(t.isMine(msg(2, "Sam"), "Sam"), true);
  assert.equal(t.isMine(msg(3, "Bob"), "Sam"), false);
});

test("backoff grows exponentially with jitter and is capped", () => {
  const low = () => 0;
  const high = () => 1;
  assert.deepEqual([0, 1, 2, 3].map((a) => backoffDelay(a, low)), [250, 500, 1000, 2000]);
  assert.deepEqual([0, 1, 2, 3].map((a) => backoffDelay(a, high)), [500, 1000, 2000, 4000]);
  assert.equal(backoffDelay(50, high), 15_000);
  assert.equal(backoffDelay(50, low), 7_500, "never retries instantly, even at the cap");
});

test("messages are grouped by sender within five minutes", () => {
  const groups = groupMessages([
    { from: "Ada", at: 0 },
    { from: "Ada", at: 60_000 },
    { from: "Bob", at: 61_000 },
    { from: "Bob", at: 61_000 + 5 * 60_000 + 1 },
  ]);
  assert.deepEqual(groups.map((g) => g.startsGroup), [true, false, true, true]);
});

test("linkify finds http(s) links and leaves everything else as text", () => {
  assert.deepEqual(linkify("see https://example.com/a?b=1, then reply"), [
    { text: "see " },
    { text: "https://example.com/a?b=1", href: "https://example.com/a?b=1" },
    { text: ", then reply" },
  ]);
  assert.deepEqual(linkify("javascript:alert(1) and ftp://x"), [{ text: "javascript:alert(1) and ftp://x" }]);
  assert.deepEqual(linkify(""), []);
});

test("linkify keeps balanced parentheses and drops sentence punctuation", () => {
  const wiki = "https://en.wikipedia.org/wiki/Mercury_(planet)";
  assert.deepEqual(linkify(`(${wiki})`), [{ text: "(" }, { text: wiki, href: wiki }, { text: ")" }]);
  assert.deepEqual(linkify("(see https://a.example)."), [
    { text: "(see " },
    { text: "https://a.example", href: "https://a.example/" },
    { text: ")." },
  ]);
});

test("typing labels read naturally", () => {
  assert.equal(typingLabel([]), "");
  assert.equal(typingLabel(["Ada"]), "Ada is typing…");
  assert.equal(typingLabel(["Ada", "Bob"]), "Ada and Bob are typing…");
  assert.equal(typingLabel(["Ada", "Bob", "Cy"]), "3 people are typing…");
});

test("times show the date only for other days", () => {
  const now = new Date(2026, 11, 24, 15, 0).getTime();
  // ICU versions differ on whether a narrow no-break space precedes "AM"
  const plain = (s: string) => s.replace(/\s/g, " ");
  const today = plain(formatTime(new Date(2026, 11, 24, 9, 5).getTime(), now, "en-US"));
  const earlier = plain(formatTime(new Date(2026, 11, 20, 9, 5).getTime(), now, "en-US"));
  assert.equal(today, "9:05 AM");
  assert.equal(earlier, "Dec 20 9:05 AM");
});
