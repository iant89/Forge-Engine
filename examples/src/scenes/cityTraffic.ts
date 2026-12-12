/**
 * City Streets traffic: kinematic AI cars that drive the lane graph of `cityLayout.ts` and obey the
 * rules of the road, plus the player's red-light monitor, the finish-line picker and the 2D collision
 * solve the scene uses for the truck. Pure (no GPU, no scene): the whole traffic model is unit-tested.
 *
 * Each car follows one {@link PathPiece} at a time — a lane from stop line to stop line, then a
 * junction path to the next street — and its speed comes from the Intelligent Driver Model (IDM):
 * free-road acceleration toward its cruise speed, reduced by the gap to whatever is ahead. "Ahead"
 * is found by probing points along the car's own path (this piece and the next), so a car turning
 * left sees the car on the street it is turning into, not the parked one beside it.
 *
 * Rules every car follows, each a virtual stop at the stop line (front bumper on the line):
 * - Red: stop. Yellow: stop if it can at ≤ 3.5 m/s², otherwise commit and clear the junction.
 * - Do not enter a junction unless the exit lane has room for the whole car (no blocking the box).
 * - Left turns yield to oncoming straight/right traffic that is close or already in the junction.
 * - Slow to a turning speed before and through turns; never exceed the posted limit.
 * - The player's truck is an obstacle like any car: traffic stops behind it and never hits it from behind.
 * Brake lights and turn indicators are outputs of the same state, so what the player sees is the rule.
 */

import {
  CITY_COLS,
  CITY_ROWS,
  DIRS,
  LANES,
  PITCH,
  nodeIndex,
  ROAD_HALF,
  SPEED_LIMIT,
  allLinks,
  axisOf,
  junctionPath,
  lanePath,
  laneOffset,
  leftOf,
  linkDir,
  linkExists,
  linkFrom,
  linkId,
  linkTo,
  neighbour,
  nodeI,
  nodeJ,
  nodeX,
  nodeZ,
  opposite,
  rightOf,
  signalAt,
  type Dir,
  type PathPiece,
  type SignalColor,
} from "./cityLayout.js";

/** IDM parameters (m, s). */
export const IDM = { aMax: 1.8, comfortDecel: 2.6, maxDecel: 8, minGap: 2.2, headway: 1.3 } as const;
/** Turn speeds (m/s): right turns are tighter than lefts. */
export const TURN_SPEED = { right: 5.5, left: 7.5 } as const;
/** The hardest deceleration a car will use to stop for a yellow; beyond it the car commits. */
export const YELLOW_STOP_DECEL = 3.5;

export type CarKind = 0 | 1 | 2 | 3;
/** Footprint per kind: sedan, SUV, hatchback, van. */
export const CAR_DIMS: ReadonlyArray<{ length: number; width: number }> = [
  { length: 4.8, width: 1.86 },
  { length: 4.95, width: 2.0 },
  { length: 4.1, width: 1.8 },
  { length: 5.6, width: 2.08 },
];

/** Why a car is holding at its stop line (diagnostics and tests). */
export type HoldReason = "none" | "red" | "yellow" | "box" | "yield";

export interface TrafficCar {
  readonly id: number;
  readonly kind: CarKind;
  readonly color: number;
  readonly length: number;
  readonly width: number;
  /** The street being driven (when `inJunction`, the one just left). */
  link: number;
  lane: number;
  inJunction: boolean;
  piece: PathPiece;
  /** Arc length of the car's centre along `piece`. */
  s: number;
  v: number;
  accel: number;
  /** Own cruise speed (a fraction of the limit). */
  cruise: number;
  /** Exit chosen for the next junction: direction, lane and turn (−1 left, 0 straight, 1 right). */
  nextDir: Dir;
  nextLane: number;
  turn: -1 | 0 | 1;
  /** Ran the yellow (decided it could not stop): no longer stops for this junction's signal. */
  committed: boolean;
  hold: HoldReason;
  /** World pose. */
  x: number;
  z: number;
  yaw: number;
  braking: boolean;
  /** Seconds spent stopped in a junction behind another car (deadlock guard). */
  stuck: number;
}

/** The player's truck as the traffic sees it. */
export interface PlayerAgent {
  x: number;
  z: number;
  yaw: number;
  speed: number;
  halfLength: number;
  halfWidth: number;
}

interface Agent {
  id: number;
  x: number;
  z: number;
  yaw: number;
  v: number;
  halfL: number;
  halfW: number;
  inJunction: boolean;
}

const PROBE_STEP = 1.5;

/** Distance from the car's front bumper to the stop line it is approaching (Infinity in a junction). */
export function distanceToStopLine(car: TrafficCar): number {
  return car.inJunction ? Infinity : car.piece.length - car.s - car.length / 2;
}

export class CityTraffic {
  readonly cars: TrafficCar[] = [];
  /** Simulation clock (s): the signals run on it. */
  time = 0;
  /** Count of junction entries per signal colour seen by the car's own axis (tests assert red stays 0). */
  readonly entries = { green: 0, yellow: 0, red: 0 };
  private player: PlayerAgent | null = null;
  private readonly laneCache = new Map<number, PathPiece>();
  private readonly junctionCache = new Map<number, PathPiece>();
  private readonly rand: () => number;
  private readonly pose = { x: 0, z: 0, yaw: 0 };
  private readonly agents: Agent[] = [];
  private readonly leaders: number[] = [];

  constructor(rand: () => number, startTime = 0) {
    this.rand = rand;
    this.time = startTime;
  }

  lane(link: number, lane: number): PathPiece {
    const key = link * LANES + lane;
    let p = this.laneCache.get(key);
    if (!p) {
      p = lanePath(link, lane);
      this.laneCache.set(key, p);
    }
    return p;
  }

  junction(node: number, inDir: Dir, inLane: number, outDir: Dir, outLane: number): PathPiece {
    const key = (((node * 4 + inDir) * LANES + inLane) * 4 + outDir) * LANES + outLane;
    let p = this.junctionCache.get(key);
    if (!p) {
      p = junctionPath(node, inDir, inLane, outDir, outLane);
      this.junctionCache.set(key, p);
    }
    return p;
  }

  setPlayer(player: PlayerAgent | null): void {
    this.player = player;
  }

  /** Place `count` cars on random lanes, spaced out and clear of `avoid` (the truck's spawn). */
  spawn(count: number, avoid: { x: number; z: number; radius: number } | null = null): void {
    const links = allLinks();
    let attempts = 0;
    while (this.cars.length < count && attempts < count * 60) {
      attempts++;
      const link = links[Math.floor(this.rand() * links.length)]!;
      const lane = Math.floor(this.rand() * LANES);
      const piece = this.lane(link, lane);
      const kindRoll = this.rand();
      const kind: CarKind = kindRoll < 0.42 ? 0 : kindRoll < 0.72 ? 1 : kindRoll < 0.9 ? 2 : 3;
      const dims = CAR_DIMS[kind]!;
      const s = dims.length + this.rand() * (piece.length - dims.length * 2 - 4);
      piece.sample(s, this.pose);
      if (avoid && Math.hypot(this.pose.x - avoid.x, this.pose.z - avoid.z) < avoid.radius) continue;
      const crowded = this.cars.some((c) => !c.inJunction && c.link === link && c.lane === lane && Math.abs(c.s - s) < (c.length + dims.length) / 2 + 9);
      if (crowded) continue;
      const car: TrafficCar = {
        id: this.cars.length,
        kind,
        color: Math.floor(this.rand() * 1000),
        length: dims.length,
        width: dims.width,
        link,
        lane,
        inJunction: false,
        piece,
        s,
        v: 0,
        accel: 0,
        cruise: SPEED_LIMIT * (0.82 + this.rand() * 0.18),
        nextDir: linkDir(link),
        nextLane: lane,
        turn: 0,
        committed: false,
        hold: "none",
        x: this.pose.x,
        z: this.pose.z,
        yaw: this.pose.yaw,
        braking: false,
        stuck: 0,
      };
      this.planTurn(car);
      this.cars.push(car);
    }
  }

  /** Choose the exit at the end of the car's current street: kerb lane straight/right, inner lane straight/left. */
  private planTurn(car: TrafficCar): void {
    const d = linkDir(car.link);
    const node = linkTo(car.link);
    type Option = { dir: Dir; lane: number; turn: -1 | 0 | 1; weight: number };
    const all: Option[] = [];
    const add = (dir: Dir, turn: -1 | 0 | 1, weight: number, keepLane = false): void => {
      if (neighbour(node, dir) < 0) return;
      const lane = turn === 0 || keepLane ? car.lane : turn === 1 ? LANES - 1 : 0;
      all.push({ dir, lane, turn, weight });
    };
    add(d, 0, 0.62);
    if (car.lane === LANES - 1) add(rightOf(d), 1, 0.38);
    if (car.lane === 0) add(leftOf(d), -1, 0.38);
    if (all.length === 0) {
      // Edge of the grid with no lane-appropriate exit: a forced turn, taken as a dual turn lane
      // (each lane keeps its own lane through the turn, so neighbours never cross).
      add(rightOf(d), 1, 1, true);
      add(leftOf(d), -1, 1, true);
    }
    let total = 0;
    for (const o of all) total += o.weight;
    let roll = this.rand() * total;
    let pick = all[all.length - 1]!;
    for (const o of all) {
      roll -= o.weight;
      if (roll <= 0) {
        pick = o;
        break;
      }
    }
    car.nextDir = pick.dir;
    car.nextLane = pick.lane;
    car.turn = pick.turn;
    car.committed = false;
  }

  /** The piece after the current one (for probing ahead), or null at the end of the plan. */
  private nextPiece(car: TrafficCar): PathPiece | null {
    if (!car.inJunction) return this.junction(linkTo(car.link), linkDir(car.link), car.lane, car.nextDir, car.nextLane);
    const next = linkId(linkTo(car.link), car.nextDir);
    return linkExists(next) ? this.lane(next, car.nextLane) : null;
  }

  /** Free space (m) at the start of `link`/`lane`: how far the rearmost car there has driven in. */
  entryRoom(link: number, lane: number, exclude: TrafficCar | null = null): number {
    let room = Infinity;
    for (const c of this.cars) {
      if (c === exclude) continue;
      if (!c.inJunction && c.link === link && c.lane === lane) room = Math.min(room, c.s - c.length / 2);
      // A car already inside the junction heading for the same lane will occupy its start.
      if (c.inJunction && linkId(linkTo(c.link), c.nextDir) === link && c.nextLane === lane) room = Math.min(room, 0);
    }
    const p = this.player;
    if (p) {
      const piece = this.lane(link, lane);
      piece.sample(0, this.pose);
      const fx = Math.sin(this.pose.yaw), fz = Math.cos(this.pose.yaw);
      const dx = p.x - this.pose.x, dz = p.z - this.pose.z;
      const along = dx * fx + dz * fz, lat = dx * fz - dz * fx;
      if (Math.abs(lat) < 2.6 && along > -p.halfLength && along < piece.length) room = Math.min(room, along - p.halfLength);
    }
    return room;
  }

  /** Is oncoming traffic in the way of a left turn by `car` at its junction? */
  private oncomingConflict(car: TrafficCar): boolean {
    const d = linkDir(car.link);
    const node = linkTo(car.link);
    const from = neighbour(node, d);
    const oncomingLink = from >= 0 ? linkId(from, opposite(d)) : -1;
    const oncomingGreen = signalAt(node, axisOf(d), this.time) !== "red";
    for (const c of this.cars) {
      if (c === car || c.turn === -1) continue;
      if (c.inJunction && linkTo(c.link) === node && linkDir(c.link) === opposite(d)) return true;
      if (!c.inJunction && c.link === oncomingLink && oncomingGreen) {
        // Judge the gap in time, not distance: a turn from rest takes ~5 s to clear the oncoming lanes.
        const dist = distanceToStopLine(c);
        if (dist < 4 || (c.v > 0.5 && dist < 14) || (c.v > 1 && dist / c.v < 6)) return true;
      }
    }
    return false;
  }

  /** Is a car from the opposite approach turning left across this car's junction right now? */
  private leftTurnerCrossing(car: TrafficCar): boolean {
    const d = linkDir(car.link);
    const node = linkTo(car.link);
    for (const c of this.cars) {
      if (c !== car && c.inJunction && c.turn === -1 && linkTo(c.link) === node && linkDir(c.link) === opposite(d) && c.s < c.piece.length * 0.85) return true;
    }
    return false;
  }

  /** Why the car must hold at its stop line right now, given its front-bumper distance to the line. */
  private holdReason(car: TrafficCar, dist: number): HoldReason {
    if (car.inJunction || dist < -0.3) return "none";
    const node = linkTo(car.link);
    const color = signalAt(node, axisOf(linkDir(car.link)), this.time);
    if (!car.committed) {
      if (color === "red") return "red";
      if (color === "yellow") {
        const needed = (car.v * car.v) / (2 * Math.max(0.5, dist));
        if (needed <= YELLOW_STOP_DECEL || car.v < 2) return "yellow";
        car.committed = true;
      }
    }
    if (car.committed) return "none";
    if (dist < 26 && car.turn !== -1 && this.leftTurnerCrossing(car)) {
      // Oncoming left-turner already in the junction: let it clear (unless we could not stop anyway).
      if ((car.v * car.v) / (2 * Math.max(0.5, dist)) <= IDM.maxDecel * 0.6) return "yield";
    }
    if (dist < 18) {
      const exit = linkId(node, car.nextDir);
      if (this.entryRoom(exit, car.nextLane, car) < car.length + IDM.minGap + 1) return "box";
      if (car.turn === -1 && this.oncomingConflict(car)) return "yield";
    }
    return "none";
  }

  /** IDM acceleration toward `v0` with a leader `gap` metres ahead moving at `vLead`. */
  static idm(v: number, v0: number, gap: number, vLead: number): number {
    const free = 1 - Math.pow(Math.max(0, v) / Math.max(0.1, v0), 4);
    if (!Number.isFinite(gap)) return IDM.aMax * free;
    const sStar = IDM.minGap + Math.max(0, v * IDM.headway + (v * (v - vLead)) / (2 * Math.sqrt(IDM.aMax * IDM.comfortDecel)));
    const g = Math.max(0.05, gap);
    return Math.max(-IDM.maxDecel, IDM.aMax * (free - (sStar / g) * (sStar / g)));
  }

  /**
   * The nearest agent on the car's path ahead: probe points along this piece and the next, and
   * test each against every nearby agent's footprint. Returns the index into `agents` and the gap
   * (front bumper to the probe that touched), or −1.
   */
  private probe(index: number, ignore: number): { leader: number; gap: number; vLead: number } {
    const car = this.cars[index]!;
    const agents = this.agents;
    const look = Math.min(48, Math.max(14, car.v * 3.2 + 10));
    const next = this.nextPiece(car);
    // Candidates: agents within reach of the probe fan.
    const reach = look + car.length;
    const near: number[] = [];
    for (let k = 0; k < agents.length; k++) {
      if (k === index || k === ignore) continue;
      const a = agents[k]!;
      const dx = a.x - car.x, dz = a.z - car.z;
      if (dx * dx + dz * dz < reach * reach) near.push(k);
    }
    if (near.length === 0) return { leader: -1, gap: Infinity, vLead: 0 };
    const halfL = car.length / 2;
    const halfW = car.width / 2 * 0.92;
    for (let d = halfL * 0.5; d <= halfL + look; d += PROBE_STEP) {
      let s = car.s + d;
      let piece: PathPiece | null = car.piece;
      if (s > piece.length) {
        s -= piece.length;
        piece = next;
        if (!piece) break;
        if (s > piece.length) break;
      }
      piece.sample(s, this.pose);
      const px = this.pose.x, pz = this.pose.z;
      for (const k of near) {
        const a = agents[k]!;
        const fx = Math.sin(a.yaw), fz = Math.cos(a.yaw);
        const dx = px - a.x, dz = pz - a.z;
        const along = dx * fx + dz * fz;
        const lat = dx * fz - dz * fx;
        if (Math.abs(along) < a.halfL + 0.25 && Math.abs(lat) < a.halfW + halfW) {
          const vLead = a.v * Math.cos(a.yaw - this.pose.yaw);
          return { leader: k, gap: Math.max(0, d - halfL), vLead };
        }
      }
    }
    return { leader: -1, gap: Infinity, vLead: 0 };
  }

  /** Advance the traffic by `dt` seconds (sub-stepped to ≤ 1/30 s). */
  step(dt: number): void {
    const n = Math.max(1, Math.ceil(dt / (1 / 30)));
    const h = dt / n;
    for (let k = 0; k < n; k++) this.stepOnce(h);
  }

  private stepOnce(dt: number): void {
    this.time += dt;
    const cars = this.cars;
    // Agent table: cars first (index = car index), then the player.
    const agents = this.agents;
    agents.length = 0;
    for (const c of cars) agents.push({ id: c.id, x: c.x, z: c.z, yaw: c.yaw, v: c.v, halfL: c.length / 2, halfW: c.width / 2, inJunction: c.inJunction });
    const playerIndex = this.player ? agents.length : -1;
    if (this.player) {
      const p = this.player;
      agents.push({ id: -1, x: p.x, z: p.z, yaw: p.yaw, v: Math.max(0, p.speed), halfL: p.halfLength, halfW: p.halfWidth, inJunction: false });
    }

    // Pass 1: leaders. Pass 2: break mutual waits inside junctions (the higher id yields).
    const leaders = this.leaders;
    leaders.length = cars.length;
    const probes = cars.map((_, i) => this.probe(i, -1));
    for (let i = 0; i < cars.length; i++) leaders[i] = probes[i]!.leader;
    for (let i = 0; i < cars.length; i++) {
      const j = leaders[i]!;
      if (j < 0 || j >= cars.length || leaders[j] !== i) continue;
      if (cars[i]!.id < cars[j]!.id) probes[i] = this.probe(i, j);
    }

    for (let i = 0; i < cars.length; i++) {
      const car = cars[i]!;
      const probe = probes[i]!;
      // Cruise speed, reduced ahead of and through turns.
      let v0 = car.cruise;
      const turnSpeed = car.turn === 1 ? TURN_SPEED.right : car.turn === -1 ? TURN_SPEED.left : car.cruise;
      const dist = distanceToStopLine(car);
      if (car.inJunction) v0 = Math.min(v0, turnSpeed);
      else if (car.turn !== 0) v0 = Math.min(v0, Math.sqrt(turnSpeed * turnSpeed + 2 * 1.6 * Math.max(0, dist)));

      let a = CityTraffic.idm(car.v, v0, probe.gap, probe.vLead);
      // Deadlock guard: stuck in a junction behind another car for 6 s, creep through (cars only, never the player).
      if (car.inJunction && car.v < 0.2 && probe.leader >= 0 && probe.leader !== playerIndex) car.stuck += dt;
      else car.stuck = 0;
      if (car.stuck > 6) a = Math.max(a, 0.6);

      car.hold = this.holdReason(car, dist);
      if (car.hold !== "none") {
        // The stop line is a stationary leader: IDM's own min gap is folded out so the bumper reaches the line.
        a = Math.min(a, CityTraffic.idm(car.v, v0, dist + IDM.minGap - 0.3, 0));
      }
      car.accel = a;
      car.v = Math.max(0, Math.min(SPEED_LIMIT, car.v + a * dt));
      let ds = car.v * dt;
      if (car.hold !== "none" && dist >= -0.3) {
        // Never roll over a line the car is holding at (integration overshoot).
        ds = Math.min(ds, Math.max(0, dist + 0.05));
        if (ds <= 1e-4 && car.v < 0.5) car.v = 0;
      }
      this.advance(car, ds);
      car.braking = car.accel < -0.7 || (car.v < 0.4 && (car.hold !== "none" || probe.leader >= 0));
    }
  }

  /** Move a car `ds` metres along its plan, crossing into junctions and onto new streets. */
  private advance(car: TrafficCar, ds: number): void {
    car.s += ds;
    while (car.s > car.piece.length) {
      car.s -= car.piece.length;
      if (!car.inJunction) {
        const node = linkTo(car.link);
        this.entries[signalAt(node, axisOf(linkDir(car.link)), this.time) as SignalColor]++;
        car.piece = this.junction(node, linkDir(car.link), car.lane, car.nextDir, car.nextLane);
        car.inJunction = true;
      } else {
        car.link = linkId(linkTo(car.link), car.nextDir);
        car.lane = car.nextLane;
        car.piece = this.lane(car.link, car.lane);
        car.inJunction = false;
        this.planTurn(car);
      }
    }
    car.piece.sample(car.s, this.pose);
    car.x = this.pose.x;
    car.z = this.pose.z;
    car.yaw = this.pose.yaw;
  }

  /** Turn indicator side for a car right now: −1 left, 1 right, 0 off (on from 30 m before a turn). */
  static indicator(car: TrafficCar): -1 | 0 | 1 {
    if (car.turn === 0) return 0;
    return car.inJunction || distanceToStopLine(car) < 30 ? car.turn : 0;
  }
}

// ------------------------------------------------------------------ player rules

export interface RedLightEvent {
  node: number;
  dir: Dir;
  color: SignalColor;
}

/**
 * Watches the truck's front bumper enter junction boxes and reports the colour of the light that
 * faced it. Entering on red is a violation; on yellow it is legal (it reports it anyway).
 */
export class RedLightMonitor {
  private inside = -1;
  violations = 0;

  /** Feed the front-bumper position and the travel direction (velocity); returns an event on entry. */
  update(fx: number, fz: number, vx: number, vz: number, time: number): RedLightEvent | null {
    const node = junctionAt(fx, fz);
    if (node === this.inside) return null;
    this.inside = node;
    if (node < 0 || Math.hypot(vx, vz) < 0.3) return null;
    const dir: Dir = Math.abs(vx) > Math.abs(vz) ? (vx > 0 ? 1 : 3) : vz > 0 ? 0 : 2;
    // Only an entry from the street counts (not cutting across a corner sidewalk).
    const cx = nodeX(nodeI(node)), cz = nodeZ(nodeJ(node));
    const lateral = dir % 2 === 0 ? fx - cx : fz - cz;
    if (Math.abs(lateral) > ROAD_HALF) return null;
    if (neighbour(node, opposite(dir)) < 0) return null;
    const color = signalAt(node, axisOf(dir), time);
    if (color === "red") this.violations++;
    return { node, dir, color };
  }

  reset(): void {
    this.inside = -1;
    this.violations = 0;
  }
}

/** The node whose junction box contains (x, z), or −1. */
export function junctionAt(x: number, z: number): number {
  const i = Math.round(x / PITCH + (CITY_COLS - 1) / 2);
  const j = Math.round(z / PITCH + (CITY_ROWS - 1) / 2);
  if (i < 0 || j < 0 || i >= CITY_COLS || j >= CITY_ROWS) return -1;
  if (Math.abs(x - nodeX(i)) > ROAD_HALF || Math.abs(z - nodeZ(j)) > ROAD_HALF) return -1;
  return nodeIndex(i, j);
}

// ------------------------------------------------------------------ finish line

export interface FinishLine {
  /** The street (an N- or E-bound link id; the line spans both directions). */
  link: number;
  x: number;
  z: number;
  /** Yaw of the street axis. */
  yaw: number;
}

/** A random mid-block finish line at least `minDistance` (Manhattan) from `start`. */
export function pickFinish(rand: () => number, startX: number, startZ: number, minDistance = 220): FinishLine {
  const candidates = allLinks().filter((l) => linkDir(l) <= 1);
  for (let attempt = 0; attempt < 200; attempt++) {
    const link = candidates[Math.floor(rand() * candidates.length)]!;
    const a = linkFrom(link), b = linkTo(link);
    const x = (nodeX(nodeI(a)) + nodeX(nodeI(b))) / 2;
    const z = (nodeZ(nodeJ(a)) + nodeZ(nodeJ(b))) / 2;
    if (Math.abs(x - startX) + Math.abs(z - startZ) >= minDistance || attempt === 199) {
      return { link, x, z, yaw: linkDir(link) === 0 ? 0 : Math.PI / 2 };
    }
  }
  throw new Error("unreachable");
}

/** Has a point at (x, z) crossed into the finish gate (±2.5 m of the line, anywhere across the street)? */
export function insideFinish(finish: FinishLine, x: number, z: number): boolean {
  const d = DIRS[linkDir(finish.link)]!;
  const along = (x - finish.x) * d.x + (z - finish.z) * d.z;
  const lat = (x - finish.x) * d.z - (z - finish.z) * d.x;
  return Math.abs(along) < 2.5 && Math.abs(lat) < ROAD_HALF + 0.5;
}

/** Nearest lane pose to (x, z) heading roughly along `yaw` — where "reset" puts a stuck truck. */
export function nearestLanePose(x: number, z: number, yaw: number): { x: number; z: number; yaw: number } {
  let best = { x, z, yaw, d: Infinity };
  const pose = { x: 0, z: 0, yaw: 0 };
  for (const link of allLinks()) {
    const piece = lanePath(link, LANES - 1);
    const heading = linkDir(link) * (Math.PI / 2);
    const align = Math.cos(heading - yaw);
    for (let s = 4; s < piece.length - 4; s += 4) {
      piece.sample(s, pose);
      const d = Math.hypot(pose.x - x, pose.z - z) + (align < 0 ? 12 : 0);
      if (d < best.d) best = { x: pose.x, z: pose.z, yaw: heading, d };
    }
  }
  return { x: best.x, z: best.z, yaw: best.yaw };
}

// ------------------------------------------------------------------ collisions (2D OBB)

export interface Obb {
  x: number;
  z: number;
  yaw: number;
  /** Half extent along the box's forward (+Z at yaw 0). */
  halfL: number;
  /** Half extent along its right (+X at yaw 0). */
  halfW: number;
}

/**
 * Separating-axis test for two 2D oriented boxes. Returns the minimum translation that pushes `a`
 * out of `b` (unit normal from b toward a, and the depth), or null when they do not overlap.
 */
export function obbOverlap(a: Obb, b: Obb): { nx: number; nz: number; depth: number } | null {
  const axes = [
    [Math.sin(a.yaw), Math.cos(a.yaw)],
    [Math.cos(a.yaw), -Math.sin(a.yaw)],
    [Math.sin(b.yaw), Math.cos(b.yaw)],
    [Math.cos(b.yaw), -Math.sin(b.yaw)],
  ] as const;
  const dx = a.x - b.x, dz = a.z - b.z;
  let best = Infinity, bnx = 0, bnz = 0;
  const radius = (o: Obb, ax: number, az: number): number =>
    o.halfL * Math.abs(Math.sin(o.yaw) * ax + Math.cos(o.yaw) * az) + o.halfW * Math.abs(Math.cos(o.yaw) * ax - Math.sin(o.yaw) * az);
  for (const [ax, az] of axes) {
    const dist = dx * ax + dz * az;
    const overlap = radius(a, ax, az) + radius(b, ax, az) - Math.abs(dist);
    if (overlap <= 0) return null;
    if (overlap < best) {
      best = overlap;
      const sign = dist >= 0 ? 1 : -1;
      bnx = ax * sign;
      bnz = az * sign;
    }
  }
  return { nx: bnx, nz: bnz, depth: best };
}

/** An axis-aligned solid as an {@link Obb}. */
export function aabbObb(s: { minX: number; maxX: number; minZ: number; maxZ: number }): Obb {
  return { x: (s.minX + s.maxX) / 2, z: (s.minZ + s.maxZ) / 2, yaw: 0, halfL: (s.maxZ - s.minZ) / 2, halfW: (s.maxX - s.minX) / 2 };
}

/** Lane centre lateral offsets, exported for the scene's spawn and the tests. */
export const LANE_OFFSETS = Array.from({ length: LANES }, (_, k) => laneOffset(k));
