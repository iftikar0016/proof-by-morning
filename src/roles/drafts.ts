import type { PbmConfig } from "../config/schema.js";
import type { GitHubPort, OpenPr } from "../ports/github.js";
import type { TriagedBug } from "../types.js";

/** A bug left out of a night because a draft pull request of ours for it is still open. */
export interface LeftOut {
  readonly key: string;
  readonly url: string;
}

/** "2 bug(s) left out: a draft pull request from an earlier night is still open". */
export function leftOutText(count: number): string {
  return `${count} bug(s) left out: a draft pull request from an earlier night is still open`;
}

/** The marker `publish` writes first in the body of a pull request, up to the space before `night=`. */
function markerFor(key: string): string {
  return `<!-- pbm:key=${key} `;
}

/** The bug key of a branch `pbm/<key>`; undefined for any other branch. */
function keyOfBranch(branch: string): string | undefined {
  return branch.startsWith("pbm/") && branch.length > 4 ? branch.slice(4) : undefined;
}

/**
 * The keys with an open draft pull request of ours, and its link: a branch `pbm/<key>` whose body carries the marker for that
 * key. A pull request on such a branch without the marker is not ours and is not in the answer. Undefined when the night does
 * not publish (`dry-run`): nothing is asked then.
 */
export async function openDrafts(config: Pick<PbmConfig, "publish">, github: Pick<GitHubPort, "listOpenPrs">): Promise<ReadonlyMap<string, string> | undefined> {
  if (config.publish.mode !== "draft-pr") {
    return undefined;
  }
  return draftsOf(await github.listOpenPrs({ label: config.publish.label }));
}

export function draftsOf(prs: readonly OpenPr[]): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  for (const pr of prs) {
    const key = pr.branch === undefined ? undefined : keyOfBranch(pr.branch);
    if (key !== undefined && pr.body.includes(markerFor(key)) && !found.has(key)) {
      found.set(key, pr.url);
    }
  }
  return found;
}

/** The bugs without an open draft for any member, and the ones left out (a merged bug goes if any member has a draft). */
export function withoutOpenDrafts(bugs: readonly TriagedBug[], drafts: ReadonlyMap<string, string> | undefined): { readonly kept: TriagedBug[]; readonly leftOut: LeftOut[] } {
  const kept: TriagedBug[] = [];
  const leftOut: LeftOut[] = [];
  for (const bug of bugs) {
    const member = drafts === undefined ? undefined : bug.members.find((key) => drafts.has(key));
    const url = member === undefined ? undefined : drafts?.get(member);
    if (url === undefined) {
      kept.push(bug);
    } else {
      leftOut.push({ key: bug.key, url });
    }
  }
  return { kept, leftOut };
}
