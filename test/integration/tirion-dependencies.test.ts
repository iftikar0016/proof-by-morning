import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stepContext } from "../../src/roles/context.js";
import { produce } from "../../src/roles/tirion-call.js";
import type { WorkSpec } from "../../src/roles/tirion-call.js";
import { classifyFailure } from "../../src/night/failures.js";
import { DependencyCopyError } from "../../src/ports/tirion.js";
import { makeRig, expectNoFakeTirionLeftBehind } from "../helpers/adapter-setup.js";
import { createWorld, KEY, NIGHT, openWorld } from "../helpers/bug-world.js";
import type { World } from "../helpers/bug-world.js";
import { tirionFixture } from "../helpers/pbm-world.js";
import { run } from "../helpers/runs.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";

useRealProcessTimeout();
const tempDir = useTempDirs();
expectNoFakeTirionLeftBehind();

function makeDependencies(dir: string): string {
  const source = join(dir, "shared-modules");
  mkdirSync(join(source, "pkg"), { recursive: true });
  writeFileSync(join(source, "pkg", "index.js"), "original\n");
  writeFileSync(join(source, "pkg", "other.js"), "original\n");
  return source;
}

describe("a copy of the dependency folder for each Tirion call (SPEC 5.6)", () => {
  it("gives the call its own copy, which is gone after the call; a write into it changes neither the source nor the worktree", async () => {
    const source = makeDependencies(tempDir());
    const rigWith = makeRig(tempDir, [{ peek: { "before.txt": "node_modules/pkg/other.js" }, writeFiles: { "node_modules/pkg/index.js": "tampered\n", "node_modules/pkg/new.js": "x\n" } }], { adapter: { dependencies: source } });
    const result = await rigWith.adapter.run(rigWith.request());
    expect(result.status).toBe("ok");
    // the call saw the original content, so there was a copy
    expect(readFileSync(join(rigWith.worktree, "before.txt"), "utf8")).toBe("original\n");
    expect(existsSync(join(rigWith.worktree, "node_modules"))).toBe(false);
    expect(readFileSync(join(source, "pkg", "index.js"), "utf8")).toBe("original\n");
    expect(existsSync(join(source, "pkg", "new.js"))).toBe(false);
    expect(lstatSync(source).isDirectory()).toBe(true);
  });

  it("copies nothing when no dependency folder is given", async () => {
    const rig = makeRig(tempDir, [{ peek: { "seen.txt": "node_modules/pkg/index.js" } }]);
    await rig.adapter.run(rig.request());
    expect(readFileSync(join(rig.worktree, "seen.txt"), "utf8")).toBe("MISSING");
  });

  it("removes the copy also when the call fails", async () => {
    const source = makeDependencies(tempDir());
    const rig = makeRig(tempDir, [{ exit: 1 }], { adapter: { dependencies: source } });
    const result = await rig.adapter.run(rig.request());
    expect(result.status).toBe("failed");
    expect(existsSync(join(rig.worktree, "node_modules"))).toBe(false);
  });

  it("a copy that cannot be made is a fault of the machine, not of the bug, and nothing is started", async () => {
    const rig = makeRig(tempDir, [{}], { adapter: { dependencies: join(tempDir(), "does-not-exist") } });
    const failure = await rig.adapter.run(rig.request()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(DependencyCopyError);
    expect(classifyFailure(failure)).toBe("infra");
    expect(rig.readCalls()).toHaveLength(0);
    expect(existsSync(join(rig.worktree, "node_modules"))).toBe(false);
  });

  it("release removes what a crashed call left", () => {
    const rig = makeRig(tempDir, [{}], { adapter: { dependencies: makeDependencies(tempDir()) } });
    mkdirSync(join(rig.worktree, "node_modules"));
    writeFileSync(join(rig.worktree, "node_modules", "left.js"), "x");
    rig.adapter.release(rig.worktree);
    expect(existsSync(join(rig.worktree, "node_modules"))).toBe(false);
  });

  it("release leaves the worktree alone when no dependency folder is configured", () => {
    const rig = makeRig(tempDir, [{}]);
    mkdirSync(join(rig.worktree, "node_modules"));
    rig.adapter.release(rig.worktree);
    expect(existsSync(join(rig.worktree, "node_modules"))).toBe(true);
  });
});

describe("produce after a crash during a call", () => {
  const worlds: World[] = [];
  afterEach(() => {
    for (const world of worlds.splice(0)) {
      world.dispose();
    }
  });

  it("leaves no node_modules in the worktree or the patch after the resume", async () => {
    const [REPRODUCER] = tirionFixture("repro-then-fix.json") as [Record<string, unknown>];
    const root = join(tempDir(), "world");
    mkdirSync(root, { recursive: true });
    await createWorld(root, [REPRODUCER], run([["a.test.ts", "works", "passed"]]));
    const source = makeDependencies(tempDir());
    const w = await openWorld(root, { dependencies: source });
    worlds.push(w);
    mkdirSync(w.bugDir, { recursive: true });
    const ctx = stepContext(w.deps, { nightId: NIGHT, bugKey: KEY });
    const worktree = ctx.layout.worktree("repro");
    const spec: WorkSpec = {
      role: "reproducer",
      attempt: 0,
      worktree,
      patchFile: ctx.layout.testPatch,
      prepare: () => ctx.git.freshWorktree(worktree, w.base),
      prompt: () => "write a test",
      doneFile: ctx.layout.memo("tirion-reproducer"),
      doneInputs: { v: 1, role: "reproducer" },
    };
    await ctx.ledger.update((ledger) => ({
      ...ledger,
      counters: { ...ledger.counters, tirionCalls: 1 },
      bugs: { ...ledger.bugs, [KEY]: { ...(ledger.bugs[KEY] as NonNullable<(typeof ledger.bugs)[typeof KEY]>), tirionCalls: 1, startedAt: "2026-12-18T22:00:00.000Z" } },
    }));
    await ctx.git.freshWorktree(worktree, w.base);
    await w.tirion.run({ role: "reproducer", bugKey: KEY, attempt: 0, worktree, prompt: "write a test", timeoutMs: 60_000, firstTry: 101 });
    // the process died before it could remove the copy
    mkdirSync(join(worktree, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(worktree, "node_modules", "pkg", "index.js"), "left behind\n");

    const outcome = await produce(ctx, spec);
    expect(outcome.kind).toBe("done");
    const files = outcome.kind === "done" ? outcome.patch.files : [];
    expect(files.length).toBeGreaterThan(0);
    expect(files.some((file) => file.startsWith("node_modules"))).toBe(false);
    expect(existsSync(join(worktree, "node_modules"))).toBe(false);
  });
});
