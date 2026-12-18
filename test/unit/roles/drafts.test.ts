import { describe, expect, it } from "vitest";
import { draftsOf, openDrafts, withoutOpenDrafts } from "../../../src/roles/drafts.js";
import type { OpenPr } from "../../../src/ports/github.js";
import type { TriagedBug } from "../../../src/types.js";

const pr = (branch: string, body: string, number = 1): OpenPr => ({ number, url: `https://github.com/o/r/pull/${number}`, headSha: "abc", body, branch });
const ours = (key: string): string => `<!-- pbm:key=${key} night=2026-12-17 -->\n\n## What was wrong`;
const bug = (key: string, members: string[] = [key]): TriagedBug => ({ key, members, title: { text: key, untrusted: true }, rank: 1, score: 1, reasons: [], reports: [] }) as unknown as TriagedBug;

describe("draftsOf", () => {
  it("takes a pull request on pbm/<key> that carries our marker for that key", () => {
    expect([...draftsOf([pr("pbm/gh-1", ours("gh-1"), 7)])]).toEqual([["gh-1", "https://github.com/o/r/pull/7"]]);
  });

  it("does not take a pull request on such a branch without the marker, or with the marker of another key", () => {
    expect(draftsOf([pr("pbm/gh-1", "a person's own work"), pr("pbm/gh-2", ours("gh-3")), pr("main", ours("gh-4"))]).size).toBe(0);
  });
});

describe("withoutOpenDrafts", () => {
  const drafts = draftsOf([pr("pbm/gh-2", ours("gh-2"), 9)]);

  it("leaves out a bug with a draft, and a merged bug when any member has one", () => {
    const result = withoutOpenDrafts([bug("gh-1"), bug("gh-2"), bug("gh-3", ["gh-3", "gh-2"])], drafts);
    expect(result.kept.map((b) => b.key)).toEqual(["gh-1"]);
    expect(result.leftOut).toEqual([
      { key: "gh-2", url: "https://github.com/o/r/pull/9" },
      { key: "gh-3", url: "https://github.com/o/r/pull/9" },
    ]);
  });

  it("keeps everything when nothing was asked", () => {
    expect(withoutOpenDrafts([bug("gh-1")], undefined).kept).toHaveLength(1);
  });
});

describe("openDrafts", () => {
  it("asks nothing in dry-run, and one listing in draft-pr", async () => {
    let asked = 0;
    const github = { listOpenPrs: (): Promise<readonly OpenPr[]> => Promise.resolve([pr("pbm/gh-1", ours("gh-1"))]).finally(() => (asked += 1)) };
    expect(await openDrafts({ publish: { mode: "dry-run", label: "x" } } as never, github)).toBeUndefined();
    expect(asked).toBe(0);
    expect((await openDrafts({ publish: { mode: "draft-pr", label: "x" } } as never, github))?.size).toBe(1);
    expect(asked).toBe(1);
  });
});
