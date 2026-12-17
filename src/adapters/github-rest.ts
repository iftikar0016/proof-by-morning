// GitHub's REST API for the triage backlog (task 11): open issues, not pull requests, read through `getJson`.
import { z } from "zod";
import type { GitHubPort, OpenPr } from "../ports/github.js";
import { SourceUnavailableError } from "../ports/source-errors.js";
import type { BugReport } from "../types.js";
import { getJson } from "./http-json.js";
import type { JsonSource } from "./http-json.js";

const DEFAULT_BASE_URL = "https://api.github.com";
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_BODY_CHARS = 20_000;

export interface GitHubRestOptions {
  readonly owner: string;
  readonly repo: string;
  readonly token?: string;
  /** For tests only: a local server. Never read from the config or the environment. */
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

const issueSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable(),
  html_url: z.string().optional(),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
  created_at: z.string(),
  pull_request: z.unknown().optional(),
});
type IssueEntry = z.infer<typeof issueSchema>;

const pageSchema = z.array(z.unknown());

export class GitHubRest implements GitHubPort {
  readonly #source: JsonSource;
  readonly #owner: string;
  readonly #repo: string;
  readonly #issuesPath: string;

  constructor(options: GitHubRestOptions) {
    this.#owner = options.owner;
    this.#repo = options.repo;
    this.#issuesPath = `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/issues`;
    this.#source = {
      service: "GitHub",
      baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
      headers: { "X-GitHub-Api-Version": "2022-11-28" },
      ...(options.token === undefined ? {} : { token: options.token }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    };
  }

  /**
   * The newest `max` open issues that carry any of `labels` (no label means all of them), newest first, ties by number,
   * highest first. A label is one listing; several labels in one listing would mean "all of them".
   */
  async listOpenIssues(q: { readonly labels: readonly string[]; readonly max: number }): Promise<readonly BugReport[]> {
    const listings: readonly (string | undefined)[] = q.labels.length === 0 ? [undefined] : q.labels;
    const byKey = new Map<string, BugReport>();
    for (const label of listings) {
      for (const report of await this.#listing(label, q.max)) {
        byKey.set(report.key, report);
      }
    }
    return [...byKey.values()].sort(newestFirst).slice(0, q.max);
  }

  /** Task 13. */
  findOpenPrByHead(): Promise<OpenPr | undefined> {
    throw new Error("not implemented (task 13)");
  }

  /** Task 13. */
  openDraftPr(): Promise<{ readonly number: number; readonly url: string }> {
    throw new Error("not implemented (task 13)");
  }

  /** Pages of one listing, until `max` issues are found, a page is short, or `MAX_PAGES` pages have been read. */
  async #listing(label: string | undefined, max: number): Promise<BugReport[]> {
    const found: BugReport[] = [];
    let page = 1;
    let full = true;
    while (full && found.length < max && page <= MAX_PAGES) {
      const body = await getJson(this.#source, this.#issuesPath, {
        state: "open",
        sort: "created",
        direction: "desc",
        per_page: PAGE_SIZE,
        page,
        ...(label === undefined ? {} : { labels: label }),
      });
      const entries = pageSchema.safeParse(body);
      if (!entries.success) {
        throw new SourceUnavailableError(`GitHub ${this.#issuesPath} answered with something unexpected`);
      }
      found.push(...this.#fit(entries.data));
      // Pull requests are dropped below, after the page is counted: a page of 100 pull requests is still a full page.
      full = entries.data.length === PAGE_SIZE;
      page += 1;
    }
    return found;
  }

  /** The issues of one page that fit the schema. Pull requests are skipped; entries that do not fit are skipped too. */
  #fit(entries: readonly unknown[]): BugReport[] {
    const reports: BugReport[] = [];
    let unfit = 0;
    for (const raw of entries) {
      const parsed = issueSchema.safeParse(raw);
      if (!parsed.success) {
        unfit += 1;
        continue;
      }
      if (parsed.data.pull_request !== undefined && parsed.data.pull_request !== null) {
        continue;
      }
      const report = this.#toReport(parsed.data);
      if (report === undefined) {
        unfit += 1;
      } else {
        reports.push(report);
      }
    }
    if (entries.length > 0 && unfit === entries.length) {
      throw new SourceUnavailableError(`GitHub ${this.#issuesPath} answered with no issue that fits the expected shape`);
    }
    return reports;
  }

  #toReport(issue: IssueEntry): BugReport | undefined {
    const created = new Date(issue.created_at);
    if (Number.isNaN(created.getTime())) {
      return undefined;
    }
    return {
      key: `gh-${issue.number}`,
      source: "github",
      url: githubUrl(issue.html_url) ?? `https://github.com/${encodeURIComponent(this.#owner)}/${encodeURIComponent(this.#repo)}/issues/${issue.number}`,
      title: { text: issue.title, untrusted: true },
      body: { text: truncate(issue.body ?? "", MAX_BODY_CHARS), untrusted: true },
      labels: issue.labels.map((label) => (typeof label === "string" ? label : label.name)),
      createdAt: created.toISOString(),
    };
  }
}

/** `html_url` only when it is an https URL on github.com with no credentials and no port. */
function githubUrl(text: string | undefined): string | undefined {
  if (text === undefined) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  const ok = url.protocol === "https:" && url.hostname === "github.com" && url.username === "" && url.password === "" && url.port === "";
  return ok ? url.href : undefined;
}

/** At most `max` UTF-16 code units, never cutting a surrogate pair in two. */
function truncate(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const last = text.charCodeAt(max - 1);
  const cut = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return text.slice(0, cut);
}

/** Newest first by creation; ties by issue number, highest first. */
function newestFirst(a: BugReport, b: BugReport): number {
  if (a.createdAt !== b.createdAt) {
    return a.createdAt < b.createdAt ? 1 : -1;
  }
  return Number(b.key.slice(3)) - Number(a.key.slice(3));
}
