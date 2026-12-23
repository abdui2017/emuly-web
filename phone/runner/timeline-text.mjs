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

const CODE_WORDS = /(?<![\p{L}\p{N}])(?:codes?|otps?|pin|passcodes?|passwords?|verification|verify|2fa|one[ -]time|código|codigo|kode|कोड|ओटीपी)(?![\p{L}\p{N}])|验证码|驗證碼|認証コード|確認コード|인증/iu;
/** Does the screen ask for or show a one-time code or PIN? Short numbers are hidden there. */
export const hasCodeWord = value => typeof value === "string" && CODE_WORDS.test(value.slice(0, MAX_INPUT).replaceAll("_", " ").replace(/(\p{Ll})(?=\p{Lu})/gu, "$1 "));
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
const CODE = /(?<![\w.,/$€£₹¥]|\d[:-])(?:\d{4,8}|\d{3}[ -]\d{3})(?![\w:/%-]|[.,]\d)/g;

/**
 * @param {string} value
 * @param {{ codes?: boolean, typed?: ((text: string) => string) | null }} options codes: hide short numbers, see hasCodeWord(). typed: see createTyped()
 */
function hide(value, { codes = false, typed = null } = {}) {
  let text = value;
  if (typed) text = typed(text);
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

const LETTER = /[\p{L}\p{N}]/u;
/**
 * How much of `text` from `at` on is the start of a typed text, up to the end of a word. A screen can show only
 * a part of it: while the user still types, or in a short preview.
 */
function typedLength(text, at, { value, whole, latest }) {
  let same = 0, word = 0;
  const boundary = i => i === text.length || !LETTER.test(text[i]) || !LETTER.test(text[i - 1]);
  while (at + same < text.length && same < value.length && text[at + same].toLowerCase() === value[same].toLowerCase()) {
    same++;
    if (boundary(at + same)) word = same;
  }
  if (same === value.length && !whole) return text.length - at; // The rest was typed too, but is not kept.
  // One word of an older text can also be a label of the app.
  const enough = latest ? MIN_TYPED : Math.max(MIN_TYPED, Math.min(20, value.length / 2));
  return word >= enough ? word : 0;
}
const MIN_TYPED = 4, MAX_TYPED = 100, MAX_TYPED_CHARS = 2000;

/**
 * The text typed during one recording, in memory only. An app can show it again outside the input field.
 * The browser sends one letter at a time, so pieces that follow each other also count as one text.
 */
export function createTyped() {
  let entries = [], open = null, erased = false, hideTyped;
  const keep = value => {
    const text = clean(value);
    if (text.length < MIN_TYPED || entries.some(entry => entry.value === text)) return;
    entries.push({ value: text, whole: value.length < MAX_TYPED_CHARS });
    if (entries.length > MAX_TYPED) entries.shift();
  };
  return {
    add(value) {
      if (typeof value !== "string" || !value) return;
      if (open) keep(value); // It can also be a text of its own.
      open = ((open ?? "") + value).slice(0, MAX_TYPED_CHARS);
      hideTyped = undefined;
    },
    /** Backspace: the text goes on without its last character. Call end() for the key after it, as for each key. */
    erase() {
      erased = true;
      if (!open) return;
      keep(open);
      open = open.slice(0, -1);
      hideTyped = undefined;
    },
    /** A tap or a key: the next text is a new one. */
    end() {
      if (erased) { erased = false; return; }
      if (open) { entries = entries.filter(entry => entry.value !== clean(open)); keep(open); }
      open = null;
    },
    clear() { entries = []; open = null; erased = false; hideTyped = undefined; },
    /** A function that hides the typed text in a clean text, or null. */
    get pattern() {
      if (hideTyped !== undefined) return hideTyped;
      const last = open && clean(open), all = entries.map((entry, i) => ({ ...entry, latest: !last && i === entries.length - 1 }));
      if (last?.length >= MIN_TYPED) all.push({ value: last, whole: open.length < MAX_TYPED_CHARS, latest: true });
      if (!all.length) return hideTyped = null;
      return hideTyped = text => {
        let result = "";
        for (let at = 0; at < text.length;) {
          const starts = at === 0 || !LETTER.test(text[at]) || !LETTER.test(text[at - 1]);
          const length = starts ? Math.max(...all.map(entry => typedLength(text, at, entry))) : 0;
          result += length ? "[typed]" : text[at];
          at += length || 1;
        }
        return result;
      };
    },
  };
}

/**
 * The words that a shell command types with `input text`, for a command that planInputText() does not know: one with
 * more commands, or `input keyboard text`. Quotes and escapes are taken off roughly, which is enough to find the text again.
 * @param {string[]} args adb arguments
 */
export function shellTyped(args) {
  if (args[0] !== "shell") return [];
  return [...args.slice(1).join(" ").matchAll(/\binput\s+(?:[\w-]+\s+){0,4}?text\s+("[^"]*"|'[^']*'|[^;|&\n]+)/g)]
    .map(([, value]) => value.trim().replace(/^(["'])(.*)\1$/, "$2").replace(/%s/g, " ").replace(/\\(.)/g, "$1"));
}
