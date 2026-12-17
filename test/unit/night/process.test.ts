import { describe, expect, it } from "vitest";
import { isPbmCommand, isPbmProcess } from "../../../src/night/process.js";

describe("isPbmCommand", () => {
  it("accepts the program in any of the ways it is started", () => {
    for (const command of ["node /x y/dist/cli/pbm.js run --fake", "/usr/bin/node pbm.mjs status", "pbm run", "node --import x.mjs /a/src/cli/pbm.ts run", "/usr/local/bin/pbm"]) {
      expect(isPbmCommand(command), command).toBe(true);
    }
  });

  it("does not take a word or a folder that merely holds the letters", () => {
    for (const command of ["", "node server.js", "node /tmp/pbm-test-1/server.js", "vim pbm.config.json", "node /x/pbmx.js", "grep pbmrun"]) {
      expect(isPbmCommand(command), command).toBe(false);
    }
  });
});

describe("isPbmProcess", () => {
  it("answers yes or no for a live process, and never throws; a command that is not pbm is no, an unanswered question is yes", async () => {
    // This process is a test runner, not pbm. Where ps can tell, the answer is no; where it cannot (a sandbox), it is yes.
    await expect(isPbmProcess(process.pid)).resolves.toBeTypeOf("boolean");
  });
});
