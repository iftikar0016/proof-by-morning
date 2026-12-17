import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PBM_VERSION } from "../../src/version.js";

describe("PBM_VERSION", () => {
  it("matches the version in package.json", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    expect(PBM_VERSION).toBe(pkg.version);
  });

  it("looks like a semantic version", () => {
    expect(PBM_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});
