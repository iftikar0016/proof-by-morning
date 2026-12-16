# Task 06: Proof rules

## Goal

The Skeptic's deterministic rules P0 to P4, run with a local test box. P5 is a stub in this task; the reviewer agent comes in tasks 07 and 08.

## Read first

`docs/SPEC.md` sections 4.2 (`TestBoxPort`, `TestRun`), 7 and 12.4.

## Files

- `src/ports/testbox.ts`: `TestBoxPort`, `TestRun`.
- `src/adapters/testbox-local.ts`: runs `config.target.testCommand` plus `--reporter=json --outputFile=<tmp file>` (and file filters for `only`) as a child process in the worktree with a timeout; parses the file with `src/proof/vitest-json.ts`. Used only in `--fake` mode and tests.
- `src/proof/vitest-json.ts`: parse Vitest's JSON reporter output into `TestRun`, including file load errors and the assertion-versus-error classification from SPEC 7.1.
- `src/proof/tamper.ts`: `checkTestPatch(files, patchText, config)` and `checkFixPatch(...)` implementing SPEC 7.2. Return a list of violations, each with path and rule.
- `src/proof/rules.ts`: pure functions `p0(baseline)`, `p1(run, newTests)`, `p2(run, newTests)`, `p3(baseline, after, newTests)`, `p4(violations)`, and `verdict(attempt, results)` building `ProofVerdict`. `newTests(patchFiles, run)` lists the test cases in the files a patch touches.
- `src/roles/skeptic.ts`: `runSkeptic({ git, testbox, sonar, paths, baseline, attempt })`: fresh `proof` worktree, apply `T`, run P1 (only T's files), apply `F`, run P2 and P3 (full suite), P4 on both patches, P5 through `SonarPort.checkChange`; return the verdict with `rulesPassed`, plus `reviewInput` (report, test file, fix diff and rule results, framed as SPEC 11) when the rules passed. Use a `FakeSonar` from `src/fakes/sonar.ts` that returns clean.
- `test/fixtures/vitest-json/`: recorded reporter outputs (passing suite, assertion failure, load error, thrown error from source, thrown error from the test file, timeout).

## Tests

- `vitest-json` against each recorded output, table-driven.
- Each rule with passing and failing inputs; P3 catches a previously passing test that went missing, one that became skipped, and a lower pass count.
- Tamper: each forbidden change in SPEC 7.2 is caught, table-driven, and a clean patch passes.
- `runSkeptic` end to end on the fixture repo: the cart bug's correct test and fix → accepted; a test that does not fail before → rejected on P1; a fix that breaks another test → rejected on P3; a fix that edits the test → rejected on P4.

## Done when

`npm run check` passes.
