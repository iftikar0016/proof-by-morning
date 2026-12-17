import { readFileSync } from "node:fs";

interface PackageJson {
  version: string;
}

// The same relative path works from src/ (tests) and from dist/ (built).
const packageJsonUrl = new URL("../package.json", import.meta.url);

function readVersion(): string {
  const pkg = JSON.parse(readFileSync(packageJsonUrl, "utf8")) as PackageJson;
  return pkg.version;
}

export const PBM_VERSION: string = readVersion();
