import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("../fixtures/vitest-json/", import.meta.url));

/** Where the recorded reports were made, as `record.mjs` rewrote it. */
export const RECORDED_ROOT = "/work";

/** The raw text of a report recorded from a real Vitest run (test/fixtures/vitest-json/record.mjs). */
export function recordedReport(name: string): string {
  return readFileSync(`${DIR}${name}.json`, "utf8");
}
