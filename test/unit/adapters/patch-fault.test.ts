import { describe, expect, it } from "vitest";
import { isPatchFault } from "../../../src/adapters/git-cli.js";

describe("isPatchFault: only what git says about a wrong patch is a rejection", () => {
  it.each([
    ["a hunk that does not fit", "error: patch failed: src/cart.ts:12\nerror: src/cart.ts: patch does not apply\n"],
    ["a file that is not there", "error: src/gone.ts: does not exist in working directory\n"],
    ["a file that is already there", "error: test/a.test.ts: already exists in working directory\n"],
    ["a corrupt patch", "error: corrupt patch at line 7\n"],
    ["only garbage", "error: patch with only garbage at line 3\n"],
    ["a bad header", "error: git apply: bad git-diff - inconsistent new filename on line 4\n"],
    ["warnings around a real fault", "warning: 1 line adds whitespace errors.\nerror: patch failed: a.ts:1\nerror: a.ts: patch does not apply\n"],
  ])("%s is the patch's fault", (_name, stderr) => {
    expect(isPatchFault(1, stderr)).toBe(true);
  });

  it.each([
    ["no space left", "error: unable to write file src/cart.ts mode 100644: No space left on device\n"],
    ["a folder that cannot be written", "error: unable to create file src/x.ts: Permission denied\n"],
    ["a path outside the repository", "error: ../escape.txt: outside repository at '/tmp/x'\n"],
    ["a real fault with one line git does not give for a wrong patch", "error: patch failed: a.ts:1\nerror: a.ts: patch does not apply\nerror: unable to write file a.ts: Input/output error\n"],
    ["a patch file that cannot be read", "error: can't open patch '/x/y.patch': No such file or directory\n"],
    ["fatal, no error line", "fatal: not a git repository\n"],
    ["nothing said", ""],
  ])("%s is thrown, not judged", (_name, stderr) => {
    expect(isPatchFault(1, stderr)).toBe(false);
  });

  it("takes `No such file or directory` as the patch's fault only for a file that is really not in the tree", () => {
    const stderr = "error: test/old.test.ts: No such file or directory\n";
    expect(isPatchFault(1, stderr)).toBe(false);
    expect(isPatchFault(1, stderr, () => false)).toBe(false);
    expect(isPatchFault(1, stderr, (path) => path === "test/old.test.ts")).toBe(true);
    expect(isPatchFault(1, 'error: "d\\303\\251.txt": No such file or directory\n', () => true)).toBe(false);
  });

  it("needs exit code 1: a signal or another code is never the patch's fault", () => {
    expect(isPatchFault(128, "error: patch failed: a.ts:1\nerror: a.ts: patch does not apply\n")).toBe(false);
    expect(isPatchFault(undefined, "error: corrupt patch at line 1\n")).toBe(false);
  });
});
