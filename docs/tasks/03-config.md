# Task 03: Config

## Goal

Load and validate `pbm.config.json`, and hash it, exactly as SPEC section 8 describes.

## Read first

`docs/SPEC.md` sections 8 and 9.1.

## Files

- `src/config/schema.ts`: a zod schema matching the example in SPEC 8, with `.strict()` objects (unknown keys are errors), defaults where the spec shows them, and limits: `maxFixAttempts` 1 to 10, `maxDraftPrs` 1 to 5, `maxBugs` 1 to 50, `deadline` as `HH:MM`, positive integers for minutes, hours and calls.
- `src/config/load.ts`: `loadConfig(path)` returns `{ config, hash }`. `hash` is sha256 of the canonical JSON (sorted keys, defaults applied). Paths in the config are resolved relative to the config file's directory. Errors list every problem with its JSON path.
- `pbm.config.example.json` at the repo root: a complete, valid example for the fixture target (`test/fixtures/target-ts` arrives in task 04; refer to it by path).

## Tests

- The example file validates.
- Each limit above rejects an out-of-range value with a message naming the field.
- An unknown key is rejected.
- Two files that differ only in key order and whitespace hash the same; changing one value changes the hash.

## Done when

`npm run check` passes.
