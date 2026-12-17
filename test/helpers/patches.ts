import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PatchRef } from "../../src/ports/git.js";
import { worktreeAt } from "./git-setup.js";
import type { Setup } from "./git-setup.js";

/** What to do to one path: write text or bytes, delete it, make it a symlink, or write text and set the executable bit. */
export type Change = string | Buffer | null | { readonly symlink: string } | { readonly text: string; readonly executable: true };

export interface MadePatch {
  readonly ref: PatchRef;
  readonly text: string;
  readonly files: readonly string[];
}

/**
 * Makes a real patch with the git adapter: a fresh worktree at the base, `before` patch files applied,
 * committed, `changes` written, then `diffToPatch`. So the tests see what `git diff --binary --no-renames` writes.
 */
export async function makePatch(s: Setup, name: string, changes: Readonly<Record<string, Change>>, before: readonly string[] = []): Promise<MadePatch> {
  const wt = await worktreeAt(s, `make-${name}`);
  for (const patch of before) {
    await s.cli.applyPatch(wt, patch);
  }
  if (before.length > 0) {
    // So that the patch holds only what `changes` does, as the fixer's patch is the worktree's diff minus T.
    await s.cli.commit(wt, "earlier patches", "2020-01-02T00:00:00Z");
  }
  for (const [path, change] of Object.entries(changes)) {
    const full = join(wt, path);
    if (change === null) {
      rmSync(full, { force: true });
      continue;
    }
    mkdirSync(dirname(full), { recursive: true });
    rmSync(full, { force: true });
    if (typeof change === "object" && "symlink" in change) {
      symlinkSync(change.symlink, full);
    } else if (typeof change === "object" && "executable" in change) {
      writeFileSync(full, change.text);
      chmodSync(full, 0o755);
    } else {
      writeFileSync(full, change);
    }
  }
  const ref = await s.cli.diffToPatch(wt, join(s.parent, `${name}.patch`));
  return { ref, text: readFileSync(ref.path, "utf8"), files: ref.files };
}

/** Text of a file in the fixture at the base (for building edits of it). */
export function fixtureText(s: Setup, path: string): string {
  return readFileSync(join(s.repo, path), "utf8");
}
