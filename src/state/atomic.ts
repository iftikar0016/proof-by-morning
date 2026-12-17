import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";

// Writes to the same path from one process are queued, so two of them never share
// the same `path.tmp-<pid>` file.
const queues = new Map<string, Promise<unknown>>();

async function writeOnce(path: string, text: string | Uint8Array): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  const file = await open(tmp, "w");
  try {
    await file.writeFile(text, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(tmp, path);
  const dirHandle = await open(dir, "r");
  try {
    await dirHandle.sync();
  } finally {
    await dirHandle.close();
  }
}

/**
 * Write `value` as JSON so a reader sees either the old file or the new one, never a
 * mix: temp file, fsync, rename over `path`, fsync the directory (SPEC 6.1).
 */
export function atomicWriteJson(path: string, value: unknown): Promise<void> {
  return atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** The same guarantees for any bytes (patch files are written with this). */
export function atomicWriteFile(path: string, text: string | Uint8Array): Promise<void> {
  const previous = queues.get(path) ?? Promise.resolve();
  const next = previous.then(
    () => writeOnce(path, text),
    () => writeOnce(path, text),
  );
  // `tail` never rejects: the caller gets the rejection from `next`.
  const tail: Promise<unknown> = next.then(
    () => cleanup(),
    () => cleanup(),
  );
  const cleanup = (): void => {
    if (queues.get(path) === tail) {
      queues.delete(path);
    }
  };
  queues.set(path, tail);
  return next;
}

/**
 * Read and parse a JSON file; `undefined` if it does not exist. A leftover
 * `<path>.tmp-*` file is never looked at. A file that exists but is not valid JSON
 * throws, since atomic writes cannot produce one.
 */
export async function readJsonIfExists<T = unknown>(
  path: string,
  parse?: (raw: unknown) => T,
): Promise<T | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  const raw: unknown = JSON.parse(text);
  return parse ? parse(raw) : (raw as T);
}
