// SonarQube Cloud's issue search for the triage backlog (task 11): the open issues of one project, read through `getJson`.
import { z } from "zod";
import type { SonarCheck, SonarPort } from "../ports/sonar.js";
import { SourceUnavailableError } from "../ports/source-errors.js";
import type { BugReport, SonarSeverity } from "../types.js";
import { getJson } from "./http-json.js";
import type { JsonQuery, JsonSource } from "./http-json.js";

const DEFAULT_BASE_URL = "https://sonarcloud.io";
const PAGE_SIZE = 500;
/** The search answers no result past this one: `p` times `ps` may not pass it. */
const MAX_RESULTS = 10_000;
/** Most severe first. */
const SEVERITY_ORDER: readonly SonarSeverity[] = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];
const KEY_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
/** SonarQube's date form, for example 2026-12-17T14:08:35+0000. */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{4}$/;

export interface SonarRestOptions {
  readonly projectKey: string;
  readonly organization?: string;
  readonly token?: string;
  /** For tests only: a local server. Never read from the config or the environment. */
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

interface SearchQuery {
  readonly types: readonly string[];
  readonly severities: readonly SonarSeverity[];
  readonly max: number;
}

const componentSchema = z.object({ component: z.object({ key: z.string() }) });
const searchSchema = z.object({
  paging: z.object({ total: z.number().int().nonnegative() }),
  issues: z.array(z.unknown()),
});
const issueSchema = z.object({
  key: z.string(),
  rule: z.string(),
  severity: z.string(),
  type: z.string(),
  message: z.string(),
  component: z.string(),
  creationDate: z.string(),
  line: z.number().int().positive().optional(),
});
type IssueEntry = z.infer<typeof issueSchema>;

export class SonarRest implements SonarPort {
  readonly #source: JsonSource;
  readonly #projectKey: string;
  readonly #organization: string | undefined;

  constructor(options: SonarRestOptions) {
    this.#projectKey = options.projectKey;
    this.#organization = options.organization;
    this.#source = {
      service: "SonarQube",
      baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
      ...(options.token === undefined ? {} : { token: options.token }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    };
  }

  /**
   * The open issues of the project with one of `types` and one of `severities`, most severe first, then newest, then by key.
   * The search is read page by page until `max` issues are found or the last page is read; it never asks past 10,000 results.
   */
  async listOpenIssues(q: SearchQuery): Promise<readonly BugReport[]> {
    if (q.max <= 0) {
      return [];
    }
    await this.#checkProject();
    const byKey = new Map<string, BugReport>();
    for (const report of await this.#search(q)) {
      byKey.set(report.key, report);
    }
    return [...byKey.values()].sort(bySeverityThenDate).slice(0, q.max);
  }

  /** Task 12. */
  checkChange(): Promise<SonarCheck> {
    throw new Error("not implemented (task 12)");
  }

  /** The project must exist: a search for a missing project answers zero issues, not an error. */
  async #checkProject(): Promise<void> {
    const body = await getJson(this.#source, "/api/components/show", { component: this.#projectKey, ...this.#organizationQuery() });
    if (!componentSchema.safeParse(body).success) {
      throw new SourceUnavailableError("SonarQube /api/components/show answered with something unexpected");
    }
  }

  /** Pages of the search, until `max` issues are found, the last page is read, or no result past 10,000 is left. */
  async #search(q: SearchQuery): Promise<BugReport[]> {
    const found: BugReport[] = [];
    for (let page = 1; ; page += 1) {
      const body = await getJson(this.#source, "/api/issues/search", this.#searchQuery(q, page));
      const parsed = searchSchema.safeParse(body);
      if (!parsed.success) {
        throw new SourceUnavailableError("SonarQube /api/issues/search answered with something unexpected");
      }
      found.push(...this.#fit(parsed.data.issues, q));
      const available = Math.min(parsed.data.paging.total, MAX_RESULTS);
      if (parsed.data.issues.length < PAGE_SIZE || page * PAGE_SIZE >= available || found.length >= q.max) {
        return found;
      }
    }
  }

  #searchQuery(q: SearchQuery, page: number): JsonQuery {
    return {
      componentKeys: this.#projectKey,
      ...(q.types.length === 0 ? {} : { types: q.types.join(",") }),
      ...(q.severities.length === 0 ? {} : { severities: q.severities.join(",") }),
      issueStatuses: "OPEN,CONFIRMED",
      s: "SEVERITY",
      asc: "false",
      ps: PAGE_SIZE,
      p: page,
      ...this.#organizationQuery(),
    };
  }

  #organizationQuery(): JsonQuery {
    return this.#organization === undefined ? {} : { organization: this.#organization };
  }

  /**
   * The issues of one page that fit and are wanted. An issue of another type or severity is left out, not counted as unfit.
   * An entry that does not fit is skipped; when every entry of a non-empty page is unfit, the answer is unusable.
   */
  #fit(entries: readonly unknown[], q: SearchQuery): BugReport[] {
    const reports: BugReport[] = [];
    let unfit = 0;
    for (const raw of entries) {
      const parsed = issueSchema.safeParse(raw);
      if (!parsed.success) {
        unfit += 1;
        continue;
      }
      const severity = severityOf(parsed.data.severity);
      if (severity === undefined) {
        unfit += 1;
        continue;
      }
      const wanted = (q.types.length === 0 || q.types.includes(parsed.data.type)) && (q.severities.length === 0 || q.severities.includes(severity));
      if (!wanted) {
        continue;
      }
      const report = this.#toReport(parsed.data, severity);
      if (report === undefined) {
        unfit += 1;
      } else {
        reports.push(report);
      }
    }
    if (entries.length > 0 && unfit === entries.length) {
      throw new SourceUnavailableError("SonarQube /api/issues/search answered with no issue that fits the expected shape");
    }
    return reports;
  }

  #toReport(issue: IssueEntry, severity: SonarSeverity): BugReport | undefined {
    if (!KEY_PATTERN.test(issue.key)) {
      return undefined;
    }
    const file = this.#fileOf(issue.component);
    const createdAt = isoOf(issue.creationDate);
    if (file === undefined || createdAt === undefined) {
      return undefined;
    }
    const where = issue.line === undefined ? "" : ` (${file}:${issue.line})`;
    return {
      key: `sq-${issue.key}`,
      source: "sonar",
      url: this.#issueUrl(issue.key),
      title: { text: issue.message, untrusted: true },
      body: { text: `${issue.rule}: ${issue.message}${where}`, untrusted: true },
      labels: [],
      createdAt,
      sonar: {
        rule: issue.rule,
        severity,
        file,
        ...(issue.line === undefined ? {} : { line: issue.line }),
      },
    };
  }

  /** The component without its `<projectKey>:` prefix, when it is a file of the project: never absolute, never with `..`. */
  #fileOf(component: string): string | undefined {
    const prefix = `${this.#projectKey}:`;
    if (!component.startsWith(prefix)) {
      return undefined;
    }
    const file = component.slice(prefix.length);
    if (file === "" || file.startsWith("/") || file.startsWith("\\") || /^[A-Za-z]:/.test(file) || file.split(/[\\/]/).includes("..")) {
      return undefined;
    }
    return file;
  }

  #issueUrl(key: string): string {
    const project = encodeURIComponent(this.#projectKey);
    const issue = encodeURIComponent(key);
    return `https://sonarcloud.io/project/issues?id=${project}&issues=${issue}&open=${issue}`;
  }
}

function severityOf(value: string): SonarSeverity | undefined {
  return SEVERITY_ORDER.find((severity) => severity === value);
}

/** ISO from SonarQube's `+0000` form, or undefined when the text is not that form or not a date. */
function isoOf(text: string): string | undefined {
  if (!DATE_PATTERN.test(text)) {
    return undefined;
  }
  const iso = text.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function severityRank(report: BugReport): number {
  const severity = report.sonar?.severity;
  return severity === undefined ? SEVERITY_ORDER.length : SEVERITY_ORDER.indexOf(severity);
}

/** Severity from BLOCKER to INFO, then the newest first, then by key. */
function bySeverityThenDate(a: BugReport, b: BugReport): number {
  const rank = severityRank(a) - severityRank(b);
  if (rank !== 0) {
    return rank;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt < b.createdAt ? 1 : -1;
  }
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}
