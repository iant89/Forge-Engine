/**
 * City Streets layout (`?scene=city`): a signalised Manhattan grid, pure data and `GeometrySource`
 * builders with no GPU or scene dependency, so the street plan, lane paths and meshes are unit-testable.
 *
 * Frame: +Y up, +X east, +Z north (the engine's left-handed world: a driver facing +Z has +X on the
 * right). Intersections ("nodes") sit on a `cols × rows` grid `pitch` metres apart. Every street has
 * `LANES` lanes per direction and traffic keeps right (US rules). A directed *link* runs from one node
 * to its neighbour in one of the four compass directions; lane 0 is the inner lane (next to the
 * double yellow), lane 1 the outer (kerb) lane.
 *
 * Distances from a node centre along a street: the junction box ends at `ROAD_HALF`, the crosswalk
 * occupies `[CROSSWALK_NEAR, CROSSWALK_FAR]`, and vehicles stop with their front bumper on the stop
 * line at `STOP_OFFSET`. Lane paths start and end on stop lines; a junction path joins them.
 *
 * Signals: each node runs one fixed-time two-phase controller (N–S, then E–W, each green → yellow →
 * all-red) with its own offset. {@link signalAt} is the single source of truth used by the traffic,
 * the player's red-light monitor and the lamps.
 */

import { boxGeometrySource, cylinderGeometrySource, sphereGeometrySource, type GeometrySource } from "@forge/engine";
import { MeshBuilder, chain, rotateY, translate } from "./meshKit.js";

// ------------------------------------------------------------------ dimensions

export const CITY_COLS = 6;
export const CITY_ROWS = 6;
/** Node-to-node spacing (m). */
export const PITCH = 72;
export const LANE_WIDTH = 3.5;
export const LANES = 2;
/** Kerb-to-centreline half width of a street. */
export const ROAD_HALF = LANE_WIDTH * LANES;
export const SIDEWALK = 3.5;
export const CURB_HEIGHT = 0.15;
/** Width of the kerb ramp the wheels climb (a 15 cm step would be a wall to a raycast tyre). */
export const CURB_RAMP = 0.25;
export const CROSSWALK_NEAR = ROAD_HALF + 0.5;
export const CROSSWALK_FAR = ROAD_HALF + 3.0;
/** Stop line distance from the node centre (front bumpers stop here). */
export const STOP_OFFSET = CROSSWALK_FAR + 0.6;
/** Buildings ring the street grid this deep, so the grid is a closed world. */
export const PERIMETER_DEPTH = 46;
/** Posted limit, 30 mph. */
export const SPEED_LIMIT = 13.41;

/** Signal timing (s): green, yellow and all-red per phase; a cycle is two phases. */
export const SIGNAL_GREEN = 14;
export const SIGNAL_YELLOW = 3.5;
export const SIGNAL_ALL_RED = 1.5;
export const SIGNAL_CYCLE = 2 * (SIGNAL_GREEN + SIGNAL_YELLOW + SIGNAL_ALL_RED);

export type Dir = 0 | 1 | 2 | 3;
/** N (+Z), E (+X), S (−Z), W (−X). */
export const DIRS: ReadonlyArray<{ readonly x: number; readonly z: number }> = [
  { x: 0, z: 1 },
  { x: 1, z: 0 },
  { x: 0, z: -1 },
  { x: -1, z: 0 },
];
export const DIR_NAMES = ["north", "east", "south", "west"] as const;
export const rightOf = (d: Dir): Dir => ((d + 1) % 4) as Dir;
export const leftOf = (d: Dir): Dir => ((d + 3) % 4) as Dir;
export const opposite = (d: Dir): Dir => ((d + 2) % 4) as Dir;
/** 0 = the N–S axis, 1 = the E–W axis. */
export const axisOf = (d: Dir): 0 | 1 => (d % 2) as 0 | 1;
/** Yaw (engine convention: 0 faces +Z, positive turns +Z toward +X) of a direction. */
export const yawOf = (d: Dir): number => (d * Math.PI) / 2;

export const nodeX = (i: number): number => (i - (CITY_COLS - 1) / 2) * PITCH;
export const nodeZ = (j: number): number => (j - (CITY_ROWS - 1) / 2) * PITCH;
export const nodeIndex = (i: number, j: number): number => j * CITY_COLS + i;
export const nodeI = (n: number): number => n % CITY_COLS;
export const nodeJ = (n: number): number => Math.floor(n / CITY_COLS);
export const NODE_COUNT = CITY_COLS * CITY_ROWS;

/** Extent of the street grid's paved area (outer kerbs). */
export const GRID_MIN_X = nodeX(0) - ROAD_HALF;
export const GRID_MAX_X = nodeX(CITY_COLS - 1) + ROAD_HALF;
export const GRID_MIN_Z = nodeZ(0) - ROAD_HALF;
export const GRID_MAX_Z = nodeZ(CITY_ROWS - 1) + ROAD_HALF;

/** Lateral offset of a lane's centre from the centreline (to the right of travel). */
export const laneOffset = (lane: number): number => (lane + 0.5) * LANE_WIDTH;

/** The node one step from `n` in direction `d`, or −1 off the grid. */
export function neighbour(n: number, d: Dir): number {
  const i = nodeI(n) + DIRS[d]!.x;
  const j = nodeJ(n) + DIRS[d]!.z;
  if (i < 0 || j < 0 || i >= CITY_COLS || j >= CITY_ROWS) return -1;
  return nodeIndex(i, j);
}

/** A directed link: the street leaving node `from` in direction `dir`. */
export const linkId = (from: number, dir: Dir): number => from * 4 + dir;
export const linkFrom = (link: number): number => Math.floor(link / 4);
export const linkDir = (link: number): Dir => (link % 4) as Dir;
export const linkTo = (link: number): number => neighbour(linkFrom(link), linkDir(link));
export const linkExists = (link: number): boolean => linkTo(link) >= 0;

/** Every existing directed link, in id order. */
export function allLinks(): number[] {
  const out: number[] = [];
  for (let n = 0; n < NODE_COUNT; n++) for (let d = 0; d < 4; d++) if (neighbour(n, d as Dir) >= 0) out.push(linkId(n, d as Dir));
  return out;
}

// ------------------------------------------------------------------ signals

export type SignalColor = "green" | "yellow" | "red";

/** Per-node controller offset (s): a gentle green wave along both axes plus a hashed jitter. */
export function signalOffset(n: number): number {
  const i = nodeI(n), j = nodeJ(n);
  const jitter = ((Math.imul(n + 17, 2654435761) >>> 0) % 1000) / 1000;
  return (i * 4.1 + j * 7.3 + jitter * 3) % SIGNAL_CYCLE;
}

/** The light facing traffic travelling along `axis` at node `n`, at time `t`. */
export function signalAt(n: number, axis: 0 | 1, t: number): SignalColor {
  const phase = SIGNAL_GREEN + SIGNAL_YELLOW + SIGNAL_ALL_RED;
  let u = (t + signalOffset(n)) % SIGNAL_CYCLE;
  if (u < 0) u += SIGNAL_CYCLE;
  // Axis 0 owns the first half of the cycle, axis 1 the second.
  const local = axis === 0 ? u : (u + phase) % SIGNAL_CYCLE;
  if (local < SIGNAL_GREEN) return "green";
  if (local < SIGNAL_GREEN + SIGNAL_YELLOW) return "yellow";
  return "red";
}

/** Seconds until the light for `axis` at `n` next changes colour. */
export function signalRemaining(n: number, axis: 0 | 1, t: number): number {
  const phase = SIGNAL_GREEN + SIGNAL_YELLOW + SIGNAL_ALL_RED;
  let u = (t + signalOffset(n)) % SIGNAL_CYCLE;
  if (u < 0) u += SIGNAL_CYCLE;
  const local = axis === 0 ? u : (u + phase) % SIGNAL_CYCLE;
  if (local < SIGNAL_GREEN) return SIGNAL_GREEN - local;
  if (local < SIGNAL_GREEN + SIGNAL_YELLOW) return SIGNAL_GREEN + SIGNAL_YELLOW - local;
  return SIGNAL_CYCLE - local;
}

// ------------------------------------------------------------------ paths

/** A cubic Bézier path piece with an arc-length table (pieces are short; 24 samples is plenty). */
export class PathPiece {
  readonly length: number;
  private readonly table: Float64Array;
  constructor(
    readonly p0x: number, readonly p0z: number,
    readonly p1x: number, readonly p1z: number,
    readonly p2x: number, readonly p2z: number,
    readonly p3x: number, readonly p3z: number,
  ) {
    const n = 24;
    this.table = new Float64Array(n + 1);
    let px = p0x, pz = p0z, acc = 0;
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      const x = this.bx(t), z = this.bz(t);
      acc += Math.hypot(x - px, z - pz);
      this.table[k] = acc;
      px = x;
      pz = z;
    }
    this.length = acc;
  }
  static line(ax: number, az: number, bx: number, bz: number): PathPiece {
    return new PathPiece(ax, az, ax + (bx - ax) / 3, az + (bz - az) / 3, ax + (2 * (bx - ax)) / 3, az + (2 * (bz - az)) / 3, bx, bz);
  }
  private bx(t: number): number {
    const u = 1 - t;
    return u * u * u * this.p0x + 3 * u * u * t * this.p1x + 3 * u * t * t * this.p2x + t * t * t * this.p3x;
  }
  private bz(t: number): number {
    const u = 1 - t;
    return u * u * u * this.p0z + 3 * u * u * t * this.p1z + 3 * u * t * t * this.p2z + t * t * t * this.p3z;
  }
  private tAt(s: number): number {
    const n = this.table.length - 1;
    if (s <= 0) return 0;
    if (s >= this.length) return 1;
    let lo = 0, hi = n;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (this.table[mid]! < s) lo = mid;
      else hi = mid;
    }
    const a = this.table[lo]!, b = this.table[hi]!;
    return (lo + (b > a ? (s - a) / (b - a) : 0)) / n;
  }
  /** Position and heading (yaw) at arc length `s`, written into `out`. */
  sample(s: number, out: { x: number; z: number; yaw: number }): { x: number; z: number; yaw: number } {
    const t = this.tAt(s);
    const u = 1 - t;
    out.x = this.bx(t);
    out.z = this.bz(t);
    const dx = 3 * u * u * (this.p1x - this.p0x) + 6 * u * t * (this.p2x - this.p1x) + 3 * t * t * (this.p3x - this.p2x);
    const dz = 3 * u * u * (this.p1z - this.p0z) + 6 * u * t * (this.p2z - this.p1z) + 3 * t * t * (this.p3z - this.p2z);
    out.yaw = Math.atan2(dx, dz);
    return out;
  }
}

/** The straight lane path along `link`, stop line to stop line. */
export function lanePath(link: number, lane: number): PathPiece {
  const a = linkFrom(link), b = linkTo(link), d = DIRS[linkDir(link)]!;
  const r = DIRS[rightOf(linkDir(link))]!;
  const off = laneOffset(lane);
  const ax = nodeX(nodeI(a)) + d.x * STOP_OFFSET + r.x * off;
  const az = nodeZ(nodeJ(a)) + d.z * STOP_OFFSET + r.z * off;
  const bx = nodeX(nodeI(b)) - d.x * STOP_OFFSET + r.x * off;
  const bz = nodeZ(nodeJ(b)) - d.z * STOP_OFFSET + r.z * off;
  return PathPiece.line(ax, az, bx, bz);
}

/**
 * The path through node `node` from the stop line of an approach travelling `inDir` in lane
 * `inLane` to the start of the street leaving in `outDir`, lane `outLane`. Turns are quarter-circle
 * Béziers (control arm 0.5523·R), so a right turn from the kerb lane has R ≈ 5.4 m; a left (R ≈ 12.4 m) is
 * flattened (arm 0.42·R) so opposing left-turners pass each other with clearance.
 */
export function junctionPath(node: number, inDir: Dir, inLane: number, outDir: Dir, outLane: number): PathPiece {
  const cx = nodeX(nodeI(node)), cz = nodeZ(nodeJ(node));
  const d = DIRS[inDir]!, e = DIRS[outDir]!;
  const rd = DIRS[rightOf(inDir)]!, re = DIRS[rightOf(outDir)]!;
  const sx = cx - d.x * STOP_OFFSET + rd.x * laneOffset(inLane);
  const sz = cz - d.z * STOP_OFFSET + rd.z * laneOffset(inLane);
  const ex = cx + e.x * STOP_OFFSET + re.x * laneOffset(outLane);
  const ez = cz + e.z * STOP_OFFSET + re.z * laneOffset(outLane);
  if (inDir === outDir) return PathPiece.line(sx, sz, ex, ez);
  const reach = Math.abs((ex - sx) * d.x + (ez - sz) * d.z);
  // Lefts are flattened toward the chord so opposing left-turners pass each other with room to spare.
  const arm = (outDir === rightOf(inDir) ? 0.5523 : 0.42) * reach;
  return new PathPiece(sx, sz, sx + d.x * arm, sz + d.z * arm, ex - e.x * arm, ez - e.z * arm, ex, ez);
}

// ------------------------------------------------------------------ ground

/** Distance from `v` to the nearest street centreline coordinate in `coords`. */
function nearestRoad(v: number, count: number, at: (k: number) => number): number {
  let best = Infinity;
  for (let k = 0; k < count; k++) best = Math.min(best, Math.abs(v - at(k)));
  return best;
}

/** True on the asphalt (streets and junction boxes); false on sidewalks, lots and the perimeter. */
export function onRoad(x: number, z: number, margin = 0): boolean {
  const h = ROAD_HALF + margin;
  const inX = x >= GRID_MIN_X - margin && x <= GRID_MAX_X + margin;
  const inZ = z >= GRID_MIN_Z - margin && z <= GRID_MAX_Z + margin;
  if (inZ && nearestRoad(x, CITY_COLS, nodeX) <= h) return true;
  if (inX && nearestRoad(z, CITY_ROWS, nodeZ) <= h) return true;
  return false;
}

/** Signed distance (m) from (x, z) to the nearest kerb, positive off the road. */
function kerbDistance(x: number, z: number): number {
  const inX = x >= GRID_MIN_X && x <= GRID_MAX_X;
  const inZ = z >= GRID_MIN_Z && z <= GRID_MAX_Z;
  let best = Infinity;
  // Distance outside each street's paved strip (an infinite strip clipped to the grid extent).
  const dx = nearestRoad(x, CITY_COLS, nodeX) - ROAD_HALF;
  const dz = nearestRoad(z, CITY_ROWS, nodeZ) - ROAD_HALF;
  const zOut = Math.max(GRID_MIN_Z - z, z - GRID_MAX_Z, 0);
  const xOut = Math.max(GRID_MIN_X - x, x - GRID_MAX_X, 0);
  best = Math.min(best, inZ ? dx : Math.hypot(Math.max(dx, 0), zOut));
  best = Math.min(best, inX ? dz : Math.hypot(Math.max(dz, 0), xOut));
  return best;
}

/** Ground height: 0 on asphalt, `CURB_HEIGHT` on sidewalks and lots, with a short kerb ramp. */
export function cityHeight(x: number, z: number): number {
  const d = kerbDistance(x, z);
  if (d <= 0) return 0;
  if (d >= CURB_RAMP) return CURB_HEIGHT;
  const t = d / CURB_RAMP;
  return CURB_HEIGHT * t * t * (3 - 2 * t);
}

// ------------------------------------------------------------------ lots, buildings, parks

export interface Building {
  minX: number; maxX: number; minZ: number; maxZ: number;
  height: number;
  /** Facade style index into the scene's facade materials. */
  style: number;
}

export interface Park {
  minX: number; maxX: number; minZ: number; maxZ: number;
}

export interface Tree {
  x: number; z: number; scale: number;
}

export interface CityPlan {
  buildings: Building[];
  parks: Park[];
  trees: Tree[];
  /** Axis-aligned 2D solids the truck collides with (buildings, perimeter, tree trunks, signal poles). */
  solids: Array<{ minX: number; maxX: number; minZ: number; maxZ: number }>;
}

/** Small deterministic PRNG (mulberry32). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const FACADE_STYLES = 5;
/** Where the pole of the signal mast for an approach stands, relative to the node centre (approach N). */
export const SIGNAL_POLE = { lateral: ROAD_HALF + 1.3, along: ROAD_HALF + 1.3 } as const;

/**
 * Lay out every block: a few buildings (taller downtown), the odd pocket park, street trees along
 * the kerbs, and the perimeter ring. Deterministic for a seed.
 */
export function planCity(seed = 1): CityPlan {
  const rand = mulberry32(seed);
  const buildings: Building[] = [];
  const parks: Park[] = [];
  const trees: Tree[] = [];
  const solids: CityPlan["solids"] = [];
  const inset = ROAD_HALF + SIDEWALK;
  const cx = (CITY_COLS - 1) / 2, cz = (CITY_ROWS - 1) / 2;

  const addBuilding = (minX: number, maxX: number, minZ: number, maxZ: number, downtown: number): void => {
    const base = 9 + rand() * 16;
    const height = base + downtown * (12 + rand() * 34);
    const style = Math.floor(rand() * FACADE_STYLES);
    buildings.push({ minX, maxX, minZ, maxZ, height, style: height > 40 && rand() < 0.6 ? 4 : style });
    solids.push({ minX, maxX, minZ, maxZ });
  };

  // Interior blocks (between streets) and the perimeter blocks (beyond the outer streets).
  for (let bi = -1; bi < CITY_COLS; bi++) {
    for (let bj = -1; bj < CITY_ROWS; bj++) {
      const perimeter = bi < 0 || bj < 0 || bi >= CITY_COLS - 1 || bj >= CITY_ROWS - 1;
      const minX = bi < 0 ? GRID_MIN_X - SIDEWALK - PERIMETER_DEPTH : nodeX(bi) + inset;
      const maxX = bi >= CITY_COLS - 1 ? GRID_MAX_X + SIDEWALK + PERIMETER_DEPTH : nodeX(bi + 1) - inset;
      const minZ = bj < 0 ? GRID_MIN_Z - SIDEWALK - PERIMETER_DEPTH : nodeZ(bj) + inset;
      const maxZ = bj >= CITY_ROWS - 1 ? GRID_MAX_Z + SIDEWALK + PERIMETER_DEPTH : nodeZ(bj + 1) - inset;
      const dist = Math.hypot(bi + 0.5 - cx, bj + 0.5 - cz) / Math.hypot(cx + 1, cz + 1);
      const downtown = Math.max(0, 1 - dist * 1.25);
      if (perimeter) {
        // One continuous wall of mid-rise frontage, split every ~24 m so the skyline steps.
        const alongX = maxX - minX > maxZ - minZ;
        const span = alongX ? maxX - minX : maxZ - minZ;
        const pieces = Math.max(1, Math.round(span / 24));
        for (let k = 0; k < pieces; k++) {
          const a = k / pieces, b = (k + 1) / pieces;
          if (alongX) addBuilding(minX + (maxX - minX) * a, minX + (maxX - minX) * b, minZ, maxZ, 0.15);
          else addBuilding(minX, maxX, minZ + (maxZ - minZ) * a, minZ + (maxZ - minZ) * b, 0.15);
        }
        continue;
      }
      if (rand() < 0.14) {
        parks.push({ minX, maxX, minZ, maxZ });
        for (let k = 0; k < 14; k++) {
          const tx = minX + 4 + rand() * (maxX - minX - 8);
          const tz = minZ + 4 + rand() * (maxZ - minZ - 8);
          trees.push({ x: tx, z: tz, scale: 1.1 + rand() * 0.6 });
        }
        continue;
      }
      // Split the block into 2–4 lots along a random axis, with a service alley down the middle.
      const split = rand() < 0.5;
      const lots = 2 + Math.floor(rand() * 3);
      const alley = 0.0;
      for (let k = 0; k < lots; k++) {
        const a = k / lots, b = (k + 1) / lots;
        if (split) {
          const x0 = minX + (maxX - minX) * a + (k > 0 ? alley : 0);
          const x1 = minX + (maxX - minX) * b;
          const mid = (minZ + maxZ) / 2;
          addBuilding(x0, x1, minZ, mid - 1, downtown);
          addBuilding(x0, x1, mid + 1, maxZ, downtown);
        } else {
          const z0 = minZ + (maxZ - minZ) * a + (k > 0 ? alley : 0);
          const z1 = minZ + (maxZ - minZ) * b;
          const mid = (minX + maxX) / 2;
          addBuilding(minX, mid - 1, z0, z1, downtown);
          addBuilding(mid + 1, maxX, z0, z1, downtown);
        }
      }
    }
  }

  // Street trees on the sidewalk, 1.4 m in from the kerb, every ~14 m between crosswalks.
  for (const link of allLinks()) {
    const d = linkDir(link);
    if (d !== 0 && d !== 1) continue; // one pass per street (N and E links)
    const a = linkFrom(link);
    const ax = nodeX(nodeI(a)), az = nodeZ(nodeJ(a));
    const dv = DIRS[d]!, rv = DIRS[rightOf(d)]!;
    for (const side of [-1, 1]) {
      for (let s = CROSSWALK_FAR + 8; s < PITCH - CROSSWALK_FAR - 6; s += 14) {
        if (rand() < 0.25) continue;
        const lat = side * (ROAD_HALF + 1.4);
        const x = ax + dv.x * s + rv.x * lat, z = az + dv.z * s + rv.z * lat;
        trees.push({ x, z, scale: 0.8 + rand() * 0.35 });
      }
    }
  }
  for (const t of trees) {
    const r = 0.22 * t.scale;
    solids.push({ minX: t.x - r, maxX: t.x + r, minZ: t.z - r, maxZ: t.z + r });
  }
  // Signal mast poles (one per existing approach).
  for (let n = 0; n < NODE_COUNT; n++) {
    for (const d of [0, 1, 2, 3] as Dir[]) {
      if (neighbour(n, opposite(d)) < 0) continue; // nobody approaches travelling d
      const p = signalPolePosition(n, d);
      solids.push({ minX: p.x - 0.2, maxX: p.x + 0.2, minZ: p.z - 0.2, maxZ: p.z + 0.2 });
    }
  }
  return { buildings, parks, trees, solids };
}

/** World position of the mast pole serving traffic that travels `d` into node `n` (far-right corner). */
export function signalPolePosition(n: number, d: Dir): { x: number; z: number } {
  const dv = DIRS[d]!, rv = DIRS[rightOf(d)]!;
  return {
    x: nodeX(nodeI(n)) + dv.x * SIGNAL_POLE.along + rv.x * SIGNAL_POLE.lateral,
    z: nodeZ(nodeJ(n)) + dv.z * SIGNAL_POLE.along + rv.z * SIGNAL_POLE.lateral,
  };
}

// ------------------------------------------------------------------ geometry

/** An axis-aligned box with world-scaled UVs (`u` along the face's horizontal, `v` up), optional faces. */
export function worldBoxSource(
  minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number,
  options: { uScale?: number; vScale?: number; top?: boolean; bottom?: boolean; sides?: boolean } = {},
): GeometrySource {
  const us = options.uScale ?? 1, vs = options.vScale ?? 1;
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
  const quad = (p: number[][], n: number[], uv: number[][]): void => {
    const base = positions.length / 3;
    for (let k = 0; k < 4; k++) {
      positions.push(p[k]![0]!, p[k]![1]!, p[k]![2]!);
      normals.push(n[0]!, n[1]!, n[2]!);
      uvs.push(uv[k]![0]!, uv[k]![1]!);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };
  const sides = options.sides ?? true;
  if (sides) {
    // Each quad is listed counter-clockwise seen from outside, which the engine's cross(p1−p0, p2−p0) rule reads as outward.
    const w = maxX - minX, d = maxZ - minZ;
    const y0 = minY / vs, y1 = maxY / vs;
    // +Z face (north): seen from +Z, +X is on the viewer's left.
    quad([[maxX, minY, maxZ], [maxX, maxY, maxZ], [minX, maxY, maxZ], [minX, minY, maxZ]], [0, 0, 1], [[0, y0], [0, y1], [w / us, y1], [w / us, y0]]);
    quad([[minX, minY, minZ], [minX, maxY, minZ], [maxX, maxY, minZ], [maxX, minY, minZ]], [0, 0, -1], [[0, y0], [0, y1], [w / us, y1], [w / us, y0]]);
    quad([[maxX, minY, minZ], [maxX, maxY, minZ], [maxX, maxY, maxZ], [maxX, minY, maxZ]], [1, 0, 0], [[0, y0], [0, y1], [d / us, y1], [d / us, y0]]);
    quad([[minX, minY, maxZ], [minX, maxY, maxZ], [minX, maxY, minZ], [minX, minY, minZ]], [-1, 0, 0], [[0, y0], [0, y1], [d / us, y1], [d / us, y0]]);
  }
  if (options.top ?? true) {
    quad([[minX, maxY, minZ], [minX, maxY, maxZ], [maxX, maxY, maxZ], [maxX, maxY, minZ]], [0, 1, 0], [[minX / us, minZ / us], [minX / us, maxZ / us], [maxX / us, maxZ / us], [maxX / us, minZ / us]]);
  }
  if (options.bottom ?? false) {
    quad([[minX, minY, minZ], [maxX, minY, minZ], [maxX, minY, maxZ], [minX, minY, maxZ]], [0, -1, 0], [[0, 0], [1, 0], [1, 1], [0, 1]]);
  }
  return { positions: Float32Array.from(positions), normals: Float32Array.from(normals), uvs: Float32Array.from(uvs), indices: Uint32Array.from(indices), label: "world-box" };
}

/** A flat rectangle at height `y` (upward normal) spanning the given XZ bounds; UVs in metres / `uvScale`. */
function flatRect(minX: number, maxX: number, minZ: number, maxZ: number, y: number, uvScale = 1): GeometrySource {
  return worldBoxSource(minX, y, minZ, maxX, y, maxZ, { sides: false, uScale: uvScale });
}

export interface CityGeometry {
  /** Sidewalk slabs and lots (concrete). */
  sidewalks: GeometrySource;
  /** Kerb faces and edges (lighter concrete). */
  curbs: GeometrySource;
  /** White paint: lane dashes, stop lines, crosswalks. */
  whitePaint: GeometrySource;
  /** Yellow paint: the double centre lines. */
  yellowPaint: GeometrySource;
  /** Grass in parks. */
  grass: GeometrySource;
  /** One facade source per style (no roofs). */
  facades: GeometrySource[];
  roofs: GeometrySource;
  trunks: GeometrySource;
  canopies: GeometrySource;
  /** Signal masts, arms and head housings (dark painted steel). */
  signalSteel: GeometrySource;
  signalHousings: GeometrySource;
}

/** Window bay width and storey height the facade textures are authored for (one tile = 2 × 2). */
export const FACADE_BAY = 3.2;
export const FACADE_STOREY = 3.6;
/** Signal head: housing centre height and the lamp spacing. */
export const SIGNAL_HEAD_Y = 5.6;
export const SIGNAL_LAMP_SPACING = 0.34;
/** Lateral position of the head over the approach lanes, and its distance past the node centre. */
export const SIGNAL_HEAD_LATERAL = LANE_WIDTH;
export const SIGNAL_HEAD_ALONG = ROAD_HALF + 1.3;

/** Build every static city mesh for a plan. */
export function buildCityGeometry(plan: CityPlan): CityGeometry {
  const y = CURB_HEIGHT;
  // ---- sidewalks: one slab per block, from kerb to kerb (the buildings stand on them).
  const sidewalkB = new MeshBuilder();
  const curbB = new MeshBuilder();
  const outerMinX = GRID_MIN_X - SIDEWALK - PERIMETER_DEPTH, outerMaxX = GRID_MAX_X + SIDEWALK + PERIMETER_DEPTH;
  const outerMinZ = GRID_MIN_Z - SIDEWALK - PERIMETER_DEPTH, outerMaxZ = GRID_MAX_Z + SIDEWALK + PERIMETER_DEPTH;
  for (let bi = -1; bi < CITY_COLS; bi++) {
    for (let bj = -1; bj < CITY_ROWS; bj++) {
      const minX = bi < 0 ? outerMinX : nodeX(bi) + ROAD_HALF;
      const maxX = bi >= CITY_COLS - 1 ? outerMaxX : nodeX(bi + 1) - ROAD_HALF;
      const minZ = bj < 0 ? outerMinZ : nodeZ(bj) + ROAD_HALF;
      const maxZ = bj >= CITY_ROWS - 1 ? outerMaxZ : nodeZ(bj + 1) - ROAD_HALF;
      // Slab top (UV in 1.5 m paving squares) and the kerb faces (a 25 cm wide kerb ramp is folded in visually).
      sidewalkB.add(flatRect(minX + CURB_RAMP, maxX - CURB_RAMP, minZ + CURB_RAMP, maxZ - CURB_RAMP, y, 1.5));
      curbB.add(worldBoxSource(minX, 0, minZ, maxX, y - 0.004, maxZ, { top: false, uScale: 1 }));
      curbB.add(worldBoxSource(minX, y - 0.01, minZ, maxX, y - 0.005, maxZ, { sides: false, uScale: 1 }));
    }
  }

  // ---- paint, per undirected street (N and E links).
  const whiteB = new MeshBuilder();
  const yellowB = new MeshBuilder();
  const paintY = 0.012;
  /** A paint rectangle in a street's frame: `s0..s1` along `dir` from `node`, `l0..l1` to the right. */
  const stripe = (b: MeshBuilder, node: number, dir: Dir, s0: number, s1: number, l0: number, l1: number): void => {
    const cx = nodeX(nodeI(node)), cz = nodeZ(nodeJ(node));
    const d = DIRS[dir]!, r = DIRS[rightOf(dir)]!;
    const xs = [cx + d.x * s0 + r.x * l0, cx + d.x * s1 + r.x * l1];
    const zs = [cz + d.z * s0 + r.z * l0, cz + d.z * s1 + r.z * l1];
    b.add(flatRect(Math.min(xs[0]!, xs[1]!), Math.max(xs[0]!, xs[1]!), Math.min(zs[0]!, zs[1]!), Math.max(zs[0]!, zs[1]!), paintY));
  };
  for (const link of allLinks()) {
    const dir = linkDir(link);
    const from = linkFrom(link);
    if (dir === 0 || dir === 1) {
      const s0 = CROSSWALK_FAR + 0.6, s1 = PITCH - CROSSWALK_FAR - 0.6;
      stripe(yellowB, from, dir, s0, s1, 0.1, 0.22);
      stripe(yellowB, from, dir, s0, s1, -0.22, -0.1);
      for (const side of [-1, 1]) {
        for (let s = s0 + 2; s + 3 <= s1 - 1; s += 9) stripe(whiteB, from, dir, s, s + 3, side * LANE_WIDTH - 0.07, side * LANE_WIDTH + 0.07);
      }
    }
    // Stop line across this link's approach lanes at its far node, and the crosswalk there.
    const to = linkTo(link);
    stripe(whiteB, to, opposite(dir), STOP_OFFSET - 0.5, STOP_OFFSET, -ROAD_HALF + 0.15, -0.3);
    for (let l = -ROAD_HALF + 0.6; l + 0.6 <= ROAD_HALF - 0.4; l += 1.25) {
      stripe(whiteB, to, opposite(dir), CROSSWALK_NEAR, CROSSWALK_FAR, l, l + 0.6);
    }
  }

  // ---- parks
  const grassB = new MeshBuilder();
  for (const p of plan.parks) grassB.add(flatRect(p.minX, p.maxX, p.minZ, p.maxZ, y + 0.02, 4));

  // ---- buildings: facades per style, roofs (with a parapet lip and rooftop plant) in one mesh.
  const facadeBs = Array.from({ length: FACADE_STYLES }, () => new MeshBuilder());
  const roofB = new MeshBuilder();
  const roofRand = mulberry32(911);
  for (const b of plan.buildings) {
    facadeBs[b.style]!.add(worldBoxSource(b.minX, y, b.minZ, b.maxX, y + b.height, b.maxZ, { top: false, uScale: FACADE_BAY * 2, vScale: FACADE_STOREY * 2 }));
    const top = y + b.height;
    roofB.add(flatRect(b.minX, b.maxX, b.minZ, b.maxZ, top, 2));
    const lip = 0.35;
    roofB.add(worldBoxSource(b.minX, top, b.minZ, b.maxX, top + 0.8, b.minZ + lip, { uScale: 2 }));
    roofB.add(worldBoxSource(b.minX, top, b.maxZ - lip, b.maxX, top + 0.8, b.maxZ, { uScale: 2 }));
    roofB.add(worldBoxSource(b.minX, top, b.minZ, b.minX + lip, top + 0.8, b.maxZ, { uScale: 2 }));
    roofB.add(worldBoxSource(b.maxX - lip, top, b.minZ, b.maxX, top + 0.8, b.maxZ, { uScale: 2 }));
    const units = 1 + Math.floor(roofRand() * 3);
    for (let k = 0; k < units; k++) {
      const w = 2 + roofRand() * 3, d = 2 + roofRand() * 3;
      const ux = b.minX + 2 + roofRand() * Math.max(0.1, b.maxX - b.minX - 4 - w);
      const uz = b.minZ + 2 + roofRand() * Math.max(0.1, b.maxZ - b.minZ - 4 - d);
      roofB.add(worldBoxSource(ux, top, uz, ux + w, top + 1.2 + roofRand() * 1.6, uz + d, { uScale: 2 }));
    }
  }

  // ---- trees
  const trunkB = new MeshBuilder();
  const canopyB = new MeshBuilder();
  const trunk = cylinderGeometrySource({ radiusTop: 0.12, radiusBottom: 0.18, height: 3.2, radialSegments: 7, capped: false });
  const ball = sphereGeometrySource({ radius: 1, widthSegments: 9, heightSegments: 6 });
  for (const t of plan.trees) {
    const s = t.scale;
    trunkB.add(trunk, chain([s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0], translate(t.x, y + 1.6 * s, t.z)));
    canopyB.add(ball, chain([1.9 * s, 0, 0, 0, 0, 1.7 * s, 0, 0, 0, 0, 1.9 * s, 0], translate(t.x, y + 4.1 * s, t.z)));
    canopyB.add(ball, chain([1.3 * s, 0, 0, 0, 0, 1.2 * s, 0, 0, 0, 0, 1.3 * s, 0], translate(t.x + 0.6 * s, y + 5.2 * s, t.z - 0.3 * s)));
  }

  // ---- signal masts: authored for an approach travelling north into a node at the origin, then
  // turned (meshKit `rotateY(k·π/2)` maps +Z to direction k) and moved to each node.
  const steelB = new MeshBuilder();
  const housingB = new MeshBuilder();
  const pole = cylinderGeometrySource({ radiusTop: 0.11, radiusBottom: 0.14, height: SIGNAL_HEAD_Y + 0.9, radialSegments: 10, capped: true });
  const armLen = SIGNAL_POLE.lateral - SIGNAL_HEAD_LATERAL + 0.9;
  const arm = boxGeometrySource({ width: armLen, height: 0.12, depth: 0.12 });
  const housing = boxGeometrySource({ width: 0.42, height: 1.18, depth: 0.32 });
  const backplate = boxGeometrySource({ width: 0.7, height: 1.42, depth: 0.04 });
  const visor = boxGeometrySource({ width: 0.32, height: 0.03, depth: 0.2 });
  const pedHousing = boxGeometrySource({ width: 0.36, height: 1.0, depth: 0.28 });
  for (let n = 0; n < NODE_COUNT; n++) {
    const cx = nodeX(nodeI(n)), cz = nodeZ(nodeJ(n));
    for (const d of [0, 1, 2, 3] as Dir[]) {
      if (neighbour(n, opposite(d)) < 0) continue;
      const place = chain(rotateY(yawOf(d)), translate(cx, 0, cz));
      const at = (t: ReturnType<typeof translate>): ReturnType<typeof translate> => chain(t, place);
      steelB.add(pole, at(translate(SIGNAL_POLE.lateral, CURB_HEIGHT + (SIGNAL_HEAD_Y + 0.9) / 2, SIGNAL_POLE.along)));
      steelB.add(arm, at(translate(SIGNAL_POLE.lateral - armLen / 2 + 0.1, SIGNAL_HEAD_Y + 0.75, SIGNAL_POLE.along)));
      steelB.add(boxGeometrySource({ width: 0.06, height: 0.2, depth: 0.06 }), at(translate(SIGNAL_HEAD_LATERAL, SIGNAL_HEAD_Y + 0.66, SIGNAL_HEAD_ALONG)));
      housingB.add(housing, at(translate(SIGNAL_HEAD_LATERAL, SIGNAL_HEAD_Y, SIGNAL_HEAD_ALONG)));
      housingB.add(backplate, at(translate(SIGNAL_HEAD_LATERAL, SIGNAL_HEAD_Y, SIGNAL_HEAD_ALONG + 0.17)));
      // A second, pole-mounted head at eye height for the driver stopped at the line.
      housingB.add(pedHousing, at(translate(SIGNAL_POLE.lateral - 0.3, PEDESTAL_HEAD_Y, SIGNAL_POLE.along)));
      for (let k = -1; k <= 1; k++) {
        housingB.add(visor, at(translate(SIGNAL_HEAD_LATERAL, SIGNAL_HEAD_Y + k * SIGNAL_LAMP_SPACING + 0.15, SIGNAL_HEAD_ALONG - 0.25)));
      }
    }
  }

  return {
    sidewalks: sidewalkB.build("city-sidewalks"),
    curbs: curbB.build("city-curbs"),
    whitePaint: whiteB.build("city-white-paint"),
    yellowPaint: yellowB.build("city-yellow-paint"),
    grass: grassB.vertexCount > 0 ? grassB.build("city-grass") : flatRect(0, 0.01, 0, 0.01, -1),
    facades: facadeBs.map((b, k) => (b.vertexCount > 0 ? b.build(`city-facade-${k}`) : flatRect(0, 0.01, 0, 0.01, -1))),
    roofs: roofB.build("city-roofs"),
    trunks: trunkB.build("city-tree-trunks"),
    canopies: canopyB.build("city-tree-canopies"),
    signalSteel: steelB.build("city-signal-steel"),
    signalHousings: housingB.build("city-signal-housings"),
  };
}

/** Eye-height head on the mast pole. */
export const PEDESTAL_HEAD_Y = 3.0;

/**
 * Lamp lenses of one colour for every approach of one axis, at every node: k = 0 red (top),
 * 1 yellow, 2 green. `axis` 0 bakes the N- and S-bound heads, 1 the E- and W-bound ones. The scene
 * swaps the material of each node's lens entity, so lenses are baked per node into one source
 * each and positioned in node-local coordinates (the entity sits on the node centre).
 */
export function signalLensSource(node: number, axis: 0 | 1, k: 0 | 1 | 2): GeometrySource {
  const b = new MeshBuilder();
  const lens = cylinderGeometrySource({ radiusTop: 0.13, radiusBottom: 0.13, height: 0.06, radialSegments: 12, capped: true });
  const small = cylinderGeometrySource({ radiusTop: 0.11, radiusBottom: 0.11, height: 0.06, radialSegments: 10, capped: true });
  // Cylinder axis +Y → +Z (facing the approaching driver once turned to face −d).
  const faceZ: ReturnType<typeof translate> = [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0];
  for (const d of (axis === 0 ? [0, 2] : [1, 3]) as Dir[]) {
    if (neighbour(node, opposite(d)) < 0) continue;
    const place = rotateY(yawOf(d));
    const yHead = SIGNAL_HEAD_Y + (1 - k) * SIGNAL_LAMP_SPACING;
    b.add(lens, chain(faceZ, translate(SIGNAL_HEAD_LATERAL, yHead, SIGNAL_HEAD_ALONG - 0.17), place));
    const yPed = PEDESTAL_HEAD_Y + (1 - k) * 0.29;
    b.add(small, chain(faceZ, translate(SIGNAL_POLE.lateral - 0.3, yPed, SIGNAL_POLE.along - 0.15), place));
  }
  if (b.vertexCount === 0) return flatRect(0, 0.01, 0, 0.01, -1);
  return b.build(`signal-lens-${node}-${axis}-${k}`);
}

// ------------------------------------------------------------------ textures (RGBA8, pure)

function noiseAt(x: number, y: number, seed: number): number {
  let h = Math.imul(x * 374761393 + y * 668265263 + seed * 362437, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Asphalt: mid-grey aggregate speckle (tiles seamlessly). */
export function asphaltPixels(size = 128): Uint8Array {
  const px = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const n = noiseAt(x, y, 7);
      const coarse = noiseAt(x >> 3, y >> 3, 3) * 0.5 + noiseAt((x >> 4) % (size >> 4), (y >> 4) % (size >> 4), 5) * 0.5;
      let v = 82 + coarse * 18 + (n - 0.5) * 24;
      if (n > 0.985) v += 40;
      const i = (y * size + x) * 4;
      px[i] = v; px[i + 1] = v; px[i + 2] = v + 3; px[i + 3] = 255;
    }
  }
  return px;
}

/** Concrete paving: 1 tile = one slab with a dark joint on two edges. */
export function pavingPixels(size = 64): Uint8Array {
  const px = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const n = noiseAt(x, y, 11);
      let v = 178 + (n - 0.5) * 18;
      if (x < 2 || y < 2) v = 120;
      const i = (y * size + x) * 4;
      px[i] = v; px[i + 1] = v - 3; px[i + 2] = v - 8; px[i + 3] = 255;
    }
  }
  return px;
}

/** Grass: green with blade noise. */
export function grassPixels(size = 64): Uint8Array {
  const px = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const n = noiseAt(x, y, 23), m = noiseAt(x >> 2, y >> 2, 29);
      const i = (y * size + x) * 4;
      px[i] = 60 + n * 30; px[i + 1] = 110 + m * 40 + n * 20; px[i + 2] = 45 + n * 15; px[i + 3] = 255;
    }
  }
  return px;
}

/**
 * Facade tile (2 bays × 2 storeys). `curtain` draws a glass curtain wall with thin mullions,
 * otherwise punched windows in a light wall (tinted by the material colour).
 */
export function facadePixels(curtain: boolean, size = 128): Uint8Array {
  const px = new Uint8Array(size * size * 4);
  const half = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const bx = x % half, by = y % half;
      const fx = bx / half, fy = by / half;
      const n = noiseAt(x, y, 41);
      let r: number, g: number, b: number;
      const glass = curtain ? !(fx < 0.04 || fy < 0.06) : fx > 0.18 && fx < 0.82 && fy > 0.22 && fy < 0.84;
      if (glass) {
        // Sky reflection: lighter toward the top of each pane, darker toward the bottom.
        const sky = curtain ? 0.55 + fy * 0.35 : 0.35 + fy * 0.4;
        r = 70 * sky + 20; g = 98 * sky + 26; b = 128 * sky + 36;
        if (!curtain && (Math.abs(fx - 0.5) < 0.012)) { r = g = b = 200; }
      } else {
        const v = curtain ? 150 : 228 + (n - 0.5) * 14;
        r = v; g = v; b = v;
        // Sills under punched windows.
        if (!curtain && fy > 0.18 && fy < 0.22 && fx > 0.15 && fx < 0.85) { r = g = b = 190; }
      }
      const i = (y * size + x) * 4;
      px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = 255;
    }
  }
  return px;
}

/** Black-and-white checker (finish banner / road strip), `cells` squares across. */
export function checkerPixels(cells = 8, size = 128): Uint8Array {
  const px = new Uint8Array(size * size * 4);
  const c = size / cells;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const on = (Math.floor(x / c) + Math.floor(y / c)) % 2 === 0;
      const v = on ? 245 : 18;
      const i = (y * size + x) * 4;
      px[i] = v; px[i + 1] = v; px[i + 2] = v; px[i + 3] = 255;
    }
  }
  return px;
}
