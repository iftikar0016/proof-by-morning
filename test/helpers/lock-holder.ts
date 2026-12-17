// Child process: takes the lock and then idles until it is killed.
import { acquireLock } from "../../src/state/lock.js";

const path = process.argv[2];
if (path === undefined) {
  throw new Error("usage: lock-holder <path>");
}
await acquireLock(path, () => false);
console.log("ready");
setInterval(() => undefined, 1000);
