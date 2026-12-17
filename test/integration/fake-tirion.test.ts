import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { FAKE_SCRIPTS, readCalls, runFakeTirion, startFakeTirion, writeScript } from "../helpers/fake-tirion.js";
import { createTempRepo, git } from "../helpers/temp-repo.js";
import { useTempDirs } from "../helpers/tmp.js";

const tempDir = useTempDirs();

function setup(behaviours: readonly unknown[]) {
  const dir = realpathSync(tempDir());
  const work = join(dir, "work");
  mkdirSync(work);
  return { dir, work, script: writeScript(dir, behaviours), calls: join(dir, "calls.jsonl") };
}

describe("fake-tirion: calls and behaviours", () => {
  it("uses the N-th behaviour for the N-th call: two calls, two lines, the files it was told to write", async () => {
    const t = setup([
      { writeFiles: { "a.txt": "first", "deep/dir/b.txt": "second" } },
      { writeFiles: { "c.txt": "third" } },
    ]);
    const first = await runFakeTirion({ ...t, cwd: t.work });
    expect(first.code).toBe(0);
    expect(readCalls(t.calls)).toHaveLength(1);
    expect(existsSync(join(t.work, "c.txt"))).toBe(false);

    const second = await runFakeTirion({ ...t, cwd: t.work, args: ["--mode", "build"] });
    expect(second.code).toBe(0);
    const calls = readCalls(t.calls);
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.index)).toEqual([0, 1]);
    expect(calls[0]?.argv).toEqual([]);
    expect(calls[1]?.argv).toEqual(["--mode", "build"]);
    expect(calls[1]?.cwd).toBe(t.work);
    expect(calls[0]?.pid).toBeGreaterThan(0);
    expect(calls[0]?.pid).not.toBe(calls[1]?.pid);
    expect(new Date(calls[0]?.time ?? "").toISOString()).toBe(calls[0]?.time);
    expect(readFileSync(join(t.work, "a.txt"), "utf8")).toBe("first");
    expect(readFileSync(join(t.work, "deep", "dir", "b.txt"), "utf8")).toBe("second");
    expect(readFileSync(join(t.work, "c.txt"), "utf8")).toBe("third");
  });

  it("exits with the scripted code, and each call gets its own code", async () => {
    const t = setup([{ exit: 75 }, { exit: 0 }, { exit: 3 }, {}]);
    const codes: (number | null)[] = [];
    for (let i = 0; i < 4; i += 1) {
      codes.push((await runFakeTirion({ ...t, cwd: t.work })).code);
    }
    expect(codes).toEqual([75, 0, 3, 0]);
  });

  it("exits 1 when the script has no behaviour left, and still records the call", async () => {
    const t = setup([{}]);
    await runFakeTirion({ ...t, cwd: t.work });
    const run = await runFakeTirion({ ...t, cwd: t.work });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("no behaviour for call 1");
    expect(readCalls(t.calls)).toHaveLength(2);
  });

  it("exits 2 when the script or calls file is not named", async () => {
    const t = setup([{}]);
    expect((await runFakeTirion({ calls: t.calls, cwd: t.work })).code).toBe(2);
    expect((await runFakeTirion({ script: t.script, cwd: t.work })).code).toBe(2);
    expect(readCalls(t.calls)).toHaveLength(0);
  });

  it.each([["--cd"], ["-C"]])("runs in the directory given with %s", async (flag) => {
    const t = setup([{ writeFiles: { "out.txt": "x" } }]);
    const target = join(t.dir, "target");
    mkdirSync(target);
    const run = await runFakeTirion({ ...t, cwd: t.work, args: [flag, target] });
    expect(run.code).toBe(0);
    expect(readFileSync(join(target, "out.txt"), "utf8")).toBe("x");
    expect(existsSync(join(t.work, "out.txt"))).toBe(false);
    expect(readCalls(t.calls)[0]?.cwd).toBe(target);
  });

  it("exits 2 for a --cd directory that does not exist", async () => {
    const t = setup([{}]);
    expect((await runFakeTirion({ ...t, cwd: t.work, args: ["--cd", join(t.dir, "nope")] })).code).toBe(2);
  });

  it("refuses to write outside its working directory", async () => {
    for (const file of ["../escape.txt", join(tempDir(), "abs.txt"), "a/../../escape2.txt", "."]) {
      const t = setup([{ writeFiles: { [file]: "x" } }]);
      const run = await runFakeTirion({ ...t, cwd: t.work });
      expect(run.code).toBe(2);
      expect(existsSync(join(t.dir, "escape.txt"))).toBe(false);
      expect(existsSync(join(t.dir, "escape2.txt"))).toBe(false);
    }
  });

  it("prints the scripted stdout as one JSON line and the stderr text", async () => {
    const t = setup([{ stdout: { type: "result", n: 1 }, stderr: "warning\n" }]);
    const run = await runFakeTirion({ ...t, cwd: t.work });
    expect(JSON.parse(run.stdout.trim())).toEqual({ type: "result", n: 1 });
    expect(run.stderr).toBe("warning\n");
  });

  it("waits hangMs before it finishes", async () => {
    const t = setup([{ hangMs: 400, writeFiles: { "f.txt": "x" } }]);
    const started = Date.now();
    const run = await runFakeTirion({ ...t, cwd: t.work });
    expect(run.code).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(380);
  });
});

describe("fake-tirion: prompt, result file and answer file", () => {
  it("records the prompt read from stdin with --prompt -, or given as text, or null", async () => {
    const t = setup([{}, {}, {}]);
    await runFakeTirion({ ...t, cwd: t.work, args: ["--prompt", "-"], stdin: "fix the cart\nplease\n" });
    await runFakeTirion({ ...t, cwd: t.work, args: ["-p", "inline text"] });
    await runFakeTirion({ ...t, cwd: t.work });
    expect(readCalls(t.calls).map((c) => c.prompt)).toEqual(["fix the cart\nplease\n", "inline text", null]);
  });

  it("writes a result-json and the answer text where the flags say, shaped like SPEC 3.11", async () => {
    const t = setup([{ answer: "I changed total().\n" }, { exit: 75 }]);
    const resultFile = join(t.dir, "out", "r.json");
    const answerFile = join(t.dir, "out", "a.txt");
    await runFakeTirion({ ...t, cwd: t.work, args: ["--result-file", resultFile, "--output-last-message", answerFile] });
    const ok = JSON.parse(readFileSync(resultFile, "utf8")) as Record<string, unknown>;
    // The fields of a real successful run of Tirion 0.5.0.983.
    expect(ok).toMatchObject({
      schema_version: 1,
      session_id: "sess_0000000000000000",
      exit_code: 0,
      exit_classification: "success",
      turn_ids: ["turn-1"],
      final_text: "I changed total().\n",
      stop_reason: "end_turn",
      tools: { calls: 0, successes: 0, errors: 0, denials: 0 },
      permissions: { mode: "allow-and-record", auto_approved: 0, denied: 0 },
      provider: "anthropic",
      model_steps: 1,
      sandbox_degraded: false,
      approval_bypass: false,
    });
    expect(ok.outcome).toEqual({ status: "completed" });
    expect(ok).not.toHaveProperty("error");
    expect(readFileSync(answerFile, "utf8")).toBe("I changed total().\n");

    await runFakeTirion({ ...t, cwd: t.work, args: ["-o", answerFile, "--result-file", resultFile] });
    const failed = JSON.parse(readFileSync(resultFile, "utf8")) as Record<string, unknown>;
    expect(failed).toMatchObject({ schema_version: 1, exit_code: 75, exit_classification: "failure", model_steps: 0 });
    expect(failed.outcome).toEqual({ status: "failed" });
    expect(failed).toMatchObject({ turn_ids: [], final_text: "" });
    expect(typeof failed.error).toBe("string");
    expect(readFileSync(answerFile, "utf8")).toBe("fake-tirion: done\n");
  });

  it("writes the result of a run that ended with a failing check: exit 1, incomplete, no error", async () => {
    const t = setup([{ incomplete: true }]);
    const resultFile = join(t.dir, "r.json");
    const run = await runFakeTirion({ ...t, cwd: t.work, args: ["--result-file", resultFile] });
    expect(run.code).toBe(1);
    const result = JSON.parse(readFileSync(resultFile, "utf8")) as Record<string, unknown>;
    expect(result).toMatchObject({ exit_code: 1, exit_classification: "incomplete", outcome: { status: "incomplete", reason: "recovery_exhausted" } });
    expect(result).not.toHaveProperty("error");
  });

  it("puts the --session-id it was given in the result", async () => {
    const t = setup([{}]);
    const resultFile = join(t.dir, "r.json");
    await runFakeTirion({ ...t, cwd: t.work, args: ["--session-id", "pbm-2026-12-18-gh-1-fixer-a1-t1", "--result-file", resultFile] });
    expect((JSON.parse(readFileSync(resultFile, "utf8")) as { session_id: string }).session_id).toBe("pbm-2026-12-18-gh-1-fixer-a1-t1");
  });

  it("writes neither file when the flags are not given", async () => {
    const t = setup([{}]);
    await runFakeTirion({ ...t, cwd: t.work });
    expect(existsSync(join(t.work, "r.json"))).toBe(false);
    expect(readCalls(t.calls)).toHaveLength(1);
  });

  it("lets a behaviour replace the result and the answer, write raw text, or write nothing", async () => {
    const t = setup([
      { result: { schema_version: 1, usage: { cost_usd: 0.25 } }, answer: "custom" },
      { result: "not json {", answer: null },
      { result: null },
    ]);
    const resultFile = join(t.dir, "r.json");
    const answerFile = join(t.dir, "a.txt");
    const args = ["--result-file", resultFile, "--output-last-message", answerFile];

    await runFakeTirion({ ...t, cwd: t.work, args });
    expect(JSON.parse(readFileSync(resultFile, "utf8"))).toEqual({ schema_version: 1, usage: { cost_usd: 0.25 } });
    expect(readFileSync(answerFile, "utf8")).toBe("custom");

    rmSync(resultFile);
    rmSync(answerFile);
    await runFakeTirion({ ...t, cwd: t.work, args });
    expect(readFileSync(resultFile, "utf8")).toBe("not json {");
    expect(existsSync(answerFile)).toBe(false);

    rmSync(resultFile);
    await runFakeTirion({ ...t, cwd: t.work, args });
    expect(existsSync(resultFile)).toBe(false);
    expect(readFileSync(answerFile, "utf8")).toBe("fake-tirion: done\n");
  });
});

describe("fake-tirion: hanging forever", () => {
  it("appends to heartbeat.log every 200 ms after writing its files, and stops when it is killed", async () => {
    const t = setup([{ hangMs: -1, writeFiles: { "partial.txt": "half done" } }]);
    const target = join(t.dir, "target");
    mkdirSync(target);
    const { proc, done } = startFakeTirion({ ...t, cwd: t.work, args: ["--cd", target] });
    const beats = (): string[] => (existsSync(join(target, "heartbeat.log")) ? readFileSync(join(target, "heartbeat.log"), "utf8").split("\n").filter((l) => l !== "") : []);
    try {
      const deadline = Date.now() + 5000;
      while (beats().length < 3 && Date.now() < deadline) {
        await sleep(50);
      }
      expect(beats().length).toBeGreaterThanOrEqual(3);
      expect(proc.exitCode).toBeNull();
      expect(readFileSync(join(target, "partial.txt"), "utf8")).toBe("half done");
      expect(existsSync(join(t.work, "heartbeat.log"))).toBe(false);
    } finally {
      // Never leave a hanging child behind, even when an assertion above fails.
      proc.kill("SIGKILL");
    }
    const run = await done;
    expect(run.signal).toBe("SIGKILL");
    const size = statSync(join(target, "heartbeat.log")).size;
    await sleep(600);
    expect(statSync(join(target, "heartbeat.log")).size).toBe(size);
  });
});

describe("the ready-made scripts for the cart bug", () => {
  const CART_INPUTS = {
    bugCase: [{ name: "book", price: 1000, quantity: 3, discountPercent: 20 }],
    plain: [{ name: "pen", price: 150, quantity: 3 }],
    oneDiscounted: [{ name: "book", price: 1000, quantity: 1, discountPercent: 25 }],
  };

  /** Load src/cart.ts of `dir` in a fresh Node process (type stripping) and total the inputs. */
  function totals(dir: string): Record<string, number> {
    const url = pathToFileURL(join(dir, "src", "cart.ts")).href;
    const program = `import { total } from ${JSON.stringify(url)}; const inputs = ${JSON.stringify(CART_INPUTS)}; console.log(JSON.stringify(Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, total(v)]))));`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", program], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return JSON.parse(out) as Record<string, number>;
  }

  async function callN(script: string, dir: string, calls: string, n: number): Promise<void> {
    for (let i = 0; i < n; i += 1) {
      expect((await runFakeTirion({ script, calls, cwd: dir, args: ["--cd", dir] })).code).toBe(0);
    }
  }

  function freshRepo(): { path: string; calls: string } {
    const dir = realpathSync(tempDir());
    return { path: createTempRepo(dir).path, calls: join(dir, "calls.jsonl") };
  }

  it("the unchanged fixture has the cart bug", () => {
    expect(totals(freshRepo().path)).toEqual({ bugCase: 800, plain: 450, oneDiscounted: 750 });
  });

  it("repro-then-fix: call 1 adds a test that expects 2400, call 2 fixes total() and breaks nothing else", async () => {
    const repo = freshRepo();
    const script = join(FAKE_SCRIPTS, "repro-then-fix.json");
    await callN(script, repo.path, repo.calls, 1);
    expect(git(repo.path, ["status", "--porcelain"])).toBe("?? test/cart-discount.test.ts");
    const test = readFileSync(join(repo.path, "test", "cart-discount.test.ts"), "utf8");
    expect(test).toContain("quantity: 3, discountPercent: 20");
    expect(test).toContain(".toBe(2400)");
    expect(totals(repo.path).bugCase).toBe(800);

    await callN(script, repo.path, repo.calls, 1);
    expect(git(repo.path, ["diff", "--name-only"])).toBe("src/cart.ts");
    expect(git(repo.path, ["ls-files", "--others", "--exclude-standard"])).toBe("test/cart-discount.test.ts");
    expect(totals(repo.path)).toEqual({ bugCase: 2400, plain: 450, oneDiscounted: 750 });
    expect(readCalls(repo.calls)).toHaveLength(2);
  });

  it("fix-needs-two: the first fix is wrong, the second is right", async () => {
    const repo = freshRepo();
    const script = join(FAKE_SCRIPTS, "fix-needs-two.json");
    await callN(script, repo.path, repo.calls, 2);
    const wrong = totals(repo.path);
    expect(wrong.bugCase).not.toBe(2400);
    expect(wrong.bugCase).not.toBe(800);
    await callN(script, repo.path, repo.calls, 1);
    expect(totals(repo.path)).toEqual({ bugCase: 2400, plain: 450, oneDiscounted: 750 });
  });

  it("cannot-reproduce: changes nothing and says so", async () => {
    const repo = freshRepo();
    const answerFile = join(repo.calls, "..", "answer.txt");
    expect((await runFakeTirion({ script: join(FAKE_SCRIPTS, "cannot-reproduce.json"), calls: repo.calls, cwd: repo.path, args: ["--output-last-message", answerFile] })).code).toBe(0);
    expect(git(repo.path, ["status", "--porcelain"])).toBe("");
    expect(readFileSync(answerFile, "utf8")).toContain("could not reproduce");
  });
});
