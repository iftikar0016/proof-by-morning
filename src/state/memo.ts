import { atomicWriteJson, readJsonIfExists } from "./atomic.js";
import { hashCanonical } from "./hash.js";

interface MemoFile {
  readonly version: 1;
  readonly inputsHash: string;
  readonly output: unknown;
}

/** sha256 of the canonical JSON (sorted keys) of `value`. */
export function hashInputs(value: unknown): string {
  return hashCanonical(value);
}

/**
 * The stored output, only if the memo exists and was written for the same inputs.
 * A missing, unreadable or mismatching memo is a miss: the step does its work again.
 */
export async function readMemo<T = unknown>(
  file: string,
  inputsHash: string,
): Promise<T | undefined> {
  let memo: Partial<MemoFile> | undefined;
  try {
    memo = await readJsonIfExists<Partial<MemoFile>>(file);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  if (memo === undefined || memo === null || memo.inputsHash !== inputsHash) {
    return undefined;
  }
  return memo.output as T | undefined;
}

export async function writeMemo(
  file: string,
  inputsHash: string,
  output: unknown,
): Promise<void> {
  const memo: MemoFile = { version: 1, inputsHash, output };
  await atomicWriteJson(file, memo);
}
