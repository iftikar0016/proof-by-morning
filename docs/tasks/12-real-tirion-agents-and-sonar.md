# Task 12: Real Tirion, real agents and the SonarQube check

## Goal

Replace the fakes with the real things on real bugs: Tirion headless through the adapter, the three agents on the Anthropic API, and P5 through a scratch SonarQube Cloud project. Target: real Tirion fixing real bugs by the end of Dec 19.

## Read first

`docs/SPEC.md` sections 3.11, 3.12, 5.6, 5.7, 7.1 (P5), 7.3, 9.1, 9.3, 15.1, 15.2 and 15.4, and what task 02 recorded.

## Do

1. If task 02 part B has not run yet, run it now and record it.
2. Update `src/adapters/tirion-omega.ts` parsing to the real `result-json` fields, with the recorded real output as a test fixture (redacted). Read cost from it if present and add it to `spendUsd.tirion`; otherwise count the call as unmeasured.
3. Agents for real: run each agent once on the fixture through `scripts/try-agents.ts` with `ANTHROPIC_API_KEY` from `.env`. Record in SPEC 3.10 the real output lines: answer validity, tokens, cost, the memo hit on a rerun, and the agent names in the trace. Confirm the request carried no server tools, the pinned effort and `max_tokens`, and no context management. Run once with a deliberately wrong key to see the real 401 path stop cleanly (the key is wrong, not missing; nothing is printed). Note in SPEC 3.12 what a real refusal or cut-off looks like if one occurs in these runs; do not try to provoke one. Tune the three prompts until each answer parses on the fixture; keep the prompts' version lines up to date.
4. Implement `SonarPort.checkChange` in `src/adapters/sonar-scratch.ts` exactly as SPEC 7.3: SonarScanner CLI in Docker, the scratch project key, wait on the compute task, baseline cached per night, issues matched on (rule, file, message, line text), a lock so checks never overlap. Test against a local HTTP server standing in for the Web API. Then run it for real once on a clean change and once on a change that adds an obvious code smell, and record both in SPEC 7.3, including time per analysis. If the scratch project does not work, implement the local SonarQube Community Build fallback of SPEC 7.3 and record why.
5. The real `HealthPort` (`src/night/health.ts`; the port is `src/ports/health.ts`) asks about **every service the night uses**, never a subset, because the driver uses its answer to tell an outage (wait) from a broken step (count it against the bug): the model API (`GET /v1/models`, free), Tirion's provider host, Docker (`docker version`), SonarQube (its `/api/system/status` or the scratch project's host) and GitHub (an authenticated read of the target repository, at every check, not only before a publish). The check fails if any of them fails, and its `detail` names which one, never a secret. Test it against a local HTTP server standing in for each service.
6. Run one real night on the fixture repo with a GitHub test repository the user owns, `maxBugs: 2`, `publish.mode: "dry-run"`. Commit its `runs/<nightId>/` folder.

## Done when

`npm run check` passes; SPEC 3.10, 3.11 and 7.3 hold real output; no [unverified] mark remains about Tirion's flags, exit codes or result fields, or about Omega's Anthropic provider; one real dry-run night is committed.
