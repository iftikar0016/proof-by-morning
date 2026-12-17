import { describe, expect, it } from "vitest";
import { dawnLevel, farLayer, floorPath, GROUND_STRIP, layoutBugs, moonPosition, nightProgress, starField, viewSize } from "../../../src/city/public/skyline.js";

const keys = (n: number): string[] => Array.from({ length: n }, (_, i) => `gh-${i + 1}`);

describe("skyline ground strip", () => {
  for (const n of [1, 12, 60]) {
    it(`keeps buildings above the ground and signs of at least 14 px below them (${n} bugs)`, () => {
      const layout = layoutBugs(keys(n), 1600, 900);
      expect(layout.ground).toBe(900 - GROUND_STRIP);
      for (const b of layout.buildings) {
        expect(b.base).toBeLessThanOrEqual(layout.ground);
        expect(b.showSign).toBe(true);
        // the picture is 1.2 times larger at 1080p
        expect(b.signSize * 1.2).toBeGreaterThanOrEqual(14);
        expect(b.markSize * 1.2).toBeGreaterThanOrEqual(14);
        if (b.row === 0) {
          expect(b.signY).toBeGreaterThan(layout.ground);
          expect(b.signY).toBeLessThan(900 - 120);
        }
      }
    });
  }
});

describe("skyline on a phone", () => {
  it("lifts the ground by a larger strip so the signs stay clear of the log", () => {
    const layout = layoutBugs(keys(12), 420, 900, 280);
    expect(layout.ground).toBe(620);
    expect(farLayer(0, 420, 900, 280).ground).toBe(620);
    expect(Math.max(...layout.buildings.map((b) => b.signY))).toBeLessThan(900 - 280 + 60);
  });
});

describe("skyline layout", () => {
  for (const [width, height] of [[1600, 900], [450, 900], [2000, 900], [1280, 720]] as const) {
    for (const n of [0, 1, 2, 12, 60]) {
      it(`fits ${n} bugs in ${width}x${height} without overlap`, () => {
        const layout = layoutBugs(keys(n), width, height);
        expect(layout.buildings).toHaveLength(n);
        expect(layout.buildings.map((b) => b.key)).toEqual(keys(n));
        for (const b of layout.buildings) {
          expect(b.x).toBeGreaterThanOrEqual(0);
          expect(b.x + b.w).toBeLessThanOrEqual(width);
          expect(b.top).toBeGreaterThan(0);
          expect(b.base).toBeLessThanOrEqual(height);
          expect(b.w).toBeGreaterThan(2);
        }
        const rows = new Map<number, typeof layout.buildings[number][]>();
        for (const b of layout.buildings) {
          rows.set(b.row, [...(rows.get(b.row) ?? []), b]);
        }
        for (const row of rows.values()) {
          const sorted = [...row].sort((a, b) => a.x - b.x);
          for (let i = 1; i < sorted.length; i += 1) {
            expect((sorted[i - 1]?.x ?? 0) + (sorted[i - 1]?.w ?? 0)).toBeLessThanOrEqual(sorted[i]?.x ?? 0);
          }
        }
        if (n > 0) {
          expect(layout.rows).toBeLessThanOrEqual(4);
        }
      });
    }
  }

  it("stands many bugs in two rows and few in one, with the rank growing to the right", () => {
    expect(layoutBugs(keys(2), 1600, 900).rows).toBe(1);
    expect(layoutBugs(keys(60), 1600, 900).rows).toBe(2);
    const xs = layoutBugs(keys(60), 1600, 900).buildings.map((b) => b.x);
    for (let i = 2; i < xs.length; i += 1) {
      expect(xs[i]).toBeGreaterThan(xs[i - 2] ?? 0);
    }
  });

  it("gives the same picture for the same input and different sizes to different bugs", () => {
    expect(layoutBugs(keys(12), 1600, 900)).toEqual(layoutBugs(keys(12), 1600, 900));
    expect(farLayer(0, 1600, 900)).toEqual(farLayer(0, 1600, 900));
    expect(starField(1600, 900)).toEqual(starField(1600, 900));
    const heights = new Set(layoutBugs(keys(12), 1600, 900).buildings.map((b) => b.h));
    expect(heights.size).toBeGreaterThan(3);
  });

  it("keeps a building's windows inside it, one path per floor", () => {
    const b = layoutBugs(keys(3), 1600, 900).buildings[0];
    expect(b).toBeDefined();
    if (b === undefined) {
      return;
    }
    expect(floorPath(b, 0)).toMatch(/^M/);
    expect(floorPath(b, 0)).not.toBe(floorPath(b, 1));
  });

  it("covers the width with far silhouettes", () => {
    const far = farLayer(1, 1600, 900);
    expect(far.buildings[0]?.x).toBe(0);
    const last = far.buildings.at(-1);
    expect((last?.x ?? 0) + (last?.w ?? 0)).toBeGreaterThanOrEqual(1600);
  });

  it("sizes the picture to the window", () => {
    expect(viewSize(1920, 1080)).toEqual({ width: 1600, height: 900 });
    expect(viewSize(390, 844).width).toBe(450);
    expect(viewSize(0, 0).width).toBe(1600);
  });
});

describe("skyline sky", () => {
  it("moves the moon over the night and keeps it in the picture", () => {
    expect(nightProgress(0, 0, 100)).toBe(0);
    expect(nightProgress(50, 0, 100)).toBe(0.5);
    expect(nightProgress(500, 0, 100)).toBe(1);
    expect(nightProgress(5, undefined, 100)).toBe(0);
    const start = moonPosition(0, 1600, 900);
    const middle = moonPosition(0.5, 1600, 900);
    const end = moonPosition(1, 1600, 900);
    expect(middle.y).toBeLessThan(start.y);
    expect(middle.y).toBeLessThan(end.y);
    expect(end.x).toBeGreaterThan(start.x);
  });

  it("grows the dawn in the last hour and has it full when the night is over", () => {
    const deadline = 10 * 3_600_000;
    expect(dawnLevel(deadline - 2 * 3_600_000, deadline, false)).toBe(0);
    expect(dawnLevel(deadline - 1_800_000, deadline, false)).toBe(0.5);
    expect(dawnLevel(0, deadline, true)).toBe(1);
    expect(dawnLevel(0, undefined, false)).toBe(0);
    // A night of 5 hours dawns in its last half hour; one of 20 hours in its last hour.
    const started = deadline - 5 * 3_600_000;
    expect(dawnLevel(deadline - 3_600_000, deadline, false, started)).toBe(0);
    expect(dawnLevel(deadline - 900_000, deadline, false, started)).toBe(0.5);
    expect(dawnLevel(deadline - 1_800_000, deadline, false, deadline - 20 * 3_600_000)).toBe(0.5);
  });
});
