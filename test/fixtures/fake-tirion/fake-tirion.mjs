#!/usr/bin/env node
// A scriptable stand-in for the Tirion CLI (SPEC 13). Plain Node, no dependencies.
//
//   FAKE_TIRION_SCRIPT  path of a JSON file: an array of call behaviours. Call N uses behaviour N
//                       (counting from 0, by the number of lines already in the calls file).
//   FAKE_TIRION_CALLS   path of a JSONL file: one line is appended per call, before anything else
//                       happens: { index, pid, argv, cwd, time, prompt, envKeys, env }. envKeys are the names
//                       of every variable the process saw; env holds the values of a few non-secret ones.
//
// A behaviour (every field optional):
//   writeFiles  { "<relative path>": "<content>" }  written under the working directory first
//   peek        { "<relative path>": "<relative file>" }  copies the second (or the word MISSING) to the first, after writeFiles
//   hangMs      > 0: wait that long; -1: hang forever, appending to heartbeat.log every 200 ms
//   exit        exit code (default 0; 1 with `incomplete`)
//   incomplete  true: the default result is a run that ended with a failing check (exit 1, outcome "incomplete", no error)
//   stdout      object printed as one JSON line
//   stderr      text written to stderr
//   result      object written to --result-file (default: a result-json shaped like a real run, SPEC 3.11);
//               a string is written as is (to test unparseable files); null writes no file
//   answer      text written to --output-last-message (default: a short sentence); null writes no file
//   note        ignored; for people reading the script
//   from, index the behaviour is the one at `index` (default 0) of the script `from`, a file name in the folder of this script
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
  ["--session-id", "sessionId"],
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

// The result-json of Tirion 0.5.0.983: a successful run has outcome.status "completed", exit_code 0 and
// exit_classification "success" (seen in a real run). `usage` is left empty: its shape is not known.
function defaultResult(exitCode, answer, sessionId, incomplete) {
  const ok = exitCode === 0;
  if (incomplete) {
    // A reproducer's job is to leave a failing test, so its last check fails: exit 1, outcome "incomplete", no error (SPEC 3.11).
    return {
      ...defaultResult(0, answer, sessionId, false),
      outcome: { status: "incomplete", reason: "recovery_exhausted" },
      exit_code: exitCode,
      exit_classification: "incomplete",
      stop_reason: "recovery_exhausted",
    };
  }
  return {
    schema_version: 1,
    session_id: sessionId ?? "sess_0000000000000000",
    outcome: { status: ok ? "completed" : "failed" },
    exit_code: exitCode,
    exit_classification: ok ? "success" : "failure",
    turn_ids: ok ? ["turn-1"] : [],
    final_text: ok ? answer : "",
    stop_reason: ok ? "end_turn" : "error",
    tools: { calls: 0, successes: 0, errors: 0, denials: 0 },
    permissions: { mode: "allow-and-record", auto_approved: 0, denied: 0 },
    provider: "anthropic",
    configured_model: "claude-sonnet-5-5",
    effective_model: "claude-sonnet-5-5",
    memory_extraction_route: { provider: "anthropic", model: "claude-haiku-5-5" },
    model_steps: ok ? 1 : 0,
    sandbox_degraded: false,
    approval_bypass: false,
    usage: {},
    ...(ok ? {} : { error: `fake-tirion exited ${exitCode}` }),
  };
}

function writeOut(file, content) {
  mkdirSync(dirname(resolve(file)), { recursive: true });
  writeFileSync(file, content);
}

// Values of variables that are safe to record; everything else is recorded by name only.
const RECORDED_ENV = ["HOME", "TIRION_HOME", "TIRION_SESSION_COST_CAP_USD", "PBM_GUARD_PIDFILE", "TERM", "NO_COLOR"];
function visibleEnv() {
  return Object.fromEntries(RECORDED_ENV.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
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
  `${JSON.stringify({ index, pid: process.pid, argv: process.argv.slice(2), cwd, time: new Date().toISOString(), prompt: prompt ?? null, envKeys: Object.keys(process.env).sort(), env: visibleEnv() })}\n`,
);

const script = JSON.parse(readFileSync(scriptPath, "utf8"));
let behaviour = script[index];
if (behaviour === undefined) {
  fail(`the script has no behaviour for call ${index}`, 1);
}
if (typeof behaviour.from === "string") {
  // `from` takes the behaviour at `index` (default 0) of another script in the same folder, so that a script can say "the
  // reproducer of repro-then-fix.json" and not repeat it.
  const other = JSON.parse(readFileSync(resolve(dirname(scriptPath), behaviour.from), "utf8"));
  const taken = other[behaviour.index ?? 0];
  if (taken === undefined) {
    fail(`${behaviour.from} has no behaviour ${behaviour.index ?? 0}`, 1);
  }
  behaviour = taken;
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

for (const [file, from] of Object.entries(behaviour.peek ?? {})) {
  const source = resolve(cwd, from);
  writeFileSync(resolve(cwd, file), existsSync(source) ? readFileSync(source) : "MISSING");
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

const exitCode = behaviour.exit ?? (behaviour.incomplete === true ? 1 : 0);
const answer = behaviour.answer ?? "fake-tirion: done\n";
if (args.resultFile !== undefined && behaviour.result !== null) {
  const result = behaviour.result ?? defaultResult(exitCode, answer, args.sessionId, behaviour.incomplete === true);
  writeOut(args.resultFile, typeof result === "string" ? result : `${JSON.stringify(result, null, 2)}\n`);
}
if (args.answerFile !== undefined && behaviour.answer !== null) {
  writeOut(args.answerFile, answer);
}
if (behaviour.stdout !== undefined) {
  process.stdout.write(`${JSON.stringify(behaviour.stdout)}\n`);
}
if (behaviour.stderr !== undefined) {
  process.stderr.write(behaviour.stderr);
}
process.exit(exitCode);
