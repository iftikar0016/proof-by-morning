/**
 * Keeps the model API key out of everything this program writes (errors, events, the ledger, memos, traces).
 * Two nets: the exact secret values handed in (the key as read at call time), and the shape of an Anthropic key.
 */
const KEY_SHAPE = /sk-ant-[A-Za-z0-9_-]{6,}|sk-[A-Za-z0-9_-]{24,}/g;
const MIN_SECRET_CHARS = 4;
const REDACTED = "[redacted]";

function usable(secrets: readonly string[]): string[] {
  return secrets.filter((s) => s.length >= MIN_SECRET_CHARS);
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of usable(secrets)) {
    out = out.split(secret).join(REDACTED);
  }
  return out.replace(KEY_SHAPE, REDACTED);
}

export function containsSecret(text: string, secrets: readonly string[]): boolean {
  KEY_SHAPE.lastIndex = 0;
  return usable(secrets).some((s) => text.includes(s)) || new RegExp(KEY_SHAPE.source).test(text);
}
