/**
 * City Streets (`?scene=city`): drive the tyre-service pickup through a signalised downtown grid to a
 * randomly placed finish line while AI traffic obeys the rules of the road around you.
 *
 * Built from reusable pieces:
 * - `cityLayout.ts` — street grid, lanes, signal timing (one controller per junction), kerbs, lots,
 *   and every static mesh (roads, paint, sidewalks, buildings, trees, signal masts).
 * - `cityTraffic.ts` — the IDM traffic model with the signal / yellow / box / left-turn rules, the
 *   player's red-light monitor, finish-line picking and the 2D collision solve.
 * - `serviceTruck.ts` — the player truck (after the user's photo) and the traffic car bodies.
 * - The engine `Vehicle` / `VehicleSystem` raycast pickup, stepped once by the system; this file only
 *   writes `vehicle.input` and, after a collision, pushes the chassis out of what it hit.
 *
 * Gameplay: a run timer starts on the first throttle; running a red light adds 5 s and a collision 2 s;
 * the finish gate (checkered arch + green beacon) is picked at random at least 220 m away; N starts a
 * new run to a new finish, R puts the truck back in the nearest lane. The minimap (M) shows the
 * streets, the traffic, the signals at each junction and the finish.
 *
 * DOM pieces (the livery canvas, minimap and banner) are created here and removed in `dispose()`;
 * without a `document` (unit tests) they are skipped and the scene still builds.
 */

import {
  Camera,
  DayNightCycle,
  EngineModel,
  Geometry,
  Light,
  Material,
  Quat,
  Renderable,
  Scene,
  Texture,
  Transmission,
  Vec3,
  Vehicle,
  VehicleAudio,
  VehicleComponent,
  VehicleSystem,
  createVehicleConfig,
  tierValue,
  type DeviceTier,
  type Engine,
  type Entity,
  type GeometrySource,
  type GroundQuery,
  type GroundSample,
} from "@forge/engine";
import type { DemoSceneHandle } from "./cubesScene.js";
import { attachVehicleTouch } from "../controls/vehicleTouch.js";
import {
  CITY_COLS,
  CITY_ROWS,
  CURB_HEIGHT,
  GRID_MAX_X,
  GRID_MAX_Z,
  GRID_MIN_X,
  GRID_MIN_Z,
  NODE_COUNT,
  PERIMETER_DEPTH,
  ROAD_HALF,
  SIDEWALK,
  SPEED_LIMIT,
  asphaltPixels,
  buildCityGeometry,
  checkerPixels,
  cityHeight,
  facadePixels,
  grassPixels,
  mulberry32,
  neighbour,
  nodeI,
  nodeJ,
  nodeX,
  nodeZ,
  opposite,
  pavingPixels,
  planCity,
  signalAt,
  signalLensSource,
  worldBoxSource,
  type Dir,
  type SignalColor,
} from "./cityLayout.js";
import {
  CityTraffic,
  RedLightMonitor,
  aabbObb,
  insideFinish,
  nearestLanePose,
  obbOverlap,
  pickFinish,
  type FinishLine,
  type Obb,
} from "./cityTraffic.js";
import { CAR_COLORS, buildCarSources, buildServiceTruckSources, type ServiceTruckDims } from "./serviceTruck.js";

export type CityCameraMode = "chase" | "cab" | "orbit" | "free";

export interface CitySceneOptions {
  deviceTier?: DeviceTier;
  /** Seed for the traffic and the finish placement (`?seed=`); random when omitted. */
  seed?: number;
  /** Number of AI cars (default by tier). */
  traffic?: number;
}

export interface CitySnapshot {
  time: number;
  running: boolean;
  finished: boolean;
  runTime: number;
  penalties: number;
  redLights: number;
  collisions: number;
  finish: { x: number; z: number };
  distanceToFinish: number;
  speedKph: number;
  x: number;
  z: number;
  yaw: number;
  cameraMode: CityCameraMode;
  cars: number;
  carsHoldingRed: number;
  trafficEntries: { green: number; yellow: number; red: number };
  buildings: number;
  livery: boolean;
}

export interface CitySceneHandle extends DemoSceneHandle {
  snapshot(): CitySnapshot;
  /** Place the truck at (x, z) facing `yaw`, at rest. */
  placeTruck(x: number, z: number, yaw: number): void;
  /** New run: a fresh finish line (seeded when given), timer and penalties reset. */
  newRun(seed?: number): void;
  setCameraMode(mode: CityCameraMode): void;
  /** Screenshot hook: a fixed free camera. */
  lookAt(eye: [number, number, number], target: [number, number, number]): void;
  /** Freeze/unfreeze the traffic and signals (deterministic screenshots). */
  setTrafficPaused(paused: boolean): void;
  readonly traffic: CityTraffic;
}

/** Driver input ramps (1/s), as in the off-road scene: keys are digital, the truck should not dart. */
const STEER_RATE = 3.2;
const STEER_RETURN = 5.5;
const THROTTLE_RISE = 3.5;
const THROTTLE_FALL = 8;
const BRAKE_RISE = 7;
const BRAKE_FALL = 10;
const RED_LIGHT_PENALTY = 5;
const COLLISION_PENALTY = 2;

const approach = (current: number, target: number, maxStep: number): number => {
  const delta = target - current;
  return Math.abs(delta) <= maxStep ? target : current + Math.sign(delta) * maxStep;
};

const fmtTime = (t: number): string => {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
};

/** The pickup's vehicle model: ≈3.4 t, 3.94 m wheelbase, a torquey diesel on a six-speed. Tuned for 0–100 km/h ≈ 8 s. */
export function serviceTruckConfig(): ReturnType<typeof createVehicleConfig> {
  const peak = 1050;
  return createVehicleConfig({
    mass: 3400,
    wheelbase: 3.94,
    track: 1.75,
    wheelRadius: 0.42,
    cgHeight: 0.82,
    cgToFront: 1.75,
    inertiaYaw: 3400 * 1.6,
    mu: 1.0,
    layout: "rwd",
    maxSteerAngle: 0.62,
    suspensionRest: 0.32,
    suspensionTravel: 0.16,
    maxBrakeTorque: 9000,
    handbrakeTorque: 7000,
    parkingBrakeTorque: 12000,
    rollingResistance: 0.015,
    aero: { rho: 1.225, dragCoefficient: 0.48, liftCoefficient: 0.05, frontalArea: 3.6 },
    engine: new EngineModel({
      peakTorque: peak,
      inertia: 0.5,
      idleRpm: 700,
      redlineRpm: 4400,
      frictionTorque: 30,
      // Diesel: torque builds fast off idle, holds flat, then falls away past 3200 rpm.
      torqueCurve: (rpm) => peak * Math.max(0.45, Math.min(1, 0.55 + (rpm - 700) / 1400)) * (rpm > 3200 ? Math.max(0.5, 1 - (rpm - 3200) / 2400) : 1),
    }),
    transmission: new Transmission({ ratios: [3.6, 2.2, 1.55, 1.18, 0.88, 0.68], reverseRatio: 3.3, finalDrive: 3.42, upshiftRpm: 3300, downshiftRpm: 1400 }),
  });
}

/** Flat-world ground query over the city height function (asphalt 0, kerbs ramp up to the sidewalk). */
export function cityGround(): GroundQuery {
  const e = 0.05;
  return {
    sample(x: number, z: number, out: GroundSample): void {
      const h = cityHeight(x, z);
      out.height = h;
      const dx = (cityHeight(x + e, z) - cityHeight(x - e, z)) / (2 * e);
      const dz = (cityHeight(x, z + e) - cityHeight(x, z - e)) / (2 * e);
      const inv = 1 / Math.hypot(dx, 1, dz);
      out.nx = -dx * inv;
      out.ny = inv;
      out.nz = -dz * inv;
    },
  };
}

/**
 * Draw the truck's livery into a 2048 × 1024 atlas on a canvas (browser only). Top half: the right
 * side (rear at u = 0); bottom half: the left side (front at u = 0), so the lettering reads correctly
 * on both. Returns RGBA bytes, or null without a 2D canvas.
 */
export function drawLiveryPixels(dims: ServiceTruckDims, width = 2048, height = 1024): Uint8Array | null {
  if (typeof document === "undefined" || typeof document.createElement !== "function") return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const { zMin, zMax, yMin, yMax } = dims.decalBand;
  const L = dims.landmarks;
  const half = height / 2;
  for (const side of ["right", "left"] as const) {
    ctx.save();
    ctx.translate(0, side === "right" ? 0 : half);
    ctx.beginPath();
    ctx.rect(0, 0, width, half);
    ctx.clip();
    // Body-frame helpers: z (m, chassis frame) → x pixels as seen from this side; y (m) → rows.
    const px = (z: number): number => {
      const f = (z - zMin) / (zMax - zMin);
      return (side === "right" ? f : 1 - f) * width;
    };
    const py = (y: number): number => ((yMax - y) / (yMax - yMin)) * half;
    const g = dims.groundY;
    // ---- flag wrap: canton at the rear door, stripes sweeping back over the bed side.
    ctx.save();
    if (side === "left") {
      ctx.translate(width, 0);
      ctx.scale(-1, 1);
    }
    const fx = (z: number): number => ((z - zMin) / (zMax - zMin)) * width;
    const leading = L.cabRear + 0.7; // the flag's swept leading edge, on the rear door
    const wave = (t: number, z: number): number => g + 0.5 + t * 0.95 + 0.07 * Math.sin((z - leading) * 2.1);
    const stripes = 9;
    const flagTop = (z: number): number => wave(1, z) - (z > L.cabRear ? (z - L.cabRear) * 0.45 : 0);
    const clipFlag = (): void => {
      ctx.beginPath();
      ctx.moveTo(fx(zMin - 0.1), py(g + 0.3));
      for (let z = zMin - 0.1; z <= leading; z += 0.05) ctx.lineTo(fx(z), py(flagTop(z)));
      // Leading edge swept forward at the bottom (the wrap's diagonal cut).
      ctx.lineTo(fx(leading + 0.55), py(g + 0.55));
      ctx.lineTo(fx(leading + 0.55), py(g + 0.3));
      ctx.closePath();
    };
    ctx.save();
    clipFlag();
    ctx.clip();
    for (let k = 0; k < stripes; k++) {
      ctx.beginPath();
      const t0 = k / stripes, t1 = (k + 1) / stripes;
      for (let z = zMin - 0.2; z <= leading + 0.8; z += 0.05) ctx.lineTo(fx(z), py(wave(t1, z)));
      for (let z = leading + 0.8; z >= zMin - 0.2; z -= 0.05) ctx.lineTo(fx(z), py(wave(t0, z)));
      ctx.closePath();
      ctx.fillStyle = k % 2 === 0 ? "#c8102e" : "#f4f4f4";
      ctx.fill();
    }
    // Canton: navy field with staggered stars, toward the leading edge (the photo's rear door).
    ctx.beginPath();
    const cz0 = leading - 1.05;
    for (let z = cz0; z <= leading + 0.8; z += 0.05) ctx.lineTo(fx(z), py(wave(1.02, z)));
    for (let z = leading + 0.8; z >= cz0; z -= 0.05) ctx.lineTo(fx(z), py(wave(0.0, z) - 0.05));
    ctx.closePath();
    ctx.fillStyle = "#13265c";
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    for (let r = 0; r < 6; r++) {
      for (let c = 0; c < 9; c++) {
        const z = cz0 + 0.12 + c * 0.13 + (r % 2) * 0.065;
        const y = wave(0.12 + r * 0.15, z);
        star(ctx, fx(z), py(y), 9);
      }
    }
    ctx.restore();
    ctx.restore();

    // ---- lettering (never mirrored).
    const centre = (z0: number, z1: number): number => (px(z0) + px(z1)) / 2;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    // Phone number along the top of the bed side.
    ctx.font = "italic 900 54px Arial, Helvetica, sans-serif";
    ctx.lineWidth = 8;
    ctx.strokeStyle = "#ffffff";
    ctx.fillStyle = "#d0101e";
    const bedMid = centre(zMin + 0.15, L.cabRear - 0.25);
    ctx.strokeText("866-932-4699", bedMid, py(g + 1.27));
    ctx.fillText("866-932-4699", bedMid, py(g + 1.27));
    // Rear door: the tyre-dealer badge (white tile, black type, red swoosh).
    const badgeX = centre(L.cabRear + 0.15, L.bPillar - 0.1);
    const badgeY = py(g + 1.2);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(badgeX - 130, badgeY - 46, 260, 92);
    ctx.fillStyle = "#111111";
    ctx.font = "900 48px Arial Black, Arial, Helvetica, sans-serif";
    ctx.fillText("BEST ONE", badgeX, badgeY - 8);
    ctx.font = "italic 700 20px Arial, Helvetica, sans-serif";
    ctx.fillText("TIRE & SERVICE", badgeX, badgeY + 28);
    ctx.strokeStyle = "#d0101e";
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(badgeX - 120, badgeY + 42);
    ctx.quadraticCurveTo(badgeX, badgeY + 30, badgeX + 120, badgeY + 42);
    ctx.stroke();
    // Front door: the shop name, big red italic with a white keyline, model badge under it.
    const doorX = centre(L.bPillar + 0.08, L.cowl - 0.1);
    ctx.font = "italic 900 96px Arial Black, Arial, Helvetica, sans-serif";
    ctx.lineWidth = 12;
    ctx.strokeStyle = "#ffffff";
    ctx.strokeText("S&S TIRE", doorX, py(g + 1.17));
    ctx.fillStyle = "#d0101e";
    ctx.fillText("S&S TIRE", doorX, py(g + 1.17));
    ctx.fillStyle = "#555a60";
    ctx.font = "italic 700 30px Arial, Helvetica, sans-serif";
    ctx.fillText("2500 HD", doorX + 110, py(g + 1.03));
    ctx.restore();
  }
  return new Uint8Array(ctx.getImageData(0, 0, width, height).data.buffer);
}

function star(ctx: CanvasRenderingContext2D, x: number, y: number, r: number): void {
  ctx.beginPath();
  for (let k = 0; k < 10; k++) {
    const a = -Math.PI / 2 + (k * Math.PI) / 5;
    const rr = k % 2 === 0 ? r : r * 0.42;
    ctx.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
  }
  ctx.closePath();
  ctx.fill();
}

export function buildCityDriveScene(engine: Engine, options: CitySceneOptions = {}): CitySceneHandle {
  const tier: DeviceTier = options.deviceTier ?? "high";
  const seed = options.seed ?? Math.floor(Math.random() * 0xffffffff);
  const scene = new Scene({ name: "city-streets" });
  scene.settings.hdr = true;
  scene.settings.exposure = 1.0;
  scene.settings.bloom.enabled = tier !== "low";
  scene.settings.shadow.enabled = true;
  scene.settings.shadow.distance = tierValue(tier, { low: 60, medium: 80, high: 100 });
  scene.settings.shadow.cascades = tierValue(tier, { low: 2, medium: 3, high: 4 });
  scene.settings.shadow.mapSize = tierValue(tier, { low: 1024, medium: 2048, high: 2048 });
  scene.setSky({ quality: tier === "low" ? "low" : "medium" });

  const geometries: Geometry[] = [];
  const materials: Material[] = [];
  const textures: Texture[] = [];
  const geo = (src: GeometrySource): Geometry => {
    const g = Geometry.create(engine.gpu, src);
    geometries.push(g);
    return g;
  };
  const mat = <T extends Material>(m: T): T => {
    materials.push(m);
    return m;
  };
  const tex = (size: number, pixels: Uint8Array, label: string, height = size): Texture => {
    const t = Texture.fromRgba8(engine.gpu, size, height, pixels, { label, srgb: true, mipmaps: true });
    textures.push(t);
    return t;
  };
  const add = (name: string, geometry: Geometry, material: Material, castShadow = false, parent: Entity | null = null, at = new Vec3()): Entity => {
    const e = scene.createTransformedEntity(name, at);
    if (parent) {
      parent.addChild(e);
      e.transform.position = at;
    }
    const r = new Renderable();
    r.geometry = geometry;
    r.material = material;
    r.castShadow = castShadow;
    r.receiveShadow = true;
    scene.world.addComponent(e.id, r);
    return e;
  };

  // ------------------------------------------------------------------ static city
  const plan = planCity(7);
  const city = buildCityGeometry(plan);
  const asphaltTex = tex(128, asphaltPixels(128), "asphalt");
  const pavingTex = tex(64, pavingPixels(64), "paving");
  const grassTex = tex(64, grassPixels(64), "grass");
  const punchedTex = tex(128, facadePixels(false, 128), "facade-punched");
  const curtainTex = tex(128, facadePixels(true, 128), "facade-curtain");
  const checkerTex = tex(128, checkerPixels(8, 128), "checker");

  const outer = SIDEWALK + PERIMETER_DEPTH + 60;
  const ground = worldBoxSource(GRID_MIN_X - outer, -0.02, GRID_MIN_Z - outer, GRID_MAX_X + outer, 0, GRID_MAX_Z + outer, { sides: false, uScale: 7 });
  const asphalt = mat(new Material({ label: "asphalt", color: 0xffffff, roughness: 0.92, metallic: 0 }));
  asphalt.setMaps({ albedo: asphaltTex });
  add("ground", geo(ground), asphalt);
  const paving = mat(new Material({ label: "sidewalk", color: 0xffffff, roughness: 0.85, metallic: 0 }));
  paving.setMaps({ albedo: pavingTex });
  add("sidewalks", geo(city.sidewalks), paving);
  add("curbs", geo(city.curbs), mat(new Material({ label: "kerb", color: 0x9c9a94, roughness: 0.8 })));
  add("white paint", geo(city.whitePaint), mat(new Material({ label: "white road paint", color: 0xe8e8e2, roughness: 0.6 })));
  add("yellow paint", geo(city.yellowPaint), mat(new Material({ label: "yellow road paint", color: 0xe0b020, roughness: 0.6 })));
  const grass = mat(new Material({ label: "park grass", color: 0xffffff, roughness: 0.95 }));
  grass.setMaps({ albedo: grassTex });
  add("parks", geo(city.grass), grass);
  const facadeTints = [0xe8dccb, 0xb5643f, 0xc9c7c0, 0x8e9aa6, 0x9fb7cc];
  city.facades.forEach((src, k) => {
    const m = mat(new Material({ label: `facade ${k}`, color: facadeTints[k]!, roughness: k === 4 ? 0.25 : 0.8, metallic: k === 4 ? 0.35 : 0 }));
    m.setMaps({ albedo: k === 4 ? curtainTex : punchedTex });
    add(`buildings ${k}`, geo(src), m, true);
  });
  add("roofs", geo(city.roofs), mat(new Material({ label: "roof", color: 0x55575b, roughness: 0.9 })), true);
  add("tree trunks", geo(city.trunks), mat(new Material({ label: "bark", color: 0x5a4330, roughness: 0.95 })), true);
  add("tree canopies", geo(city.canopies), mat(new Material({ label: "leaves", color: 0x3f6b2e, roughness: 0.9 })), true);
  add("signal masts", geo(city.signalSteel), mat(new Material({ label: "signal steel", color: 0x3b4146, roughness: 0.5, metallic: 0.6 })), true);
  add("signal housings", geo(city.signalHousings), mat(new Material({ label: "signal housing", color: 0x15171a, roughness: 0.6 })), true);

  // ------------------------------------------------------------------ signal lamps
  // One entity per node × axis × colour, sitting on the node centre; lens sources are node-local and
  // depend only on which approaches exist, so geometry is shared between nodes with the same shape.
  const lampOn: Record<SignalColor, Material> = {
    red: mat(Material.emissive(0xff2a1a, 5, { label: "signal red lit" })),
    yellow: mat(Material.emissive(0xffb21a, 5, { label: "signal yellow lit" })),
    green: mat(Material.emissive(0x2cff8a, 5, { label: "signal green lit" })),
  };
  const lampOff: Record<SignalColor, Material> = {
    red: mat(new Material({ label: "signal red off", color: 0x3a0d0b, roughness: 0.3 })),
    yellow: mat(new Material({ label: "signal yellow off", color: 0x3a2a0b, roughness: 0.3 })),
    green: mat(new Material({ label: "signal green off", color: 0x0b3320, roughness: 0.3 })),
  };
  const COLORS: SignalColor[] = ["red", "yellow", "green"];
  const lensCache = new Map<string, Geometry>();
  const lamps: Array<{ node: number; axis: 0 | 1; renderables: Renderable[]; shown: SignalColor | null }> = [];
  for (let n = 0; n < NODE_COUNT; n++) {
    for (const axis of [0, 1] as const) {
      const dirs = (axis === 0 ? [0, 2] : [1, 3]) as Dir[];
      const shape = dirs.map((d) => (neighbour(n, opposite(d)) >= 0 ? 1 : 0)).join("");
      if (shape === "00") continue;
      const renderables: Renderable[] = [];
      COLORS.forEach((color, k) => {
        const key = `${axis}-${k}-${shape}`;
        let g = lensCache.get(key);
        if (!g) {
          g = geo(signalLensSource(n, axis, k as 0 | 1 | 2));
          lensCache.set(key, g);
        }
        const e = add(`signal ${n} ${axis} ${color}`, g, lampOff[color], false, null, new Vec3(nodeX(nodeI(n)), 0, nodeZ(nodeJ(n))));
        renderables.push(e.require(Renderable));
      });
      lamps.push({ node: n, axis, renderables, shown: null });
    }
  }
  const updateLamps = (t: number): void => {
    for (const lamp of lamps) {
      const c = signalAt(lamp.node, lamp.axis, t);
      if (c === lamp.shown) continue;
      lamp.shown = c;
      COLORS.forEach((color, k) => {
        lamp.renderables[k]!.material = color === c ? lampOn[color] : lampOff[color];
      });
    }
  };

  // ------------------------------------------------------------------ the truck
  scene.world.registerSystem(new VehicleSystem());
  const groundQ = cityGround();
  const vehicle = new Vehicle(serviceTruckConfig());
  // Kerb lane of the westmost avenue, heading north, mid-block.
  const startPose = { x: nodeX(0) + 5.25, z: nodeZ(0) + 30, yaw: 0 };
  vehicle.position.set(startPose.x, 0, startPose.z);
  vehicle.yaw = startPose.yaw;
  vehicle.placeOnGround(groundQ);
  vehicle.selectGear(1);

  const staticCompression = (vehicle.config.mass * vehicle.config.gravity) / (vehicle.wheels.length * vehicle.config.springRate);
  const truck = buildServiceTruckSources({
    wheelbase: vehicle.config.wheelbase,
    track: vehicle.config.track,
    wheelRadius: vehicle.config.wheelRadius,
    hubDrop: vehicle.config.suspensionRest - staticCompression,
    cgToFront: vehicle.config.cgToFront,
  });
  const truckRoot = scene.createTransformedEntity("service truck", vehicle.position.clone());
  const tpart = (name: string, src: GeometrySource, m: Material, shadow = true): Entity => add(name, geo(src), m, shadow, truckRoot);
  const whitePaint = mat(new Material({ label: "truck white", color: 0xf4f5f3, roughness: 0.3, metallic: 0.05 }));
  tpart("truck paint", truck.body.paint, whitePaint);
  tpart("truck glass", truck.body.glass, mat(new Material({ label: "tinted glass", color: 0x0b1116, roughness: 0.06, metallic: 0.45 })), false);
  tpart("truck trim", truck.body.trim, mat(new Material({ label: "black trim", color: 0x111214, roughness: 0.6 })));
  tpart("truck chrome", truck.body.chrome, mat(new Material({ label: "chrome", color: 0xd4d8dc, roughness: 0.12, metallic: 1 })));
  tpart("truck underbody", truck.body.underbody, mat(new Material({ label: "underbody", color: 0x0d0e0f, roughness: 0.95 })), false);
  tpart("truck headlamps", truck.body.headlamps, mat(Material.emissive(0xfff4dc, 1.4, { label: "headlamp" })), false);
  const tailLampMat = mat(Material.emissive(0xff2414, 0.6, { label: "truck tail lamp" }));
  tpart("truck tail lamps", truck.body.tailLamps, tailLampMat, false);
  tpart("truck amber", truck.body.amber, mat(Material.emissive(0xffa020, 0.8, { label: "amber marker" })), false);
  const plate = mat(new Material({ label: "diamond plate", color: 0xc9ced3, roughness: 0.3, metallic: 0.9, tiling: [5, 3] }));
  plate.setMaps({ albedo: tex(64, diamondPlatePixels(64), "diamond-plate") });
  tpart("truck toolboxes", truck.body.diamondPlate, plate);
  tpart("truck red equipment", truck.body.equipmentRed, mat(new Material({ label: "equipment red", color: 0xb5121b, roughness: 0.35, metallic: 0.2 })));
  tpart("truck rack", truck.body.rack, mat(new Material({ label: "rack black", color: 0x1a1b1d, roughness: 0.45, metallic: 0.5 })));
  tpart("truck dome", truck.body.dome, mat(new Material({ label: "dome", color: 0xf2f2f2, roughness: 0.4 })), false);
  tpart("truck bed liner", truck.body.bedLiner, mat(new Material({ label: "bed liner", color: 0x1c1d1f, roughness: 0.95 })), false);
  const liveryPixels = drawLiveryPixels(truck.dims);
  if (liveryPixels) {
    const livery = mat(new Material({ label: "truck livery", color: 0xffffff, roughness: 0.32, metallic: 0.04 }));
    livery.setMaps({ albedo: tex(2048, liveryPixels, "truck-livery", 1024) });
    livery.alphaTest = 0.5;
    tpart("truck livery", truck.decal, livery, false);
  }
  const tyreMat = mat(new Material({ label: "tyre", color: 0x1b1c1e, roughness: 0.92 }));
  const rimMat = mat(new Material({ label: "black wheel", color: 0x202124, roughness: 0.35, metallic: 0.6 }));
  const lugMat = mat(new Material({ label: "lug nuts", color: 0x9aa0a6, roughness: 0.3, metallic: 0.9 }));
  const wheelGeos: Array<[Geometry, Material]> = [[geo(truck.wheel.tyre), tyreMat], [geo(truck.wheel.rim), rimMat], [geo(truck.wheel.lugs), lugMat]];
  const wheelEntities: Entity[] = [];
  for (let i = 0; i < vehicle.wheels.length; i++) {
    const wheel = scene.createTransformedEntity(`truck wheel ${i}`, vehicle.position.clone());
    for (const [g, m] of wheelGeos) {
      const child = add(`truck wheel ${i} part`, g, m, true, wheel);
      if (vehicle.wheels[i]!.x < 0) child.transform.rotation = new Quat().setAxisAngle(new Vec3(0, 1, 0), Math.PI);
    }
    wheelEntities.push(wheel);
  }
  const vehicleComponent = new VehicleComponent(vehicle, groundQ);
  vehicleComponent.wheelEntities = wheelEntities.map((e) => e.id);
  truckRoot.add(vehicleComponent);
  const truckHalfL = (truck.dims.frontZ + 0.2 - (truck.dims.tailZ - 0.25)) / 2;
  const truckCentreZ = (truck.dims.frontZ + 0.2 + truck.dims.tailZ - 0.25) / 2;
  const truckHalfW = truck.dims.halfWidth + 0.03;

  // ------------------------------------------------------------------ traffic
  const rand = mulberry32(seed);
  const traffic = new CityTraffic(rand, rand() * 60);
  traffic.spawn(options.traffic ?? tierValue(tier, { low: 30, medium: 45, high: 60 }), { x: startPose.x, z: startPose.z, radius: 30 });
  const carGeos = ([0, 1, 2, 3] as const).map((kind) => {
    const s = buildCarSources(kind);
    return {
      paint: geo(s.paint), glass: geo(s.glass), trim: geo(s.trim), wheels: geo(s.wheels),
      head: geo(s.headlamps), brake: geo(s.brakeLamps), left: geo(s.indicatorLeft), right: geo(s.indicatorRight),
    };
  });
  const carPaints = CAR_COLORS.map((c, k) => mat(new Material({ label: `car paint ${k}`, color: c, roughness: 0.32, metallic: 0.25 })));
  const carGlass = mat(new Material({ label: "car glass", color: 0x10161c, roughness: 0.08, metallic: 0.4 }));
  const carTrim = mat(new Material({ label: "car trim", color: 0x18191b, roughness: 0.6 }));
  const carTyre = mat(new Material({ label: "car tyre", color: 0x151618, roughness: 0.9 }));
  const carHead = mat(Material.emissive(0xfff4e0, 0.9, { label: "car headlamp" }));
  const brakeOn = mat(Material.emissive(0xff1a0a, 4.5, { label: "brake lit" }));
  const brakeOff = mat(Material.emissive(0xff1a0a, 0.35, { label: "tail lamp" }));
  const indOn = mat(Material.emissive(0xffa015, 5, { label: "indicator lit" }));
  const indOff = mat(new Material({ label: "indicator off", color: 0x6b4a1a, roughness: 0.35 }));
  const carViews = traffic.cars.map((car) => {
    const g = carGeos[car.kind]!;
    const root = scene.createTransformedEntity(`car ${car.id}`, new Vec3(car.x, 0, car.z));
    add("paint", g.paint, carPaints[car.color % carPaints.length]!, true, root);
    add("glass", g.glass, carGlass, false, root);
    add("trim", g.trim, carTrim, false, root);
    add("wheels", g.wheels, carTyre, false, root);
    add("headlamps", g.head, carHead, false, root);
    const brake = add("brake lamps", g.brake, brakeOff, false, root).require(Renderable);
    const left = add("indicator left", g.left, indOff, false, root).require(Renderable);
    const right = add("indicator right", g.right, indOff, false, root).require(Renderable);
    return { root, brake, left, right };
  });
  const carPos = new Vec3();
  const carRot = new Quat();
  const syncCars = (): void => {
    const blink = Math.floor(traffic.time * 2.6) % 2 === 0;
    traffic.cars.forEach((car, k) => {
      const view = carViews[k]!;
      view.root.transform.position = carPos.set(car.x, 0, car.z);
      view.root.transform.rotation = carRot.setEulerComponents(0, car.yaw, 0);
      const brake = car.braking ? brakeOn : brakeOff;
      if (view.brake.material !== brake) view.brake.material = brake;
      const ind = CityTraffic.indicator(car);
      const l = ind === -1 && blink ? indOn : indOff;
      const r = ind === 1 && blink ? indOn : indOff;
      if (view.left.material !== l) view.left.material = l;
      if (view.right.material !== r) view.right.material = r;
    });
  };

  // ------------------------------------------------------------------ finish gate
  const finishRoot = scene.createTransformedEntity("finish", new Vec3());
  const checker = mat(new Material({ label: "checker", color: 0xffffff, roughness: 0.6, tiling: [6, 1] }));
  checker.setMaps({ albedo: checkerTex });
  const checkerRoad = mat(new Material({ label: "checker road", color: 0xffffff, roughness: 0.7, tiling: [8, 1] }));
  checkerRoad.setMaps({ albedo: checkerTex });
  const span = ROAD_HALF + 1.2;
  add("finish strip", geo(worldBoxSource(-ROAD_HALF, 0.014, -0.9, ROAD_HALF, 0.016, 0.9, { sides: false, uScale: 1 })), checkerRoad, false, finishRoot);
  const postSrc = worldBoxSource(-0.25, 0, -0.25, 0.25, 6.4, 0.25, { uScale: 1 });
  const postMat = mat(new Material({ label: "finish post", color: 0x1e2a36, roughness: 0.5, metallic: 0.4 }));
  add("finish post left", geo(postSrc), postMat, true, finishRoot, new Vec3(-span, CURB_HEIGHT, 0));
  add("finish post right", geo(postSrc), postMat, true, finishRoot, new Vec3(span, CURB_HEIGHT, 0));
  add("finish banner", geo(worldBoxSource(-span, 5.2, -0.12, span, 6.3, 0.12, { uScale: 1 })), checker, true, finishRoot);
  const beaconMat = mat(Material.emissive(0x35ff7a, 2.6, { label: "finish beacon", fogExempt: true }));
  add("finish beacon", geo(worldBoxSource(-0.35, 6.4, -0.35, 0.35, 140, 0.35, { top: true })), beaconMat, false, finishRoot, new Vec3(span, CURB_HEIGHT, 0));
  let finish: FinishLine = pickFinish(rand, startPose.x, startPose.z);
  const placeFinish = (): void => {
    finishRoot.transform.position = new Vec3(finish.x, 0, finish.z);
    finishRoot.transform.rotation = new Quat().setEulerComponents(0, finish.yaw, 0);
  };
  placeFinish();

  // ------------------------------------------------------------------ sun + sky
  const sunEntity = scene.createTransformedEntity("sun", new Vec3(0, 120, 0));
  const sun = new Light();
  sun.kind = "directional";
  sun.castShadow = true;
  sun.cascades = scene.settings.shadow.cascades;
  scene.world.addComponent(sunEntity.id, sun);
  // Early-afternoon summer sun, 39°N (~67° up): high enough to clear the facades and light the
  // streets, low enough from the south-west to keep readable shadows under cars and trees.
  const cycle = new DayNightCycle({
    name: "dayNight", latitude: 39, dayOfYear: 172, timeOfDay: 13.4, timeScale: 0, sun,
    sunIntensity: 5.4, ambientScale: 1, driveAmbient: false, driveFog: true, driveSky: true,
  });
  scene.add(cycle);
  cycle.apply();
  // The atmosphere's ambient is open-sky irradiance: deep blue. Between buildings half the
  // hemisphere is sunlit concrete and asphalt, so the fill is set once (the clock is stopped) as the
  // sky term blended with a warm-grey bounce of equal luminance. Shaded paint then reads as paint,
  // not blue-grey.
  {
    const sky = cycle.ambient;
    const lum = 0.2126 * sky.r + 0.7152 * sky.g + 0.0722 * sky.b;
    const BOUNCE = 0.45;
    scene.settings.ambientColor.set(
      sky.r * (1 - BOUNCE) + lum * 1.08 * BOUNCE,
      sky.g * (1 - BOUNCE) + lum * 1.0 * BOUNCE,
      sky.b * (1 - BOUNCE) + lum * 0.9 * BOUNCE,
    );
    scene.settings.ambientIntensity = 1.35;
  }

  // ------------------------------------------------------------------ camera
  const cameraEntity = scene.createTransformedEntity("camera", new Vec3(startPose.x, 4, startPose.z - 9));
  const camera = new Camera();
  camera.fovY = (60 * Math.PI) / 180;
  camera.near = 0.1;
  camera.far = 1400;
  scene.world.addComponent(cameraEntity.id, camera);
  let cameraMode: CityCameraMode = "chase";
  let chaseYaw = vehicle.yaw;
  const chaseEye = new Vec3();
  const chaseLook = new Vec3();
  const resetChase = (): void => {
    chaseYaw = vehicle.yaw;
    chaseEye.set(vehicle.position.x - Math.sin(chaseYaw) * 10, vehicle.position.y + 3.6, vehicle.position.z - Math.cos(chaseYaw) * 10);
    chaseLook.set(vehicle.position.x + Math.sin(chaseYaw) * 4, vehicle.position.y + 1.3, vehicle.position.z + Math.cos(chaseYaw) * 4);
  };
  resetChase();
  const freeEye = new Vec3();
  const freeTarget = new Vec3();
  const rot = new Quat();
  const tmp = new Vec3();
  const tmp2 = new Vec3();

  // ------------------------------------------------------------------ run state
  let runTime = 0;
  let running = false;
  let finished = false;
  let penalties = 0;
  let collisions = 0;
  let paused = false;
  const monitor = new RedLightMonitor();
  let bannerText = "";
  let bannerUntil = 0;
  let bannerColor = "#fff";
  const flash = (text: string, color: string, seconds = 2.5): void => {
    bannerText = text;
    bannerColor = color;
    bannerUntil = traffic.time + seconds;
  };
  const collisionCooldown = new Map<string, number>();

  const newRun = (runSeed?: number): void => {
    const r = runSeed === undefined ? rand : mulberry32(runSeed);
    finish = pickFinish(r, vehicle.position.x, vehicle.position.z);
    placeFinish();
    runTime = 0;
    running = false;
    finished = false;
    penalties = 0;
    collisions = 0;
    monitor.reset();
    flash("NEW ROUTE — follow the green beacon", "#86efac", 3);
  };

  const placeTruck = (x: number, z: number, yaw: number): void => {
    vehicle.position.set(x, 0, z);
    vehicle.yaw = yaw;
    vehicle.yawRate = 0;
    vehicle.setVelocity(0, 0, 0);
    vehicle.placeOnGround(groundQ);
    resetChase();
  };

  // ------------------------------------------------------------------ input
  const keys = new Set<string>();
  let parkingBrake = false;
  let steerNow = 0, throttleNow = 0, brakeNow = 0;
  let sound: { context: AudioContext; audio: VehicleAudio } | null = null;
  const ensureSound = (): void => {
    if (!sound) {
      const Ctor = globalThis.AudioContext ?? (globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return;
      try {
        const context = new Ctor();
        sound = { context, audio: new VehicleAudio(vehicle, context, context.destination, { volume: 0.4 }) };
      } catch {
        return;
      }
    }
    if (sound.context.state === "suspended") void sound.context.resume().catch(() => {});
  };
  let touch: ReturnType<typeof attachVehicleTouch>;
  const selectPosition = (position: "F" | "N" | "R"): boolean => {
    ensureSound();
    const ok = vehicle.selectGear(position === "F" ? 1 : position === "R" ? -1 : 0);
    if (ok) touch.setGear(position);
    return ok;
  };
  let minimapOn = true;
  const cycleCamera = (): void => {
    cameraMode = cameraMode === "chase" ? "cab" : cameraMode === "cab" ? "orbit" : "chase";
    if (cameraMode === "chase") resetChase();
  };
  const resetToLane = (): void => {
    const p = nearestLanePose(vehicle.position.x, vehicle.position.z, vehicle.yaw);
    placeTruck(p.x, p.z, p.yaw);
    flash("Truck reset to the nearest lane", "#e5e7eb", 1.8);
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (typeof HTMLElement !== "undefined" && event.target instanceof HTMLElement && /^(INPUT|SELECT|TEXTAREA)$/.test(event.target.tagName)) return;
    keys.add(event.code);
    if (event.repeat) return;
    if (event.code === "KeyC") cycleCamera();
    if (event.code === "KeyR") resetToLane();
    if (event.code === "KeyN") newRun();
    if (event.code === "KeyM") minimapOn = !minimapOn;
    if (event.code === "KeyP") {
      parkingBrake = !parkingBrake;
      touch.setPark(parkingBrake);
    }
    if (event.code.startsWith("Key") || event.code.startsWith("Arrow")) ensureSound();
    if (event.code === "Space" || event.code.startsWith("Arrow")) event.preventDefault();
  };
  const onKeyUp = (event: KeyboardEvent): void => {
    keys.delete(event.code);
  };
  const hasWindow = typeof window !== "undefined";
  if (hasWindow) {
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
  }
  touch = attachVehicleTouch(typeof document !== "undefined" ? document.getElementById("vehicle-touch") : null, {
    onGearSelect: (position) => selectPosition(position),
    onParkToggle: () => {
      parkingBrake = !parkingBrake;
      touch.setPark(parkingBrake);
    },
  });
  touch.setGear("F");

  // ------------------------------------------------------------------ DOM: minimap + banner
  const dom: HTMLElement[] = [];
  let mapCtx: CanvasRenderingContext2D | null = null;
  let mapCanvas: HTMLCanvasElement | null = null;
  let bannerEl: HTMLDivElement | null = null;
  if (typeof document !== "undefined" && document.body) {
    mapCanvas = document.createElement("canvas");
    mapCanvas.width = 220;
    mapCanvas.height = 220;
    mapCanvas.setAttribute("aria-label", "City minimap");
    mapCanvas.style.cssText =
      "position:fixed;right:max(12px,env(safe-area-inset-right));top:calc(max(12px,env(safe-area-inset-top)) + 44px);width:180px;height:180px;" +
      "border-radius:10px;border:1px solid rgb(255 255 255 / 0.35);background:rgb(10 14 20 / 0.72);z-index:14;pointer-events:none;";
    document.body.appendChild(mapCanvas);
    dom.push(mapCanvas);
    mapCtx = mapCanvas.getContext("2d");
    bannerEl = document.createElement("div");
    bannerEl.setAttribute("role", "status");
    bannerEl.setAttribute("aria-live", "polite");
    bannerEl.style.cssText =
      "position:fixed;left:50%;top:22%;transform:translateX(-50%);padding:10px 18px;border-radius:10px;font:700 22px/1.2 system-ui,sans-serif;" +
      "background:rgb(10 14 20 / 0.78);z-index:15;pointer-events:none;text-align:center;white-space:pre-line;display:none;";
    document.body.appendChild(bannerEl);
    dom.push(bannerEl);
  }
  let lastMap = -1;
  const mapExtent = Math.max(GRID_MAX_X - GRID_MIN_X, GRID_MAX_Z - GRID_MIN_Z) + 40;
  const drawMap = (): void => {
    if (!mapCtx || !mapCanvas) return;
    mapCanvas.style.display = minimapOn ? "block" : "none";
    if (!minimapOn) return;
    const c = mapCtx;
    const S = mapCanvas.width;
    const k = S / mapExtent;
    // North up: +Z toward the top of the canvas, +X to the right.
    const mx = (x: number): number => S / 2 + x * k;
    const mz = (z: number): number => S / 2 - z * k;
    c.clearRect(0, 0, S, S);
    c.strokeStyle = "#4b5563";
    c.lineWidth = ROAD_HALF * 2 * k;
    c.lineCap = "butt";
    for (let i = 0; i < CITY_COLS; i++) {
      c.beginPath();
      c.moveTo(mx(nodeX(i)), mz(GRID_MIN_Z));
      c.lineTo(mx(nodeX(i)), mz(GRID_MAX_Z));
      c.stroke();
    }
    for (let j = 0; j < CITY_ROWS; j++) {
      c.beginPath();
      c.moveTo(mx(GRID_MIN_X), mz(nodeZ(j)));
      c.lineTo(mx(GRID_MAX_X), mz(nodeZ(j)));
      c.stroke();
    }
    // Signals: a dot per junction, coloured for the axis the truck is travelling along.
    const truckAxis: 0 | 1 = Math.abs(Math.sin(vehicle.yaw)) > Math.abs(Math.cos(vehicle.yaw)) ? 1 : 0;
    const signalCss: Record<SignalColor, string> = { red: "#ef4444", yellow: "#facc15", green: "#22c55e" };
    for (let n = 0; n < NODE_COUNT; n++) {
      c.fillStyle = signalCss[signalAt(n, truckAxis, traffic.time)];
      c.beginPath();
      c.arc(mx(nodeX(nodeI(n))), mz(nodeZ(nodeJ(n))), 3, 0, Math.PI * 2);
      c.fill();
    }
    c.fillStyle = "#cbd5e1";
    for (const car of traffic.cars) c.fillRect(mx(car.x) - 1.5, mz(car.z) - 1.5, 3, 3);
    // Finish flag.
    const fxp = mx(finish.x), fzp = mz(finish.z);
    c.fillStyle = "#22c55e";
    c.beginPath();
    c.arc(fxp, fzp, 7 + Math.sin(traffic.time * 5) * 1.5, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = "#052e16";
    c.font = "bold 9px system-ui, sans-serif";
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText("F", fxp, fzp + 0.5);
    // Truck arrow.
    c.save();
    c.translate(mx(vehicle.position.x), mz(vehicle.position.z));
    c.rotate(vehicle.yaw);
    c.fillStyle = "#fb923c";
    c.strokeStyle = "#111";
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(0, -8);
    c.lineTo(5, 6);
    c.lineTo(0, 3);
    c.lineTo(-5, 6);
    c.closePath();
    c.fill();
    c.stroke();
    c.restore();
  };
  const syncBanner = (): void => {
    if (!bannerEl) return;
    const show = traffic.time < bannerUntil || finished;
    bannerEl.style.display = show ? "block" : "none";
    if (!show) return;
    const text = finished ? `FINISH!  ${fmtTime(runTime + penalties)}\n${fmtTime(runTime)} drive + ${penalties.toFixed(0)} s penalties · N for a new route` : bannerText;
    if (bannerEl.textContent !== text) bannerEl.textContent = text;
    bannerEl.style.color = finished ? "#86efac" : bannerColor;
  };

  // ------------------------------------------------------------------ collisions
  const solids: Obb[] = plan.solids.map(aabbObb);
  const solidRadius = solids.map((s) => Math.hypot(s.halfL, s.halfW));
  const truckObb: Obb = { x: 0, z: 0, yaw: 0, halfL: truckHalfL, halfW: truckHalfW };
  const carObb: Obb = { x: 0, z: 0, yaw: 0, halfL: 0, halfW: 0 };
  const resolveCollisions = (): void => {
    const fx = Math.sin(vehicle.yaw), fz = Math.cos(vehicle.yaw);
    truckObb.x = vehicle.position.x + fx * truckCentreZ;
    truckObb.z = vehicle.position.z + fz * truckCentreZ;
    truckObb.yaw = vehicle.yaw;
    const truckR = Math.hypot(truckHalfL, truckHalfW);
    const hit = (key: string, other: Obb, otherSpeed: { x: number; z: number } | null): void => {
      const o = obbOverlap(truckObb, other);
      if (!o) return;
      vehicle.position.x += o.nx * o.depth;
      vehicle.position.z += o.nz * o.depth;
      truckObb.x += o.nx * o.depth;
      truckObb.z += o.nz * o.depth;
      // Remove the velocity into the obstacle (relative to it), with a little bounce.
      const rvx = vehicle.velocity.x - (otherSpeed?.x ?? 0);
      const rvz = vehicle.velocity.z - (otherSpeed?.z ?? 0);
      const vn = rvx * o.nx + rvz * o.nz;
      if (vn < 0) {
        const impulse = -vn * 1.25;
        vehicle.setVelocity(vehicle.velocity.x + o.nx * impulse, vehicle.velocity.y, vehicle.velocity.z + o.nz * impulse);
        vehicle.yawRate *= 0.5;
        const last = collisionCooldown.get(key) ?? -Infinity;
        if (-vn > 1.2 && traffic.time - last > 1.5) {
          collisionCooldown.set(key, traffic.time);
          collisions++;
          if (running && !finished) penalties += COLLISION_PENALTY;
          flash(`COLLISION  +${COLLISION_PENALTY} s`, "#fca5a5", 1.6);
        }
      }
    };
    for (let i = 0; i < solids.length; i++) {
      const s = solids[i]!;
      if (Math.abs(s.x - truckObb.x) > solidRadius[i]! + truckR || Math.abs(s.z - truckObb.z) > solidRadius[i]! + truckR) continue;
      hit(`solid-${i}`, s, null);
    }
    for (const car of traffic.cars) {
      if (Math.abs(car.x - truckObb.x) > 9 || Math.abs(car.z - truckObb.z) > 9) continue;
      carObb.x = car.x;
      carObb.z = car.z;
      carObb.yaw = car.yaw;
      carObb.halfL = car.length / 2;
      carObb.halfW = car.width / 2;
      hit(`car-${car.id}`, carObb, { x: Math.sin(car.yaw) * car.v, z: Math.cos(car.yaw) * car.v });
    }
  };

  const playerAgent = { x: 0, z: 0, yaw: 0, speed: 0, halfLength: truckHalfL, halfWidth: truckHalfW };
  updateLamps(traffic.time);
  syncCars();

  const handle: CitySceneHandle = {
    scene,
    cameraEntity,
    traffic,
    controlsHint:
      "WASD / arrows drive (S at a stop = reverse) · Space handbrake · C camera · R reset to lane · N new route · M map · obey the lights!",
    camera: {
      target: new Vec3(startPose.x, 1.5, startPose.z),
      distance: 16,
      minDistance: 5,
      maxDistance: 120,
      azimuth: Math.PI,
      elevation: 0.45,
      groundHeight: cityHeight,
      groundClearance: 1.2,
      keyboard: false,
    },
    followTarget: () => ({ x: vehicle.position.x, y: vehicle.position.y + 1.2, z: vehicle.position.z }),
    cameraOverride: () => {
      if (cameraMode === "orbit") return null;
      if (cameraMode === "free") return { eye: [freeEye.x, freeEye.y, freeEye.z], target: [freeTarget.x, freeTarget.y, freeTarget.z] };
      if (cameraMode === "cab") {
        vehicle.writeRotation(rot);
        // Driver's seat: US trucks are left-hand drive.
        rot.rotateVector(tmp.set(-0.42, 1.22, 0.25), tmp);
        rot.rotateVector(tmp2.set(0, -0.06, 10), tmp2);
        const ex = vehicle.position.x + tmp.x, ey = vehicle.position.y + tmp.y, ez = vehicle.position.z + tmp.z;
        return { eye: [ex, ey, ez], target: [ex + tmp2.x, ey + tmp2.y, ez + tmp2.z] };
      }
      return { eye: [chaseEye.x, chaseEye.y, chaseEye.z], target: [chaseLook.x, chaseLook.y, chaseLook.z] };
    },
    update(dtIn: number): void {
      const dt = Math.min(0.05, Math.max(0, dtIn));
      // ---- driver input (S at a standstill selects reverse; W at a standstill in reverse selects drive)
      const pad = touch.sample();
      const keyW = keys.has("KeyW") || keys.has("ArrowUp") ? 1 : 0;
      const keyS = keys.has("KeyS") || keys.has("ArrowDown") ? 1 : 0;
      const keySteer = (keys.has("KeyD") || keys.has("ArrowRight") ? 1 : 0) - (keys.has("KeyA") || keys.has("ArrowLeft") ? 1 : 0);
      const fwd = vehicle.forwardSpeed;
      if (vehicle.gear > 0 && keyS && !keyW && fwd < 0.4) selectPosition("R");
      else if (vehicle.gear < 0 && keyW && !keyS && fwd > -0.4) selectPosition("F");
      const reverse = vehicle.gear < 0;
      const throttleDemand = Math.max(reverse ? keyS : keyW, pad.throttle);
      const brakeDemand = Math.max(reverse ? keyW : keyS, pad.brake);
      const steerDemand = Math.max(-1, Math.min(1, keySteer + pad.steer));
      throttleNow = approach(throttleNow, throttleDemand, (throttleDemand > throttleNow ? THROTTLE_RISE : THROTTLE_FALL) * dt);
      brakeNow = approach(brakeNow, brakeDemand, (brakeDemand > brakeNow ? BRAKE_RISE : BRAKE_FALL) * dt);
      steerNow = approach(steerNow, steerDemand, (Math.abs(steerDemand) > Math.abs(steerNow) ? STEER_RATE : STEER_RETURN) * dt);
      vehicle.input.throttle = finished ? 0 : throttleNow;
      vehicle.input.brake = finished ? 1 : brakeNow;
      vehicle.input.steer = steerNow;
      vehicle.input.handbrake = keys.has("Space") ? 1 : 0;
      vehicle.input.parkingBrake = parkingBrake ? 1 : 0;
      tailLampMat.emissiveStrength = brakeNow > 0.05 || vehicle.input.handbrake > 0 ? 4 : 0.6;
      if (!running && !finished && throttleDemand > 0) {
        running = true;
        flash("GO!  Reach the green beacon", "#86efac", 2);
      }

      // ---- world: collisions from the last step, traffic, signals, rules
      resolveCollisions();
      if (!paused) {
        playerAgent.x = vehicle.position.x + Math.sin(vehicle.yaw) * truckCentreZ;
        playerAgent.z = vehicle.position.z + Math.cos(vehicle.yaw) * truckCentreZ;
        playerAgent.yaw = vehicle.yaw;
        playerAgent.speed = vehicle.forwardSpeed;
        traffic.setPlayer(playerAgent);
        traffic.step(dt);
      }
      updateLamps(traffic.time);
      syncCars();
      if (running && !finished) runTime += dt;
      const frontX = vehicle.position.x + Math.sin(vehicle.yaw) * truck.dims.frontZ;
      const frontZ = vehicle.position.z + Math.cos(vehicle.yaw) * truck.dims.frontZ;
      const event = monitor.update(frontX, frontZ, vehicle.velocity.x, vehicle.velocity.z, traffic.time);
      if (event?.color === "red" && !finished) {
        if (running) penalties += RED_LIGHT_PENALTY;
        flash(`RAN A RED LIGHT  +${RED_LIGHT_PENALTY} s`, "#f87171", 2.4);
      }
      if (running && !finished && insideFinish(finish, vehicle.position.x, vehicle.position.z)) {
        finished = true;
        running = false;
      }
      if (vehicle.speed > SPEED_LIMIT + 4.5 && traffic.time > bannerUntil) flash("SLOW DOWN — limit 30 mph", "#fde68a", 0.6);

      // ---- chase camera
      let dy = vehicle.yaw - chaseYaw;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      chaseYaw += dy * (1 - Math.exp(-dt * 2.6));
      const dist = 10 + Math.min(4, vehicle.speed * 0.15);
      const tx = vehicle.position.x - Math.sin(chaseYaw) * dist;
      const tz = vehicle.position.z - Math.cos(chaseYaw) * dist;
      const ty = vehicle.position.y + 3.4;
      const k = 1 - Math.exp(-dt * 6);
      chaseEye.x += (tx - chaseEye.x) * k;
      chaseEye.y += (ty - chaseEye.y) * k;
      chaseEye.z += (tz - chaseEye.z) * k;
      chaseLook.set(vehicle.position.x + Math.sin(chaseYaw) * 4, vehicle.position.y + 1.3, vehicle.position.z + Math.cos(chaseYaw) * 4);

      if (sound && sound.context.state === "running") sound.audio.update(dt);
      if (traffic.time - lastMap > 0.1 || lastMap < 0) {
        lastMap = traffic.time;
        drawMap();
      }
      syncBanner();
    },
    overlay(): string {
      const d = Math.hypot(finish.x - vehicle.position.x, finish.z - vehicle.position.z);
      const bearing = Math.atan2(finish.x - vehicle.position.x, finish.z - vehicle.position.z);
      const compass = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][((Math.round(bearing / (Math.PI / 4)) % 8) + 8) % 8];
      const mph = vehicle.speed * 2.23694;
      const gear = vehicle.gear === 0 ? "N" : vehicle.gear < 0 ? "R" : `D${vehicle.gear}`;
      const holding = traffic.cars.filter((c) => c.hold === "red").length;
      return (
        `CITY STREETS  ${finished ? "FINISHED " + fmtTime(runTime + penalties) : running ? fmtTime(runTime) : "press W to start"}  penalties +${penalties.toFixed(0)} s\n` +
        `finish ${d.toFixed(0)} m ${compass}  red lights run ${monitor.violations}  collisions ${collisions}\n` +
        `${mph.toFixed(0)} mph${mph > 35 ? " (limit 30!)" : ""}  ${gear}  ${Math.round(vehicle.rpm / 50) * 50} rpm  camera ${cameraMode}\n` +
        `traffic ${traffic.cars.length} cars · ${holding} stopped at red · seed ${seed >>> 0}`
      );
    },
    vehicleState: () => ({
      speed: vehicle.speed,
      rpm: vehicle.rpm,
      gear: vehicle.gear,
      x: vehicle.position.x,
      y: vehicle.position.y,
      z: vehicle.position.z,
      parkingBrake: parkingBrake ? 1 : 0,
    }),
    snapshot(): CitySnapshot {
      return {
        time: traffic.time,
        running,
        finished,
        runTime,
        penalties,
        redLights: monitor.violations,
        collisions,
        finish: { x: finish.x, z: finish.z },
        distanceToFinish: Math.hypot(finish.x - vehicle.position.x, finish.z - vehicle.position.z),
        speedKph: vehicle.speed * 3.6,
        x: vehicle.position.x,
        z: vehicle.position.z,
        yaw: vehicle.yaw,
        cameraMode,
        cars: traffic.cars.length,
        carsHoldingRed: traffic.cars.filter((c) => c.hold === "red").length,
        trafficEntries: { ...traffic.entries },
        buildings: plan.buildings.length,
        livery: liveryPixels !== null,
      };
    },
    placeTruck,
    newRun,
    setCameraMode(mode: CityCameraMode): void {
      cameraMode = mode;
      if (mode === "chase") resetChase();
    },
    lookAt(eye, target): void {
      freeEye.set(eye[0], eye[1], eye[2]);
      freeTarget.set(target[0], target[1], target[2]);
      cameraMode = "free";
    },
    setTrafficPaused(p: boolean): void {
      paused = p;
    },
    dispose(): void {
      if (hasWindow) {
        window.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("keyup", onKeyUp);
      }
      touch.dispose();
      keys.clear();
      for (const el of dom) el.remove();
      if (sound) {
        sound.audio.dispose();
        void sound.context.close().catch(() => {});
        sound = null;
      }
      scene.dispose();
      for (const g of geometries) g.dispose();
      for (const t of textures) t.dispose();
      for (const m of materials) m.dispose();
    },
  };
  return handle;
}

/** Aluminium diamond (tread) plate: raised lozenges in a staggered grid. */
export function diamondPlatePixels(size = 64): Uint8Array {
  const px = new Uint8Array(size * size * 4);
  const cell = size / 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cy = Math.floor(y / cell);
      const ox = (x + (cy % 2) * (cell / 2)) % cell - cell / 2;
      const oy = (y % cell) - cell / 2;
      // A lozenge tilted 45°, long along one diagonal.
      const a = (ox + oy) / Math.SQRT2, b = (ox - oy) / Math.SQRT2;
      const inside = Math.abs(a) < cell * 0.32 && Math.abs(b) < cell * 0.08;
      const edge = Math.abs(a) < cell * 0.36 && Math.abs(b) < cell * 0.12;
      const v = inside ? 235 : edge ? 150 : 196 + ((x * 7 + y * 13) % 9);
      const i = (y * size + x) * 4;
      px[i] = v; px[i + 1] = v; px[i + 2] = v + 4; px[i + 3] = 255;
    }
  }
  return px;
}

