#!/usr/bin/env node
// The scratch world of scripts/pull-the-plug.sh, built the way test/helpers/pbm-world.ts builds one, and the reading of its
// files afterwards. Node built-ins only; the practice project and the fake scripts are this repository's own fixtures.
//
//   node scripts/pull-the-plug-world.mjs build <scratch>                  "key path" lines (dir, config, state, runs, hang)
//   node scripts/pull-the-plug-world.mjs pids <scratch>                   "guard <pid> <pidfile>" and "tirion <pid>" lines
//   node scripts/pull-the-plug-world.mjs check <scratch> <killedPid>      "ok ..." and "FAILED ..." lines; exit 1 if one failed
//   node scripts/pull-the-plug-world.mjs log <scratch> <type>             one line per event, from the first one of <type> on, with its step, role or state, memo and recovered

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const TARGET = join(ROOT, "test", "fixtures", "target-ts");
const HANG_SCRIPT = join(ROOT, "test", "fixtures", "fake-tirion", "scripts", "hang-on-fix.json");
const ROOT_NODE_MODULES = realpathSync(join(ROOT, "node_modules"));
const VITEST_MAIN = join(ROOT_NODE_MODULES, "vitest", "vitest.mjs");
const SEED_DATE = "2020-01-01T00:00:00Z";

/** The paths of the world built under `<scratch>/night shift`, as pbm-world.ts lays it out. */
function worldPaths(scratch) {
  const dir = join(resolve(scratch), "night shift");
  const state = join(dir, ".pbm");
  return {
    dir,
    config: join(dir, "pbm.config.json"),
    state,
    runs: join(dir, "runs"),
    calls: join(state, "fake", "tirion-calls.jsonl"),
    github: join(state, "fake", "github.json"),
  };
}

function currentNight(state) {
  return readFileSync(join(state, "current-night"), "utf8").trim();
}

/** Every complete JSON line of a file. A missing file is empty; a line cut by `kill -9` is skipped. */
function readJsonLines(file) {
  if (!existsSync(file)) {
    return [];
  }
  const out = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    try {
      out.push(JSON.parse(line));
    } catch {
      // a partial last line
    }
  }
  return out;
}

function eventsOf(paths) {
  return readJsonLines(join(paths.runs, currentNight(paths.state), "events.jsonl"));
}

function build(scratch) {
  const paths = worldPaths(scratch);
  mkdirSync(paths.dir, { recursive: true });
  const repo = join(paths.dir, "repo");
  // A copy of the practice project without its node_modules, made into a git repo on `main` with one fixed commit.
  cpSync(TARGET, repo, { recursive: true, filter: (source) => !source.split(/[\\/]/).includes("node_modules") });
  const gitEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: paths.dir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CEILING_DIRECTORIES: dirname(repo),
    GIT_AUTHOR_NAME: "Seed",
    GIT_AUTHOR_EMAIL: "seed@example.invalid",
    GIT_COMMITTER_NAME: "Seed",
    GIT_COMMITTER_EMAIL: "seed@example.invalid",
    GIT_AUTHOR_DATE: SEED_DATE,
    GIT_COMMITTER_DATE: SEED_DATE,
  };
  const git = (cwd, args) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      env: gitEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "seed"]);
  // A bare remote on this machine as origin: a fake run refuses any origin that is not a local folder.
  const remote = join(paths.dir, "remote.git");
  mkdirSync(remote, { recursive: true });
  git(remote, ["init", "-q", "--bare"]);
  git(repo, ["remote", "add", "origin", remote]);
  // The target's dependencies, linked in as after `npm ci`; they are not part of the commit.
  symlinkSync(ROOT_NODE_MODULES, join(repo, "node_modules"));

  // The deadline is 12 hours from now, as in pbm-world.ts, so the night is open whatever the time of day.
  const later = new Date(Date.now() + 12 * 3_600_000);
  const deadline = `${String(later.getHours()).padStart(2, "0")}:${String(later.getMinutes()).padStart(2, "0")}`;
  const config = {
    target: { repoPath: "repo", github: { owner: "someone", repo: "demo" }, testCommand: [process.execPath, VITEST_MAIN, "run"] },
    sandbox: { tests: "local", testTimeoutMinutes: 2 },
    tirion: { timeoutMinutes: 1 },
    night: { deadline, maxHours: 20 },
    paths: { state: ".pbm", runs: "runs" },
  };
  writeFileSync(paths.config, JSON.stringify(config, null, 2));

  for (const [key, value] of [
    ["dir", paths.dir],
    ["config", paths.config],
    ["state", paths.state],
    ["runs", paths.runs],
    ["hang", HANG_SCRIPT],
  ]) {
    console.log(`${key} ${value}`);
  }
}

function pids(scratch) {
  const paths = worldPaths(scratch);
  const guards = join(paths.state, "nights", currentNight(paths.state), "guards");
  if (existsSync(guards)) {
    for (const name of readdirSync(guards).sort()) {
      if (!name.endsWith(".json")) {
        continue;
      }
      const file = join(guards, name);
      const record = JSON.parse(readFileSync(file, "utf8"));
      console.log(`guard ${record.pid} ${file}`);
    }
  }
  // The second call of the fake Tirion (index 1) is the fix, the one that hangs.
  const call = readJsonLines(paths.calls)[1];
  if (call !== undefined) {
    console.log(`tirion ${call.pid}`);
  }
}

function check(scratch, killedPidText) {
  const killedPid = Number(killedPidText);
  const paths = worldPaths(scratch);
  const events = eventsOf(paths);
  const calls = readJsonLines(paths.calls);
  const ledger = JSON.parse(readFileSync(join(paths.state, "nights", currentNight(paths.state), "ledger.json"), "utf8"));
  const prs = existsSync(paths.github) ? JSON.parse(readFileSync(paths.github, "utf8")).prs : [];
  const results = [];
  const record = (ok, text) => results.push({ ok, text });

  const resumed = events.filter((event) => event.type === "night.resumed");
  record(resumed.length === 1, `exactly one night.resumed (found ${resumed.length})`);
  record(resumed.length === 1 && resumed[0].data?.previousPid === killedPid, `night.resumed has previousPid ${killedPid}, the killed pid`);
  let increasing = events.length > 0;
  for (let i = 1; i < events.length; i += 1) {
    if (events[i].seq <= events[i - 1].seq) {
      increasing = false;
    }
  }
  record(increasing, `seq strictly increasing over ${events.length} events`);
  record(calls.length === 3, `fake Tirion called 3 times in total (found ${calls.length})`);
  const keys = ledger.backlog.map((bug) => bug.key);
  const published = keys.filter((key) => ledger.bugs[key]?.state === "published");
  record(keys.length > 0 && published.length === keys.length, `the bug ${keys.join(", ")} is published`);
  record(prs.length === 1, `the fake GitHub has exactly one PR (found ${prs.length})`);

  for (const result of results) {
    console.log(`${result.ok ? "ok" : "FAILED"} ${result.text}`);
  }
  if (results.some((result) => !result.ok)) {
    process.exitCode = 1;
  }
}

/** What a viewer needs from an event's data: its step, role or target state, and whether it was a memo or a recovery. */
function details(event) {
  const data = event.data ?? {};
  const out = [];
  for (const key of ["step", "role", "to"]) {
    if (typeof data[key] === "string") {
      out.push(`${key}=${data[key]}`);
    }
  }
  if (data.memo === true) {
    out.push("memo: true");
  }
  if (data.recovered === true) {
    out.push("recovered: true");
  }
  return out;
}

function log(scratch, type) {
  const events = eventsOf(worldPaths(scratch));
  const start = events.findIndex((event) => event.type === type);
  if (start < 0) {
    throw new Error(`no ${type} event in the log`);
  }
  for (const event of events.slice(start)) {
    console.log([`${event.seq}`, event.ts, event.type, event.bugKey ?? "-", ...details(event)].join(" "));
  }
}

const [command, scratch, extra] = process.argv.slice(2);
try {
  if (scratch === undefined || !["build", "pids", "check", "log"].includes(command)) {
    console.error("usage: pull-the-plug-world.mjs build|pids <scratch> | check <scratch> <killedPid> | log <scratch> <type>");
    process.exitCode = 2;
  } else if (command === "build") {
    build(scratch);
  } else if (command === "pids") {
    pids(scratch);
  } else if (command === "check") {
    check(scratch, extra);
  } else {
    log(scratch, extra);
  }
} catch (error) {
  console.error(`pull-the-plug-world: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
