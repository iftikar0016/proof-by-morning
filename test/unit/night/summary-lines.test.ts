import { describe, expect, it } from "vitest";
import { summaryLines } from "../../../src/night/driver.js";
import type { Ledger } from "../../../src/types.js";

describe("summaryLines", () => {
  it("counts the bugs in the words of stateWords, not the raw state names", () => {
    const ledger = {
      nightId: "2026-12-18",
      phase: "done",
      backlog: [{ key: "gh-1" }, { key: "gh-2" }, { key: "gh-3" }],
      bugs: {
        "gh-1": { key: "gh-1", state: "publish_skipped_cap" },
        "gh-2": { key: "gh-2", state: "publish_skipped_cap" },
        "gh-3": { key: "gh-3", state: "gave_up" },
      },
    } as unknown as Ledger;
    const text = summaryLines(ledger, { paths: { state: "/s", runs: "/r" } } as never).join("\n");
    expect(text).toContain("2 proven, not published");
    expect(text).not.toContain("publish_skipped_cap");
    expect(text).not.toContain("gave_up");
  });
});
