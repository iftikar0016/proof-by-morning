// Redaction of everything that is written to `runs/`, to a report or to the terminal (docs/SPEC.md 10.4).

import { BUG_STATES, EVENT_TYPES } from "../types.js";

const REDACTED = "[redacted]";

const PATTERNS: readonly RegExp[] = [
  /ghp_[A-Za-z0-9]{36}/g,
  /github_pat_[A-Za-z0-9_]{50,}/g,
  /gh[osu]_[A-Za-z0-9]{36}/g,
  /sq[apu]_[A-Za-z0-9]{40}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
];

/** Variables whose value is a secret whatever its shape. `.env.example` lists the same names. */
export const SECRET_VARIABLES: readonly string[] = ["ANTHROPIC_API_KEY", "GITHUB_TOKEN", "SONAR_TOKEN", "PBM_TIRION_PROVIDER_KEY"];

/** A value shorter than this is never redacted as a literal: "1" or "on" would cut every text to pieces. */
const MIN_LITERAL_CHARS = 8;
const SECRET_WORDS: readonly string[] = ["KEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL", "CREDENTIALS"];

/** The name ends in a word that says it holds a secret, as a whole part of the name (`API_KEY`, `KEY`; not `KEYBOARD_LAYOUT`, not `KEY_ROTATION`). */
function nameSaysSecret(name: string): boolean {
  const upper = name.toUpperCase();
  const cut = upper.lastIndexOf("_");
  return SECRET_WORDS.includes(upper.slice(cut + 1));
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

/** `2026-12-17`, optionally followed by a time (`T...` or a space). */
function looksLikeDate(value: string): boolean {
  if (value.length < 10 || value[4] !== "-" || value[7] !== "-") {
    return false;
  }
  for (const at of [0, 1, 2, 3, 5, 6, 8, 9]) {
    if (!isDigit(value[at])) {
      return false;
    }
  }
  return value.length === 10 || value[10] === "T" || value[10] === " ";
}

function looksLikeNumber(value: string): boolean {
  let digits = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charAt(i);
    if (isDigit(ch)) {
      digits += 1;
    } else if (!((ch === "-" || ch === "+") && i === 0) && ch !== ".") {
      return false;
    }
  }
  return digits > 0;
}

function looksLikeLowerWord(value: string): boolean {
  for (const ch of value) {
    if (ch < "a" || ch > "z") {
      return false;
    }
  }
  return value !== "";
}

const BOOLEANS: readonly string[] = ["true", "false", "yes", "no", "on", "off"];

/**
 * A value under an unlisted name that is plainly not a secret: a path (`/`, `./`, `../`, `~` first), a date, one word of
 * lower-case letters, a plain number or a boolean. Anything else, and anything in doubt, is a secret.
 */
function plainlyNotSecret(value: string): boolean {
  const first = value.charAt(0);
  if (first === "/" || first === "~" || value.startsWith("./") || value.startsWith("../") || value.startsWith(".\\") || (value.charAt(1) === ":" && value.charAt(2) === "\\")) {
    return true;
  }
  return looksLikeDate(value) || looksLikeLowerWord(value) || looksLikeNumber(value) || BOOLEANS.includes(value.toLowerCase());
}

/** The secret values in `env`: the listed variables, and any other variable whose name ends in a secret word and whose value looks like one. */
export function secretValues(env: NodeJS.ProcessEnv): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.length < MIN_LITERAL_CHARS) {
      continue;
    }
    if (SECRET_VARIABLES.includes(name) || (nameSaysSecret(name) && !plainlyNotSecret(value))) {
      values.add(value);
    }
  }
  // Longest first, so a secret that holds another one is removed whole.
  return [...values].sort((a, b) => b.length - a.length);
}

// For deciding that a patch holds a secret. The same shapes, but `sk-` must start a word: "risk-assessment-calculator" is code,
// not a key, and a patch that is refused for it could never be published.
const STRICT_PATTERNS: readonly RegExp[] = PATTERNS.map((pattern) => (pattern.source.startsWith("sk-") ? /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/ : new RegExp(pattern.source)));

/** True when `text` holds a secret shape or one of the literal `secrets`. Never returns the secret. */
export function holdsSecret(text: string, secrets: readonly string[] = []): boolean {
  return secrets.some((secret) => secret.length >= MIN_LITERAL_CHARS && text.includes(secret)) || STRICT_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Removes every stretch of `text` that is 8 or more characters of `secret` in a row, wherever it starts: what is left of a
 * secret that was cut short (at 60, 80, 2048 characters) or changed in one place (`@` turned into a full-width one) before it
 * got here. A secret of 8 characters or more is removed whole by the literal pass first; this is the second layer.
 */
function removeFragments(text: string, secret: string): string {
  const width = MIN_LITERAL_CHARS;
  const covered = new Uint8Array(text.length);
  let any = false;
  for (let start = 0; start + width <= secret.length; start += 1) {
    const window = secret.slice(start, start + width);
    for (let at = text.indexOf(window); at !== -1; at = text.indexOf(window, at + 1)) {
      covered.fill(1, at, at + width);
      any = true;
    }
  }
  if (!any) {
    return text;
  }
  let out = "";
  let inside = false;
  for (let i = 0; i < text.length; i += 1) {
    if (covered[i] === 1) {
      if (!inside) {
        out += REDACTED;
        inside = true;
      }
    } else {
      inside = false;
      out += text[i];
    }
  }
  return out;
}

const FIXED_WORDS: ReadonlySet<string> = new Set<string>([...BUG_STATES, ...EVENT_TYPES]);
const MARKER_START = "<!-- pbm:";
const MARKER_END = " -->";
const MAX_MARKER_CHARS = 200;
const MARKER_BODY = /^key=((?:gh-\d{1,15})|(?:sq-[A-Za-z0-9_-]{1,100})) night=\d{4}-\d{2}-\d{2}(?:-[a-z0-9]{1,12})?$/;
const WORD_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-.";

/** Exactly the marker `publish` writes, with no secret in its one free part: anyone can write a comment that only starts like it. */
function isOurMarker(body: string, secrets: readonly string[]): boolean {
  const key = MARKER_BODY.exec(body)?.[1];
  return key !== undefined && !holdsSecret(key, secrets);
}

/**
 * The stretches of `text` that our own code writes and that redaction never changes, whatever the environment holds: the PR
 * marker, and a whole word that is a bug state or an event type. One linear scan; a part of a longer word does not count.
 */
function fixedRanges(text: string, secrets: readonly string[]): [number, number][] {
  const ranges: [number, number][] = [];
  let at = 0;
  while (at < text.length) {
    if (text.startsWith(MARKER_START, at)) {
      const close = text.slice(at, at + MAX_MARKER_CHARS).indexOf(MARKER_END) + at;
      if (close > at && isOurMarker(text.slice(at + MARKER_START.length, close), secrets)) {
        ranges.push([at, close + MARKER_END.length]);
        at = close + MARKER_END.length;
        continue;
      }
    }
    if (WORD_CHARS.includes(text.charAt(at))) {
      let end = at;
      while (end < text.length && WORD_CHARS.includes(text.charAt(end))) {
        end += 1;
      }
      let from = at;
      let to = end;
      while (to > from && text.charAt(to - 1) === ".") {
        to -= 1;
      }
      while (from < to && text.charAt(from) === ".") {
        from += 1;
      }
      if (FIXED_WORDS.has(text.slice(from, to))) {
        ranges.push([from, to]);
      }
      at = end;
    } else {
      at += 1;
    }
  }
  return ranges;
}

/** Replaces what matches a secret pattern, every literal in `secrets` and every fragment of one, with `[redacted]`; the fixed parts of our own text stay. */
export function redact(text: string, secrets: readonly string[] = []): string {
  const ranges = fixedRanges(text, secrets);
  if (ranges.length === 0) {
    return redactFree(text, secrets);
  }
  let out = "";
  let from = 0;
  for (const [start, end] of ranges) {
    out += redactFree(text.slice(from, start), secrets) + text.slice(start, end);
    from = end;
  }
  return out + redactFree(text.slice(from), secrets);
}

function redactFree(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= MIN_LITERAL_CHARS) {
      out = removeFragments(out.split(secret).join(REDACTED), secret);
    }
  }
  for (const pattern of PATTERNS) {
    out = out.replace(pattern, REDACTED);
  }
  return out;
}

/** `redact` with the secrets of `env` read now (an environment that changes later is not followed: take a new one). */
export function redactorFor(env: NodeJS.ProcessEnv): (text: string) => string {
  const secrets = secretValues(env);
  return (text) => redact(text, secrets);
}
