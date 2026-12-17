export const VIEW_HEIGHT: number;
export const DAWN_MS: number;
export const GROUND_STRIP: number;
export const SIGN_SIZE: number;
export const MARK_SIZE: number;
export interface Building {
  readonly key: string;
  readonly index: number;
  readonly row: number;
  readonly x: number;
  readonly w: number;
  readonly h: number;
  readonly top: number;
  readonly base: number;
  readonly cols: number;
  readonly floors: number;
  readonly label: string;
  readonly signSize: number;
  readonly showSign: boolean;
  readonly markSize: number;
  readonly signY: number;
  readonly markY: number;
  readonly roof: "lamp" | "crane";
}
export interface FarLayer {
  readonly ground: number;
  readonly buildings: readonly { readonly x: number; readonly w: number; readonly top: number; readonly h: number }[];
  readonly windows: readonly { readonly x: number; readonly y: number }[];
}
export function hashString(text: string): number;
export function seeded(seed: number): () => number;
export function viewSize(innerWidth: number, innerHeight: number): { readonly width: number; readonly height: number };
export function layoutBugs(keys: readonly string[], width: number, height: number, strip?: number): { readonly rows: number; readonly slot: number; readonly ground: number; readonly buildings: readonly Building[] };
export function floorPath(building: Building, floor: number): string;
export function farLayer(layer: number, width: number, height: number, strip?: number): FarLayer;
export function starField(width: number, height: number): readonly { readonly x: number; readonly y: number; readonly r: number; readonly phase: number }[];
export function nightProgress(nowMs: number, startedMs: number | undefined, deadlineMs: number | undefined): number;
export function moonPosition(progress: number, width: number, height: number): { readonly x: number; readonly y: number };
export function dawnLevel(nowMs: number, deadlineMs: number | undefined, over: boolean, startedMs?: number): number;
