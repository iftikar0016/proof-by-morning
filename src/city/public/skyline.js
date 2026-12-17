// The skyline's layout, pure: positions come from the bugs and the size of the picture and from fixed seeds, so the same input gives the same
// picture and nothing jumps between renders. No DOM in here; city.js draws what this module says.

export const VIEW_HEIGHT = 900;

const MARGIN = 0.02;
const IDEAL_SLOT = 38;
const MIN_SLOT = 14;
const MAX_SLOT = 130;

/** The ground strip at the foot of the picture: signs under the buildings, then room for the log lines and the status strip. It stays with the log hidden. */
export const GROUND_STRIP = 190;
/** Sign and marker sizes in picture units: at 1080p the picture is 1.2 times larger, so 12 is 14.4 px. */
export const SIGN_SIZE = 12;
export const MARK_SIZE = 13;
const SIGN_LINES = 3;
const SIGN_STEP = 15;

/** FNV-1a: a small stable number from a text. */
export function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  }
  return h >>> 0;
}

/** mulberry32: a seeded source of numbers in [0, 1). */
export function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round = (n) => Math.round(n * 10) / 10;

/** The size of the picture for a screen: the height is fixed, the width follows the shape of the screen. */
export function viewSize(innerWidth, innerHeight) {
  const aspect = innerHeight > 0 && innerWidth > 0 ? innerWidth / innerHeight : 16 / 9;
  const width = Math.round(Math.min(2000, Math.max(450, VIEW_HEIGHT * aspect)) / 10) * 10;
  return { width, height: VIEW_HEIGHT };
}

function labelOf(key) {
  return key.length > 8 ? `…${key.slice(-7)}` : key;
}

/**
 * The front buildings, one per bug in rank order. With many bugs they stand in two rows (three when even that would be too narrow); the rank
 * grows from left to right and a building never leaves its own slot, so nothing overlaps and everything fits.
 */
export function layoutBugs(keys, width, height, strip = GROUND_STRIP) {
  const count = keys.length;
  const margin = Math.max(10, width * MARGIN);
  const usable = width - 2 * margin;
  const ground = round(height - strip);
  let rows = 1;
  if (count > 0 && usable / count < IDEAL_SLOT) {
    rows = 2;
    while (rows < 4 && usable / (Math.ceil(count / rows) + 0.5) < MIN_SLOT) {
      rows += 1;
    }
  }
  const perRow = Math.max(1, Math.ceil(count / rows));
  const slot = Math.min(MAX_SLOT, rows === 1 ? usable / Math.max(1, count) : usable / (perRow + 0.5));
  const span = slot * (rows === 1 ? count : perRow + 0.5);
  const startX = (width - span) / 2;
  const lift = height * 0.075;
  const buildings = keys.map((key, index) => {
    const row = rows === 1 ? 0 : index % rows;
    const col = rows === 1 ? index : Math.floor(index / rows);
    const rand = seeded(hashString(key) ^ Math.imul(index + 1, 2654435761));
    const w = round(slot * (0.62 + 0.28 * rand()));
    const x = round(startX + (col + (row > 0 ? 0.5 : 0)) * slot + (slot - w) / 2);
    const h = round(row === 0 ? height * (0.17 + 0.2 * rand()) : height * (0.3 + 0.14 * rand()));
    const base = round(ground - row * lift);
    const cols = Math.min(5, Math.max(1, Math.floor((w * 0.72) / 8)));
    const floors = Math.min(12, Math.max(2, Math.floor((h - 10) / 14)));
    const label = labelOf(key);
    const signSize = SIGN_SIZE;
    // A sign wider than its slot goes on a lower line, so neighbours never overlap.
    const signLines = Math.min(SIGN_LINES, Math.max(1, Math.ceil((0.62 * signSize * label.length) / slot)));
    const signLine = col % signLines;
    const roofGap = 18;
    return {
      key,
      index,
      row,
      x,
      w,
      h,
      top: round(base - h),
      base,
      cols,
      floors,
      label,
      signSize,
      showSign: true,
      markSize: MARK_SIZE,
      // The sign stands at the foot of a front building and on the roof of a back one (the front ones hide its foot).
      signY: row === 0 ? round(ground + 6 + signSize + signLine * SIGN_STEP) : round(base - h - roofGap),
      markY: round(base - h - roofGap - (row === 0 ? 0 : signSize + 2)),
      roof: rand() < 0.5 ? "lamp" : "crane",
    };
  });
  return { rows, slot: round(slot), ground, buildings };
}

/** The path of one floor's windows (floor 0 is the bottom one): one path per floor lets a whole floor light up at once. */
export function floorPath(building, floor) {
  const pad = building.w * 0.14;
  const gap = building.w * 0.05;
  const inner = building.w - 2 * pad;
  const winW = (inner - (building.cols - 1) * gap) / building.cols;
  const floorH = (building.h - 10) / building.floors;
  const winH = floorH * 0.55;
  const y = building.base - 5 - (floor + 1) * floorH + (floorH - winH) / 2;
  let d = "";
  for (let c = 0; c < building.cols; c += 1) {
    const x = building.x + pad + c * (winW + gap);
    d += `M${round(x)} ${round(y)}h${round(winW)}v${round(winH)}h${round(-winW)}z`;
  }
  return d;
}

/** A far layer: dark silhouettes side by side over the whole width, with a few dim windows. Layer 0 is the farthest. */
export function farLayer(layer, width, height, strip = GROUND_STRIP) {
  const rand = seeded(0x9e3779b9 + layer * 7919);
  const ground = height - strip;
  const minH = height * (layer === 0 ? 0.3 : 0.2);
  const maxH = height * (layer === 0 ? 0.5 : 0.4);
  const buildings = [];
  const windows = [];
  let x = 0;
  while (x < width) {
    const w = round(24 + rand() * (layer === 0 ? 70 : 50));
    const h = round(minH + rand() * (maxH - minH));
    buildings.push({ x: round(x), w: round(Math.min(w, width - x + 1)), top: round(ground - h), h });
    const lit = Math.floor(rand() * 4);
    for (let i = 0; i < lit; i += 1) {
      windows.push({ x: round(x + 4 + rand() * Math.max(1, w - 12)), y: round(ground - h + 8 + rand() * Math.max(1, h - 30)) });
    }
    x += w;
  }
  return { ground: round(ground), buildings, windows };
}

/** Stars in the upper part of the sky; `phase` (0 to 2) picks one of three twinkling rhythms. */
export function starField(width, height) {
  const rand = seeded(0x51ed270b);
  const count = Math.min(170, Math.round((width * height) / 6000));
  const stars = [];
  for (let i = 0; i < count; i += 1) {
    stars.push({ x: round(rand() * width), y: round(rand() * height * 0.62), r: round(0.5 + rand() * 1.1), phase: Math.floor(rand() * 3) });
  }
  return stars;
}

function clamp01(n) {
  return Math.min(1, Math.max(0, n));
}

/** How far the night has come, 0 at its start and 1 at its deadline (0 when either is not known). */
export function nightProgress(nowMs, startedMs, deadlineMs) {
  if (startedMs === undefined || deadlineMs === undefined || deadlineMs <= startedMs) {
    return 0;
  }
  return clamp01((nowMs - startedMs) / (deadlineMs - startedMs));
}

/** The moon rises on the left, stands highest in the middle of the night and sets on the right. */
export function moonPosition(progress, width, height) {
  const p = clamp01(progress);
  return { x: round(width * (0.12 + 0.76 * p)), y: round(height * 0.62 - Math.sin(Math.PI * p) * height * 0.5) };
}

export const DAWN_MS = 3_600_000;

/**
 * The sunrise: it grows in the last hour before the deadline (the last tenth of a night shorter than 10 hours, when that is shorter) and is
 * full when the night is finished.
 */
export function dawnLevel(nowMs, deadlineMs, over, startedMs) {
  if (over) {
    return 1;
  }
  if (deadlineMs === undefined) {
    return 0;
  }
  const window = startedMs !== undefined && deadlineMs > startedMs ? Math.min(DAWN_MS, (deadlineMs - startedMs) / 10) : DAWN_MS;
  return clamp01(1 - (deadlineMs - nowMs) / window);
}
