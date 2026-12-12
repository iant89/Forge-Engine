/**
 * @suite examples:cityStreets
 * @group integration
 * @covers examples/src/scenes/cityLayout.ts
 * @covers examples/src/scenes/cityTraffic.ts
 * @covers examples/src/scenes/serviceTruck.ts
 * @covers examples/src/scenes/cityDriveScene.ts
 * @covers engine/src/vehicles/components.ts
 * @covers engine/src/vehicles/system.ts
 * @covers engine/src/vehicles/vehicle.ts
 * @desc City Streets demo: signal phasing, right-hand lane paths and kerbs, traffic that never enters on red / overlaps / blocks the box / turns left across oncoming cars, stops behind the player, the red-light monitor, finish picking, the service truck and car geometry, and the whole scene on the strict mock GPU (driving, building collisions, penalties, finish, leak-free disposal)
 */

export const suite = {
  name: "examples:cityStreets",
  group: "integration",
  covers: [
    "examples/src/scenes/cityLayout.ts",
    "examples/src/scenes/cityTraffic.ts",
    "examples/src/scenes/serviceTruck.ts",
    "examples/src/scenes/cityDriveScene.ts",
    "engine/src/vehicles/components.ts",
    "engine/src/vehicles/system.ts",
    "engine/src/vehicles/vehicle.ts",
  ],
  desc: "City Streets demo: signal phasing, right-hand lane paths and kerbs, traffic that never enters on red / overlaps / blocks the box / turns left across oncoming cars, stops behind the player, the red-light monitor, finish picking, the service truck and car geometry, and the whole scene on the strict mock GPU (driving, building collisions, penalties, finish, leak-free disposal)",
};
import assert from "node:assert/strict";
import { afterEach, finish, group, spyFunction, stubGlobal, test, unstubAllGlobals } from "selrun";
import { Clock, GraphicsDevice, Logger, Profiler, SystemScratch, type Engine, type SystemContext, type TaskScheduler } from "@forge/engine";
import {
  CROSSWALK_FAR,
  CURB_HEIGHT,
  LANE_WIDTH,
  NODE_COUNT,
  PITCH,
  ROAD_HALF,
  SIGNAL_ALL_RED,
  SIGNAL_CYCLE,
  SIGNAL_GREEN,
  SIGNAL_YELLOW,
  SPEED_LIMIT,
  STOP_OFFSET,
  allLinks,
  buildCityGeometry,
  cityHeight,
  junctionPath,
  lanePath,
  linkDir,
  linkFrom,
  linkId,
  linkTo,
  mulberry32,
  nodeIndex,
  nodeX,
  nodeZ,
  onRoad,
  planCity,
  signalAt,
  signalRemaining,
  type Dir,
} from "../../examples/src/scenes/cityLayout.js";
import {
  CityTraffic,
  RedLightMonitor,
  distanceToStopLine,
  insideFinish,
  junctionAt,
  nearestLanePose,
  obbOverlap,
  pickFinish,
  type TrafficCar,
} from "../../examples/src/scenes/cityTraffic.js";
import { buildCarSources, buildServiceTruckSources } from "../../examples/src/scenes/serviceTruck.js";
import { buildCityDriveScene, serviceTruckConfig } from "../../examples/src/scenes/cityDriveScene.js";

const pose = { x: 0, z: 0, yaw: 0 };

/** Two cars' footprints overlap (shrunk by a few cm so touching bumpers in a queue do not count). */
function carsOverlap(a: TrafficCar, b: TrafficCar): boolean {
  return (
    obbOverlap(
      { x: a.x, z: a.z, yaw: a.yaw, halfL: a.length / 2 - 0.15, halfW: a.width / 2 - 0.08 },
      { x: b.x, z: b.z, yaw: b.yaw, halfL: b.length / 2 - 0.15, halfW: b.width / 2 - 0.08 },
    ) !== null
  );
}

/** Put a single car on `link`/`lane` with its front bumper `frontToLine` metres before the stop line. */
function placeCar(traffic: CityTraffic, car: TrafficCar, link: number, lane: number, frontToLine: number, v: number, turn: -1 | 0 | 1 = 0): void {
  car.link = link;
  car.lane = lane;
  car.inJunction = false;
  car.piece = traffic.lane(link, lane);
  car.s = car.piece.length - car.length / 2 - frontToLine;
  car.v = v;
  car.committed = false;
  const d = linkDir(link);
  car.turn = turn;
  car.nextDir = (turn === 0 ? d : turn === 1 ? (d + 1) % 4 : (d + 3) % 4) as Dir;
  car.nextLane = turn === 0 ? lane : turn === 1 ? 1 : 0;
  car.piece.sample(car.s, pose);
  car.x = pose.x;
  car.z = pose.z;
  car.yaw = pose.yaw;
}

/** The first time ≥ t0 at which the signal for `axis` at `node` shows `color`. */
function timeWhen(node: number, axis: 0 | 1, color: "green" | "yellow" | "red", t0 = 0): number {
  for (let t = t0; t < t0 + SIGNAL_CYCLE * 2; t += 0.05) if (signalAt(node, axis, t) === color && signalAt(node, axis, t - 0.05) !== color) return t + 0.01;
  throw new Error("no such phase");
}

group("City layout — signals, lanes and kerbs", () => {
  test("the two axes are never both allowed to go, and each phase ends in yellow then an all-red", () => {
    for (let n = 0; n < NODE_COUNT; n++) {
      let allRed = 0, ns = 0, ew = 0;
      for (let t = 0; t < SIGNAL_CYCLE; t += 0.1) {
        const a = signalAt(n, 0, t), b = signalAt(n, 1, t);
        assert.ok(a === "red" || b === "red", `node ${n} t=${t.toFixed(1)}: ${a} / ${b}`);
        if (a === "red" && b === "red") allRed += 0.1;
        if (a === "green") ns += 0.1;
        if (b === "green") ew += 0.1;
      }
      assert.ok(Math.abs(ns - SIGNAL_GREEN) < 0.3 && Math.abs(ew - SIGNAL_GREEN) < 0.3, "equal greens per axis");
      assert.ok(Math.abs(allRed - 2 * SIGNAL_ALL_RED) < 0.3, "an all-red clearance after each phase");
    }
    // Green → yellow → red order, and the countdown reaches zero exactly at the change.
    const tg = timeWhen(7, 0, "green");
    assert.equal(signalAt(7, 0, tg + SIGNAL_GREEN + 0.1), "yellow");
    assert.equal(signalAt(7, 0, tg + SIGNAL_GREEN + SIGNAL_YELLOW + 0.1), "red");
    assert.ok(Math.abs(signalRemaining(7, 0, tg) - SIGNAL_GREEN) < 0.05);
  });

  test("lane paths keep right and run stop line to stop line", () => {
    const n = nodeIndex(2, 2);
    const north = linkId(n, 0);
    const east = linkId(n, 1);
    for (const lane of [0, 1]) {
      const p = lanePath(north, lane);
      p.sample(0, pose);
      // Northbound traffic is east of the centreline (+X is the driver's right).
      assert.ok(Math.abs(pose.x - (nodeX(2) + (lane + 0.5) * LANE_WIDTH)) < 1e-9);
      assert.ok(Math.abs(pose.z - (nodeZ(2) + STOP_OFFSET)) < 1e-9);
      assert.ok(Math.abs(pose.yaw) < 1e-9, "heading north");
      assert.ok(Math.abs(p.length - (PITCH - 2 * STOP_OFFSET)) < 1e-6);
      const q = lanePath(east, lane);
      q.sample(0, pose);
      assert.ok(pose.z < nodeZ(2), "eastbound traffic is south of the centreline");
      assert.ok(Math.abs(pose.yaw - Math.PI / 2) < 1e-9);
    }
    assert.ok(STOP_OFFSET > CROSSWALK_FAR, "cars stop before the crosswalk");
  });

  test("junction turns end on the exit lane, tight to the right and wide to the left", () => {
    const n = nodeIndex(2, 2);
    const right = junctionPath(n, 0, 1, 1, 1);
    const left = junctionPath(n, 0, 0, 3, 0);
    right.sample(right.length, pose);
    assert.ok(Math.abs(pose.yaw - Math.PI / 2) < 0.02, "right turn exits heading east");
    const exit = lanePath(linkId(n, 1), 1);
    const start = { x: 0, z: 0, yaw: 0 };
    exit.sample(0, start);
    assert.ok(Math.hypot(pose.x - start.x, pose.z - start.z) < 1e-6, "joins the exit lane exactly");
    left.sample(left.length, pose);
    assert.ok(Math.abs(Math.abs(pose.yaw) - Math.PI / 2) < 0.02, "left turn exits heading west");
    assert.ok(right.length < left.length, "right turns are the tighter ones");
  });

  test("asphalt is at 0, sidewalks at kerb height, with a monotonic kerb ramp", () => {
    assert.equal(cityHeight(nodeX(2) + 3, nodeZ(2) + 30), 0);
    assert.equal(cityHeight(nodeX(2) + ROAD_HALF + 2, nodeZ(2) + 30), CURB_HEIGHT);
    let last = 0;
    for (let d = 0; d <= 0.4; d += 0.02) {
      const h = cityHeight(nodeX(2) + ROAD_HALF + d, nodeZ(2) + 30);
      assert.ok(h >= last - 1e-12, "kerb ramp only rises");
      last = h;
    }
    assert.ok(onRoad(nodeX(1), nodeZ(1)), "junction box is road");
    assert.ok(!onRoad(nodeX(1) + PITCH / 2, nodeZ(1) + PITCH / 2), "block centre is not");
  });

  test("the plan is deterministic and nothing solid stands on the asphalt", () => {
    const a = planCity(7), b = planCity(7);
    assert.deepEqual(a.buildings, b.buildings);
    assert.ok(a.buildings.length > 60, `a real downtown (${a.buildings.length} buildings)`);
    for (const s of a.solids) {
      for (const [x, z] of [[s.minX, s.minZ], [s.maxX, s.maxZ], [(s.minX + s.maxX) / 2, (s.minZ + s.maxZ) / 2]]) {
        assert.ok(!onRoad(x!, z!, -0.05), `solid at ${x}, ${z} is off the road`);
      }
    }
    const g = buildCityGeometry(a);
    for (const src of [g.sidewalks, g.whitePaint, g.yellowPaint, g.roofs, g.signalSteel, ...g.facades]) {
      assert.ok(src.positions.every(Number.isFinite), `${src.label} is finite`);
      assert.equal(src.indices!.length % 3, 0);
    }
  });
});

group("City traffic — rules of the road", () => {
  test("a crowded grid runs for 4 minutes: nobody enters on red, nobody overlaps, nobody gridlocks", () => {
    const traffic = new CityTraffic(mulberry32(11));
    traffic.spawn(60);
    assert.equal(traffic.cars.length, 60);
    const stopped = new Array<number>(60).fill(0);
    let longest = 0, distance = 0;
    for (let k = 0; k < 240 * 30; k++) {
      traffic.step(1 / 30);
      for (let i = 0; i < traffic.cars.length; i++) {
        const c = traffic.cars[i]!;
        assert.ok(c.v <= SPEED_LIMIT + 1e-9, "never above the limit");
        distance += c.v / 30;
        stopped[i] = c.v < 0.05 ? stopped[i]! + 1 / 30 : 0;
        longest = Math.max(longest, stopped[i]!);
      }
      if (k % 6 === 0) {
        for (let i = 0; i < traffic.cars.length; i++) {
          for (let j = i + 1; j < traffic.cars.length; j++) assert.ok(!carsOverlap(traffic.cars[i]!, traffic.cars[j]!), `cars ${i} and ${j} overlap at t=${traffic.time.toFixed(1)}`);
        }
      }
    }
    assert.equal(traffic.entries.red, 0, "no junction entry on red");
    assert.ok(traffic.entries.green > 500, `traffic flows (${traffic.entries.green} green entries)`);
    assert.ok(longest < 3 * SIGNAL_CYCLE, `no gridlock (longest stop ${longest.toFixed(0)} s)`);
    assert.ok(distance / 60 / 240 > 2.5, "a realistic average speed with stops");
  });

  test("a car approaching a red light stops with its bumper on the stop line", () => {
    const traffic = new CityTraffic(mulberry32(2));
    traffic.spawn(1);
    const car = traffic.cars[0]!;
    const n = nodeIndex(2, 2);
    const link = linkId(nodeIndex(2, 1), 0); // northbound into node (2, 2)
    traffic.time = timeWhen(n, 0, "red");
    placeCar(traffic, car, link, 1, 45, SPEED_LIMIT);
    // IDM brakes like a driver (≈ 2 m/s²), so from 30 mph at 45 m the stop takes ~9 s; red lasts 20.5 s.
    for (let k = 0; k < 12 * 30; k++) traffic.step(1 / 30);
    assert.equal(signalAt(n, 0, traffic.time), "red", "still red");
    assert.equal(car.hold, "red");
    assert.ok(car.v < 0.05, "stopped");
    const dist = distanceToStopLine(car);
    assert.ok(dist >= -0.1 && dist < 0.8, `bumper at the line (${dist.toFixed(2)} m)`);
    assert.ok(car.braking, "brake lights on while held");
    // Then green: it goes.
    traffic.time = timeWhen(n, 0, "green", traffic.time);
    for (let k = 0; k < 6 * 30; k++) traffic.step(1 / 30);
    assert.ok(car.inJunction || car.link !== link, "proceeds on green");
  });

  test("yellow: stops when it comfortably can, commits when it cannot", () => {
    const n = nodeIndex(2, 2);
    const link = linkId(nodeIndex(2, 1), 0);
    const far = new CityTraffic(mulberry32(3));
    far.spawn(1);
    far.time = timeWhen(n, 0, "yellow");
    placeCar(far, far.cars[0]!, link, 1, 35, 12);
    far.step(1 / 30);
    assert.equal(far.cars[0]!.hold, "yellow", "35 m out at 12 m/s needs ~2 m/s²: stop");
    const near = new CityTraffic(mulberry32(3));
    near.spawn(1);
    near.time = timeWhen(n, 0, "yellow");
    placeCar(near, near.cars[0]!, link, 1, 6, 13);
    near.step(1 / 30);
    assert.equal(near.cars[0]!.hold, "none");
    assert.ok(near.cars[0]!.committed, "6 m out at 13 m/s needs ~14 m/s²: commit and clear");
    for (let k = 0; k < 30; k++) near.step(1 / 30);
    assert.equal(near.entries.red, 0, "entered before the light turned red");
  });

  test("a left turn waits for oncoming traffic, then goes", () => {
    const n = nodeIndex(2, 2);
    const traffic = new CityTraffic(mulberry32(4));
    traffic.spawn(2);
    const [turner, oncoming] = traffic.cars as [TrafficCar, TrafficCar];
    traffic.time = timeWhen(n, 0, "green");
    placeCar(traffic, turner, linkId(nodeIndex(2, 1), 0), 0, 2, 0, -1);
    placeCar(traffic, oncoming, linkId(nodeIndex(2, 3), 2), 0, 40, 12, 0);
    traffic.step(1 / 30);
    assert.equal(turner.hold, "yield", "oncoming car 40 m out at 12 m/s: yield");
    let entered = -1;
    for (let k = 0; k < 10 * 30 && entered < 0; k++) {
      traffic.step(1 / 30);
      if (turner.inJunction) entered = traffic.time;
      assert.ok(!carsOverlap(turner, oncoming));
    }
    assert.ok(entered > 0, "turns once the oncoming car has passed");
    assert.ok(oncoming.inJunction || oncoming.link !== linkId(nodeIndex(2, 3), 2), "the oncoming car went first");
  });

  test("does not enter a junction whose exit lane is full (don't block the box)", () => {
    const n = nodeIndex(2, 2);
    const traffic = new CityTraffic(mulberry32(5));
    traffic.spawn(2);
    const [car, blocker] = traffic.cars as [TrafficCar, TrafficCar];
    traffic.time = timeWhen(n, 0, "green");
    placeCar(traffic, car, linkId(nodeIndex(2, 1), 0), 1, 8, 6);
    // A stopped car right at the start of the exit lane.
    const exit = linkId(n, 0);
    blocker.link = exit;
    blocker.lane = 1;
    blocker.inJunction = false;
    blocker.piece = traffic.lane(exit, 1);
    blocker.s = blocker.length / 2 + 0.5;
    blocker.v = 0;
    blocker.cruise = 0.01;
    blocker.piece.sample(blocker.s, pose);
    blocker.x = pose.x;
    blocker.z = pose.z;
    blocker.yaw = pose.yaw;
    for (let k = 0; k < 4 * 30; k++) traffic.step(1 / 30);
    assert.equal(car.hold, "box");
    assert.ok(!car.inJunction, "waits at the line");
  });

  test("traffic stops behind the player's truck and never rear-ends it", () => {
    const traffic = new CityTraffic(mulberry32(6));
    traffic.spawn(1);
    const car = traffic.cars[0]!;
    const link = linkId(nodeIndex(1, 1), 0);
    placeCar(traffic, car, link, 1, 45, SPEED_LIMIT);
    const p = traffic.lane(link, 1);
    p.sample(p.length - 22, pose);
    traffic.setPlayer({ x: pose.x, z: pose.z, yaw: pose.yaw, speed: 0, halfLength: 3.2, halfWidth: 1.05 });
    traffic.time = timeWhen(nodeIndex(1, 2), 0, "green");
    for (let k = 0; k < 5 * 30; k++) traffic.step(1 / 30);
    assert.ok(car.v < 0.05, "stopped");
    const gap = Math.hypot(pose.x - car.x, pose.z - car.z) - 3.2 - car.length / 2;
    assert.ok(gap > 0.5 && gap < 5, `keeps a gap behind the truck (${gap.toFixed(2)} m)`);
  });

  test("indicators come on before a turn, on the correct side", () => {
    const traffic = new CityTraffic(mulberry32(7));
    traffic.spawn(1);
    const car = traffic.cars[0]!;
    placeCar(traffic, car, linkId(nodeIndex(1, 1), 0), 1, 45, 10, 1);
    assert.equal(CityTraffic.indicator(car), 0, "not yet, 45 m out");
    placeCar(traffic, car, linkId(nodeIndex(1, 1), 0), 1, 20, 10, 1);
    assert.equal(CityTraffic.indicator(car), 1, "right indicator 20 m out");
    placeCar(traffic, car, linkId(nodeIndex(1, 1), 0), 0, 20, 10, -1);
    assert.equal(CityTraffic.indicator(car), -1);
  });
});

group("City rules for the player", () => {
  test("the red-light monitor counts entering on red, not on yellow or green, and not from a corner", () => {
    const n = nodeIndex(2, 2);
    const cx = nodeX(2), cz = nodeZ(2);
    const m = new RedLightMonitor();
    const tRed = timeWhen(n, 0, "red");
    assert.equal(m.update(cx + 3, cz - ROAD_HALF - 1, 0, 8, tRed), null, "outside the box");
    const e = m.update(cx + 3, cz - ROAD_HALF + 0.5, 0, 8, tRed);
    assert.deepEqual(e, { node: n, dir: 0, color: "red" });
    assert.equal(m.violations, 1);
    assert.equal(m.update(cx + 3, cz, 0, 8, tRed), null, "only on entry");
    m.update(cx + 3, cz + ROAD_HALF + 1, 0, 8, tRed);
    const tYellow = timeWhen(n, 0, "yellow");
    assert.equal(m.update(cx + 3, cz - ROAD_HALF - 1, 0, 8, tYellow), null);
    assert.equal(m.update(cx + 3, cz - ROAD_HALF + 0.5, 0, 8, tYellow)?.color, "yellow");
    assert.equal(m.violations, 1, "yellow is legal");
    assert.equal(junctionAt(cx + PITCH / 2, cz), -1);
  });

  test("the finish is far from the start, and the gate spans the street", () => {
    const rand = mulberry32(99);
    for (let k = 0; k < 20; k++) {
      const f = pickFinish(rand, nodeX(0) + 5, nodeZ(0) + 30);
      assert.ok(Math.abs(f.x - nodeX(0) - 5) + Math.abs(f.z - nodeZ(0) - 30) >= 220);
      assert.ok(onRoad(f.x, f.z), "on a street");
      const d = linkDir(f.link);
      const lateral = d === 0 ? { x: 1, z: 0 } : { x: 0, z: -1 };
      assert.ok(insideFinish(f, f.x + lateral.x * 6, f.z + lateral.z * 6), "kerb lane counts");
      assert.ok(!insideFinish(f, f.x + (d === 1 ? 4 : 0), f.z + (d === 0 ? 4 : 0)), "4 m past is not the gate");
    }
  });

  test("OBB overlap pushes boxes apart along the shallowest axis", () => {
    const o = obbOverlap({ x: 0, z: 0, yaw: 0, halfL: 2, halfW: 1 }, { x: 1.8, z: 0, yaw: 0, halfL: 2, halfW: 1 });
    assert.ok(o && Math.abs(o.nx + 1) < 1e-9 && Math.abs(o.depth - 0.2) < 1e-9);
    assert.equal(obbOverlap({ x: 0, z: 0, yaw: 0.7, halfL: 2, halfW: 1 }, { x: 5, z: 0, yaw: 0, halfL: 1, halfW: 1 }), null);
    const lane = nearestLanePose(nodeX(1) + 30, nodeZ(1) + 31, 0);
    assert.ok(onRoad(lane.x, lane.z), "reset lands on a lane");
  });
});

group("City vehicles — geometry and the truck model", () => {
  test("the service truck is finite, sized like a HD crew cab, and its livery stays on the body sides", () => {
    const cfg = serviceTruckConfig();
    const t = buildServiceTruckSources({ wheelbase: cfg.wheelbase, track: cfg.track, wheelRadius: cfg.wheelRadius, hubDrop: 0.25, cgToFront: cfg.cgToFront });
    for (const src of [...Object.values(t.body), t.decal, t.wheel.tyre, t.wheel.rim, t.wheel.lugs]) {
      assert.ok(src.positions.length > 0 && src.positions.every(Number.isFinite), `${src.label} finite`);
    }
    assert.ok(t.dims.length > 6.2 && t.dims.length < 6.8, `length ${t.dims.length.toFixed(2)} m`);
    const p = t.decal.positions, uv = t.decal.uvs!;
    for (let i = 0; i < p.length; i += 3) {
      assert.ok(Math.abs(Math.abs(p[i]!) - (t.dims.halfWidth + 0.004)) < 1e-6, "decal sits just proud of the body side");
      assert.ok(p[i + 1]! >= t.dims.decalBand.yMin - 1e-6 && p[i + 1]! <= t.dims.decalBand.yMax + 1e-6);
    }
    for (let i = 0; i < uv.length; i += 2) {
      assert.ok(uv[i]! >= -1e-6 && uv[i]! <= 1 + 1e-6);
      const right = p[(i / 2) * 3]! > 0;
      assert.ok(right ? uv[i + 1]! <= 0.5 + 1e-6 : uv[i + 1]! >= 0.5 - 1e-6, "right side samples the top half of the atlas, left the bottom");
    }
  });

  test("the default truck carries 3.5× the triangles of the detail-1 build", () => {
    const cfg = serviceTruckConfig();
    const spec = { wheelbase: cfg.wheelbase, track: cfg.track, wheelRadius: cfg.wheelRadius, hubDrop: 0.25, cgToFront: cfg.cgToFront };
    const count = (detail?: number): number => {
      const t = buildServiceTruckSources(detail === undefined ? spec : { ...spec, detail });
      const tris = (src: { indices?: ArrayLike<number> | null }): number => src.indices!.length / 3;
      const body = Object.values(t.body).reduce((n, src) => n + tris(src), 0) + tris(t.decal);
      return body + 4 * (tris(t.wheel.tyre) + tris(t.wheel.rim) + tris(t.wheel.lugs));
    };
    const base = count(1);
    const ratio = count() / base;
    assert.ok(ratio > 3.4 && ratio < 3.6, `default detail is ${ratio.toFixed(2)}× the detail-1 build (${base} triangles)`);
  });

  test("every traffic car kind builds", () => {
    for (const kind of [0, 1, 2, 3] as const) {
      const c = buildCarSources(kind);
      for (const src of Object.values(c)) assert.ok(src.positions.length > 0 && src.positions.every(Number.isFinite), `${src.label}`);
    }
  });
});

// ------------------------------------------------------------------ whole scene on the mock GPU

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  unstubAllGlobals();
});

async function fixture() {
  const windowStub = new EventTarget();
  stubGlobal("window", windowStub);
  stubGlobal("document", { getElementById: () => null });
  stubGlobal("fetch", spyFunction(() => new Promise<Response>(() => {})));
  const gpu = await GraphicsDevice.create({ forceMock: true });
  const engine = { gpu, tasks: undefined as unknown as TaskScheduler } as Engine;
  const handle = buildCityDriveScene(engine, { deviceTier: "low", seed: 1234, traffic: 12 });
  const scene = handle.scene;
  scene.attachToEngine(engine);
  const context = {
    world: scene.world, clock: new Clock(), dt: 1 / 60, fixedDt: 1 / 60, fixedSteps: 1, alpha: 0, elapsed: 0, frame: 0,
    logger: new Logger(), profiler: new Profiler(), services: { get: () => undefined, engineConfig: {} }, scratch: new SystemScratch(),
  } satisfies SystemContext;
  cleanups.push(async () => {
    handle.dispose?.();
    await gpu.dispose();
    assert.deepEqual(gpu.mock.outstanding.buffers, [], "every buffer is released");
    assert.deepEqual(gpu.mock.outstanding.textures, [], "every texture is released");
  });
  const tick = (count = 1): void => {
    for (let i = 0; i < count; i++) {
      context.frame++;
      context.elapsed += context.dt;
      handle.update(context.dt);
      scene.update(context, context.dt);
    }
  };
  const key = (type: "keydown" | "keyup", code: string): void => {
    windowStub.dispatchEvent(Object.assign(new Event(type), { code, repeat: false }));
  };
  return { handle, tick, key };
}

group("City Streets scene (mock GPU)", () => {
  test("builds, starts the timer on throttle and drives up the avenue", async () => {
    const { handle, tick, key } = await fixture();
    tick(5);
    const s0 = handle.snapshot();
    assert.equal(s0.running, false);
    assert.equal(s0.cars, 12);
    assert.ok(s0.buildings > 60);
    assert.equal(s0.livery, false, "no canvas in Node: the scene builds without the livery");
    key("keydown", "KeyW");
    tick(180);
    key("keyup", "KeyW");
    const s1 = handle.snapshot();
    assert.ok(s1.running, "timer running");
    assert.ok(s1.speedKph > 25, `accelerating (${s1.speedKph.toFixed(0)} km/h)`);
    assert.ok(s1.z > s0.z + 15, "moved north");
    assert.match(handle.overlay!(), /CITY STREETS/);
  });

  test("S at a standstill selects reverse and backs up", async () => {
    const { handle, tick, key } = await fixture();
    handle.setTrafficPaused(true);
    tick(5);
    const z0 = handle.snapshot().z;
    key("keydown", "KeyS");
    tick(120);
    key("keyup", "KeyS");
    assert.ok(handle.snapshot().z < z0 - 1, "rolled backwards");
  });

  test("a building stops the truck and costs a collision", async () => {
    const { handle, tick, key } = await fixture();
    handle.setTrafficPaused(true);
    // Mid-block on the kerb lane heading east, then turn hard right into the block face.
    const x = nodeX(1) + 30, z = nodeZ(1) - 5.25;
    handle.placeTruck(x, z, Math.PI);
    tick(2);
    key("keydown", "KeyW");
    tick(60);
    key("keydown", "KeyA");
    tick(240);
    key("keyup", "KeyA");
    key("keyup", "KeyW");
    const s = handle.snapshot();
    assert.ok(s.collisions >= 1, "hit the frontage");
    assert.ok(s.penalties >= 2, "collision penalty");
    // Never inside a building footprint.
    const plan = planCity(7);
    for (const b of plan.buildings) assert.ok(!(s.x > b.minX + 0.5 && s.x < b.maxX - 0.5 && s.z > b.minZ + 0.5 && s.z < b.maxZ - 0.5), "not inside a building");
  });

  test("running a red light adds the penalty, and reaching the gate finishes the run", async () => {
    const { handle, tick, key } = await fixture();
    handle.setTrafficPaused(true);
    // Find when the first northbound junction ahead of the start is red, and roll into it.
    const n = nodeIndex(0, 1);
    const t = handle.traffic.time;
    let red = -1;
    for (let dt = 0; dt < SIGNAL_CYCLE; dt += 0.1) if (signalAt(n, 0, t + dt) === "red" && signalAt(n, 0, t + dt + 3) === "red") { red = dt; break; }
    handle.traffic.time = t + red;
    handle.placeTruck(nodeX(0) + 5.25, nodeZ(1) - 18, 0);
    key("keydown", "KeyW");
    tick(150);
    key("keyup", "KeyW");
    const s = handle.snapshot();
    assert.equal(s.redLights, 1, "one red light run");
    assert.ok(s.penalties >= 5);
    // Teleport onto the gate.
    handle.placeTruck(s.finish.x, s.finish.z, 0);
    tick(3);
    assert.equal(handle.snapshot().finished, true);
    handle.newRun(5);
    const fresh = handle.snapshot();
    assert.equal(fresh.finished, false);
    assert.equal(fresh.penalties, 0);
  });
});

// Keep the link helpers referenced (they are part of the layout's public shape used by the scene).
void allLinks;
void linkFrom;
void linkTo;

await finish();
