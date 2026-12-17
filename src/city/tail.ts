import { closeSync, openSync, readSync, statSync } from "node:fs";

export interface TailOptions {
  readonly file: string;
  /** Called once per complete line, without its line break; empty lines are skipped. */
  readonly onLine: (line: string) => void;
  /** 500 ms by default. */
  readonly intervalMs?: number;
}

const NEWLINE = 0x0a;
const CHUNK = 64 * 1024;

export interface Tail {
  /** One look at the file; the timer calls this. */
  poll(): void;
  start(): void;
  stop(): void;
}

/**
 * Follows a file that is only appended to, by its size. Bytes are held until a line break arrives, so a half-written last line and a
 * multi-byte character cut in two are both completed before they are decoded. A file that is not there yet is waited for; one that got
 * shorter is read again from the start.
 */
export function createTail(options: TailOptions): Tail {
  let offset = 0;
  let held: Buffer = Buffer.alloc(0);
  let timer: NodeJS.Timeout | undefined;

  const emit = (bytes: Buffer): void => {
    const line = bytes.toString("utf8");
    if (line.trim() !== "") {
      options.onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
  };

  const poll = (): void => {
    let size: number;
    try {
      size = statSync(options.file).size;
    } catch {
      return;
    }
    if (size < offset) {
      offset = 0;
      held = Buffer.alloc(0);
    }
    if (size === offset) {
      return;
    }
    let fd: number;
    try {
      fd = openSync(options.file, "r");
    } catch {
      return;
    }
    try {
      while (offset < size) {
        const chunk = Buffer.alloc(Math.min(CHUNK, size - offset));
        const read = readSync(fd, chunk, 0, chunk.length, offset);
        if (read === 0) {
          break;
        }
        offset += read;
        held = Buffer.concat([held, chunk.subarray(0, read)]);
        let start = 0;
        let end = held.indexOf(NEWLINE, start);
        while (end !== -1) {
          emit(held.subarray(start, end));
          start = end + 1;
          end = held.indexOf(NEWLINE, start);
        }
        held = Buffer.from(held.subarray(start));
      }
    } catch {
      // A read that fails is tried again at the next look.
    } finally {
      closeSync(fd);
    }
  };

  return {
    poll,
    start() {
      if (timer === undefined) {
        poll();
        timer = setInterval(poll, options.intervalMs ?? 500);
        timer.unref();
      }
    },
    stop() {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}
