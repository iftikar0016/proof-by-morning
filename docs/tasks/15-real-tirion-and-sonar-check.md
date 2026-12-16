# Task 15: Real Tirion and the SonarQube check

## Goal

Replace assumptions with facts: run the real Tirion headless through the adapter, and implement P5.

## Read first

`docs/SPEC.md` sections 3.5, 5.6, 7.1 (P5), 15.1 and 15.2. Tirion's own docs: headless mode and Vortex.

## Do

1. With Tirion installed and Vortex configured by the user, run the adapter once by hand against the fixture repo with a reproducer prompt (a small script in `scripts/try-tirion.ts`; it prints the parsed `TirionResult` and the files changed). Record in `docs/SPEC.md` section 3 a new subsection "3.10 Tirion headless [verified]" with the real output lines: exit code, JSON fields present (`final_text`, `outcome`, session id, cost, any Vortex result), whether stdin is read, whether `--cd` and the separate `HOME` work. Update every [unverified] mark this resolves.
2. Update `src/adapters/tirion-omega.ts` parsing to the real fields, with a recorded real output as a test fixture (redacted).
3. Implement `SonarPort.checkChange` with the option the user chose in SPEC 15.2 (do not start this step until the decision is written in the spec). Record a verified run in the spec.
4. Run one real night on the fixture repo with a GitHub test repository the user owns, `maxBugs: 2`, and `publish.mode: "dry-run"` first, then `draft-pr`. Commit the run log to `runs/`.

## Done when

`npm run check` passes; the spec has section 3.10 with real output; no [unverified] mark remains about Tirion's flags, exit codes or JSON fields; one real night's run log is committed.
