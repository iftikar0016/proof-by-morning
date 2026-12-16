# Task 01: Project setup

## Goal

An empty but complete TypeScript project: build, lint, typecheck, tests with coverage thresholds, and CI that sends coverage to SonarQube Cloud. No product logic yet.

## Read first

`docs/SPEC.md` sections 4 (layout) and 13 (test strategy).

## Do

1. `package.json`: name `proof-by-morning`, `"type": "module"`, `"engines": { "node": ">=22.18" }`, `"bin": { "pbm": "dist/cli/pbm.js" }`. Dependencies: `@future-agi/omega-core` at exactly `1.4.2`, `zod`. Dev dependencies: `typescript`, `vitest`, `@vitest/coverage-v8`, `eslint`, `typescript-eslint`, `@types/node`.
2. Scripts: `build` (`tsc -p tsconfig.build.json`), `typecheck` (`tsc --noEmit`), `lint` (`eslint .`), `test` (`vitest run --coverage`), `check` (lint, typecheck, test, in that order).
3. `tsconfig.json`: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `module` and `moduleResolution` `NodeNext`, `target` `ES2023`, `outDir` `dist`. `tsconfig.build.json` excludes tests.
4. `vitest.config.ts`: tests in `test/**/*.test.ts`; coverage over `src/**` with provider `v8`, reporters `text` and `lcov`, thresholds lines 85, statements 85, functions 85, branches 80.
5. `eslint.config.js`: `typescript-eslint` recommended type-checked rules for `src` and `test`.
6. Create the folders from SPEC section 4 with a single real module to prove the setup: `src/state/atomic.ts` is task 02, so instead add `src/version.ts` exporting `PBM_VERSION` read from `package.json`, with a test.
7. `sonar-project.properties`: `sonar.sources=src,bin`, `sonar.tests=test`, `sonar.javascript.lcov.reportPaths=coverage/lcov.info`, `sonar.cpd.exclusions=test/fixtures/**`. Leave organization and project key as placeholders the user fills in (`sonar.organization`, `sonar.projectKey`), with a comment.
8. `.github/workflows/ci.yml`: on push to `main` and on pull requests: checkout with `fetch-depth: 0`, setup Node 22, `npm ci`, `npm run check`, then the official SonarQube Cloud scan action using the `SONAR_TOKEN` repository secret. Pin actions to a major version.
9. Update `README.md` "How to run" only to say how to run `npm run check`.

## Done when

- `npm ci && npm run check` passes locally.
- `npm run build` produces `dist/`.
- The CI workflow file is valid YAML and names `SONAR_TOKEN` only as a secret reference.
- No file outside those listed above changed (apart from `package-lock.json`).
