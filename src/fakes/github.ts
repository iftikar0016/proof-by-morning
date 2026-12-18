import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { GitHubPort, OpenPr } from "../ports/github.js";
import type { BugReport } from "../types.js";

interface StoredPr {
  readonly number: number;
  readonly url: string;
  readonly branch: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly headSha: string;
  readonly draft: true;
  readonly open: boolean;
}

interface Store {
  readonly prs: StoredPr[];
}

/**
 * GitHubPort for `--fake` mode and tests: file-backed JSON, so that a second process sees what the first one did. It
 * is synchronous inside each call (read, change, write by rename), which is enough for one orchestrator at a time.
 */
export class FakeGitHub implements GitHubPort {
  readonly #file: string;
  /** A function is asked on every call, so that a backlog file that changes during the night is seen by a night on watch. */
  readonly #issues: readonly BugReport[] | (() => readonly BugReport[]);

  constructor(file: string, issues: readonly BugReport[] | (() => readonly BugReport[]) = []) {
    this.#file = file;
    this.#issues = issues;
  }

  #read(): Store {
    if (!existsSync(this.#file)) {
      return { prs: [] };
    }
    return JSON.parse(readFileSync(this.#file, "utf8")) as Store;
  }

  #write(store: Store): void {
    mkdirSync(dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(store, null, 2));
    renameSync(tmp, this.#file);
  }

  /** Every PR ever opened, open or not. For assertions. */
  prs(): readonly StoredPr[] {
    return this.#read().prs;
  }

  listOpenIssues(q: { readonly max: number }): Promise<readonly BugReport[]> {
    const issues = typeof this.#issues === "function" ? this.#issues() : this.#issues;
    return Promise.resolve(issues.slice(0, q.max));
  }

  findOpenPrByHead(branch: string): Promise<OpenPr | undefined> {
    const found = this.#read().prs.find((pr) => pr.open && pr.branch === branch);
    return Promise.resolve(found === undefined ? undefined : { number: found.number, url: found.url, headSha: found.headSha, body: found.body });
  }

  listOpenPrs(q: { readonly label: string }): Promise<readonly OpenPr[]> {
    const open = this.#read().prs.filter((pr) => pr.open && pr.labels.includes(q.label));
    return Promise.resolve(open.map((pr) => ({ number: pr.number, url: pr.url, headSha: pr.headSha, body: pr.body, branch: pr.branch })));
  }

  openDraftPr(p: { readonly branch: string; readonly base: string; readonly title: string; readonly body: string; readonly labels: readonly string[]; readonly headSha: string }): Promise<{ number: number; url: string }> {
    const store = this.#read();
    const number = store.prs.length + 1;
    const url = `https://github.invalid/fake/pull/${number}`;
    store.prs.push({ number, url, branch: p.branch, base: p.base, title: p.title, body: p.body, labels: p.labels, headSha: p.headSha, draft: true, open: true });
    this.#write(store);
    return Promise.resolve({ number, url });
  }
}
