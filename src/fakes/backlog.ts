import { readFileSync } from "node:fs";
import { z } from "zod";
import type { BugReport } from "../types.js";

/** `test/fixtures/backlog/one-bug.json`, found the same way from `src/fakes` and from `dist/fakes`. */
export const DEFAULT_BACKLOG = new URL("../../test/fixtures/backlog/one-bug.json", import.meta.url);

const key = z.string().regex(/^(gh-[1-9]\d{0,14}|sq-[A-Za-z0-9_-]{1,100})$/, "not a bug key");

const entry = z.strictObject({
  key,
  url: z.string().min(1),
  title: z.string(),
  body: z.string(),
  labels: z.array(z.string()).default([]),
  createdAt: z.string().refine((text) => !Number.isNaN(Date.parse(text)), "not a date"),
  sonar: z
    .strictObject({
      rule: z.string(),
      severity: z.enum(["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"]),
      file: z.string(),
      line: z.number().int().positive().optional(),
    })
    .optional(),
});

const file = z.strictObject({
  note: z.string().optional(),
  github: z.array(entry).default([]),
  sonar: z.array(entry).default([]),
});

export interface FakeBacklog {
  readonly github: readonly BugReport[];
  readonly sonar: readonly BugReport[];
}

function toReport(source: "github" | "sonar", item: z.infer<typeof entry>): BugReport {
  return {
    key: item.key as BugReport["key"], // the schema above checked its shape
    source,
    url: item.url,
    title: { text: item.title, untrusted: true },
    body: { text: item.body, untrusted: true },
    labels: item.labels,
    createdAt: item.createdAt,
    ...(item.sonar === undefined
      ? {}
      : { sonar: { rule: item.sonar.rule, severity: item.sonar.severity, file: item.sonar.file, ...(item.sonar.line === undefined ? {} : { line: item.sonar.line }) } }),
  };
}

/** The reports `--fake` mode works from: a JSON file of plain texts, which are marked untrusted here, once. */
export function loadFakeBacklog(path: string | URL): FakeBacklog {
  const label = path instanceof URL ? path.pathname : path;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`the fake backlog ${label} could not be read as JSON: ${error instanceof Error ? error.message : "unknown error"}`, { cause: error });
  }
  const parsed = file.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`the fake backlog ${label} is not { "github": [...], "sonar": [...] } of bug reports`);
  }
  return {
    github: parsed.data.github.map((item) => toReport("github", item)),
    sonar: parsed.data.sonar.map((item) => toReport("sonar", item)),
  };
}
