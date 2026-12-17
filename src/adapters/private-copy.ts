// A private copy of a worktree for a container to read (SPEC 5.6). Docker on a Mac can show a container the old content of a folder
// that was removed and made again at the same path, so every container gets a copy at a path that was never used before.
import { randomBytes } from "node:crypto";
import { constants, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { cp } from "node:fs/promises";
import { join } from "node:path";

export interface PrivateCopy {
  /** Real path of the copy; the folder to mount. */
  readonly path: string;
  /** Real path of the copy of the dependencies made beside the worktree copy, when there is one; the folder to mount. */
  readonly modules?: string;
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

/** Is the sum of the file sizes below `folder` more than `limit` bytes? Links are not followed; stops as soon as it is. */
export function exceedsBytes(folder: string, limit: number): boolean {
  const pending = [folder];
  let total = 0;
  while (pending.length > 0) {
    const current = pending.pop() as string;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
        continue;
      }
      try {
        total += lstatSync(path).size;
      } catch {
        continue;
      }
      if (total > limit) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Copies `source` to `<parent>/<night>.<random>/work` (folder mode 0700, a name never used twice). Links are copied as links, never
 * followed. A failure leaves nothing behind and throws the error of the copy. With `modules`, that folder is copied the same way to
 * `<parent>/<night>.<random>/node_modules`, in the same folder, so one removal (and the sweep) takes both.
 */
export async function copyWorktree(source: string, parent: string, nightId: string, modules?: string): Promise<PrivateCopy> {
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = join(parent, `${prefixOf(nightId)}${randomBytes(12).toString("hex")}`);
  const remove = (): void => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // What a test made unremovable is left for the sweep at the next start.
    }
  };
  try {
    mkdirSync(dir, { mode: 0o700 });
    const work = join(dir, "work");
    await cp(source, work, { recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true, dereference: false });
    if (modules === undefined) {
      return { path: realpathSync(work), remove };
    }
    const copied = join(dir, "node_modules");
    await cp(modules, copied, { recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true, dereference: false });
    return { path: realpathSync(work), modules: realpathSync(copied), remove };
  } catch (error) {
    remove();
    throw error;
  }
}
