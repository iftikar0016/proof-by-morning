// Child process for the guard's parent-death tests: starts pbm-guard (as Omega does, detached) around a
// command with a grandchild, prints "ready", and waits to be SIGKILLed.
//   guard-parent <dir> <name> <ignoreTerm 0|1>
import { spawnGuardTree } from "./guard-tree.js";

const [dir, name, ignoreTerm] = process.argv.slice(2);
if (dir === undefined || name === undefined) {
  throw new Error("usage: guard-parent <dir> <name> <ignoreTerm>");
}
const tree = spawnGuardTree(dir, name, { ignoreTerm: ignoreTerm === "1" });
await tree.pids();
console.log("ready");
setInterval(() => undefined, 1000);
