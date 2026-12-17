import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LocalTestBox } from "../../src/adapters/testbox-local.js";
import type { LocalTestBoxOptions } from "../../src/adapters/testbox-local.js";

/** The repository's own node_modules: Vitest for the throw-away projects, as after `npm ci --ignore-scripts`. */
export const ROOT_NODE_MODULES = realpathSync(fileURLToPath(new URL("../../node_modules", import.meta.url)));
export const VITEST_MAIN = join(ROOT_NODE_MODULES, "vitest", "vitest.mjs");
export const VITEST_COMMAND: readonly string[] = [process.execPath, VITEST_MAIN, "run"];

export const VITEST_CONFIG = 'import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { include: ["test/**/*.test.ts", "src/**/*.spec.ts"] } });\n';
const PACKAGE_JSON = '{ "type": "module" }\n';

/** Writes `files` (path to text) below `dir`, with a package.json and vitest config unless given. */
export function writeProject(dir: string, files: Readonly<Record<string, string>>): string {
  const all: Record<string, string> = { "package.json": PACKAGE_JSON, "vitest.config.ts": VITEST_CONFIG, ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

export interface BoxFolders {
  readonly work: string;
  readonly reports: string;
  readonly scratch: string;
}

/** Three separate folders under `parent`: the worktree, the private report folder and the scratch folder. */
export function boxFolders(parent: string): BoxFolders {
  const real = realpathSync(parent);
  const folders = { work: join(real, "work"), reports: join(real, "reports"), scratch: join(real, "scratch") };
  mkdirSync(folders.work, { recursive: true });
  mkdirSync(folders.reports, { recursive: true, mode: 0o700 });
  mkdirSync(folders.scratch, { recursive: true, mode: 0o700 });
  chmodSync(folders.reports, 0o700);
  chmodSync(folders.scratch, 0o700);
  return folders;
}

/** A local test box that runs the Vitest of this repository on a project in `folders.work`. */
export function vitestBox(folders: BoxFolders, extra: Partial<LocalTestBoxOptions> = {}): LocalTestBox {
  return new LocalTestBox({
    command: VITEST_COMMAND,
    reportDir: folders.reports,
    scratchDir: folders.scratch,
    dependencies: ROOT_NODE_MODULES,
    ...extra,
  });
}
