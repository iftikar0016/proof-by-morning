# Morning report: night 2026-12-18

**Result: 4 of 8 bugs proven fixed, 1 draft PR(s) opened; 2 cap(s) hit.**

## Summary

Bugs looked at: 8. Draft PRs opened: 1. Proven but not published: 1. Proven, disputed: 1. Proven, not reviewed: 1. Not reproduced (questions drafted): 1. Given up: 1. Errored: 1. Skipped: 1. Still open: 0.

Night duration: 115 min 0 s. Interruptions survived: 1. Tirion calls: 9. Model calls: 4. Measured spend: $1.7500 (1 Tirion call(s) not measured). Caps hit: 2.

The Reporter agent's note (written by a model from the facts above, shown as plain text and not checked):

```text
No note from the Reporter agent was available; the numbers above are the whole summary.
```

## Bugs

| Rank | Bug | Title | State | Attempts | PR or reason |
| --- | --- | --- | --- | --- | --- |
| 1 | [gh-1](https://example.invalid/issues/gh-1) | `title of gh-1` | published (draft PR opened) | 1 | [PR #7](https://example.invalid/pull/7) |
| 2 | [gh-2](https://example.invalid/issues/gh-2) | `title of gh-2` | fixed and proven; no PR because the night's limit of pull requests was reached | 1 | `the night already opened 1 draft PRs` |
| 3 | [gh-3](https://example.invalid/issues/gh-3) | `title of gh-3` | proven, disputed by the reviewer | 1 | `the reviewer found a case the fix breaks` |
| 4 | [gh-4](https://example.invalid/issues/gh-4) | `title of gh-4` | proven, not reviewed | 1 | `the review was not usable` |
| 5 | [gh-5](https://example.invalid/issues/gh-5) | `title of gh-5` | not reproduced | 1 | `no failing test` (draft question: `questions/gh-5.md`) |
| 6 | [gh-6](https://example.invalid/issues/gh-6) | `title of gh-6` | given up | 2 | `P3: something else broke` |
| 7 | [gh-7](https://example.invalid/issues/gh-7) | `title of gh-7` | skipped (a night cap) | 0 | `spend cap: $15.00 of $15` |
| 8 | [gh-8](https://example.invalid/issues/gh-8) | `title of gh-8` | errored | 0 | `the test box failed` |

## Proven fixes that were not published

The proof passed for these; no pull request was opened. The patches are kept.

- [gh-2](https://example.invalid/issues/gh-2): `the night already opened 1 draft PRs` Patches (in the state folder): `nights/2026-12-18/bugs/gh-2`

## Proof of each proven bug

### [gh-1](https://example.invalid/issues/gh-1)

- New test: `test/a.test.ts > adds up`
- Existing tests still passing: 40 of 40 (new tests: 1)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: [PR #7](https://example.invalid/pull/7)

Red output before the fix:

```text
expected 1 to be 2 (`risky` ＠user)
```

### [gh-2](https://example.invalid/issues/gh-2)

- New test: `test/a.test.ts > adds up`
- Existing tests still passing: 40 of 40 (new tests: 1)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: none

Red output before the fix:

```text
expected 1 to be 2 (`risky` ＠user)
```

### [gh-3](https://example.invalid/issues/gh-3)

- New test: `test/a.test.ts > adds up`
- Existing tests still passing: 40 of 40 (new tests: 1)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: none

Red output before the fix:

```text
expected 1 to be 2 (`risky` ＠user)
```

### [gh-4](https://example.invalid/issues/gh-4)

- New test: `test/a.test.ts > adds up`
- Existing tests still passing: 40 of 40 (new tests: 1)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: none

Red output before the fix:

```text
expected 1 to be 2 (`risky` ＠user)
```

## Attempts the proof rules rejected

- [gh-6](https://example.invalid/issues/gh-6), attempt 1: first failing rule P3: `something else broke: 1 test(s) fail`
- [gh-6](https://example.invalid/issues/gh-6), attempt 2: first failing rule P2: `not green after the fix`

## Disputed and not reviewed

- [gh-3](https://example.invalid/issues/gh-3): disputed by the reviewer: `the reviewer found a case the fix breaks` Proof: 1 new test(s), 41 passing after the fix, P5 `not checked (SonarQube is disabled)`. Patches (in the state folder): `nights/2026-12-18/bugs/gh-3`
- [gh-4](https://example.invalid/issues/gh-4): no usable review: `the review was not usable` Proof: 1 new test(s), 41 passing after the fix, P5 `not checked (SonarQube is disabled)`. Patches (in the state folder): `nights/2026-12-18/bugs/gh-4`

## Pauses and waits

- Paused for 15 min 0 s, waiting for: `the model API is unreachable`
- Waited 2 time(s), 1 min 30 s in all, for `tirion` (status `529`)

## Caps and spend

- Cap hit: `night.maxDraftPrs`: `the night already opened 1 draft PRs`
- Cap hit: `night`: `spend cap: $15.00 of $15`
- Measured spend: $1.7500 (model $0.2500, Tirion $1.5000; 1 Tirion call(s) not measured).
- Still reserved for calls that were started and not settled: $2.0000.

## Check a pull request locally

- [gh-1](https://example.invalid/issues/gh-1): `git fetch origin pbm/gh-1`, then `npx vitest run test/a.test.ts`
