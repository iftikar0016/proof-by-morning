#!/usr/bin/env node
// A small stand-in for `docker`, copied to a temp folder by test/helpers/fake-docker.ts. Its behaviour is in `control.json` beside
// it; every call is written to `calls.jsonl` (arguments and environment); containers are files in `containers/`.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const control = existsSync(join(dir, "control.json")) ? JSON.parse(readFileSync(join(dir, "control.json"), "utf8")) : {};
const args = process.argv.slice(2);
appendFileSync(join(dir, "calls.jsonl"), `${JSON.stringify({ args, env: process.env })}\n`);
const containers = join(dir, "containers");
mkdirSync(containers, { recursive: true });

const valueOf = (flag) => {
  const at = args.indexOf(flag);
  return at < 0 ? undefined : args[at + 1];
};

const mounts = () =>
  args.flatMap((arg, i) =>
    args[i - 1] === "--mount"
      ? [
          Object.fromEntries(
            arg.split(",").map((part) => {
              const at = part.indexOf("=");
              return at < 0 ? [part, true] : [part.slice(0, at), part.slice(at + 1)];
            }),
          ),
        ]
      : [],
  );

const report = (failing) => ({
  numTotalTests: 1,
  numPassedTests: failing ? 0 : 1,
  numFailedTests: failing ? 1 : 0,
  numPendingTests: 0,
  numTodoTests: 0,
  success: !failing,
  testResults: [
    {
      name: "/work/test/a.test.ts",
      status: failing ? "failed" : "passed",
      message: "",
      assertionResults: [{ fullName: "adds", status: failing ? "failed" : "passed", failureMessages: failing ? ["AssertionError: expected 1 to be 2"] : [] }],
    },
  ],
});

const command = args[0];

if (command === "image") {
  const image = control.image ?? "ok";
  if (image === "missing") {
    process.stderr.write("Error response from daemon: No such image: node:22\n");
    process.exit(1);
  }
  if (image === "daemon-down") {
    process.stderr.write("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n");
    process.exit(1);
  }
  process.stdout.write("sha256:abc\n");
  process.exit(0);
}

if (command === "ps") {
  if (control.psFails === true) {
    process.stderr.write("Cannot connect to the Docker daemon\n");
    process.exit(1);
  }
  const filter = new RegExp(valueOf("--filter").slice("name=".length));
  const names = [...readdirSync(containers), ...(control.extraNames ?? [])].filter((name) => filter.test(name));
  process.stdout.write(names.map((name) => `${name}\n`).join(""));
  process.exit(0);
}

if (command === "rm") {
  rmSync(join(containers, args[args.length - 1]), { force: true });
  process.exit(0);
}

if (command === "kill") {
  const file = join(containers, args[1]);
  if (!existsSync(file)) {
    process.exit(1);
  }
  const pid = Number(readFileSync(file, "utf8"));
  if (control.lingerAfterKill !== true) {
    rmSync(file, { force: true });
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
  process.exit(0);
}

if (command === "run") {
  const name = valueOf("--name");
  const own = join(containers, name);
  writeFileSync(own, String(process.pid));
  const leave = (code) => {
    rmSync(own, { force: true });
    process.exit(code);
  };
  const all = mounts();
  if (args.includes("npm")) {
    const mode = control.install ?? "ok";
    if (mode === "hang") {
      setInterval(() => undefined, 1000);
    } else {
      const work = all.find((mount) => mount.dst === "/work").src;
      mkdirSync(join(work, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(work, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
      if (mode === "half") {
        process.stderr.write("npm ERR! the network dropped\n");
        leave(1);
      }
      leave(0);
    }
  } else {
    const mode = control.run ?? "pass";
    // What the container sees of /work when it starts: the top-level entries, a link as `link:<target>`.
    const work = all.find((mount) => mount.dst === "/work").src;
    const seen = {};
    for (const entry of readdirSync(work, { withFileTypes: true })) {
      const path = join(work, entry.name);
      seen[entry.name] = entry.isSymbolicLink() ? `link:${readlinkSync(path)}` : entry.isFile() ? readFileSync(path, "utf8") : "dir";
    }
    appendFileSync(join(dir, "mounts.jsonl"), `${JSON.stringify({ src: work, seen })}\n`);
    if (control.scribble === true) {
      writeFileSync(join(work, "scribble.txt"), "written by the container");
    }
    const modules = all.find((mount) => mount.dst === "/work/node_modules" && mount.readonly !== true);
    if (control.modulesWrite === true && modules !== undefined) {
      writeFileSync(join(modules.src, "written.txt"), "written by the container");
    }
    if (control.modulesBig === true && modules !== undefined) {
      truncateSync(join(modules.src, "pkg", "index.js"), 2 * 1024 * 1024 * 1024 + 1);
    }
    const out = all.find((mount) => mount.dst === "/report").src;
    const file = join(out, basename(args.find((arg) => arg.startsWith("--outputFile="))));
    if (mode === "hang") {
      setInterval(() => undefined, 1000);
    } else if (mode === "pass") {
      writeFileSync(file, JSON.stringify(report(false)));
      leave(0);
    } else if (mode === "green-exit-1") {
      // A green report and exit 1, like an unhandled error that Vitest reports on the console only.
      writeFileSync(file, JSON.stringify(report(false)));
      process.stdout.write(`${"x".repeat(900)}\nEROFS: read-only file system \u001b[31mred\u001b[39m\n`);
      process.stderr.write("Unhandled error: tsconfig.tmp.tsbuildinfo\n");
      leave(1);
    } else if (mode === "fail") {
      writeFileSync(file, JSON.stringify(report(true)));
      leave(1);
    } else if (mode === "symlink") {
      symlinkSync("/etc/hosts", file);
      leave(0);
    } else if (mode === "big") {
      writeFileSync(file, "");
      truncateSync(file, 65 * 1024 * 1024);
      leave(0);
    } else if (mode === "garbage") {
      writeFileSync(file, "not json");
      leave(0);
    } else {
      // "exit-<code>": ends with that code and writes no report; stderr says what docker would say.
      process.stderr.write("docker: Error response from daemon: could not start\n");
      leave(Number(mode.slice("exit-".length)));
    }
  }
}
