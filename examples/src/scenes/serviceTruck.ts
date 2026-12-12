/**
 * Geometry for the City Streets demo: the player's tyre-service pickup and the AI traffic cars.
 *
 * The truck is a white heavy-duty crew-cab pickup (≈ 6.35 m long, 3.94 m wheelbase, 2.0 m wide)
 * fitted out as a mobile tyre-service rig, after the user's reference photo: a tall flat hood with a
 * front intake, a large black grille over a chrome bumper, tow mirrors, black wheels on all-terrain
 * tyres, a diamond-plate crossover and side toolbox, a red service crane and compressor reel in the
 * bed behind a headache rack, and a white roof dome. The flag wrap and lettering are a separate
 * *decal* skin ({@link ServiceTruckSources.decal}): strips that sit 4 mm proud of the flat body sides,
 * follow the wheel arches, and carry UVs into a 2:1 livery atlas (top half = right side, bottom
 * half = left side, both laid out so lettering reads correctly from that side).
 *
 * Frames: the chassis frame of the engine `Vehicle` (origin at `vehicle.position`, +Z forward, +X the
 * vehicle's right, +Y up). Wheels are built once in the wheel frame (axle along +X, outboard = +X);
 * the scene turns left-hand wheels 180° so the rim face is outboard. Cars use a ground-origin frame
 * (y = 0 at the tyre contact patch) because the traffic is kinematic and drives on flat asphalt.
 *
 * Pure `GeometrySource` builders (no GPU, no DOM): unit-testable and deterministic.
 */

import { boxGeometrySource, cylinderGeometrySource, sphereGeometrySource, type GeometrySource } from "@forge/engine";
import {
  MeshBuilder,
  chain,
  loftSource,
  revolveSource,
  roundedBoxSource,
  rotateX,
  rotateZ,
  scaleBy,
  translate,
  tubeBetween,
  type LoftStation,
} from "./meshKit.js";
import type { CarKind } from "./cityTraffic.js";

export interface ServiceTruckSpec {
  wheelbase: number;
  track: number;
  wheelRadius: number;
  /** Distance from `vehicle.position` down to the hub at rest. */
  hubDrop: number;
  cgToFront: number;
  /**
   * Tessellation factor applied to every segment count and station spacing (1 = the original
   * ≈ 29 k-triangle build). Defaults to {@link TRUCK_DETAIL}.
   */
  detail?: number;
}

/**
 * Default truck detail: 3.5× the triangles of the original (detail 1) build — ≈ 102 k vs 29 k for the body
 * plus four wheels — spent on smoother loft corners and arches, denser body stations, rounder tubes,
 * wheels and lamps, and finer livery columns.
 */
export const TRUCK_DETAIL = 2.75;

export interface ServiceTruckSources {
  body: {
    paint: GeometrySource;
    glass: GeometrySource;
    trim: GeometrySource;
    chrome: GeometrySource;
    underbody: GeometrySource;
    headlamps: GeometrySource;
    tailLamps: GeometrySource;
    amber: GeometrySource;
    diamondPlate: GeometrySource;
    equipmentRed: GeometrySource;
    rack: GeometrySource;
    dome: GeometrySource;
    bedLiner: GeometrySource;
  };
  /** Livery skin over both body sides (alpha-tested atlas, see the module doc). */
  decal: GeometrySource;
  wheel: { tyre: GeometrySource; rim: GeometrySource; lugs: GeometrySource };
  dims: ServiceTruckDims;
}

export interface ServiceTruckDims {
  groundY: number;
  frontZ: number;
  tailZ: number;
  halfWidth: number;
  roofY: number;
  length: number;
  headlamps: ReadonlyArray<readonly [number, number, number]>;
  wheelRadius: number;
  wheelWidth: number;
  /** Decal atlas mapping: the body-side band [yMin, yMax] (chassis frame) and z range it spans. */
  decalBand: { yMin: number; yMax: number; zMin: number; zMax: number };
  /** Landmarks along the body (chassis-frame z), so the livery artwork can be laid out on them. */
  landmarks: { rearAxle: number; frontAxle: number; cabRear: number; bPillar: number; cowl: number; archRadius: number };
}

/** All-terrain tyre profile (radius, along-axle): square shoulders, slight sidewall bulge. */
function tyreProfile(radius: number, half: number): Array<{ radius: number; along: number }> {
  const k = radius / 0.42;
  const h = half / 0.15;
  const pts: Array<[number, number]> = [
    [0.27, -0.118], [0.31, -0.14], [0.36, -0.152], [0.4, -0.15], [0.415, -0.135], [0.42, -0.11],
    [0.42, 0.11], [0.415, 0.135], [0.4, 0.15], [0.36, 0.152], [0.31, 0.14], [0.27, 0.118],
  ];
  return pts.map(([r, a]) => ({ radius: r * k, along: a * h }));
}

export function buildServiceTruckSources(spec: ServiceTruckSpec): ServiceTruckSources {
  const q = spec.detail ?? TRUCK_DETAIL;
  /** Scale a tessellation count by the detail factor (never below the authored count). */
  const seg = (n: number): number => Math.max(n, Math.round(n * q));
  /** Rounded-box corners grow quadratically with segments, so their rounding is capped at 2× (finer is invisible). */
  const boxSeg = (n: number): number => Math.max(n, Math.round(n * Math.min(q, 2)));
  const R = spec.wheelRadius;
  const hubY = -spec.hubDrop;
  const g = hubY - R;
  const zf = spec.cgToFront;
  const zr = zf - spec.wheelbase;
  const wheelWidth = 0.3;
  // Body overhangs; the bumpers add ≈ 0.45 m, for ≈ 6.4 m bumper to bumper.
  const frontZ = zf + 0.78;
  const tailZ = zr - 1.24;
  const half = 1.0;

  const sillY = g + 0.5;
  const beltY = g + 1.42;
  const roofY = g + 2.02;
  const floorY = g + 0.98;
  const railY = g + 1.37;
  const archR = R + 0.13;
  const cowlZ = zf - 0.42;
  const cabRearZ = -1.05;
  const bedFrontZ = cabRearZ - 0.08;
  const bPillarZ = (cowlZ - 0.95 + cabRearZ) / 2 + 0.25;

  // ---------------------------------------------------------------- lower body loft (paint)
  const archBottom = (z: number): number => {
    let y = sillY;
    for (const wz of [zf, zr]) {
      const dz = z - wz;
      if (Math.abs(dz) < archR) y = Math.max(y, hubY + Math.sqrt(archR * archR - dz * dz));
    }
    return y;
  };
  const topAt = (z: number, bedSide: boolean): number => {
    if (z < bedFrontZ || (bedSide && z <= bedFrontZ)) return floorY;
    if (z <= cowlZ) return beltY;
    // Hood: a tall, nearly flat panel that drops 5 cm to the nose.
    return beltY - 0.01 - ((z - cowlZ) / (frontZ - cowlZ)) * 0.05;
  };
  const radiusAt = (z: number): number => (z < bedFrontZ ? 0.03 : 0.07);
  const stations: LoftStation[] = [];
  const push = (z: number, top: number, bottom: number): void => {
    const nose = z > frontZ - 0.12 ? (z - (frontZ - 0.12)) / 0.12 : 0;
    stations.push({ z, halfWidth: half - nose * 0.04, yBottom: bottom, yTop: top, radius: radiusAt(z) });
  };
  const zs = new Set<number>([tailZ, tailZ + 0.04, cowlZ, frontZ - 0.12, frontZ - 0.05, frontZ]);
  for (let z = tailZ + 0.2; z < frontZ - 0.15; z += 0.3 / q) zs.add(Math.round(z * 1000) / 1000);
  const inArch = (z: number): boolean => [zf, zr].some((wz) => Math.abs(z - wz) < archR + 0.02);
  const nearBedStep = (z: number): boolean => Math.abs(z - bedFrontZ) < 0.05;
  const base = [...zs].filter((z) => !inArch(z) && !nearBedStep(z));
  const archSamples: number[] = [];
  const archN = seg(16);
  for (const wz of [zf, zr]) for (let i = 0; i <= archN; i++) archSamples.push(wz + archR * Math.cos(Math.PI - (Math.PI * i) / archN));
  const all = [...base, ...archSamples].sort((a, b) => a - b);
  let bedStepDone = false;
  for (const z of all) {
    if (!bedStepDone && z > bedFrontZ) {
      // The bed floor steps up to the cab beltline: two stations at one z make the crease.
      push(bedFrontZ, floorY, archBottom(bedFrontZ));
      push(bedFrontZ, beltY, archBottom(bedFrontZ));
      bedStepDone = true;
    }
    const top = topAt(z, false);
    const entering = [zf, zr].some((wz) => Math.abs(z - (wz - archR)) < 1e-6);
    const leaving = [zf, zr].some((wz) => Math.abs(z - (wz + archR)) < 1e-6);
    if (entering) {
      push(z, top, sillY);
      push(z, top, hubY);
    } else if (leaving) {
      push(z, top, hubY);
      push(z, top, sillY);
    } else {
      push(z, top, archBottom(z));
    }
  }
  const lowerBody = loftSource(stations, { cornerSegments: seg(4), label: "service-truck-lower-body" });

  const paintB = new MeshBuilder();
  paintB.add(lowerBody);
  // Bed walls, bulkhead and tailgate (the bed is an open box above the floor).
  const wallT = 0.07;
  const bedLen = bedFrontZ - tailZ;
  for (const s of [-1, 1]) {
    paintB.add(roundedBoxSource({ width: wallT, height: railY - floorY + 0.02, depth: bedLen - 0.02, radius: 0.02, segments: boxSeg(2) }), translate(s * (half - wallT / 2), (railY + floorY) / 2, (bedFrontZ + tailZ) / 2));
  }
  paintB.add(roundedBoxSource({ width: 2 * half, height: railY - floorY + 0.02, depth: 0.08, radius: 0.02, segments: boxSeg(2) }), translate(0, (railY + floorY) / 2, bedFrontZ - 0.04));
  paintB.add(roundedBoxSource({ width: 2 * half - 0.02, height: railY - floorY + 0.36, depth: 0.08, radius: 0.025, segments: boxSeg(2) }), translate(0, (railY + floorY - 0.34) / 2, tailZ + 0.04));
  // Roof and cab pillars.
  paintB.add(roundedBoxSource({ width: 1.86, height: 0.08, depth: 1.62, radius: 0.04, segments: boxSeg(3) }), translate(0, roofY - 0.01, (0.42 + cabRearZ) / 2 - 0.02));
  const pillar = (a: readonly [number, number, number], b: readonly [number, number, number], r: number): void => {
    const t = tubeBetween(a, b, r, seg(6));
    paintB.add(t.source, t.transform);
  };
  for (const s of [-1, 1]) {
    pillar([s * 0.93, beltY + 0.02, cowlZ + 0.02], [s * 0.91, roofY - 0.04, 0.44], 0.04);
    paintB.add(boxGeometrySource({ width: 0.05, height: roofY - beltY - 0.04, depth: 0.16 }), translate(s * 0.925, (roofY + beltY) / 2 - 0.02, cabRearZ + 0.06));
  }
  // Hood intake (raised blister at the leading edge) and a cowl panel.
  paintB.add(roundedBoxSource({ width: 0.7, height: 0.07, depth: 0.42, radius: 0.025, segments: boxSeg(2) }), translate(0, beltY + 0.0, frontZ - 0.42));
  paintB.add(roundedBoxSource({ width: 1.7, height: 0.03, depth: 0.12, radius: 0.012, segments: boxSeg(2) }), translate(0, beltY + 0.02, cowlZ + 0.05));
  const paint = paintB.build("service-truck-paint");

  // ---------------------------------------------------------------- glass (one tinted greenhouse)
  const gh = 0.92;
  const glassStations: LoftStation[] = [
    { z: cowlZ - 0.02, halfWidth: gh, yBottom: beltY - 0.02, yTop: beltY + 0.06, radius: 0.05 },
    { z: cowlZ - 0.3, halfWidth: gh, yBottom: beltY - 0.02, yTop: beltY + 0.3, radius: 0.06 },
    { z: 0.7, halfWidth: gh, yBottom: beltY - 0.02, yTop: roofY - 0.13, radius: 0.07 },
    { z: 0.44, halfWidth: gh, yBottom: beltY - 0.02, yTop: roofY - 0.03, radius: 0.07 },
    { z: cabRearZ + 0.05, halfWidth: gh, yBottom: beltY - 0.02, yTop: roofY - 0.03, radius: 0.07 },
    { z: cabRearZ, halfWidth: gh - 0.02, yBottom: beltY - 0.02, yTop: roofY - 0.06, radius: 0.06 },
  ];
  const glass = loftSource(glassStations, { cornerSegments: seg(3), label: "service-truck-glass" });

  // ---------------------------------------------------------------- trim (black plastic)
  const trimB = new MeshBuilder();
  // The big grille: a framed black panel with three heavy horizontal bars.
  trimB.add(roundedBoxSource({ width: 1.74, height: 0.66, depth: 0.12, radius: 0.03, segments: boxSeg(2) }), translate(0, g + 0.99, frontZ - 0.02));
  for (let i = 0; i < 3; i++) trimB.add(roundedBoxSource({ width: 1.62, height: 0.06, depth: 0.05, radius: 0.015, segments: boxSeg(2) }), translate(0, g + 0.8 + i * 0.17, frontZ + 0.05));
  trimB.add(roundedBoxSource({ width: 1.9, height: 0.16, depth: 0.1, radius: 0.03, segments: boxSeg(2) }), translate(0, g + 1.3, frontZ - 0.02));
  // Lower valance, rear bumper end caps, B-pillars (black on the real truck), door handles and shut lines.
  trimB.add(roundedBoxSource({ width: 1.8, height: 0.14, depth: 0.3, radius: 0.03, segments: boxSeg(2) }), translate(0, g + 0.33, frontZ - 0.02));
  for (const s of [-1, 1]) {
    trimB.add(boxGeometrySource({ width: 0.03, height: roofY - beltY - 0.06, depth: 0.12 }), translate(s * 0.925, (roofY + beltY) / 2 - 0.03, bPillarZ));
    for (const z of [bPillarZ + 0.32, cabRearZ + 0.32]) {
      trimB.add(roundedBoxSource({ width: 0.04, height: 0.04, depth: 0.2, radius: 0.012, segments: boxSeg(2) }), translate(s * (half + 0.012), beltY - 0.12, z));
    }
    for (const z of [cowlZ - 0.05, bPillarZ, cabRearZ + 0.02]) trimB.add(boxGeometrySource({ width: 0.012, height: beltY - sillY - 0.12, depth: 0.012 }), translate(s * (half + 0.003), (beltY + sillY) / 2 + 0.02, z));
    // Tow mirrors: tall housings on twin arms.
    trimB.add(roundedBoxSource({ width: 0.14, height: 0.36, depth: 0.2, radius: 0.03, segments: boxSeg(2) }), translate(s * 1.24, beltY + 0.3, cowlZ - 0.18));
    for (const dy of [0.12, 0.44]) {
      const arm = tubeBetween([s * 0.94, beltY + dy * 0.6, cowlZ - 0.1], [s * 1.18, beltY + dy, cowlZ - 0.18], 0.018, seg(6));
      trimB.add(arm.source, arm.transform);
    }
    // Black wheel-arch lips (thin, flush) so the white arches read against the tyres.
    for (const wz of [zf, zr]) {
      const segs = seg(14);
      for (let k = 0; k < segs; k++) {
        const a0 = (Math.PI * k) / segs, a1 = (Math.PI * (k + 1)) / segs;
        const p0 = [s * (half + 0.005), hubY + archR * Math.sin(a0), wz + archR * Math.cos(a0)] as const;
        const p1 = [s * (half + 0.005), hubY + archR * Math.sin(a1), wz + archR * Math.cos(a1)] as const;
        const t = tubeBetween(p0, p1, 0.022, seg(5));
        trimB.add(t.source, t.transform);
      }
    }
  }
  // Rear step bumper core and receiver hitch.
  trimB.add(roundedBoxSource({ width: 0.2, height: 0.1, depth: 0.3, radius: 0.02, segments: boxSeg(2) }), translate(0, g + 0.43, tailZ - 0.2));
  const trim = trimB.build("service-truck-trim");

  // ---------------------------------------------------------------- chrome
  const chromeB = new MeshBuilder();
  chromeB.add(roundedBoxSource({ width: 2.0, height: 0.3, depth: 0.34, radius: 0.08, segments: boxSeg(3) }), translate(0, g + 0.56, frontZ + 0.04));
  chromeB.add(roundedBoxSource({ width: 2.0, height: 0.26, depth: 0.3, radius: 0.07, segments: boxSeg(3) }), translate(0, g + 0.58, tailZ - 0.1));
  chromeB.add(roundedBoxSource({ width: 0.3, height: 0.1, depth: 0.04, radius: 0.02, segments: boxSeg(2) }), translate(0, g + 1.0, frontZ + 0.06));
  const chrome = chromeB.build("service-truck-chrome");

  // ---------------------------------------------------------------- underbody
  const underB = new MeshBuilder();
  underB.add(boxGeometrySource({ width: 1.6, height: 0.36, depth: frontZ - tailZ - 0.4 }), translate(0, sillY + 0.06, (frontZ + tailZ) / 2));
  const underbody = underB.build("service-truck-underbody");

  // ---------------------------------------------------------------- lamps
  const headB = new MeshBuilder();
  const headlamps: Array<readonly [number, number, number]> = [];
  for (const s of [-1, 1]) {
    headB.add(roundedBoxSource({ width: 0.34, height: 0.13, depth: 0.06, radius: 0.025, segments: boxSeg(2) }), translate(s * 0.73, g + 1.18, frontZ + 0.03));
    headlamps.push([s * 0.73, g + 1.18, frontZ + 0.08]);
  }
  const headlampsSrc = headB.build("service-truck-headlamps");
  const tailB = new MeshBuilder();
  for (const s of [-1, 1]) tailB.add(roundedBoxSource({ width: 0.09, height: 0.46, depth: 0.08, radius: 0.02, segments: boxSeg(2) }), translate(s * (half - 0.04), g + 1.08, tailZ - 0.01));
  const tailLamps = tailB.build("service-truck-tail-lamps");
  const amberB = new MeshBuilder();
  for (const s of [-1, 1]) {
    amberB.add(roundedBoxSource({ width: 0.3, height: 0.025, depth: 0.04, radius: 0.01, segments: boxSeg(1) }), translate(s * 0.73, g + 1.095, frontZ + 0.04));
    amberB.add(roundedBoxSource({ width: 0.05, height: 0.05, depth: 0.05, radius: 0.012, segments: boxSeg(1) }), translate(s * 1.24, beltY + 0.12, cowlZ - 0.08));
  }
  // Cab-roof clearance lamps (HD trucks carry five).
  for (let k = -2; k <= 2; k++) amberB.add(roundedBoxSource({ width: 0.07, height: 0.03, depth: 0.04, radius: 0.01, segments: boxSeg(1) }), translate(k * 0.18, roofY + 0.04, 0.46));
  const amber = amberB.build("service-truck-amber");

  // ---------------------------------------------------------------- bed equipment
  const plateB = new MeshBuilder();
  // Crossover toolbox spanning the rails behind the cab, and a long side box on the right rail.
  plateB.add(roundedBoxSource({ width: 2.0, height: 0.46, depth: 0.52, radius: 0.025, segments: boxSeg(2) }), translate(0, railY + 0.23, bedFrontZ - 0.34));
  plateB.add(roundedBoxSource({ width: 0.5, height: 0.44, depth: 1.62, radius: 0.025, segments: boxSeg(2) }), translate(0.73, railY + 0.22, tailZ + 1.05));
  plateB.add(roundedBoxSource({ width: 0.42, height: 0.36, depth: 1.0, radius: 0.025, segments: boxSeg(2) }), translate(-0.76, floorY + 0.18, tailZ + 0.62));
  const diamondPlate = plateB.build("service-truck-diamond-plate");

  const redB = new MeshBuilder();
  // Tyre-service crane: post at the bed's front-left, boom swung aft, and the compressor/hose reel.
  redB.add(cylinderGeometrySource({ radiusTop: 0.07, radiusBottom: 0.08, height: 1.25, radialSegments: seg(10), capped: true }), translate(-0.7, floorY + 0.63, bedFrontZ - 0.75));
  const boom = tubeBetween([-0.7, floorY + 1.22, bedFrontZ - 0.75], [-0.38, floorY + 1.02, tailZ + 0.7], 0.055, seg(8));
  redB.add(boom.source, boom.transform);
  redB.add(cylinderGeometrySource({ radiusTop: 0.27, radiusBottom: 0.27, height: 0.42, radialSegments: seg(18), capped: true }), chain(rotateZ(Math.PI / 2), translate(-0.2, floorY + 0.3, bedFrontZ - 0.95)));
  redB.add(roundedBoxSource({ width: 0.5, height: 0.42, depth: 0.5, radius: 0.04, segments: boxSeg(2) }), translate(0.15, floorY + 0.21, tailZ + 0.55));
  const equipmentRed = redB.build("service-truck-red-equipment");

  const rackB = new MeshBuilder();
  const tube = (a: readonly [number, number, number], b: readonly [number, number, number], r: number): void => {
    const t = tubeBetween(a, b, r, seg(8));
    rackB.add(t.source, t.transform);
  };
  const rackZ = bedFrontZ - 0.62;
  const rackTop = roofY + 0.12;
  for (const s of [-1, 1]) tube([s * 0.88, railY + 0.46, rackZ], [s * 0.88, rackTop, rackZ], 0.035);
  tube([-0.88, rackTop, rackZ], [0.88, rackTop, rackZ], 0.035);
  for (let k = -2; k <= 2; k++) tube([k * 0.32, railY + 0.46, rackZ], [k * 0.32, rackTop, rackZ], 0.016);
  for (const s of [-1, 1]) rackB.add(roundedBoxSource({ width: 0.16, height: 0.1, depth: 0.08, radius: 0.02, segments: boxSeg(2) }), translate(s * 0.5, rackTop + 0.08, rackZ));
  // Hose drop from the boom and a jack handle along the floor.
  tube([-0.38, floorY + 1.02, tailZ + 0.7], [-0.38, floorY + 0.55, tailZ + 0.7], 0.012);
  tube([0.0, floorY + 0.06, tailZ + 1.6], [0.45, floorY + 0.06, tailZ + 0.2], 0.025);
  const rack = rackB.build("service-truck-rack");

  const domeB = new MeshBuilder();
  domeB.add(sphereGeometrySource({ radius: 1, widthSegments: seg(14), heightSegments: seg(7), thetaLength: Math.PI / 2 }), chain(scaleBy(0.17, 0.12, 0.17), translate(0, roofY + 0.03, cabRearZ + 0.3)));
  const dome = domeB.build("service-truck-dome");

  const linerB = new MeshBuilder();
  linerB.add(boxGeometrySource({ width: 2 * (half - wallT), height: 0.02, depth: bedLen - 0.1 }), translate(0, floorY + 0.01, (bedFrontZ + tailZ) / 2));
  const bedLiner = linerB.build("service-truck-bed-liner");

  // ---------------------------------------------------------------- livery decal strips
  const yMin = g + 0.45, yMax = railY + 0.08;
  const zMin = tailZ + 0.08, zMax = frontZ - 0.18;
  const decalTop = (z: number): number => {
    if (z < bedFrontZ - 0.02) return railY - 0.04;
    if (z < cowlZ) return beltY - 0.09;
    return beltY - 0.09 - ((z - cowlZ) / (frontZ - cowlZ)) * 0.05;
  };
  const decalBottom = (z: number): number => archBottom(z) + (z < bedFrontZ ? 0.04 : 0.08);
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
  const columns: number[] = [];
  for (let z = zMin; z < zMax; z += 0.04 / q) columns.push(z);
  columns.push(zMax);
  for (const side of [1, -1]) {
    const x = side * (half + 0.004);
    const v0 = side > 0 ? 0 : 0.5;
    const baseIndex = positions.length / 3;
    for (const z of columns) {
      const zFrac = (z - zMin) / (zMax - zMin);
      const u = side > 0 ? zFrac : 1 - zFrac;
      for (const y of [decalBottom(z), decalTop(z)]) {
        positions.push(x, y, z);
        normals.push(side, 0, 0);
        uvs.push(u, v0 + ((yMax - y) / (yMax - yMin)) * 0.5);
      }
    }
    for (let c = 0; c + 1 < columns.length; c++) {
      const a = baseIndex + c * 2, b = a + 1, cN = a + 2, d = a + 3; // a,b at z_c (bottom, top); cN,d at z_{c+1}
      // Outward winding: on +X, (bottom_c, top_c, bottom_c+1) has normal +X; mirrored on −X.
      if (side > 0) indices.push(a, b, cN, b, d, cN);
      else indices.push(a, cN, b, b, cN, d);
    }
  }
  const decal: GeometrySource = {
    positions: Float32Array.from(positions),
    normals: Float32Array.from(normals),
    uvs: Float32Array.from(uvs),
    indices: Uint32Array.from(indices),
    label: "service-truck-livery",
  };

  // ---------------------------------------------------------------- wheel (axle +X, outboard +X)
  const tyre = revolveSource(tyreProfile(R, wheelWidth / 2), { segments: seg(32), uRepeat: 30, label: "service-truck-tyre" });
  const rimR = R * 0.62;
  const rimB = new MeshBuilder();
  rimB.add(revolveSource([{ radius: rimR * 0.95, along: -0.12 }, { radius: rimR, along: -0.1 }, { radius: rimR, along: 0.12 }, { radius: rimR * 0.96, along: 0.13 }], { segments: seg(28) }));
  rimB.add(revolveSource([{ radius: 0, along: 0.11 }, { radius: 0.09, along: 0.11 }, { radius: 0.1, along: 0.09 }, { radius: rimR * 0.88, along: 0.06 }, { radius: rimR * 0.95, along: 0.11 }], { segments: seg(28) }));
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    rimB.add(roundedBoxSource({ width: 0.04, height: rimR * 0.7, depth: 0.08, radius: 0.015, segments: boxSeg(2) }), chain(translate(0.1, rimR * 0.5, 0), rotateX(a)));
  }
  const rim = rimB.build("service-truck-rim");
  const lugB = new MeshBuilder();
  lugB.add(revolveSource([{ radius: 0, along: 0.135 }, { radius: 0.06, along: 0.133 }, { radius: 0.07, along: 0.115 }], { segments: seg(16) }));
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    lugB.add(cylinderGeometrySource({ radiusTop: 0.013, radiusBottom: 0.014, height: 0.03, radialSegments: seg(6), capped: true }), chain(rotateZ(-Math.PI / 2), translate(0.12, 0.085, 0), rotateX(a)));
  }
  const lugs = lugB.build("service-truck-lugs");

  return {
    body: { paint, glass, trim, chrome, underbody, headlamps: headlampsSrc, tailLamps, amber, diamondPlate, equipmentRed, rack, dome, bedLiner },
    decal,
    wheel: { tyre, rim, lugs },
    dims: {
      groundY: g,
      frontZ,
      tailZ,
      halfWidth: half,
      roofY,
      length: frontZ + 0.21 - (tailZ - 0.25),
      headlamps,
      wheelRadius: R,
      wheelWidth,
      decalBand: { yMin, yMax, zMin, zMax },
      landmarks: { rearAxle: zr, frontAxle: zf, cabRear: cabRearZ, bPillar: bPillarZ, cowl: cowlZ, archRadius: archR },
    },
  };
}

// ------------------------------------------------------------------ traffic cars

export interface CarSources {
  paint: GeometrySource;
  glass: GeometrySource;
  trim: GeometrySource;
  wheels: GeometrySource;
  headlamps: GeometrySource;
  brakeLamps: GeometrySource;
  /** Indicator lenses on the car's left side (front and rear corners) and right side. */
  indicatorLeft: GeometrySource;
  indicatorRight: GeometrySource;
}

/** Proportions per kind: body length/width, belt and roof heights, cabin span (fractions of length). */
const CAR_SHAPES: ReadonlyArray<{ length: number; width: number; belt: number; roof: number; cabFront: number; cabRear: number; wheelR: number; boxy: boolean }> = [
  { length: 4.8, width: 1.86, belt: 0.86, roof: 1.44, cabFront: 0.2, cabRear: -0.28, wheelR: 0.33, boxy: false },
  { length: 4.95, width: 2.0, belt: 1.02, roof: 1.76, cabFront: 0.22, cabRear: -0.42, wheelR: 0.37, boxy: false },
  { length: 4.1, width: 1.8, belt: 0.88, roof: 1.5, cabFront: 0.16, cabRear: -0.44, wheelR: 0.31, boxy: false },
  { length: 5.6, width: 2.08, belt: 1.0, roof: 2.15, cabFront: 0.3, cabRear: -0.48, wheelR: 0.36, boxy: true },
];

/** A simple traffic car of `kind` in the ground-origin frame (+Z forward, y = 0 at the road). */
export function buildCarSources(kind: CarKind): CarSources {
  const k = CAR_SHAPES[kind]!;
  const L = k.length, W = k.width, hl = L / 2, hw = W / 2;
  const sill = 0.3;
  const paintB = new MeshBuilder();
  paintB.add(roundedBoxSource({ width: W, height: k.belt - sill, depth: L, radius: 0.12, segments: 3 }), translate(0, (k.belt + sill) / 2, 0));
  const cabF = k.cabFront * L, cabR = k.cabRear * L;
  const cabLen = cabF - cabR;
  const cabMid = (cabF + cabR) / 2;
  const cabH = k.roof - k.belt;
  // Cabin: glass band with a painted roof cap; a slight inward tumblehome.
  const glassB = new MeshBuilder();
  glassB.add(roundedBoxSource({ width: W - 0.12, height: cabH - 0.06, depth: cabLen, radius: k.boxy ? 0.06 : 0.16, segments: 3 }), translate(0, k.belt + (cabH - 0.06) / 2, cabMid));
  paintB.add(roundedBoxSource({ width: W - 0.1, height: 0.07, depth: cabLen - 0.24, radius: 0.03, segments: 2 }), translate(0, k.roof - 0.035, cabMid));
  if (k.boxy) paintB.add(roundedBoxSource({ width: W - 0.04, height: cabH - 0.1, depth: L * 0.46, radius: 0.05, segments: 2 }), translate(0, k.belt + (cabH - 0.1) / 2, cabR + 0.2 - L * 0.23 + 0.02));
  const trimB = new MeshBuilder();
  trimB.add(roundedBoxSource({ width: W + 0.02, height: 0.2, depth: 0.16, radius: 0.05, segments: 2 }), translate(0, sill + 0.06, hl - 0.04));
  trimB.add(roundedBoxSource({ width: W + 0.02, height: 0.2, depth: 0.16, radius: 0.05, segments: 2 }), translate(0, sill + 0.06, -hl + 0.04));
  trimB.add(roundedBoxSource({ width: W * 0.5, height: 0.14, depth: 0.04, radius: 0.02, segments: 2 }), translate(0, sill + 0.32, hl + 0.01));
  for (const s of [-1, 1]) trimB.add(roundedBoxSource({ width: 0.12, height: 0.1, depth: 0.14, radius: 0.03, segments: 2 }), translate(s * (hw + 0.04), k.belt + 0.08, cabF - 0.12));
  const wheelB = new MeshBuilder();
  const tyre = cylinderGeometrySource({ radiusTop: k.wheelR, radiusBottom: k.wheelR, height: 0.24, radialSegments: 16, capped: true });
  const hub = cylinderGeometrySource({ radiusTop: k.wheelR * 0.55, radiusBottom: k.wheelR * 0.55, height: 0.25, radialSegments: 12, capped: true });
  const axleZ = hl - 0.85;
  for (const z of [axleZ, -axleZ + 0.05]) {
    for (const s of [-1, 1]) {
      wheelB.add(tyre, chain(rotateZ(Math.PI / 2), translate(s * (hw - 0.1), k.wheelR, z)));
      trimB.add(hub, chain(rotateZ(Math.PI / 2), translate(s * (hw - 0.095), k.wheelR, z)));
    }
  }
  const headB = new MeshBuilder();
  const brakeB = new MeshBuilder();
  const leftB = new MeshBuilder();
  const rightB = new MeshBuilder();
  for (const s of [-1, 1]) {
    headB.add(roundedBoxSource({ width: 0.34, height: 0.11, depth: 0.05, radius: 0.02, segments: 1 }), translate(s * (hw - 0.27), k.belt - 0.14, hl - 0.01));
    brakeB.add(roundedBoxSource({ width: 0.36, height: 0.12, depth: 0.05, radius: 0.02, segments: 1 }), translate(s * (hw - 0.26), k.belt - 0.12, -hl + 0.01));
    const ind = s < 0 ? leftB : rightB;
    ind.add(roundedBoxSource({ width: 0.1, height: 0.08, depth: 0.05, radius: 0.015, segments: 1 }), translate(s * (hw - 0.06), k.belt - 0.15, hl - 0.03));
    ind.add(roundedBoxSource({ width: 0.1, height: 0.08, depth: 0.05, radius: 0.015, segments: 1 }), translate(s * (hw - 0.06), k.belt - 0.26, -hl + 0.03));
  }
  return {
    paint: paintB.build(`car-${kind}-paint`),
    glass: glassB.build(`car-${kind}-glass`),
    trim: trimB.build(`car-${kind}-trim`),
    wheels: wheelB.build(`car-${kind}-wheels`),
    headlamps: headB.build(`car-${kind}-headlamps`),
    brakeLamps: brakeB.build(`car-${kind}-brake-lamps`),
    indicatorLeft: leftB.build(`car-${kind}-indicator-left`),
    indicatorRight: rightB.build(`car-${kind}-indicator-right`),
  };
}

/** Traffic paint colours (sRGB hex): the usual city mix of white, black, silver, grey, and a few colours. */
export const CAR_COLORS = [0xf2f2f0, 0x16181b, 0xb9bec4, 0x6b7077, 0x8c1d1d, 0x1d3f7a, 0x2f5d3a, 0xc7a46a, 0xd8d8d8, 0x2a2d33] as const;
