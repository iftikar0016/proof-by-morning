# Task 11: Triage sources

## Goal

Real backlog: open GitHub issues and SonarQube issues, merged and ranked.

## Read first

`docs/SPEC.md` sections 4.1 (`BugReport`, `TriagedBug`), 4.2 (`GitHubPort`, `SonarPort`), 5.4, 9.3 (HTTP retries) and 12.2.

## Files

- `src/adapters/github-rest.ts`: `listOpenIssues` via the REST API (`GET /repos/{owner}/{repo}/issues?state=open&labels=...`, skipping pull requests, paginated up to `max`). Token from `GITHUB_TOKEN`, sent only in the `Authorization` header. Uses global `fetch`; retries 429 and 5xx (1 s, 4 s, 16 s, injectable).
- `src/adapters/sonar-rest.ts`: `listOpenIssues` via SonarQube Cloud's issues search API (`/api/issues/search`, filtered by project, types, severities and `resolved=false`; check the current parameter names in SonarQube Cloud's Web API docs before coding), mapping to `BugReport` with `sonar.rule`, `severity`, `file`, `line`. `checkChange` throws `not implemented` (task 15).
- `src/roles/triage.ts`: `dedupeAndRank(reports, config, repoFiles)` exactly as SPEC 5.4: merge rules, score, tie-break, `maxBugs`. Pure.
- Wire the triage workflow tools to these adapters in real mode; fakes stay for `--fake`.

## Tests

- Adapters against a local HTTP server started in the test (no network): pagination, PR filtering, label filter, retry then success, retry exhausted, mapping.
- `dedupeAndRank`, table-driven: each merge rule, each score term, ties, the cap, canonical key is the smallest member key.
- The token never appears in thrown error messages (assert on a failing request).

## Done when

`npm run check` passes.
