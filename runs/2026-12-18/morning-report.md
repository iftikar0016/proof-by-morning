# Morning report: night 2026-12-18

**Result: 10 of 27 bugs proven fixed, 5 draft PR(s) opened; 1 cap(s) hit.**

Pull requests were opened in iftikar0016/cheerio, a fork; nothing was sent to cheeriojs/cheerio.

> **Rule P5 was not checked: SonarQube is disabled in the config.** No fix in this report was checked by SonarQube.

## Summary

Bugs looked at: 27. Draft PRs opened: 5. Proven but not published: 4. Proven, disputed: 1. Proven, not reviewed: 0. Not reproduced (questions drafted): 9. Given up: 8. Errored: 0. Skipped: 0. Still open: 0.

Night duration: 369 min 34 s. Interruptions survived: 1. Tirion calls: 74. Model calls: 14. Measured spend: $0.5762. Caps hit: 1.

Second pass: 17 bugs, 0 newly proven.

10 bug(s) left out: a draft pull request from an earlier night is still open: [gh-3237](https://github.com/iftikar0016/cheerio/pull/1), [gh-4068](https://github.com/iftikar0016/cheerio/pull/2), [gh-5410](https://github.com/iftikar0016/cheerio/pull/3), [gh-5627](https://github.com/iftikar0016/cheerio/pull/4), [gh-5683](https://github.com/iftikar0016/cheerio/pull/5), [gh-2643](https://github.com/iftikar0016/cheerio/pull/6), [gh-3307](https://github.com/iftikar0016/cheerio/pull/7), [gh-4509](https://github.com/iftikar0016/cheerio/pull/8), [gh-5073](https://github.com/iftikar0016/cheerio/pull/9), [gh-5384](https://github.com/iftikar0016/cheerio/pull/10).

On watch: the night kept watch for 300 min 41 s and looked for new bugs 15 time(s). No bug came in during the night.

The Reporter agent's note (written by a model from the facts above, shown as plain text and not checked):

```text
This night's run looked at 27 bug reports from the cheerio tracker. Nine of them could not be reproduced, and their questions are below. Among the rest, five were fixed and proven with a draft pull request opened, four were fixed and proven with no pull request, and one was fixed and passed the proof rules but the reviewer disputed it. Eight were given up. The code-quality rule P5 (SonarQube) was not checked because SonarQube is disabled in the config. For the nine unreproduced reports, the run could not trigger the behavior described, so the questions ask for more detail that would let a maintainer try again.
```

## Bugs

| Rank | Bug | Title | State | Attempts | PR or reason |
| --- | --- | --- | --- | --- | --- |
| 1 | [gh-5636](https://github.com/cheeriojs/cheerio/issues/5636) | `serializeArray ignores the form attribute when selecting form controls` | given up (result of the second pass; the first pass ended as: given up) | 3 | `3 fix attempt(s) used; last: P4: fix is empty` |
| 2 | [gh-5709](https://github.com/cheeriojs/cheerio/issues/5709) | `before() and after() ignore text and comment node targets` | given up (result of the second pass; the first pass ended as: given up) | 3 | `3 fix attempt(s) used; last: P2: not green after the fix: src/api/manipulation-leaf-targets.spec.ts > before and after w…` |
| 3 | [gh-5676](https://github.com/cheeriojs/cheerio/issues/5676) | `prevAll() and prevUntil() return results out of order for multi-element selectio…` | given up (result of the second pass; the first pass ended as: given up) | 3 | `3 fix attempt(s) used; last: P4: fix adds ＠ts-nocheck, eslint-disable or NOSONAR to src/api/traversing.ts` |
| 4 | [gh-5368](https://github.com/cheeriojs/cheerio/issues/5368) | `fromURL doesn't seem to automatically set the document's URL as expected` | not reproduced (result of the second pass; the first pass ended as: not reproduced) | 0 | `the reproducer wrote no test: the worktree has no change` (draft question: `questions/gh-5368.md`) |
| 5 | [gh-5610](https://github.com/cheeriojs/cheerio/issues/5610) | `val() setter uses the first control's type for a mixed selection` | given up (result of the second pass; the first pass ended as: given up) | 3 | `3 fix attempt(s) used; last: P2: not green after the fix: src/api/val-mixed-selection.spec.ts > .val (setter) on a mixed…` |
| 6 | [gh-5622](https://github.com/cheeriojs/cheerio/issues/5622) | `Selected disabled options are included in val() and serialized form data` | published (draft PR opened) | 1 | [PR #11](https://github.com/iftikar0016/cheerio/pull/11) |
| 7 | [gh-5867](https://github.com/cheeriojs/cheerio/issues/5867) | `val() with an array overwrites the value of checkbox and radio inputs instead of…` | published (draft PR opened) | 1 | [PR #12](https://github.com/iftikar0016/cheerio/pull/12) |
| 8 | [gh-5759](https://github.com/cheeriojs/cheerio/issues/5759) | `'prop('tagName')' upper-cases the name in XML mode and for SVG/MathML elements` | published (draft PR opened) | 1 | [PR #13](https://github.com/iftikar0016/cheerio/pull/13) |
| 9 | [gh-4395](https://github.com/cheeriojs/cheerio/issues/4395) | `Remove id, class, style attribute when attribute value is empty` | published (draft PR opened) | 1 | [PR #14](https://github.com/iftikar0016/cheerio/pull/14) |
| 10 | [gh-5624](https://github.com/cheeriojs/cheerio/issues/5624) | `val() on an option without a value attribute keeps the whitespace of its text` | published (draft PR opened) | 1 | [PR #15](https://github.com/iftikar0016/cheerio/pull/15) |
| 11 | [gh-581](https://github.com/cheeriojs/cheerio/issues/581) | `.attr(name) should lowercase name property` | fixed and proven; no PR because the night's limit of pull requests was reached | 1 | `the night already opened 5 draft PRs` |
| 12 | [gh-5257](https://github.com/cheeriojs/cheerio/issues/5257) | `Bug: .removeAttr() should be case-insensitive for HTML documents` | fixed and proven; no PR because the night's limit of pull requests was reached | 1 | `the night already opened 5 draft PRs` |
| 13 | [gh-5742](https://github.com/cheeriojs/cheerio/issues/5742) | `remove() and moving many siblings take quadratic time` | fixed and proven; no PR because the night's limit of pull requests was reached | 1 | `the night already opened 5 draft PRs` |
| 14 | [gh-4005](https://github.com/cheeriojs/cheerio/issues/4005) | `attempted to import the Node standard library module "node:stream" in React Nati…` | given up (result of the second pass; the first pass ended as: given up) | 3 | `3 fix attempt(s) used; last: P4: fix is empty` |
| 15 | [gh-4459](https://github.com/cheeriojs/cheerio/issues/4459) | `Module parse error after upgrading from cheerio v1.0.0-rc.12 to v1.0.0 in Nuxt (…` | given up (result of the second pass; the first pass ended as: given up) | 3 | `3 fix attempt(s) used; last: P4: fix is empty` |
| 16 | [gh-4059](https://github.com/cheeriojs/cheerio/issues/4059) | `TS2307: Cannot find module 'portal/PortalApp' or its corresponding type declarat…` | not reproduced (result of the second pass; the first pass ended as: not reproduced) | 0 | `the reproducer wrote no test: the worktree has no change` (draft question: `questions/gh-4059.md`) |
| 17 | [gh-4012](https://github.com/cheeriojs/cheerio/issues/4012) | `./node_modules/cheerio/dist/esm/index.js Cannot find module: 'node:stream'. Make…` | proven, disputed by the reviewer | 2 | `rules passed, but the reviewer vetoed attempt 2` |
| 18 | [gh-1343](https://github.com/cheeriojs/cheerio/issues/1343) | `Memory efficient cheerio.load` | not reproduced (result of the second pass; the first pass ended as: not reproduced) | 0 | `the reproducer wrote no test: the worktree has no change` (draft question: `questions/gh-1343.md`) |
| 19 | [gh-3457](https://github.com/cheeriojs/cheerio/issues/3457) | `text() method merges text parts` | not reproduced (result of the second pass; the first pass ended as: not reproduced) | 0 | `the reproducer wrote no test: the worktree has no change` (draft question: `questions/gh-3457.md`) |
| 20 | [gh-3819](https://github.com/cheeriojs/cheerio/issues/3819) | `Using XML format for obfuscation` | not reproduced (result of the second pass; the first pass ended as: not reproduced) | 0 | `the reproducer wrote no test: the worktree has no change` (draft question: `questions/gh-3819.md`) |
| 21 | [gh-4977](https://github.com/cheeriojs/cheerio/issues/4977) | `NPM deprecation warning due to whatwg-encoding package` | not reproduced (result of the second pass; the first pass ended as: not reproduced) | 0 | `the reproducer wrote no test: the worktree has no change` (draft question: `questions/gh-4977.md`) |
| 22 | [gh-1261](https://github.com/cheeriojs/cheerio/issues/1261) | `Please do not tag release candidate as latest` | not reproduced (result of the second pass; the first pass ended as: not reproduced) | 0 | `the reproducer wrote no test: the worktree has no change` (draft question: `questions/gh-1261.md`) |
| 23 | [gh-4962](https://github.com/cheeriojs/cheerio/issues/4962) | `Publish to JSR` | fixed and proven; no PR because the night's limit of pull requests was reached | 1 | `the night already opened 5 draft PRs` |
| 24 | [gh-5175](https://github.com/cheeriojs/cheerio/issues/5175) | `Undici Vulnerablity Release` | not reproduced (result of the second pass; the first pass ended as: not reproduced) | 0 | `the reproducer wrote no test: the worktree has no change` (draft question: `questions/gh-5175.md`) |
| 25 | [gh-5372](https://github.com/cheeriojs/cheerio/issues/5372) | `Offer: self-updating EOL badge for your supported-versions table` | not reproduced (result of the second pass; the first pass ended as: not reproduced) | 0 | `the reproducer wrote no test: the worktree has no change` (draft question: `questions/gh-5372.md`) |
| 26 | [gh-5650](https://github.com/cheeriojs/cheerio/issues/5650) | `Release request: updated DOM dependencies already on main` | given up (result of the second pass; the first pass ended as: given up) | 3 | `3 fix attempt(s) used; last: P4: fix is empty` |
| 27 | [gh-5852](https://github.com/cheeriojs/cheerio/issues/5852) | `Security vulnerabilities in cheerio (v1.2.0) dependencies` | given up (result of the second pass; the first pass ended as: given up) | 3 | `3 fix attempt(s) used; last: P4: fix is empty` |

## Proven fixes that were not published

The proof passed for these; no pull request was opened. The patches are kept.

- [gh-581](https://github.com/cheeriojs/cheerio/issues/581): `the night already opened 5 draft PRs` Patches (in the state folder): `nights/2026-12-18/bugs/gh-581`
- [gh-5257](https://github.com/cheeriojs/cheerio/issues/5257): `the night already opened 5 draft PRs` Patches (in the state folder): `nights/2026-12-18/bugs/gh-5257`
- [gh-5742](https://github.com/cheeriojs/cheerio/issues/5742): `the night already opened 5 draft PRs` Patches (in the state folder): `nights/2026-12-18/bugs/gh-5742`
- [gh-4962](https://github.com/cheeriojs/cheerio/issues/4962): `the night already opened 5 draft PRs` Patches (in the state folder): `nights/2026-12-18/bugs/gh-4962`

## Proof of each proven bug

### [gh-5622](https://github.com/cheeriojs/cheerio/issues/5622)

- New test: `src/api/disabled-selected.spec.ts > selected disabled options (val): multiple select should leave out selected disabled options and options in disabled optgroups; src/api/disabled-selected.spec.ts > selected disabled options (val): single select should not return a selected disabled option; and 1 mo…`
- Existing tests still passing: 909 of 909 (new tests: 3)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: [PR #11](https://github.com/iftikar0016/cheerio/pull/11)

Red output before the fix:

```text
AssertionError: expected [ 'a', 'b', 'c' ] to strictly equal [ 'c' ]
    at src/api/disabled-selected.spec.ts:13:31
    at runWithTi
```

### [gh-5867](https://github.com/cheeriojs/cheerio/issues/5867)

- New test: `src/api/val-checkbox.spec.ts > .val (checkbox and radio inputs) (values): on checkbox should check the inputs whose value is in the array; src/api/val-checkbox.spec.ts > .val (checkbox and radio inputs) (values): on radio should check the input whose value is in the array`
- Existing tests still passing: 909 of 909 (new tests: 2)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: [PR #12](https://github.com/iftikar0016/cheerio/pull/12)

Red output before the fix:

```text
AssertionError: expected '2' to be '1' // Object.is equality
    at src/api/val-checkbox.spec.ts:11:36
    at runWithTimeout (file:/
```

### [gh-5759](https://github.com/cheeriojs/cheerio/issues/5759)

- New test: `src/api/tagname-case.spec.ts > prop(tagName) and prop(nodeName) case should keep the qualified name as written in XML mode; src/api/tagname-case.spec.ts > prop(tagName) and prop(nodeName) case should keep the qualified name of SVG elements in HTML mode`
- Existing tests still passing: 909 of 909 (new tests: 2)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: [PR #13](https://github.com/iftikar0016/cheerio/pull/13)

Red output before the fix:

```text
AssertionError: expected 'ENTRY' to be 'Entry' // Object.is equality
    at src/api/tagname-case.spec.ts:7:40
    at runWithTimeout
```

### [gh-4395](https://github.com/cheeriojs/cheerio/issues/4395)

- New test: `src/api/empty-attributes.spec.ts > $(...) empty attribute removal (gh-4395) .removeClass: should remove the class attribute when no classes remain; src/api/empty-attributes.spec.ts > $(...) empty attribute removal (gh-4395) .css: should remove the style attribute when no properties remain`
- Existing tests still passing: 909 of 909 (new tests: 2)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: [PR #14](https://github.com/iftikar0016/cheerio/pull/14)

Red output before the fix:

```text
AssertionError: expected '<p class="">Hello World</p>' to be '<p>Hello World</p>' // Object.is equality
    at src/api/empty-attributes.spec.ts:9:24
    at new Promi
```

### [gh-5624](https://github.com/cheeriojs/cheerio/issues/5624)

- New test: `src/api/option-value-whitespace.spec.ts > option without a value attribute select .val() should use the collapsed option text; src/api/option-value-whitespace.spec.ts > option without a value attribute option .attr("value") should use the collapsed option text; and 2 more`
- Existing tests still passing: 909 of 909 (new tests: 4)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: [PR #15](https://github.com/iftikar0016/cheerio/pull/15)

Red output before the fix:

```text
AssertionError: expected '\n  Red   Orange\n' to be 'Red Orange' // Object.is equality
    at src/api/option-value-whitespace.spec.ts:10:31
    at new Promise (<anon
```

### [gh-581](https://github.com/cheeriojs/cheerio/issues/581)

- New test: `src/api/attributes-case.spec.ts > $(...) .attr (mixed-case name) : should lowercase the attribute name before lookup`
- Existing tests still passing: 909 of 909 (new tests: 1)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: none

Red output before the fix:

```text
AssertionError: expected undefined to be 'apple' // Object.is equality
    at src/api/attributes-case.spec.ts:8:35
    at runWithTim
```

### [gh-5257](https://github.com/cheeriojs/cheerio/issues/5257)

- New test: `src/api/attributes-removeattr-case.spec.ts > .removeAttr case-insensitivity (key) : should remove an attr when the name is given in uppercase`
- Existing tests still passing: 909 of 909 (new tests: 1)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: none

Red output before the fix:

```text
AssertionError: expected 'test' to be undefined
    at src/api/attributes-removeattr-case.spec.ts:8:36
    at runWithTimeout (file:/
```

### [gh-5742](https://github.com/cheeriojs/cheerio/issues/5742)

- New test: `src/api/remove-many-siblings.spec.ts > removing many siblings .remove() on 10k sibling <br> elements does not scan or splice the parent per node`
- Existing tests still passing: 909 of 909 (new tests: 1)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: none

Red output before the fix:

```text
AssertionError: expected 20000 to be less than 1000
    at src/api/remove-many-siblings.spec.ts:30:24
    at runWithTimeout (file://
```

### [gh-4459](https://github.com/cheeriojs/cheerio/issues/4459)

- New test: `src/entry-node-imports.spec.ts > default entry does not statically import node: built-ins`
- Existing tests still passing: 909 of 909 (new tests: 1)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: none

Red output before the fix:

```text
AssertionError: expected [ 'node:stream' ] to deeply equal []
    at src/entry-node-imports.spec.ts:16:25
    at runWithTimeout (fil
```

### [gh-4012](https://github.com/cheeriojs/cheerio/issues/4012)

- New test: `src/index-node-builtins.spec.ts > batteries-included entry point does not statically import Node built-ins that break bundled browser builds`
- Existing tests still passing: 909 of 909 (new tests: 1)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: none

Red output before the fix:

```text
AssertionError: expected [ 'node:stream' ] to deeply equal []
    at src/index-node-builtins.spec.ts:20:40
    at runWithTimeout (fi
```

### [gh-4962](https://github.com/cheeriojs/cheerio/issues/4962)

- New test: `src/jsr.spec.ts > JSR publishing has a jsr.json manifest at the repository root; src/jsr.spec.ts > JSR publishing jsr.json describes the same package name and version as package.json`
- Existing tests still passing: 909 of 909 (new tests: 2)
- SonarQube (P5): `not checked (SonarQube is disabled)`
- Pull request: none

Red output before the fix:

```text
AssertionError: expected false to be true // Object.is equality
    at src/jsr.spec.ts:17:33
    at runWithTimeout (file://nod
```

## Attempts the proof rules rejected

- [gh-5636](https://github.com/cheeriojs/cheerio/issues/5636), attempt 1: first failing rule P3: `something else broke: 1 test(s) fail after the fix, for example src/api/forms.spec.ts > $(...) .serializeArray () : should leave out controls that name another form`
- [gh-5636](https://github.com/cheeriojs/cheerio/issues/5636), attempt 2: first failing rule P3: `something else broke: 1 test(s) fail after the fix, for example src/api/forms.spec.ts > $(...) .serializeArray () : should leave out controls that name another form`
- [gh-5636](https://github.com/cheeriojs/cheerio/issues/5636), attempt 3: first failing rule P4: `fix is empty`
- [gh-5709](https://github.com/cheeriojs/cheerio/issues/5709), attempt 1: first failing rule P4: `fix is empty`
- [gh-5709](https://github.com/cheeriojs/cheerio/issues/5709), attempt 2: first failing rule P2: `not green after the fix: src/api/manipulation-leaf-targets.spec.ts > before and after with text and comment targets before() calls the callback for text nodes with the node as this, the index, and und…`
- [gh-5709](https://github.com/cheeriojs/cheerio/issues/5709), attempt 3: first failing rule P2: `not green after the fix: src/api/manipulation-leaf-targets.spec.ts > before and after with text and comment targets before() calls the callback for text nodes with the node as this, the index, and und…`
- [gh-5676](https://github.com/cheeriojs/cheerio/issues/5676), attempt 1: first failing rule P3: `something else broke: 1 test(s) fail after the fix, for example src/api/traversing.spec.ts > $(...) .prevUntil (function) : should reset the index for each starting element`
- [gh-5676](https://github.com/cheeriojs/cheerio/issues/5676), attempt 2: first failing rule P2: `not green after the fix: the run after the fix is not usable: the test command exited 1 but the report says it passed`
- [gh-5676](https://github.com/cheeriojs/cheerio/issues/5676), attempt 3: first failing rule P4: `fix adds ＠ts-nocheck, eslint-disable or NOSONAR to src/api/traversing.ts`
- [gh-5610](https://github.com/cheeriojs/cheerio/issues/5610), attempt 1: first failing rule P2: `not green after the fix: src/api/val-mixed-selection.spec.ts > .val (setter) on a mixed selection should set controls even when the selection starts with a text node is failed`
- [gh-5610](https://github.com/cheeriojs/cheerio/issues/5610), attempt 2: first failing rule P2: `not green after the fix: src/api/val-mixed-selection.spec.ts > .val (setter) on a mixed selection should set controls even when the selection starts with a text node is failed`
- [gh-5610](https://github.com/cheeriojs/cheerio/issues/5610), attempt 3: first failing rule P2: `not green after the fix: src/api/val-mixed-selection.spec.ts > .val (setter) on a mixed selection should set controls even when the selection starts with a text node is failed`
- [gh-4005](https://github.com/cheeriojs/cheerio/issues/4005), attempt 1: first failing rule P4: `fix is empty`
- [gh-4005](https://github.com/cheeriojs/cheerio/issues/4005), attempt 2: first failing rule P4: `fix is empty`
- [gh-4005](https://github.com/cheeriojs/cheerio/issues/4005), attempt 3: first failing rule P4: `fix is empty`
- [gh-4459](https://github.com/cheeriojs/cheerio/issues/4459), attempt 2: first failing rule P4: `fix is empty`
- [gh-4459](https://github.com/cheeriojs/cheerio/issues/4459), attempt 3: first failing rule P4: `fix is empty`
- [gh-5650](https://github.com/cheeriojs/cheerio/issues/5650), attempt 1: first failing rule P4: `fix is empty`
- [gh-5650](https://github.com/cheeriojs/cheerio/issues/5650), attempt 2: first failing rule P4: `fix is empty`
- [gh-5650](https://github.com/cheeriojs/cheerio/issues/5650), attempt 3: first failing rule P4: `fix is empty`
- [gh-5852](https://github.com/cheeriojs/cheerio/issues/5852), attempt 1: first failing rule P4: `fix is empty`
- [gh-5852](https://github.com/cheeriojs/cheerio/issues/5852), attempt 2: first failing rule P4: `fix is empty`
- [gh-5852](https://github.com/cheeriojs/cheerio/issues/5852), attempt 3: first failing rule P4: `fix is empty`

## Disputed and not reviewed

- [gh-4012](https://github.com/cheeriojs/cheerio/issues/4012): disputed by the reviewer: `rules passed, but the reviewer vetoed attempt 2` Proof: 1 new test(s), 910 passing after the fix, P5 `not checked (SonarQube is disabled)`. Patches (in the state folder): `nights/2026-12-18/bugs/gh-4012`

## Caps and spend

- Cap hit: `night.maxDraftPrs`: `the night already opened 5 draft PRs`
- Measured spend: $0.5762 (model $0.0128, Tirion $0.5635).
- Still reserved for calls that were started and not settled: $0.1500.

## Check a pull request locally

- [gh-5622](https://github.com/cheeriojs/cheerio/issues/5622): `git fetch origin pbm/gh-5622`, then `npx vitest run src/api/disabled-selected.spec.ts`
- [gh-5867](https://github.com/cheeriojs/cheerio/issues/5867): `git fetch origin pbm/gh-5867`, then `npx vitest run src/api/val-checkbox.spec.ts`
- [gh-5759](https://github.com/cheeriojs/cheerio/issues/5759): `git fetch origin pbm/gh-5759`, then `npx vitest run src/api/tagname-case.spec.ts`
- [gh-4395](https://github.com/cheeriojs/cheerio/issues/4395): `git fetch origin pbm/gh-4395`, then `npx vitest run src/api/empty-attributes.spec.ts`
- [gh-5624](https://github.com/cheeriojs/cheerio/issues/5624): `git fetch origin pbm/gh-5624`, then `npx vitest run src/api/option-value-whitespace.spec.ts`
