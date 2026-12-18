// The GitHub port, as in docs/SPEC.md section 4.2. `body` and `headSha` are additions (SPEC 6.4 needs the body of an
// existing PR to read our marker, and the PR record in the ledger holds the head sha).
import type { BugReport } from "../types.js";

export interface OpenPr {
  readonly number: number;
  readonly url: string;
  readonly headSha: string;
  /** The PR body, to look for our marker (`<!-- pbm:key=<bugKey> night=<nightId> -->`). */
  readonly body: string;
  /** The head branch; set by a listing of open pull requests. */
  readonly branch?: string;
}

export interface GitHubPort {
  listOpenIssues(q: { readonly labels: readonly string[]; readonly max: number }): Promise<readonly BugReport[]>;
  findOpenPrByHead(branch: string): Promise<OpenPr | undefined>;
  /** The open pull requests of the publish repository that carry `label`: one paged, bounded listing, not one call per bug. */
  listOpenPrs(q: { readonly label: string }): Promise<readonly OpenPr[]>;
  openDraftPr(p: {
    readonly branch: string;
    readonly base: string;
    readonly title: string;
    readonly body: string;
    readonly labels: readonly string[];
    /** The sha the branch points at; the fake records it, the real client does not need it. */
    readonly headSha: string;
  }): Promise<{ readonly number: number; readonly url: string }>;
}
