// Presentation helpers with no DOM access.

const GROUP_WINDOW_MS = 5 * 60 * 1000;

/**
 * Marks which messages start a new visual group. Consecutive messages from the
 * same sender within five minutes share one header.
 * @template {{ from: string, at: number }} T
 * @param {T[]} messages
 * @returns {{ message: T, startsGroup: boolean }[]}
 */
export function groupMessages(messages) {
  return messages.map((message, i) => {
    const previous = messages[i - 1];
    const startsGroup =
      previous === undefined || previous.from !== message.from || message.at - previous.at > GROUP_WINDOW_MS;
    return { message, startsGroup };
  });
}

/**
 * Splits text into plain runs and http(s) links. The caller renders each part
 * with textContent, so message text never becomes HTML.
 * @param {string} text
 * @returns {({ text: string } | { text: string, href: string })[]}
 */
export function linkify(text) {
  /** @type {({ text: string } | { text: string, href: string })[]} */
  const parts = [];
  const pattern = /\bhttps?:\/\/[^\s<>"']+/gi;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    // Trailing punctuation usually ends the sentence, not the link. A closing
    // parenthesis is kept only if it matches one inside the URL (Wikipedia links).
    const count = (/** @type {string} */ s, /** @type {string} */ c) => s.split(c).length - 1;
    let url = match[0].replace(/[.,!?;:]+$/, "");
    while (url.endsWith(")") && count(url, ")") > count(url, "(")) {
      url = url.slice(0, -1).replace(/[.,!?;:]+$/, "");
    }
    const start = match.index ?? 0;
    let href;
    try {
      href = new URL(url).href;
    } catch {
      continue;
    }
    if (start > last) parts.push({ text: text.slice(last, start) });
    parts.push({ text: url, href });
    last = start + url.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

/**
 * "Ada is typing", "Ada and Bob are typing", "3 people are typing".
 * @param {string[]} names
 */
export function typingLabel(names) {
  if (names.length === 0) return "";
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
  return `${names.length} people are typing…`;
}

/**
 * @param {number} at epoch milliseconds
 * @param {number} now
 * @param {string} [locale]
 */
export function formatTime(at, now, locale) {
  const date = new Date(at);
  const time = date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  const sameDay = new Date(now).toDateString() === date.toDateString();
  return sameDay ? time : `${date.toLocaleDateString(locale, { month: "short", day: "numeric" })} ${time}`;
}
