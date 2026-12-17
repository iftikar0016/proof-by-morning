import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Builds the CLI once before any test, so the end-to-end tests always run the code that is in `src/` now
 * (`node dist/cli/pbm.js`), never a build somebody made earlier.
 */
export default function setup(): void {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  const result = spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`the build for the end-to-end tests failed:\n${result.stdout}${result.stderr}`);
  }
}
