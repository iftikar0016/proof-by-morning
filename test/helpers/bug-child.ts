// A child process that runs (or resumes) the bug workflow on a world made by `createWorld`, for crash tests.
//   node --import register.mjs bug-child.ts <root> <mode>
// Modes: run | hang-review | hang-publish | hang-box:<n> | kill-after:<n>   (n counts checkpoints, or test box calls).
// It prints "ready" when it has started (or, for the hang modes, when it is stuck), and `done:<state>` when it is finished.
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentWorkflowStreamEvent } from "@future-agi/omega-core";
import { openWorld, terminalState } from "./bug-world.js";

const [root, mode = "run"] = process.argv.slice(2);
if (root === undefined) {
  throw new Error("usage: bug-child <root> <mode>");
}
const [kind, argument] = mode.split(":");
const n = Number(argument ?? 0);
const hang = async (): Promise<never> => {
  process.stdout.write("ready\n");
  for (;;) {
    await sleep(1000);
  }
};

let checkpoints = 0;
const world = await openWorld(root, {
  review: [
    async (request) => {
      if (kind === "hang-review") {
        await hang();
      }
      const text = JSON.stringify(request.messages);
      const attempt = Number(/PBM-ATTEMPT: (\d+)/.exec(text)?.[1] ?? 0);
      return { content: JSON.stringify({ attempt, veto: false, capturesReportedBug: true, specialCasesTest: false, reason: "ok" }), usage: { inputTokens: 1000, outputTokens: 500 } };
    },
  ],
  wrapGitHub: (gh) => ({
    listOpenIssues: (q) => gh.listOpenIssues(q),
    findOpenPrByHead: (b) => gh.findOpenPrByHead(b),
    listOpenPrs: (q) => gh.listOpenPrs(q),
    openDraftPr: async (p) => {
      const pr = await gh.openDraftPr(p);
      if (kind === "hang-publish") {
        await hang();
      }
      return pr;
    },
  }),
  wrapBox: (box) => {
    let calls = 0;
    return {
      run: async (worktree, opts) => {
        calls += 1;
        if (kind === "hang-box" && calls === n) {
          await hang();
        }
        return box.run(worktree, opts);
      },
    };
  },
  onEvent: (event: AgentWorkflowStreamEvent) => {
    if (kind === "kill-after" && event.kind === "workflow.checkpointed") {
      checkpoints += 1;
      if (checkpoints === n) {
        process.kill(process.pid, "SIGKILL");
      }
    }
  },
});
if (kind === "run" || kind === "kill-after") {
  process.stdout.write("ready\n");
}
const outcome = await world.run();
process.stdout.write(`done:${terminalState(outcome.output) ?? outcome.output.status}\n`);
world.dispose();
process.exit(0);
