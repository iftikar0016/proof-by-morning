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
});
