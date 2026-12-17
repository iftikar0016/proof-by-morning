// A private copy of a worktree for a container to read (SPEC 5.6). Docker on a Mac can show a container the old content of a folder
// that was removed and made again at the same path, so every container gets a copy at a path that was never used before.
import { randomBytes } from "node:crypto";
import { constants, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { cp } from "node:fs/promises";
import { join } from "node:path";

export interface PrivateCopy {
  /** Real path of the copy; the folder to mount. */
  readonly path: string;
  /** Removes the copy; never throws, and can be called twice. */
  remove(): void;
}

/** Folder names of the copies of one night start with this, so a sweep never touches another night's. */
function prefixOf(nightId: string): string {
  return `${nightId}.`;
}

/** Removes what a killed process left for this night in `parent`. */
export function sweepCopies(parent: string, nightId: string): void {
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(prefixOf(nightId))) {
      rmSync(join(parent, name), { recursive: true, force: true });
    }
  }
}

/**
 * Copies `source` to `<parent>/<night>.<random>/work` (folder mode 0700, a name never used twice). Links are copied as links, never
 * followed. A failure leaves nothing behind and throws the error of the copy.
 */
export async function copyWorktree(source: string, parent: string, nightId: string): Promise<PrivateCopy> {
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = join(parent, `${prefixOf(nightId)}${randomBytes(12).toString("hex")}`);
  const remove = (): void => rmSync(dir, { recursive: true, force: true });
  try {
    mkdirSync(dir, { mode: 0o700 });
    const work = join(dir, "work");
    await cp(source, work, { recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true, dereference: false });
    return { path: realpathSync(work), remove };
  } catch (error) {
    remove();
    throw error;
  }
}
