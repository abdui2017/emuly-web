// Which screen text the recording timeline may keep. Pure functions: no file, no device, no clock.
// Why real text and not a list of safe labels: docs/decisions/recording-timeline-text.md.
//
// The rules find common secrets, not all private data: a name or a chat message stays. So the timeline
// is opt-in, and a start with timeline_text=false keeps no app text at all.

export const MAX_TEXT = 120;
const MAX_ID = 64;
/** Longer input is cut before the patterns run. Only MAX_TEXT of it could stay anyway. */
const MAX_INPUT = 4000;

// Control characters (also terminal escapes), direction marks and other invisible characters. Also the icons of
// an icon font (\p{Co}): they are only empty boxes in a log.
const UNSAFE = /[\p{Cc}\p{Co}\u200b\u200e\u200f\u061c\u2028-\u202e\u2060-\u2069\ufeff]/u;
const UNSAFE_ALL = new RegExp(UNSAFE.source, "gu");

/** One line of visible characters. */
const clean = value => value.slice(0, MAX_INPUT).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(UNSAFE_ALL, " ").replace(/\s+/g, " ").trim();

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** At most `max` UTF-16 units and "…", without cutting a character in two. */
function cut(value, max) {
  if (value.length <= max) return value;
  let end = 0;
  for (const { index, segment } of graphemes.segment(value.slice(0, max + 32))) {
    if (index + segment.length > max - 1) break;
    end = index + segment.length;
  }
  return `${value.slice(0, end)}…`;
}

/** A text the timeline can hold: used when a log is read back from the disk. */
export const isSafeText = value => typeof value === "string" && value.length > 0 && value.length <= MAX_TEXT && !UNSAFE.test(value);

const CODE_WORDS = /(?<![\p{L}\p{N}])(?:code|otp|pin|passcode|password|verification|verify|2fa|one[ -]time|código|codigo|kode|कोड|ओटीपी)(?![\p{L}\p{N}])|验证码|驗證碼|認証コード|確認コード|인증/iu;
/** Does the screen ask for or show a one-time code or PIN? Short numbers are hidden there. */
export const hasCodeWord = value => typeof value === "string" && CODE_WORDS.test(value.slice(0, MAX_INPUT).replaceAll("_", " "));
/** A key of a PIN pad, or one box of a code: "7", or "7 PQRS". */
export const isDigit = value => typeof value === "string" && /^\d(?:\s*[A-Z]{2,4}|\s*\+)?$/.test(value.trim());

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const n = Number(digits.at(-1 - i)) * (i % 2 ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  }
  return sum % 10 === 0;
}

const TOKENS = [
  /\beyJ[\w-]{8,}(?:\.[\w-]*){1,2}/g, // JWT
  /\b(?:gh[pousr]_|github_pat_|glpat-|xox[a-z]-|sk-|sk_|pk_|rk_|AKIA|ASIA|AIza|ya29\.|emuly_)[\w./-]{8,}/g,
  /(?<=\bbearer\s)[\w.~+/=-]{8,}/gi,
];
/** Long and with both letters and digits: no word looks like that. */
const RANDOM = /(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{24,}(?![\w-])/g;
const PHONES = [
  /(?<![\w.])\+\d(?:[\s().-]{0,2}\d){7,14}(?!\d)/g,
  /(?<![\w.,$€£₹¥-])\(?\d{3}\)?[\s.-]{1,2}\d{3}[\s.-]\d{4}(?![\w-])/g,
  /(?<![\w.,$€£₹¥-])\d{5}[\s-]\d{5}(?![\w-])/g,
  /(?<![\w.,$€£₹¥-])\d{10,12}(?![\w-])/g,
];
const CODE = /(?<![\w.,:/$€£₹¥-])(?:\d{4,8}|\d{3}[ -]\d{3})(?![\w:/%-]|[.,]\d)/g;

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * @param {string} value
 * @param {{ codes?: boolean, typed?: RegExp | null }} options codes: hide short numbers, see hasCodeWord()
 */
function hide(value, { codes = false, typed = null } = {}) {
  let text = value;
  if (typed) text = text.replace(typed, "[typed]");
  // The user name, password, query and fragment of a URL, also of one without "https://" (an address bar).
  text = text.replace(/\b([a-z][a-z0-9+.-]{1,15}:\/\/)[^\s/@?#]+@/gi, "$1")
    .replace(/((?:\b[a-z][a-z0-9+.-]{1,15}:\/\/|\b(?:[\w-]{1,63}\.){1,6}[a-z]{2,24}(?=[/?#:]))[^\s?#]*)[?#]\S*/gi, "$1");
  for (const pattern of TOKENS) text = text.replace(pattern, "[token]");
  text = text.replace(/[\w.%+-]{1,64}@(?:[\w-]{1,63}\.){1,6}[a-z]{2,24}/gi, "[email]").replace(RANDOM, "[token]");
  text = text.replace(/(?<![\w.,])\d(?:[ -]?\d){12,18}(?![\w-])/g, match => luhn(match.replace(/\D/g, "")) ? "[card]" : match);
  for (const pattern of PHONES) text = text.replace(pattern, "[phone]");
  return codes ? text.replace(CODE, "[code]") : text;
}

/** Screen text or an icon description, ready for the log. undefined when nothing is left. */
export function safeText(value, options) {
  if (typeof value !== "string") return undefined;
  return cut(hide(clean(value), options), MAX_TEXT) || undefined;
}

/** "com.shop:id/add_to_cart" gives "add_to_cart". A web page can put any text in an id, so hide there too. */
export function safeId(value) {
  if (typeof value !== "string") return undefined;
  return cut(hide(clean(value).replace(/^[\w.]+:id\//, "")), MAX_ID) || undefined;
}

/**
 * The text typed during one recording, in memory only. An app can show it again outside the input field.
 * The browser sends one letter at a time, so pieces that follow each other also count as one text.
 */
export function createTyped() {
  const MIN = 4, MAX_ENTRIES = 100, MAX_CHARS = 500;
  let entries = [], open = false, pattern = null;
  return {
    add(value) {
      if (typeof value !== "string" || !value) return;
      const last = open ? entries.pop() : "";
      if (last && value.length >= MIN) entries.push(last);
      entries.push((last + value).slice(-MAX_CHARS));
      if (last && value.length >= MIN) entries.push(value.slice(0, MAX_CHARS));
      if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES);
      open = true;
      pattern = undefined;
    },
    /** A tap or a key: the next text is a new one. */
    end() { open = false; },
    clear() { entries = []; open = false; pattern = null; },
    get pattern() {
      if (pattern !== undefined) return pattern;
      const words = [...new Set(entries.map(clean).filter(entry => entry.length >= MIN))].sort((a, b) => b.length - a.length);
      return pattern = words.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.map(escape).join("|")})(?![\\p{L}\\p{N}])`, "giu") : null;
    },
  };
}
