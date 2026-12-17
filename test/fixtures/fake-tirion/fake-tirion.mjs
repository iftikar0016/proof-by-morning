#!/usr/bin/env node
// A scriptable stand-in for the Tirion CLI (SPEC 13). Plain Node, no dependencies.
//
//   FAKE_TIRION_SCRIPT  path of a JSON file: an array of call behaviours. Call N uses behaviour N
//                       (counting from 0, by the number of lines already in the calls file).
//   FAKE_TIRION_CALLS   path of a JSONL file: one line is appended per call, before anything else
//                       happens: { index, pid, argv, cwd, time, prompt }.
//
// A behaviour (every field optional):
//   writeFiles  { "<relative path>": "<content>" }  written under the working directory first
//   hangMs      > 0: wait that long; -1: hang forever, appending to heartbeat.log every 200 ms
//   exit        exit code (default 0)
//   stdout      object printed as one JSON line
//   stderr      text written to stderr
//   result      object written to --result-file (default: a result-json shaped like SPEC 3.11);
//               a string is written as is (to test unparseable files); null writes no file
//   answer      text written to --output-last-message (default: a short sentence); null writes no file
//   note        ignored; for people reading the script
//
// Order: record the call, write files, hang, write result and answer, print, exit. Files are written
// before the hang so a killed call leaves partial work behind, like a real one.
// A call with no behaviour left exits 1; a missing script or calls variable exits 2.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const FLAGS = new Map([
  ["--cd", "cd"],
  ["-C", "cd"],
  ["--prompt", "prompt"],
  ["-p", "prompt"],
  ["--result-file", "resultFile"],
  ["--output-last-message", "answerFile"],
  ["-o", "answerFile"],
]);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = FLAGS.get(argv[i]);
    if (key !== undefined && i + 1 < argv.length) {
      out[key] = argv[i + 1];
      i += 1;
    }
  }
  return out;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function fail(message, code) {
  process.stderr.write(`fake-tirion: ${message}\n`);
  process.exit(code);
}

function defaultResult(exitCode) {
  // Shaped like the failed run seen in SPEC 3.11. The status strings of a successful run are not
  // seen yet (SPEC 3.11, "still unverified"): "completed" and "success" are guesses.
  const ok = exitCode === 0;
  return {
    schema_version: 1,
    outcome: { status: ok ? "completed" : "failed" },
    exit_code: exitCode,
    exit_classification: ok ? "success" : "failure",
    tools: {},
    permissions: { mode: "fail-on-ask" },
    usage: {},
    model_steps: ok ? 1 : 0,
    sandbox_degraded: false,
    approval_bypass: false,
    ...(ok ? {} : { error: `fake-tirion exited ${exitCode}` }),
  };
}

function writeOut(file, content) {
  mkdirSync(dirname(resolve(file)), { recursive: true });
  writeFileSync(file, content);
}

const args = parseArgs(process.argv.slice(2));
const scriptPath = process.env.FAKE_TIRION_SCRIPT;
const callsPath = process.env.FAKE_TIRION_CALLS;
if (!scriptPath || !callsPath) {
  fail("FAKE_TIRION_SCRIPT and FAKE_TIRION_CALLS must be set", 2);
}
if (args.cd !== undefined) {
  try {
    process.chdir(args.cd);
  } catch {
    fail(`cannot enter --cd directory ${args.cd}`, 2);
  }
}
const cwd = process.cwd();

let prompt = args.prompt;
if (prompt === "-") {
  prompt = await readStdin();
}

const index = existsSync(callsPath)
  ? readFileSync(callsPath, "utf8").split("\n").filter((line) => line !== "").length
  : 0;
mkdirSync(dirname(resolve(callsPath)), { recursive: true });
appendFileSync(
  callsPath,
  `${JSON.stringify({ index, pid: process.pid, argv: process.argv.slice(2), cwd, time: new Date().toISOString(), prompt: prompt ?? null })}\n`,
);

const script = JSON.parse(readFileSync(scriptPath, "utf8"));
const behaviour = script[index];
if (behaviour === undefined) {
  fail(`the script has no behaviour for call ${index}`, 1);
}

for (const [file, content] of Object.entries(behaviour.writeFiles ?? {})) {
  const target = resolve(cwd, file);
  const rel = relative(cwd, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    fail(`refusing to write outside the working directory: ${file}`, 2);
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

const hangMs = behaviour.hangMs ?? 0;
if (hangMs < 0) {
  const beat = () => appendFileSync("heartbeat.log", `${Date.now()}\n`);
  beat();
  setInterval(beat, 200);
  await new Promise(() => {});
} else if (hangMs > 0) {
  await sleep(hangMs);
}

const exitCode = behaviour.exit ?? 0;
if (args.resultFile !== undefined && behaviour.result !== null) {
  const result = behaviour.result ?? defaultResult(exitCode);
  writeOut(args.resultFile, typeof result === "string" ? result : `${JSON.stringify(result, null, 2)}\n`);
}
if (args.answerFile !== undefined && behaviour.answer !== null) {
  writeOut(args.answerFile, behaviour.answer ?? "fake-tirion: done\n");
}
if (behaviour.stdout !== undefined) {
  process.stdout.write(`${JSON.stringify(behaviour.stdout)}\n`);
}
if (behaviour.stderr !== undefined) {
  process.stderr.write(behaviour.stderr);
}
process.exit(exitCode);
