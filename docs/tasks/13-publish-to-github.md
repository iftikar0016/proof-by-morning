# Task 13: Publish to GitHub

## Goal

Proven fixes become draft PRs, at most five a night, never duplicated, never merged.

## Read first

`docs/SPEC.md` sections 6.4, 9.1 (PR cap), 10.4 and 12.2, 12.3.

## Files

- `src/adapters/github-rest.ts`: `findOpenPrByHead` and `openDraftPr` (`draft: true`), then add the label.
- `src/adapters/git-cli.ts`: `pushBranch` with credentials passed only to that `git push` child: a `GIT_ASKPASS` helper script in `.pbm/` that prints an env var set only on that child's environment. Use `--force-with-lease=<expected sha>` when SPEC 6.4 allows replacing. Never write the token to disk or to `.git/config`.
- `src/roles/reporter.ts` `publish`: the order in SPEC 6.4 (cap, commit, remote check, push, find or open PR, atomic ledger write). PR title and body from templates with the sanitising in SPEC 12.3 and the marker `<!-- pbm:key=<bugKey> night=<nightId> -->`. The body has: what the bug was (link), the new test and its red output excerpt, P2/P3 counts, P5 result, attempts, whether the Skeptic reviewer passed it (or "accepted without review"), and "Draft from Proof by Morning. Review before merging."
- `publish.mode: "dry-run"` does everything except push and PR, and logs what it would have done.

## Tests (local bare git remote + local HTTP server as GitHub)

- First publish pushes and opens one PR; a second call (simulated crash after the PR before the ledger write) finds it and does not open another.
- Remote branch with our sha → no push; with a different sha and our marker for this night → force-with-lease push; with another night's marker or no marker → `publish_skipped_cap` with reason `branch exists`.
- The sixth proven bug in a night → `publish_skipped_cap`.
- The token is not in the remote URL, `.git/config`, the run log or any thrown error.
- Body sanitising: `@someone` and a markdown link in issue text are neutralised.
- A `disputed` bug never reaches `publish` (no PR, no push).

After the tests pass, repeat task 12's real night with `publish.mode: "draft-pr"` on the user's test repository.

## Done when

`npm run check` passes.
