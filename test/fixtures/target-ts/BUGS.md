# Known bugs in this fixture

This folder is **test data** for Proof by Morning, not product code. It is a tiny TypeScript library with a passing Vitest suite and two bugs that no current test catches. The two issues below are written the way a user would file them.

## Check that the fixture is healthy

```sh
cd test/fixtures/target-ts
npm install --registry=https://registry.npmjs.org/ --no-package-lock
npx vitest run
```

On the unchanged fixture all 8 tests pass (2 files). `node_modules` is git-ignored and no lockfile is kept; `vitest` is pinned to an exact version in `package.json`.

The root project never runs this folder: `eslint.config.js`, `tsconfig.json` and `vitest.config.ts` exclude `test/fixtures/`, coverage only covers `src/`, and `sonar.cpd.exclusions` skips it.

## Issue 1: cart total ignores quantity for discounted items

**Where:** `src/cart.ts`, `total(items)`

If an item has a `discountPercent`, the quantity is dropped. Three items at 1000 cents each with 20% off should cost 2400, but `total` returns 800.

```ts
total([{ name: "book", price: 1000, quantity: 3, discountPercent: 20 }]);
// expected 2400, got 800
```

Items without a discount are fine.

## Issue 2: addDays is wrong across a month end

**Where:** `src/dates.ts`, `addDays(date, n)`

Adding days to a date near the end of a month lands on the wrong day, as if every month had 30 days.

```ts
addDays(new Date("2024-01-30T00:00:00Z"), 2);
// expected 2024-02-01, got 2024-02-02
```

Adding days inside one month works.
