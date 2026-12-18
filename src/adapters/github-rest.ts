// GitHub's REST API: the triage backlog (task 11, open issues read through `getJson`) and the draft PR (task 13). The adapter
// sends exactly four requests: GET issues, GET pulls, POST pulls (draft) and POST issue labels. It never merges, approves,
// closes or marks a PR ready.
import { z } from "zod";
import type { GitHubPort, OpenPr } from "../ports/github.js";
import { SourceUnavailableError } from "../ports/source-errors.js";
import { labelForm } from "../roles/report-text.js";
import type { BugReport } from "../types.js";
import { getJson, PostAnswerLostError, postJson } from "./http-json.js";
import type { JsonSource } from "./http-json.js";

const DEFAULT_BASE_URL = "https://api.github.com";
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_BODY_CHARS = 20_000;

export interface GitHubRestOptions {
  readonly owner: string;
  readonly repo: string;
  readonly token?: string;
  /** A fork night: pull requests, labels and their lookups go to this repository; `owner` and `repo` are still where issues are read. */
  readonly publish?: { readonly owner: string; readonly repo: string };
  /** For tests only: a local server. Never read from the config or the environment. */
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Told when a label could not be added to a PR that was opened; the step goes on. The message names no token. */
  readonly onLabelFailure?: (number: number, message: string) => void;
}

const MARKER_START = "<!-- pbm:";

const pullSchema = z.object({
  number: z.number().int().positive(),
  html_url: z.string().optional(),
  body: z.string().nullable(),
  head: z.object({ ref: z.string(), sha: z.string().min(1), repo: z.object({ full_name: z.string() }).nullable() }),
});

const listedPullSchema = pullSchema.extend({ labels: z.array(z.object({ name: z.string() })) });

const createdSchema = z.object({
  number: z.number().int().positive(),
  html_url: z.string().optional(),
  draft: z.boolean().optional(),
});

const refusalSchema = z.object({ errors: z.array(z.unknown()).optional() });

/** True when a 422 answer says a pull request already exists for the branch. */
function saysPrExists(body: unknown): boolean {
  const parsed = refusalSchema.safeParse(body);
  if (!parsed.success) {
    return false;
  }
  return (parsed.data.errors ?? []).some((error) => {
    const message = typeof error === "object" && error !== null ? (error as { message?: unknown }).message : undefined;
    return typeof message === "string" && message.toLowerCase().includes("pull request already exists");
  });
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
  readonly #issueOwner: string;
  readonly #issueRepo: string;
  readonly #issuesPath: string;
  readonly #pullsPath: string;
  readonly #onLabelFailure: ((number: number, message: string) => void) | undefined;

  constructor(options: GitHubRestOptions) {
    const pr = options.publish ?? options;
    this.#owner = pr.owner;
    this.#repo = pr.repo;
    this.#issueOwner = options.owner;
    this.#issueRepo = options.repo;
    this.#onLabelFailure = options.onLabelFailure;
    this.#pullsPath = `/repos/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}/pulls`;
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
   * highest first. The listing is not filtered by GitHub, which matches a label name exactly: a repository may call its label
   * "❌ Bug" where the config says `bug`. The labels are compared here by their letters and digits in lower case, so the config's
   * meaning (an issue with any of these labels) is kept.
   */
  async listOpenIssues(q: { readonly labels: readonly string[]; readonly max: number }): Promise<readonly BugReport[]> {
    const wanted = new Set(q.labels.map(labelForm));
    const carries = (report: BugReport): boolean => wanted.size === 0 || report.labels.some((label) => wanted.has(labelForm(label)));
    const byKey = new Map<string, BugReport>();
    for (const report of await this.#listing(carries, q.max)) {
      byKey.set(report.key, report);
    }
    return [...byKey.values()].sort(newestFirst).slice(0, q.max);
  }

  /**
   * What stops a fork night from starting, one plain line each: the repository is not reachable with the token, the token cannot
   * push to it, or its `baseBranch` does not exist. Asks GET repo and GET branch only.
   */
  async publishProblems(baseBranch: string): Promise<string[]> {
    const name = `${this.#owner}/${this.#repo}`;
    const repoPath = `/repos/${encodeURIComponent(this.#owner)}/${encodeURIComponent(this.#repo)}`;
    let body: unknown;
    try {
      body = await getJson(this.#source, repoPath);
    } catch {
      return [`publish.github ${name} is not reachable with the token`];
    }
    const parsed = z.object({ permissions: z.object({ push: z.boolean().optional() }).optional() }).safeParse(body);
    if (!parsed.success || parsed.data.permissions?.push !== true) {
      return [`the token cannot push to publish.github ${name}`];
    }
    try {
      await getJson(this.#source, `${repoPath}/branches/${encodeURIComponent(baseBranch)}`);
    } catch {
      return [`the base branch ${baseBranch} does not exist in publish.github ${name}`];
    }
    return [];
  }

  /**
   * The open PR whose head is `branch` of this repository. GitHub ignores a malformed `head` filter and then lists every open PR,
   * so the head branch name and the head repository of each entry are compared here, exactly (the repository without regard to case).
   */
  async findOpenPrByHead(branch: string): Promise<OpenPr | undefined> {
    const body = await getJson(this.#source, this.#pullsPath, { state: "open", head: `${this.#owner}:${branch}`, per_page: PAGE_SIZE });
    const entries = pageSchema.safeParse(body);
    if (!entries.success) {
      throw new SourceUnavailableError(`GitHub ${this.#pullsPath} answered with something unexpected`);
    }
    const wanted = `${this.#owner}/${this.#repo}`.toLowerCase();
    let fit = 0;
    let found: OpenPr | undefined;
    for (const raw of entries.data) {
      const parsed = pullSchema.safeParse(raw);
      if (!parsed.success) {
        continue;
      }
      fit += 1;
      const { head } = parsed.data;
      if (found === undefined && head.ref === branch && head.repo !== null && head.repo.full_name.toLowerCase() === wanted) {
        found = { number: parsed.data.number, url: this.#prUrl(parsed.data.html_url, parsed.data.number), headSha: head.sha, body: parsed.data.body ?? "" };
      }
    }
    if (entries.data.length > 0 && fit === 0) {
      throw new SourceUnavailableError(`GitHub ${this.#pullsPath} answered with no pull request that fits the expected shape`);
    }
    return found;
  }

  /**
   * The open PRs of the publish repository that carry `label` (compared by letters and digits, as issue labels are), newest first, in
   * at most `MAX_PAGES` pages. The listing answers with the head branch and body, so one listing serves every bug.
   */
  async listOpenPrs(q: { readonly label: string }): Promise<readonly OpenPr[]> {
    const wanted = labelForm(q.label);
    const repo = `${this.#owner}/${this.#repo}`.toLowerCase();
    const found: OpenPr[] = [];
    let page = 1;
    let full = true;
    while (full && page <= MAX_PAGES) {
      const body = await getJson(this.#source, this.#pullsPath, { state: "open", sort: "created", direction: "desc", per_page: PAGE_SIZE, page });
      const entries = pageSchema.safeParse(body);
      if (!entries.success) {
        throw new SourceUnavailableError(`GitHub ${this.#pullsPath} answered with something unexpected`);
      }
      let fit = 0;
      for (const raw of entries.data) {
        const parsed = listedPullSchema.safeParse(raw);
        if (!parsed.success) {
          continue;
        }
        fit += 1;
        const { head } = parsed.data;
        const carries = parsed.data.labels.some((label) => labelForm(label.name) === wanted);
        if (carries && head.repo !== null && head.repo.full_name.toLowerCase() === repo) {
          found.push({ number: parsed.data.number, url: this.#prUrl(parsed.data.html_url, parsed.data.number), headSha: head.sha, body: parsed.data.body ?? "", branch: head.ref });
        }
      }
      if (entries.data.length > 0 && fit === 0) {
        throw new SourceUnavailableError(`GitHub ${this.#pullsPath} answered with no pull request that fits the expected shape`);
      }
      full = entries.data.length === PAGE_SIZE;
      page += 1;
    }
    return found;
  }

  /**
   * Opens the PR as a draft, then adds the labels. The POST is sent once: after a lost answer, or a 422 that says a PR exists, the
   * PR found for the branch is used only if its head sha is `headSha` and its body holds the marker (the first line of `body`).
   * A label that cannot be added does not fail the step; `onLabelFailure` is told.
   */
  async openDraftPr(p: {
    readonly branch: string;
    readonly base: string;
    readonly title: string;
    readonly body: string;
    readonly labels: readonly string[];
    readonly headSha: string;
  }): Promise<{ readonly number: number; readonly url: string }> {
    const marker = p.body.split("\n", 1)[0] ?? "";
    const ours = async (cause: Error): Promise<{ readonly number: number; readonly url: string }> => {
      const existing = await this.findOpenPrByHead(p.branch);
      if (existing === undefined) {
        throw cause;
      }
      if (!marker.startsWith(MARKER_START) || !existing.body.includes(marker) || existing.headSha !== p.headSha) {
        throw new SourceUnavailableError(`GitHub ${this.#pullsPath}: a pull request for the branch exists that is not this night's (#${existing.number})`);
      }
      await this.#label(existing.number, p.labels);
      return { number: existing.number, url: existing.url };
    };

    let answer: { readonly status: number; readonly body: unknown };
    try {
      answer = await postJson(this.#source, this.#pullsPath, { title: p.title, head: p.branch, base: p.base, body: p.body, draft: true });
    } catch (error) {
      if (error instanceof PostAnswerLostError) {
        return ours(error);
      }
      throw error;
    }
    if (answer.status === 422) {
      const refusal = new SourceUnavailableError(`GitHub ${this.#pullsPath} refused the pull request (422)`);
      if (!saysPrExists(answer.body)) {
        throw refusal;
      }
      return ours(refusal);
    }
    const created = createdSchema.safeParse(answer.body);
    if (!created.success) {
      throw new SourceUnavailableError(`GitHub ${this.#pullsPath} answered with something unexpected`);
    }
    if (created.data.draft !== true) {
      throw new Error(`GitHub opened pull request #${created.data.number} and it is not a draft: it was left as it is`);
    }
    await this.#label(created.data.number, p.labels);
    return { number: created.data.number, url: this.#prUrl(created.data.html_url, created.data.number) };
  }

  async #label(number: number, labels: readonly string[]): Promise<void> {
    if (labels.length === 0) {
      return;
    }
    try {
      const answer = await postJson(this.#source, `/repos/${encodeURIComponent(this.#owner)}/${encodeURIComponent(this.#repo)}/issues/${number}/labels`, { labels });
      if (answer.status !== 200 && answer.status !== 201) {
        this.#onLabelFailure?.(number, `GitHub refused the labels (${answer.status})`);
      }
    } catch (error) {
      this.#onLabelFailure?.(number, error instanceof Error ? error.message : "unknown error");
    }
  }

  #prUrl(text: string | undefined, number: number): string {
    return githubUrl(text) ?? `https://github.com/${encodeURIComponent(this.#owner)}/${encodeURIComponent(this.#repo)}/pull/${number}`;
  }

  /** Pages of the listing, keeping the issues `keep` accepts, until `max` issues are found, a page is short, or `MAX_PAGES` pages have been read. */
  async #listing(keep: (report: BugReport) => boolean, max: number): Promise<BugReport[]> {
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
      });
      const entries = pageSchema.safeParse(body);
      if (!entries.success) {
        throw new SourceUnavailableError(`GitHub ${this.#issuesPath} answered with something unexpected`);
      }
      found.push(...this.#fit(entries.data).filter(keep));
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
      url: githubUrl(issue.html_url) ?? `https://github.com/${encodeURIComponent(this.#issueOwner)}/${encodeURIComponent(this.#issueRepo)}/issues/${issue.number}`,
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
