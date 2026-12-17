import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, truncateSync } from "node:fs";
import { dirname } from "node:path";
import type { BugKey, EventData, EventType, NightId, PbmEvent } from "../types.js";

export interface EventLogOptions {
  readonly nightId: NightId;
  /** Defaults to this process's pid. */
  readonly pid?: number;
  /** Clock for `ts`; tests inject one. */
  readonly now?: () => Date;
  /** Applied to every string of every event before it is written. */
  readonly redact?: (text: string) => string;
}

export interface EventExtra {
  readonly bugKey?: BugKey;
  readonly attempt?: number;
}

function parseEventLine(line: string): PbmEvent | undefined {
  try {
    const parsed = JSON.parse(line) as Partial<PbmEvent> | null;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      Number.isInteger(parsed.seq) &&
      typeof parsed.type === "string"
    ) {
      return parsed as PbmEvent;
    }
  } catch {
    // not JSON
  }
  return undefined;
}

/** Every event in the file, in file order. Lines that do not parse are skipped. A missing file is empty. */
export function readEvents(file: string): PbmEvent[] {
  if (!existsSync(file)) {
    return [];
  }
  const events: PbmEvent[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    const event = parseEventLine(line);
    if (event !== undefined) {
      events.push(event);
    }
  }
  return events;
}

/**
 * Append-only run log of one night (SPEC 10.2): one JSON line per event, written with
 * `O_APPEND`. `seq` continues across restarts.
 */
export class EventLog {
  readonly file: string;
  private readonly options: EventLogOptions;
  private lastSeq: number;

  private constructor(file: string, options: EventLogOptions, lastSeq: number) {
    this.file = file;
    this.options = options;
    this.lastSeq = lastSeq;
  }

  /**
   * Open (or create) the log. A trailing partial line, which a `kill -9` can leave, is
   * cut off the file so the next event starts on a clean line; the next `seq` follows
   * the last complete event.
   */
  static open(file: string, options: EventLogOptions): EventLog {
    mkdirSync(dirname(file), { recursive: true });
    let lastSeq = 0;
    if (existsSync(file)) {
      const text = readFileSync(file, "utf8");
      const lastNewline = text.lastIndexOf("\n");
      const tail = text.slice(lastNewline + 1);
      if (tail !== "") {
        if (parseEventLine(tail) === undefined) {
          truncateSync(file, Buffer.byteLength(text.slice(0, lastNewline + 1)));
        } else {
          // Complete event that only lost its newline.
          appendFileSync(file, "\n");
        }
      }
      for (const event of readEvents(file)) {
        lastSeq = Math.max(lastSeq, event.seq);
      }
    }
    return new EventLog(file, options, lastSeq);
  }

  get lastSequence(): number {
    return this.lastSeq;
  }

  append<T extends EventType>(
    type: T,
    data: EventData[T],
    extra: EventExtra = {},
  ): PbmEvent<T> {
    const redact = this.options.redact;
    const clean = (value: unknown): unknown => {
      if (typeof value === "string") {
        return redact === undefined ? value : redact(value);
      }
      if (Array.isArray(value)) {
        return value.map(clean);
      }
      if (typeof value === "object" && value !== null) {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)]));
      }
      return value;
    };
    const event: PbmEvent<T> = {
      v: 1,
      seq: this.lastSeq + 1,
      ts: (this.options.now?.() ?? new Date()).toISOString(),
      nightId: this.options.nightId,
      pid: this.options.pid ?? process.pid,
      type,
      ...(extra.bugKey === undefined ? {} : { bugKey: extra.bugKey }),
      ...(extra.attempt === undefined ? {} : { attempt: extra.attempt }),
      // Every string of every event is redacted whole, before it is written (and so before anything could cut it).
      data: redact === undefined ? data : (clean(data) as EventData[T]),
    };
    const fd = openSync(this.file, "a");
    try {
      appendFileSync(fd, `${JSON.stringify(event)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.lastSeq = event.seq;
    return event;
  }
}
