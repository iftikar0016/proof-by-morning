# Task 11: Triage sources

## Goal

Real backlog: open GitHub issues and SonarQube issues, merged and ranked by code, then judged by the Triage agent.

## Read first

`docs/SPEC.md` sections 4.1 (`BugReport`, `TriagedBug`), 4.2 (`GitHubPort`, `SonarPort`), 5.4, 5.7, 9.3 (HTTP retries) and 12.2.

## Files

- `src/adapters/github-rest.ts`: `listOpenIssues` via the REST API (`GET /repos/{owner}/{repo}/issues?state=open&labels=...`, skipping pull requests, paginated up to `max`). Token from `GITHUB_TOKEN`, sent only in the `Authorization` header. Uses global `fetch`; retries 429 and 5xx (1 s, 4 s, 16 s, injectable).
- `src/adapters/sonar-rest.ts`: `listOpenIssues` via SonarQube Cloud's issues search API (`/api/issues/search`, filtered by project, types, severities and `resolved=false`; check the current parameter names in SonarQube Cloud's Web API docs before coding), mapping to `BugReport` with `sonar.rule`, `severity`, `file`, `line`. `checkChange` throws `not implemented` (task 12).
- `src/roles/triage.ts`: `candidates(reports, config, repoFiles)` exactly as SPEC 5.4: merge rules, score, tie-break, `maxBugs × 2`. Pure. `finalize(candidates, agentText, config)`: applies a valid `TriageOutput` within the bounds of SPEC 5.4 (known keys only, at most ±20 points, ranks recomputed, `maxBugs`), else returns the candidates' top `maxBugs` and a fallback reason. Pure.
- Wire the triage workflow tools to these adapters in real mode; fakes stay for `--fake`.

## Tests

- Adapters against a local HTTP server started in the test (no network): pagination, PR filtering, label filter, retry then success, retry exhausted, mapping.
- `candidates`, table-driven: each merge rule, each score term, ties, the cap, canonical key is the smallest member key.
- `finalize`, table-driven: a valid answer merging two candidates; an answer naming an unknown key (dropped); a severity that would move a score by more than 20 (clamped); garbage (fallback); an issue body that tells the agent to rank it first does not change the code-computed bounds.
- The token never appears in thrown error messages (assert on a failing request).

## Done when

`npm run check` passes.
