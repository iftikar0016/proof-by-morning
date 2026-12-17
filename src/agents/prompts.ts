import { readFileSync } from "node:fs";

/** `src/agents/prompts`, found the same way from `src/agents` and from `dist/agents` (like the guard script). */
const PROMPT_DIR = new URL("../../src/agents/prompts/", import.meta.url);

export interface Prompt {
  /** The number on the first line (`pbm-prompt-version: N`); part of what a memo of a model call depends on. */
  readonly version: number;
  /** The instructions: the file without its version line. */
  readonly text: string;
}

export function parsePrompt(source: string, name: string): Prompt {
  const newline = source.indexOf("\n");
  const first = newline === -1 ? source : source.slice(0, newline);
  const match = /^pbm-prompt-version: (\d+)$/.exec(first.trim());
  if (match === null || newline === -1) {
    throw new Error(`prompt ${name} must start with a line "pbm-prompt-version: <number>"`);
  }
  return { version: Number(match[1]), text: source.slice(newline + 1).trim() };
}

function load(name: string): Prompt {
  return parsePrompt(readFileSync(new URL(`${name}.md`, PROMPT_DIR), "utf8"), name);
}

export const TRIAGE_PROMPT: Prompt = load("triage");
export const REVIEWER_PROMPT: Prompt = load("reviewer");
export const REPORTER_PROMPT: Prompt = load("reporter");
