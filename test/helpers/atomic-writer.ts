// Child process: rewrites one JSON file with ever larger generations until it is killed.
import { atomicWriteJson } from "../../src/state/atomic.js";

const path = process.argv[2];
if (path === undefined) {
  throw new Error("usage: atomic-writer <path>");
}

for (let generation = 0; ; generation++) {
  await atomicWriteJson(path, { generation, items: new Array<number>(400_000).fill(generation) });
  if (generation === 0) {
    console.log("ready");
  }
}
