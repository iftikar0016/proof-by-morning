import { describe, expect, it } from "vitest";
import { redact, redactorFor, secretValues } from "../../../src/log/redact.js";

describe("redact", () => {
  it("replaces the secret shapes of SPEC 10.4", () => {
    const shapes = [
      `ghp_${"a".repeat(36)}`,
      `github_pat_${"b".repeat(50)}`,
      `gho_${"c".repeat(36)}`,
      `sqp_${"d".repeat(40)}`,
      `sk-${"e".repeat(24)}`,
      `AKIA${"F".repeat(16)}`,
      "-----BEGIN RSA PRIVATE KEY-----",
    ];
    for (const shape of shapes) {
      expect(redact(`before ${shape} after`)).toBe("before [redacted] after");
    }
  });

  it("replaces literal values, longest first, and ignores short ones", () => {
    expect(redact("a secretvalue1 and secretvalue12 and 1", ["secretvalue12", "secretvalue1", "1"])).toBe("a [redacted] and [redacted] and 1");
  });

  it("removes a fragment of a secret of 8 or more characters, wherever the secret was cut or changed", () => {
    const secret = `${"k".repeat(12)}0123456789${"m".repeat(14)}@end`;
    const changed = secret.replace("@", "\uff20");
    for (const text of [secret.slice(0, 20), secret.slice(5, 30), changed, `title ${changed.slice(0, 15)}`, `${secret.slice(10)} tail`]) {
      const out = redact(text, [secret]);
      for (let start = 0; start + 8 <= secret.length; start += 1) {
        expect(out.includes(secret.slice(start, start + 8)), `${text} -> ${out}`).toBe(false);
      }
    }
    expect(redact("plain text 12345", [secret])).toBe("plain text 12345");
  });

  it("takes the listed variables and any variable named like a secret from an environment", () => {
    const env = { ANTHROPIC_API_KEY: "key-value-123", MY_SERVICE_TOKEN: "tokenvalue-456", HARMLESS: "plain-value-789", SHORT_KEY: "abc" };
    expect(secretValues(env).sort()).toEqual(["key-value-123", "tokenvalue-456"]);
    expect(redactorFor(env)("x key-value-123 y tokenvalue-456 z plain-value-789")).toBe("x [redacted] y [redacted] z plain-value-789");
  });

  it.each([
    ["a path", { SSH_KEY_PATH: "/Users/me/.ssh/id" }],
    ["a path under a secret word", { DEPLOY_KEY: "~/.ssh/deploy_key" }],
    ["a date", { KEY_ROTATION: "2026-12-17" }],
    ["a state", { KEYBOARD_LAYOUT: "published" }],
    ["one lower-case word under a secret name", { MY_SECRET: "disabled-for-now".replace(/-.*/u, "") }],
    ["a plain number", { RETRY_TOKEN: "123456789" }],
    ["a boolean", { USE_PASSWORD: "true" }],
    ["a name that only holds the word", { TOKENIZER_MODE: "Zx9-Qw8-Er7-Ty6", PASSWORDLESS: "Zx9-Qw8-Er7-Ty6" }],
  ])("leaves %s alone", (_name, env) => {
    expect(secretValues(env)).toEqual([]);
    const [value] = Object.values(env);
    expect(redactorFor(env)(`log ${value ?? ""} end`)).toBe(`log ${value ?? ""} end`);
  });

  it("still removes real-looking values under unlisted secret names, and under the bare word", () => {
    const env = { DEPLOY_TOKEN: "Zx9Qw8Er7Ty6Ui5", KEY: "a1b2c3d4e5f6", DB_PASSWORD: "correct-horse-9", X_CREDENTIALS: "user:pass@host", API_SECRET: "abcDEF123456", MY_PASSWD: "not a path 12" };
    expect(secretValues(env).sort()).toEqual(Object.values(env).sort());
    expect(redactorFor(env)("t Zx9Qw8Er7Ty6Ui5 a1b2c3d4e5f6 correct-horse-9 user:pass@host abcDEF123456")).toBe("t [redacted] [redacted] [redacted] [redacted] [redacted]");
  });

  it("always takes the four listed variables, whatever the value looks like", () => {
    const env = { ANTHROPIC_API_KEY: "/looks/like/a/path", GITHUB_TOKEN: "2026-12-17-x", SONAR_TOKEN: "published", PBM_TIRION_PROVIDER_KEY: "true-or-not" };
    expect(secretValues(env).sort()).toEqual(["/looks/like/a/path", "2026-12-17-x", "published", "true-or-not"].sort());
  });

  it("never changes the fixed parts our own code writes, whatever the environment holds", () => {
    const env = { ANTHROPIC_API_KEY: "skipped_cap", GITHUB_TOKEN: "night.finished" };
    const marker = "<!-- pbm:key=gh-1 night=2026-12-17-abcdef -->";
    const text = `${marker}\nbug.state skipped_cap -> published, cap.hit`;
    expect(redactorFor(env)(text)).toBe(text);
    // Inside free text the listed variable wins.
    expect(redactorFor(env)("free text skipped_cap_extra")).toBe("free text [redacted]_extra");
    const marked = { ANTHROPIC_API_KEY: "pbm:key=gh-1 night=2026-12-17-abcdef" };
    expect(redactorFor(marked)(text)).toBe(text);
  });

  it("removes a secret from a comment that only looks like our marker", () => {
    const secret = "Zx9-real-looking-secret-42";
    const hidden = redactorFor({ ANTHROPIC_API_KEY: secret });
    for (const text of [`<!-- pbm:${secret} -->`, `<!-- pbm:key=gh-1 night=${secret} -->`, `<!-- pbm:key=sq-${secret} night=2026-12-17 -->`, `<!-- pbm:key=gh-1 night=2026-12-17 ${secret} -->`]) {
      expect(hidden(text), text).not.toContain(secret);
    }
    const shape = `sk-${"a1".repeat(15)}`;
    expect(redact(`<!-- pbm:${shape} -->`)).not.toContain(shape);
    expect(redact(`<!-- pbm:key=sq-${shape} night=2026-12-17 -->`)).not.toContain(shape);
  });

  it("scans long odd input without backtracking", () => {
    const text = `${"<!-- pbm:".repeat(5000)}${"a.".repeat(20000)}`;
    const started = Date.now();
    redact(text, ["abcdefghij"]);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
