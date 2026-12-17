import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const dir = join(import.meta.dirname, "..", "..", "..", "src", "city", "public");
const read = (name: string): string => readFileSync(join(dir, name), "utf8");

describe("city page files", () => {
  it("has no inline script or style and no outside address", () => {
    const html = read("index.html");
    expect(html).toContain('<script type="module" src="/city.js"></script>');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect(html).not.toContain("<style");
    expect(html).not.toContain("style=");
    expect(html).not.toContain("onclick");
    for (const name of ["index.html", "city.css", "city.js", "skyline.js"]) {
      expect(read(name), name).not.toMatch(/https?:\/\//);
      expect(read(name), name).not.toContain("@import");
    }
  });

  it("puts text in with textContent only and takes its rules from the build's state.js", () => {
    const js = read("city.js");
    expect(js).not.toContain("innerHTML");
    expect(js).not.toContain("outerHTML");
    expect(js).not.toContain("insertAdjacentHTML");
    expect(js).not.toContain("document.write");
    expect(js).not.toContain("eval(");
    expect(js).toContain('from "/state.js"');
    expect(js).toContain("textContent");
    expect(js).toContain('from "/skyline.js"');
    expect(read("skyline.js")).not.toMatch(/\b(document|window)\./);
  });

  it("sets no style attribute from the page and keeps the key L, the sign and the focus", () => {
    const js = read("city.js");
    expect(js).not.toMatch(/setAttribute\(\s*["']style/);
    expect(js).not.toContain("cssText");
    expect(js).toContain('"l"');
    expect(js).toContain("focusin");
    expect(js).toContain("The power is out.");
    expect(js).toContain("Nothing finished was done twice.");
    expect(read("city.css")).toContain(".relighting");
    expect(read("city.css")).toContain(".working");
  });

  it("respects reduced motion and shows a replay clearly", () => {
    expect(read("city.css")).toContain("prefers-reduced-motion: reduce");
    expect(read("city.js")).toContain("modeLabel");
  });

  it("draws the ground before the buildings so the signs show, and keeps the log text at 14 px or more", () => {
    const js = read("city.js");
    expect(js.indexOf("street, front")).toBeGreaterThan(0);
    expect(read("city.css")).toContain("clamp(14px, 1.3vmin");
    expect(read("city.css")).not.toMatch(/clamp\((?:[0-9]|1[0-3]|15)px/);
  });
});
