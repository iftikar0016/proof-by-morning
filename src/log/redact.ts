// Redaction of everything that is written to `runs/`, to a report or to the terminal (docs/SPEC.md 10.4).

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
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;

/** The secret values in `env`: the listed variables, and any other variable whose name says it holds a secret. */
export function secretValues(env: NodeJS.ProcessEnv): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && value.length >= MIN_LITERAL_CHARS && (SECRET_VARIABLES.includes(name) || SECRET_NAME.test(name))) {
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

/** Replaces what matches a secret pattern, and every literal in `secrets`, with `[redacted]`. */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= MIN_LITERAL_CHARS) {
      out = out.split(secret).join(REDACTED);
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
