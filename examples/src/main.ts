/**
 * Forge Engine — Interactive Demo & Verification Host.
 *
 * Supports:
 * - Phase 1: Spinning Cubes Demo.
 * - Phase 2: PBR Showcase Demo (Metallic x Roughness, Normal maps, Point/Spot/Sun lights, Emissive)
 *   rendered through the Phase 2 frame: cascaded shadow maps, HDR target, bloom, tone-map resolve.
 * - Phase 6: vehicle playground. Input is written in the scene `update`; `VehicleSystem` is the only stepper.
 * - Phase 12: GPU particle fountain via `GpuParticleWorld` (billboard/soft `drawIndirect` path; do not also attach CPU `ParticleSystem`/`ParticleWorld` to the same GPU sim).
 * - Phase 8a: sky / day-night scene — `DayNightCycle` drives the sun, ambient, fog and the
 *   `forge.sky` pass; `[`/`]` scrub the clock, `M` swaps Earth for Mars.
 * - Orbit camera controls (mouse drag, wheel zoom, pan, touch pinch); each scene supplies its own
 *   framing, zoom range and (terrain) the surface the camera must stay above.
 * - On-screen buttons for every demo whose actions used to need keys: the sky clock/planet panel
 *   and the weather preset/action buttons are the interface on all devices (CSS shows them whenever
 *   their scene is up); the vehicle stick/pads stay touch-only because that demo keeps its keyboard
 *   controls. The modules always bind the same actions as the keys, so there is one path per action
 *   either way.
 * - Real-time statistics HUD (including the render-graph pass list), tone-mapping switcher and
 *   rendering toggles (HDR, bloom, shadows, depth prepass, SSAO, cascade tint, debug bounds).
 * - Mars showcase loading screen: live GLB fetch/parse/build progress plus terrain streaming
 *   state, fading out when both are live, with Retry / Continue when the fetch fails. The
 *   `Bounds` toggle (`?bounds=1`) draws wireframe AABBs where every renderable — and the rover —
 *   is supposed to be, for diagnosing invisible-model reports.
 * - `window.__forge` interface for automated headless verification (`npm run check:browser`): the
 *   gate flips the toggles and reads pixels back, so every switch here must be reachable from it.
 */
import { FORGE_BUILD } from "./buildInfo.js";
import {
  type DayNightCycle,
  Engine,
  type Entity,
  type EntityId,
  detectPlatform,
  Light,
  Renderable,
  runParticleGravityCheck,
  type ParticleGravityCheckOptions,
  type Scene,
  type ToneMapping,
  type TerrainWorld,
  Quat,
  Vec3,
  classifyDeviceTier,
  populationCullingForTier,
  readDeviceCapabilityHints,
} from "@forge/engine";
import { OrbitControls } from "./controls/orbitControls.js";
import { buildCubesScene, type DemoSceneHandle } from "./scenes/cubesScene.js";
import { buildPbrScene } from "./scenes/pbrScene.js";
import { buildTerrainScene } from "./scenes/terrainScene.js";
import { buildRealisticTerrainScene } from "./scenes/realisticTerrainScene.js";
import {
  buildMarsGeneratorScene,
  type MarsGeneratorSceneHandle,
} from "./scenes/marsGeneratorScene.js";
import { buildVehiclePlaygroundScene } from "./scenes/vehiclePlaygroundScene.js";
import { buildParticleScene } from "./scenes/particleScene.js";
import { buildSkyScene, type SkySceneHandle } from "./scenes/skyScene.js";
import { buildWeatherScene, type WeatherSceneHandle } from "./scenes/weatherScene.js";
import { buildThawScene, type ThawSceneHandle } from "./scenes/thawScene.js";
import { buildMarsShowcaseScene, type MarsShowcaseSceneHandle } from "./scenes/marsShowcaseScene.js";
import { MARS_WEATHER_NAMES, type MarsWeatherMode } from "./scenes/marsWeather.js";
import { buildRoverCourseScene, type RoverCourseHandle } from "./scenes/roverCourseScene.js";
import { buildSkinningScene, type SkinningSceneHandle } from "./scenes/skinningScene.js";
import { buildGltfSkinScene, type GltfMaterialFeature, type GltfSkinSceneHandle } from "./scenes/gltfSkinScene.js";
import { buildAlpineRescueScene, type AlpineRescueSceneHandle } from "./scenes/alpineRescueScene.js";
import { buildAmazonRiverScene, type AmazonRiverSceneHandle } from "./scenes/amazonRiverScene.js";
import { buildMarsOrbitScene, type MarsOrbitHandle } from "./scenes/marsOrbitScene.js";
import { buildMarsDustStormScene, type MarsDustStormHandle } from "./scenes/marsDustStormScene.js";
import { buildCityDriveScene, type CityCameraMode, type CitySceneHandle } from "./scenes/cityDriveScene.js";
import { OFFROAD_WEATHER_NAMES, buildOffroadHillScene, type OffroadSceneHandle, type OffroadWeather } from "./scenes/offroadHillScene.js";
import { buildScriptingScene, type ScriptingSceneHandle } from "./scenes/scriptingScene.js";
import { buildUIShowcaseScene, type UIShowcaseHandle } from "./scenes/uiShowcaseScene.js";
import { buildHurricaneScene, type HurricaneSceneHandle } from "./scenes/hurricaneScene.js";
import { parseStormDifficulty, stormQualityForPlatform, type StormDifficulty } from "./scenes/dustStorm.js";
import { randomCourseSeed } from "./scenes/dustStormRoute.js";
import { isDemoSceneName, resolveDemoSceneName, type DemoSceneName } from "./sceneSelection.js";
import type { DiagForge } from "./diag/iosReport.js";
import { ICONS, mountDebugPanel } from "./diag/debugPanel.js";
import { mountProfilerPanel, PROFILER_AVOID } from "./diag/profilerPanel.js";
import { mountInspectorPanel } from "./diag/inspectorPanel.js";
import { mountConsolePanel } from "./diag/consolePanel.js";
import { copyText } from "./diag/copyText.js";
import { buildGpuErrorReport, type GpuErrorReportContext } from "./diag/errorReport.js";
import { INSPECTOR_TABS, type InspectorSource } from "./diag/inspectorTabs.js";
import { bounds } from "./diag/panelLayout.js";
import { attachToolbarMenu } from "./controls/toolbarMenu.js";

const canvas = document.getElementById("view") as HTMLCanvasElement;
const hud = document.getElementById("hud") as HTMLDivElement;
// Floating stats panel: title bar on its bottom edge (reset · copy · collapse), draggable, resizable,
// edge-snapping; collapsed to a stats icon in the top-right corner, left of the toolbar menu button.
{
  const hudPanel = mountDebugPanel({
    body: hud,
    title: "stats",
    barEdge: "bottom",
    getText: () => hud.textContent ?? "",
    storageKey: "forge.panel.hud",
    // Top-left of the safe area; leaves room on the right for the stats icon / toolbar button.
    defaultRect: (vp) => {
      const b = bounds(vp);
      const narrow = vp.w <= 820;
      return { x: b.l, y: b.t, w: narrow ? b.w - 54 : Math.min(660, b.w - 60), h: Math.min(narrow ? 262 : 270, Math.round(b.h * 0.5)) };
    },
    passThroughBody: true,
    iconCorner: "top-right",
    iconSvg: ICONS.stats,
    avoid: ["#toolbar", "#forge-diag-icon"],
  });
  hudPanel.root.id = "hud-panel";
  hudPanel.icon.id = "hud-icon";
}
const rescueHud = document.getElementById("rescue-hud") as HTMLDivElement | null;
const errorBox = document.getElementById("error") as HTMLDivElement;
const errorMessage = document.getElementById("error-message") as HTMLPreElement;
const errorCopyButton = document.getElementById("error-copy") as HTMLButtonElement;
const errorCopyStatus = document.getElementById("error-copy-status") as HTMLSpanElement;

let currentErrorText = "";
let diagnosticEngine: Engine | null = null;
let diagnosticPlatform: ReturnType<typeof detectPlatform> | null = null;
let diagnosticScene = "startup";
let errorCopyStatusTimer = 0;

function buildCurrentErrorReport(): string {
  let engineDebug: Readonly<Record<string, unknown>> | undefined;
  if (diagnosticEngine) {
    try {
      const stats = diagnosticEngine.stats();
      engineDebug = {
        stats: {
          running: stats.running,
          frame: stats.frame,
          fps: stats.fps,
          frameTimeMs: stats.frameTimeMs,
          simTimeMs: stats.simTimeMs,
          renderTimeMs: stats.renderTimeMs,
          drawCalls: stats.drawCalls,
          triangles: stats.triangles,
          instances: stats.instances,
          entities: stats.entities,
          components: stats.components,
          sceneObjects: stats.sceneObjects,
          resources: stats.resources,
          streaming: stats.streaming,
          tasks: stats.tasks,
          gpuErrors: stats.gpuErrors,
          deviceLost: stats.deviceLost,
          deviceFatal: stats.deviceFatal,
          lastError: stats.lastError,
          renderPasses: [...stats.renderPasses],
          render: stats.render,
          gpuMemory: stats.gpuMemory,
        },
        gpu: {
          format: diagnosticEngine.gpu.format,
          hdrFormat: diagnosticEngine.gpu.hdrFormat,
          depthFormat: diagnosticEngine.gpu.depthFormat,
          isMock: diagnosticEngine.gpu.isMock,
          lost: diagnosticEngine.gpu.lost,
          lostReason: diagnosticEngine.gpu.lostReason,
          fatal: diagnosticEngine.gpu.fatal,
          fatalReason: diagnosticEngine.gpu.fatalReason,
          totalErrorCount: diagnosticEngine.gpu.totalErrorCount,
          caps: diagnosticEngine.gpu.caps,
          limits: diagnosticEngine.gpu.limits,
        },
      };
    } catch (error) {
      engineDebug = { unavailable: String(error instanceof Error ? error.message : error) };
    }
  }
  const platform = diagnosticPlatform;
  const context: GpuErrorReportContext = {
    error: currentErrorText,
    build: FORGE_BUILD,
    capturedAt: new Date().toISOString(),
    page: {
      url: window.location.href,
      referrer: document.referrer,
      userAgent: platform?.userAgent ?? navigator.userAgent,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio,
      },
      scene: diagnosticScene,
      platform: platform ? `${platform.browser}/${platform.os}` : "unavailable",
      secureContext: window.isSecureContext,
      hardwareConcurrency: platform?.hardwareConcurrency ?? navigator.hardwareConcurrency ?? 0,
    },
    engine: engineDebug,
  };
  return buildGpuErrorReport(context);
}

function showError(text: string): void {
  currentErrorText = text;
  errorBox.style.display = "block";
  errorMessage.textContent = text;
  errorCopyStatus.textContent = "";
}

errorCopyButton.addEventListener("click", () => {
  // Start copyText before awaiting anything: Safari/iOS only grants clipboard access during the
  // original click gesture. copyText owns the Async Clipboard and textarea fallback paths.
  const pending = copyText(buildCurrentErrorReport(), {
    clipboard: navigator.clipboard ?? null,
    document,
  });
  void pending.then((ok) => {
    errorCopyStatus.textContent = ok ? "Copied error and debug information" : "Copy failed — select the dialog text manually";
    window.clearTimeout(errorCopyStatusTimer);
    errorCopyStatusTimer = window.setTimeout(() => {
      errorCopyStatus.textContent = "";
    }, 4000);
  }).catch(() => {
    errorCopyStatus.textContent = "Copy failed — select the dialog text manually";
  });
});

const sceneSelect = document.getElementById("scene-select") as HTMLSelectElement | null;
const controlsHint = document.getElementById("controls-hint");
const DEFAULT_HINT = "Drag to orbit · Right-drag or arrows to pan · Scroll to zoom";
const btnTmAces = document.getElementById("btn-tm-aces") as HTMLButtonElement | null;
const btnTmFilmic = document.getElementById("btn-tm-filmic") as HTMLButtonElement | null;
const btnTmReinhard = document.getElementById("btn-tm-reinhard") as HTMLButtonElement | null;
const btnTmNone = document.getElementById("btn-tm-none") as HTMLButtonElement | null;
const btnHdr = document.getElementById("btn-hdr") as HTMLButtonElement | null;
const btnBloom = document.getElementById("btn-bloom") as HTMLButtonElement | null;
const btnShadows = document.getElementById("btn-shadows") as HTMLButtonElement | null;
const btnPrepass = document.getElementById("btn-prepass") as HTMLButtonElement | null;
const btnSsao = document.getElementById("btn-ssao") as HTMLButtonElement | null;
const btnClustered = document.getElementById("btn-clustered") as HTMLButtonElement | null;
const btnStress = document.getElementById("btn-stress") as HTMLButtonElement | null;
const btnCascades = document.getElementById("btn-cascades") as HTMLButtonElement | null;
const btnBounds = document.getElementById("btn-bounds") as HTMLButtonElement | null;
const btnProfiler = document.getElementById("btn-profiler") as HTMLButtonElement | null;
const btnInspector = document.getElementById("btn-inspector") as HTMLButtonElement | null;
const btnConsole = document.getElementById("btn-console") as HTMLButtonElement | null;
const inspectorBody = document.getElementById("inspector") as HTMLDivElement | null;
const consoleBody = document.getElementById("console") as HTMLDivElement | null;
const profilerBody = document.getElementById("profiler") as HTMLPreElement | null;
const loadingOverlay = document.getElementById("loading") as HTMLDivElement | null;
const loadingModel = document.getElementById("loading-model") as HTMLDivElement | null;
const loadingTerrain = document.getElementById("loading-terrain") as HTMLDivElement | null;
const loadingBarFill = document.getElementById("loading-bar-fill") as HTMLDivElement | null;
const loadingActions = document.getElementById("loading-actions") as HTMLDivElement | null;
const loadingRetry = document.getElementById("loading-retry") as HTMLButtonElement | null;
const loadingContinue = document.getElementById("loading-continue") as HTMLButtonElement | null;

async function main(): Promise<void> {
  const platform = detectPlatform();
  diagnosticPlatform = platform;
  // GPU timestamps are on so the profiler panel shows per-pass device time and the browser gate can
  // report what the new compute passes cost (the render graph degrades to no-op when the adapter
  // does not expose `timestamp-query`).
  const engine = await Engine.create({ canvas, quality: "high", logLevel: "info", config: { workerCount: 2, gpuTimestamps: true } });
  diagnosticEngine = engine;
  // Floating Profiler panel: draggable, resizable (corner grip), collapsible (bar button → corner
  // icon) and dockable to a viewport edge, with the toolbar button kept in sync with it. Starts
  // closed; `tick` in the frame loop repaints it ~4×/s while it is open. The panel's upper third is
  // the frame timeline: one column per frame, stacked by category, with the selected frame's scope
  // lanes underneath it (hover to inspect, tap to pin).
  const profiler = mountProfilerPanel({
    body: profilerBody!,
    button: btnProfiler,
    report: () => engine.profiler.report(16),
    timeline: { frames: () => engine.profiler.frameHistory() },
  });
  profiler.ui.root.id = "profiler-panel";
  profiler.ui.icon.id = "profiler-icon";
  const profilerTimeline = profiler.timelineState;
  // Floating Inspector window: the same draggable / resizable / dockable chrome, browsing the
  // Phase 21 diagnostic APIs — ECS, systems, render graph, GPU resources, physics, terrain,
  // particles, streaming and environment — with a debug-line overlay toggle where the API has one.
  // It starts closed and refreshes ~2×/s while it is open; the frame loop draws the overlays.
  const inspector = mountInspectorPanel({
    body: inspectorBody!,
    button: btnInspector,
    tabs: INSPECTOR_TABS,
    source: (): InspectorSource => ({
      currentScene: engine.currentScene,
      profiler: engine.profiler,
      renderer: engine.renderer,
      gpu: engine.gpu,
      streamer: engine.streamer,
      tasks: engine.tasks,
      stats: () => engine.stats(),
      drawLine: (a, b, color) => engine.renderer.drawLine(a, b, color),
    }),
    // The collapsed icon shares the bottom-right corner with the profiler's; it slides clear of it.
    avoid: [...PROFILER_AVOID, "#profiler-icon"],
  });
  inspector.ui.root.id = "inspector-panel";
  inspector.ui.icon.id = "inspector-icon";
  // Visible terminal for the same safe command model used by the Inspector. Input is tokenized by
  // DeveloperConsole; the demo never evaluates command text as JavaScript.
  const consolePanel = mountConsolePanel({
    body: consoleBody!,
    button: btnConsole,
    host: {
      get currentScene() {
        return engine.currentScene;
      },
      profiler: engine.profiler,
      renderer: engine.renderer,
      gpu: engine.gpu,
      streamer: engine.streamer,
      tasks: engine.tasks,
      stats: () => engine.stats(),
    },
    avoid: [...PROFILER_AVOID, "#profiler-icon", "#inspector-icon"],
  });
  consolePanel.ui.root.id = "console-panel";
  consolePanel.ui.icon.id = "console-icon";
  const where = `${platform.browser}/${platform.os}  ${engine.gpu.format}  dpr ${Math.min(platform.devicePixelRatio, 2).toFixed(2)}  build ${FORGE_BUILD}`;

  // DEMO SCENE / TONE MAPPING / RENDERING start collapsed behind the hamburger so a phone-sized
  // Mars Showcase is not buried under three panels; panels stay in the DOM for `__forge`/gates.
  const toolbarMenu = attachToolbarMenu({
    toolbar: document.getElementById("toolbar"),
    toggle: document.getElementById("toolbar-toggle"),
  });

  let currentHandle: DemoSceneHandle | null = null;
  let controls: OrbitControls | null = null;
  /** Renderer AABB overlay ("Bounds" toolbar button / `?bounds=1`); separate from the scene's auto boxes. */
  let boundsOn = false;
  /** Entities the many-light rig added to the current scene (Phase 13.3); dropped on scene switch. */
  let stressLamps: Entity[] = [];
  /** Set once the Mars loading screen has been dismissed (model ready, or the user skipped it). */
  let loadingDismissed = false;
  let lastLoadingSync = 0;
  // Open on the rover in its terrain showcase; the other scenes remain one selection away, and a
  // `?scene=...` query string can still deep-link to any of them.
  const requestedScene = new URLSearchParams(window.location.search).get("scene");
  let activeSceneName: DemoSceneName = resolveDemoSceneName(requestedScene);
  /** `?marssite=…` picks the ported Mars generator's site (the volcano by default). */
  const marsSiteParam = new URLSearchParams(window.location.search).get("marssite");
  /** `?marsweather=clear|dust|global-dust` selects the dry Phase 23.2 showcase profile. */
  const marsWeatherParam = new URLSearchParams(window.location.search).get("marsweather");
  const marsWeather = MARS_WEATHER_NAMES.find((mode) => mode === marsWeatherParam);

  /** fe-29: one-shot Mars Dust Storm build overrides (Play again rebuilds in place with a new seed). */
  let stormOverride: { difficulty: StormDifficulty; courseSeed: number } | null = null;
  function loadScene(name: DemoSceneName): void {
    if (currentHandle) {
      currentHandle.dispose?.();
    }
    // Drop the previous controller with its scene: an undisposed one keeps orbiting the old camera
    // (and re-applying every wheel event) for the lifetime of the page.
    controls?.dispose();
    controls = null;

    activeSceneName = name;
    diagnosticScene = name;
    // Scene-specific touch surfaces are driven by the same action callbacks as keyboard input.
    document.body.classList.toggle("scene-vehicle", name === "vehicle" || name === "mars-showcase" || name === "rover-course" || name === "alpine-rescue" || name === "amazon-river" || name === "mars-dust-storm" || name === "offroad" || name === "city");
    document.body.classList.toggle("scene-offroad", name === "offroad");
    document.body.classList.toggle("scene-city", name === "city");
    document.body.classList.toggle("scene-amazon", name === "amazon-river");
    document.body.classList.toggle("scene-mars", name === "mars-showcase");
    document.body.classList.toggle("scene-mars-generator", name === "mars-generator");
    document.body.classList.toggle("scene-storm", name === "mars-dust-storm");
    document.body.classList.toggle("scene-mars-orbit", name === "mars-orbit");
    document.body.classList.toggle("scene-sky", name === "sky");
    document.body.classList.toggle("scene-weather", name === "weather");
    document.body.classList.toggle("scene-rescue", name === "alpine-rescue");
    if (sceneSelect && sceneSelect.value !== name) sceneSelect.value = name;

    // The loading screen belongs to the Mars showcase (model fetch + terrain warm-up); every
    // other scene hides it. Re-entering the showcase restarts the overlay with its own load.
    if (name === "mars-showcase") {
      loadingDismissed = false;
      lastLoadingSync = 0;
      loadingOverlay?.classList.remove("done");
      loadingOverlay?.removeAttribute("hidden");
      loadingActions?.setAttribute("hidden", "");
      loadingModel?.classList.remove("error");
    } else {
      loadingOverlay?.setAttribute("hidden", "");
    }

    if (name === "pbr") {
      currentHandle = buildPbrScene(engine);
    } else if (name === "terrain") {
      currentHandle = buildTerrainScene(engine);
    } else if (name === "realistic") {
      currentHandle = buildRealisticTerrainScene(engine, { preset: "alpine" });
    } else if (name === "mars-generator") {
      // `?marssite=vallesRift` (or any preset key / `lat,lon` pair) moves the ported generator's patch.
      currentHandle = buildMarsGeneratorScene(engine, { site: marsSiteParam ?? undefined });
    } else if (name === "vehicle") {
      currentHandle = buildVehiclePlaygroundScene(engine);
    } else if (name === "particles") {
      currentHandle = buildParticleScene(engine);
    } else if (name === "sky") {
      currentHandle = buildSkyScene(engine);
    } else if (name === "weather") {
      currentHandle = buildWeatherScene(engine);
    } else if (name === "thaw") {
      currentHandle = buildThawScene(engine);
    } else if (name === "mars-showcase") {
      currentHandle = buildMarsShowcaseScene(engine, { marsWeather });
      if (boundsOn) (currentHandle as MarsShowcaseSceneHandle).setDebugBounds("on");
    } else if (name === "rover-course") {
      // fe-32: `?tier=` caps the lamp spot shadows (low 1, medium 2, high 6) like the other tier knobs.
      const forcedTier = new URLSearchParams(window.location.search).get("tier");
      currentHandle = buildRoverCourseScene(engine, {
        deviceTier: forcedTier === "low" || forcedTier === "medium" || forcedTier === "high" ? forcedTier : undefined,
      });
    } else if (name === "skinning") {
      currentHandle = buildSkinningScene(engine);
    } else if (name === "gltf-skin") {
      currentHandle = buildGltfSkinScene(engine);
    } else if (name === "alpine-rescue") {
      // `?tier=low|medium|high` forces the device tier (forest density, texture sizes, shadows).
      const forced = new URLSearchParams(window.location.search).get("tier");
      const tier =
        forced === "low" || forced === "medium" || forced === "high"
          ? forced
          : classifyDeviceTier(readDeviceCapabilityHints(undefined, engine.gpu.adapter as unknown as Parameters<typeof readDeviceCapabilityHints>[1])).tier;
      currentHandle = buildAlpineRescueScene(engine, { deviceTier: tier });
    } else if (name === "amazon-river") {
      currentHandle = buildAmazonRiverScene(engine);
    } else if (name === "mars-dust-storm") {
      // `?difficulty=` is only the starting value: the four difficulty buttons and the touch pad switch
      // it live and restart the run. Expert/Unreal send a buried or flipped rover back to the last beam.
      const query = new URLSearchParams(window.location.search);
      currentHandle = buildMarsDustStormScene(engine, {
        // fe-29: easy | advanced | expert | unreal (`hard` = expert).
        difficulty: stormOverride?.difficulty ?? parseStormDifficulty(query.get("difficulty")),
        quality: stormQualityForPlatform(platform.os),
        // fe-28: a fresh random course every load; `?seed=<uint32>` replays one (tests, sharing).
        courseSeed: stormOverride?.courseSeed ?? randomCourseSeed(query.get("seed")),
        // fe-29: Play again — rebuild this scene in place (no reload) with a fresh random seed. Deferred
        // so the click handler and the current frame finish before the old scene is disposed.
        onNewCourse: (difficulty) => {
          setTimeout(() => {
            stormOverride = { difficulty, courseSeed: randomCourseSeed(null) };
            loadScene("mars-dust-storm");
          }, 0);
        },
        // fe-28: `?tier=low|medium|high` forces the device tier; `?mute=1` mutes the finale jingle.
        deviceTier: ((t) => (t === "low" || t === "medium" || t === "high" ? t : undefined))(query.get("tier")),
        muted: query.get("mute") === "1",
      });
      stormOverride = null;
    } else if (name === "offroad") {
      // fe-37: `?tier=low|medium|high` forces the device tier (grid, forest, litter, shadows).
      const forced = new URLSearchParams(window.location.search).get("tier");
      const tier =
        forced === "low" || forced === "medium" || forced === "high"
          ? forced
          : classifyDeviceTier(readDeviceCapabilityHints(undefined, engine.gpu.adapter as unknown as Parameters<typeof readDeviceCapabilityHints>[1])).tier;
      // fe-37b: `?weather=clear|overcast|rain|snow|mud` picks the starting weather (menu / 1–5 change it).
      const weatherParam = new URLSearchParams(window.location.search).get("weather");
      const weather = OFFROAD_WEATHER_NAMES.find((w) => w === weatherParam);
      currentHandle = buildOffroadHillScene(engine, { deviceTier: tier, weather });
    } else if (name === "city") {
      // City Streets: `?tier=` forces the device tier (traffic, shadows); `?seed=` replays a traffic + finish layout.
      const query = new URLSearchParams(window.location.search);
      const forced = query.get("tier");
      const tier =
        forced === "low" || forced === "medium" || forced === "high"
          ? forced
          : classifyDeviceTier(readDeviceCapabilityHints(undefined, engine.gpu.adapter as unknown as Parameters<typeof readDeviceCapabilityHints>[1])).tier;
      const seedParam = Number(query.get("seed"));
      const trafficParam = Number(query.get("traffic"));
      currentHandle = buildCityDriveScene(engine, {
        deviceTier: tier,
        seed: query.get("seed") !== null && Number.isFinite(seedParam) ? seedParam >>> 0 : undefined,
        traffic: query.get("traffic") !== null && Number.isFinite(trafficParam) ? Math.max(0, Math.min(120, Math.floor(trafficParam))) : undefined,
      });
    } else if (name === "mars-orbit") {
      // fe-39: `?tier=` forces the device tier; `?ls=` the starting season; `?touchdiag=1` opens the diagnostics.
      // fe-40: `?mola=phone|tablet|desktop|off` selects the real MOLA elevation atlas (default: by tier and device).
      const query = new URLSearchParams(window.location.search);
      const forced = query.get("tier");
      const lsParam = Number(query.get("ls"));
      currentHandle = buildMarsOrbitScene(engine, {
        canvas,
        deviceTier: forced === "low" || forced === "medium" || forced === "high" ? forced : undefined,
        startLs: query.get("ls") !== null && Number.isFinite(lsParam) ? lsParam : undefined,
        diagnostics: query.get("touchdiag") === "1",
        instantTransitions: query.get("moinstant") === "1",
        // fe-40: `?mola=phone|tablet|desktop` picks the real-elevation atlas size, `?mola=off` the procedural planet.
        mola: query.get("mola"),
        bakeBudgetMs: query.get("mobake") !== null && Number(query.get("mobake")) > 0 ? Number(query.get("mobake")) : undefined,
        detail: query.get("modetail") !== "0",
      });
    } else if (name === "ui") {
      // The engine-native UI framework (docs/UI.md): drawn by the WebGPU UI overlay pass.
      currentHandle = buildUIShowcaseScene(engine, canvas, new URLSearchParams(window.location.search));
    } else if (name === "scripting") {
      // Phase 18 exit criterion: a whole game written as scripts against the public API.
      currentHandle = buildScriptingScene(engine);
    } else if (name === "hurricane") {
      // fe-33: `?tier=low|medium|high` forces the device tier (ocean grid, rain, palms, shadows).
      const forced = new URLSearchParams(window.location.search).get("tier");
      const tier =
        forced === "low" || forced === "medium" || forced === "high"
          ? forced
          : classifyDeviceTier(readDeviceCapabilityHints(undefined, engine.gpu.adapter as unknown as Parameters<typeof readDeviceCapabilityHints>[1])).tier;
      currentHandle = buildHurricaneScene(engine, { deviceTier: tier });
    } else {
      currentHandle = buildCubesScene(engine);
    }
    if (controlsHint) controlsHint.textContent = currentHandle.controlsHint ?? DEFAULT_HINT;

    engine.setScene(currentHandle.scene);
    const settings = currentHandle.scene.settings;
    btnHdr?.classList.toggle("active", settings.hdr);
    btnBloom?.classList.toggle("active", settings.bloom.enabled);
    if (btnBloom) btnBloom.disabled = !settings.hdr;
    btnShadows?.classList.toggle("active", settings.shadow.enabled);
    btnPrepass?.classList.toggle("active", settings.depthPrepass);
    btnSsao?.classList.toggle("active", settings.ssao.enabled);
    if (btnSsao) btnSsao.disabled = !settings.depthPrepass;
    btnClustered?.classList.toggle("active", settings.clusteredLighting);
    // The rig's lamps belonged to the scene that was just replaced.
    stressLamps = [];
    btnStress?.classList.remove("active");
    btnCascades?.classList.toggle("active", settings.shadow.debugCascades);
    if (btnCascades) btnCascades.disabled = !settings.shadow.enabled;
    btnTmAces?.classList.toggle("active", settings.toneMapping === "aces");
    btnTmFilmic?.classList.toggle("active", settings.toneMapping === "filmic");
    btnTmReinhard?.classList.toggle("active", settings.toneMapping === "reinhard");
    btnTmNone?.classList.toggle("active", settings.toneMapping === "none");
    // Scene modules own their camera policy (starting framing, zoom range, surface constraint).
    // Pass the setup into the constructor so the first pose is the scene's, not the defaults.
    controls = new OrbitControls(currentHandle.cameraEntity, canvas, currentHandle.camera ?? {});
  }

  const marsGenTime = document.getElementById("mg-time") as HTMLInputElement | null;
  const setMarsGeneratorTime = (hours: number): void => {
    const handle = currentHandle as MarsGeneratorSceneHandle | null;
    if (!handle || activeSceneName !== "mars-generator") return;
    const time = (hours + 24) % 24;
    handle.setSolarTime(time);
    if (marsGenTime) marsGenTime.value = String(time);
  };
  document.getElementById("mg-time-back")?.addEventListener("click", () => setMarsGeneratorTime(Number(marsGenTime?.value ?? 14) - 1));
  document.getElementById("mg-time-forward")?.addEventListener("click", () => setMarsGeneratorTime(Number(marsGenTime?.value ?? 14) + 1));
  marsGenTime?.addEventListener("input", () => setMarsGeneratorTime(Number(marsGenTime.value)));
  for (const [id, mode] of [["mg-clear", "clear"], ["mg-dust", "dust"], ["mg-global-dust", "global-dust"]] as const) {
    document.getElementById(id)?.addEventListener("click", () => {
      if (activeSceneName === "mars-generator") (currentHandle as MarsGeneratorSceneHandle | null)?.setWeather(mode);
    });
  }

  loadScene(activeSceneName);
  engine.start();

  // Debug bounds: the renderer draws every renderable's AABB (culled ones included) and the Mars
  // scene forces its rover footprint boxes on. `?bounds=1` pre-enables for shareable debug links.
  function setBounds(on: boolean): void {
    boundsOn = on;
    engine.renderer.debugBounds = on;
    (currentHandle as MarsShowcaseSceneHandle | null)?.setDebugBounds?.(on ? "on" : "off");
    btnBounds?.classList.toggle("active", on);
  }
  btnBounds?.addEventListener("click", () => setBounds(!boundsOn));
  if (new URLSearchParams(window.location.search).get("bounds") === "1") setBounds(true);
  // `?lightculling=cpu|gpu` pins the cluster fill for shareable A/B links (`auto` is the startup value).
  const cullingParam = new URLSearchParams(window.location.search).get("lightculling");
  if (cullingParam === "cpu" || cullingParam === "gpu") engine.renderer.lightCulling = cullingParam;
  // `?objectculling=cpu|gpu` and `?occlusionculling=0|1` do the same for the batch culler (Phase 13.5).
  const objectCullingParam = new URLSearchParams(window.location.search).get("objectculling");
  if (objectCullingParam === "cpu" || objectCullingParam === "gpu") engine.renderer.objectCulling = objectCullingParam;
  const occlusionParam = new URLSearchParams(window.location.search).get("occlusionculling");
  if (occlusionParam === "0" || occlusionParam === "1") engine.renderer.occlusionCulling = occlusionParam === "1";
  // `?indirectdraws=0|1` pins how `forge.main` submits: the culler's indirect records (Phase 13.6) or
  // one direct draw per batch.
  const indirectParam = new URLSearchParams(window.location.search).get("indirectdraws");
  if (indirectParam === "0" || indirectParam === "1") engine.renderer.indirectDraws = indirectParam === "1";
  // Per-instance population culling (Phase A): sized from the device tier (PR #100) — every tier
  // culls per instance, the low tier skips the per-instance HiZ test. `?tier=` (fe-28) forces the
  // tier; `?popcull=0|1` pins the switch for A/B links.
  {
    const query = new URLSearchParams(window.location.search);
    const forced = query.get("tier");
    const tier =
      forced === "low" || forced === "medium" || forced === "high"
        ? forced
        : classifyDeviceTier(readDeviceCapabilityHints(undefined, engine.gpu.adapter as unknown as Parameters<typeof readDeviceCapabilityHints>[1])).tier;
    const knobs = populationCullingForTier(tier);
    engine.renderer.populationCulling = knobs.populationCulling;
    engine.renderer.populationOcclusion = knobs.populationOcclusion;
    engine.renderer.populationShadowCulling = knobs.populationShadowCulling;
    engine.renderer.populationDistanceScale = knobs.populationDistanceScale;
    // `?popdist=<scale>` pins the draw-distance multiplier and `?popfade=<fraction>` the fade share (fe-31).
    const popDist = Number(query.get("popdist"));
    if (query.has("popdist") && popDist > 0) engine.renderer.populationDistanceScale = popDist;
    const popFade = Number(query.get("popfade"));
    if (query.has("popfade") && popFade >= 0) engine.renderer.populationFadeFraction = popFade;
    // `?popshadow=all|cascades|off` pins the device shadow-caster cull (fe-31) for A/B links.
    const popShadow = query.get("popshadow");
    if (popShadow === "all" || popShadow === "cascades" || popShadow === "off") engine.renderer.populationShadowCulling = popShadow;
    const popCull = query.get("popcull");
    if (popCull === "0" || popCull === "1") engine.renderer.populationCulling = popCull === "1";
  }

  // Loading screen: the overlay tracks the GLB fetch/parse/build phases and the terrain stream,
  // fades out once both are live, and offers retry / skip when the fetch fails.
  const hideLoading = (): void => {
    loadingDismissed = true;
    loadingOverlay?.classList.add("done");
    window.setTimeout(() => loadingOverlay?.setAttribute("hidden", ""), 600);
  };
  const mb = (bytes: number): string => (bytes / 1048576).toFixed(1);
  function updateLoadingOverlay(now: number): void {
    if (activeSceneName !== "mars-showcase" || loadingDismissed || now - lastLoadingSync < 200) return;
    lastLoadingSync = now;
    const mars = (currentHandle as MarsShowcaseSceneHandle | null)?.marsState?.();
    if (!mars || !loadingOverlay) return;
    if (mars.modelError) {
      loadingModel?.classList.add("error");
      if (loadingModel) loadingModel.textContent = `model: FAILED — ${mars.modelError}`;
      loadingActions?.removeAttribute("hidden");
      loadingBarFill?.classList.remove("indeterminate");
    } else {
      loadingModel?.classList.remove("error");
      loadingActions?.setAttribute("hidden", "");
      const p = mars.modelProgress;
      if (loadingModel) {
        if (mars.modelLoaded) loadingModel.textContent = "model: loaded";
        else if (p?.phase === "fetch")
          loadingModel.textContent = p.totalBytes ? `model: downloading ${mb(p.receivedBytes)} / ${mb(p.totalBytes)} MB` : `model: downloading ${mb(p.receivedBytes)} MB…`;
        else if (p?.phase === "parse") loadingModel.textContent = "model: parsing GLB…";
        else loadingModel.textContent = "model: building geometry…";
      }
      if (loadingBarFill) {
        if (mars.modelLoaded) {
          loadingBarFill.classList.remove("indeterminate");
          loadingBarFill.style.width = "100%";
        } else if (p?.phase === "fetch" && p.totalBytes) {
          loadingBarFill.classList.remove("indeterminate");
          loadingBarFill.style.width = `${Math.min(100, (p.receivedBytes / p.totalBytes) * 100).toFixed(1)}%`;
        } else {
          loadingBarFill.classList.add("indeterminate");
        }
      }
    }
    if (loadingTerrain) loadingTerrain.textContent = `terrain: ${mars.terrainReadyChunks}/${mars.terrainChunks} chunks ready · ${mb(mars.terrainResidentBytes)} MB · analytic Mars`;
    if (mars.modelLoaded && mars.terrainRoverChunkReady) hideLoading();
  }
  loadingRetry?.addEventListener("click", () => {
    (currentHandle as MarsShowcaseSceneHandle | null)?.retryModelLoad?.();
    loadingActions?.setAttribute("hidden", "");
    loadingModel?.classList.remove("error");
  });
  loadingContinue?.addEventListener("click", hideLoading);

  sceneSelect?.addEventListener("change", () => {
    const next = sceneSelect.value;
    if (isDemoSceneName(next)) loadScene(next);
  });

  function setToneMapping(mode: ToneMapping): void {
    if (!currentHandle) return;
    currentHandle.scene.settings.toneMapping = mode;
    btnTmAces?.classList.toggle("active", mode === "aces");
    btnTmFilmic?.classList.toggle("active", mode === "filmic");
    btnTmReinhard?.classList.toggle("active", mode === "reinhard");
    btnTmNone?.classList.toggle("active", mode === "none");
  }

  btnTmAces?.addEventListener("click", () => setToneMapping("aces"));
  btnTmFilmic?.addEventListener("click", () => setToneMapping("filmic"));
  btnTmReinhard?.addEventListener("click", () => setToneMapping("reinhard"));
  btnTmNone?.addEventListener("click", () => setToneMapping("none"));

  // Rendering toggles. Each writes scene settings only; the renderer re-plans the frame graph from
  // them next frame (no engine restart, no pipeline rebuild beyond the first use of a variant).
  function syncRenderButtons(): void {
    const s = currentHandle?.scene.settings;
    if (!s) return;
    btnHdr?.classList.toggle("active", s.hdr);
    btnBloom?.classList.toggle("active", s.bloom.enabled);
    if (btnBloom) btnBloom.disabled = !s.hdr;
    btnShadows?.classList.toggle("active", s.shadow.enabled);
    btnPrepass?.classList.toggle("active", s.depthPrepass);
    btnSsao?.classList.toggle("active", s.ssao.enabled);
    // SSAO reads the prepass depth: without the prepass there is nothing for it to do.
    if (btnSsao) btnSsao.disabled = !s.depthPrepass;
    btnCascades?.classList.toggle("active", s.shadow.debugCascades);
    if (btnCascades) btnCascades.disabled = !s.shadow.enabled;
    btnClustered?.classList.toggle("active", s.clusteredLighting);
    btnStress?.classList.toggle("active", stressLamps.length > 0);
  }
  function setHdr(on: boolean): void {
    if (!currentHandle) return;
    currentHandle.scene.settings.hdr = on;
    syncRenderButtons();
  }
  function setBloom(on: boolean): void {
    if (!currentHandle) return;
    currentHandle.scene.settings.bloom.enabled = on;
    syncRenderButtons();
  }
  function setShadows(on: boolean): void {
    if (!currentHandle) return;
    currentHandle.scene.settings.shadow.enabled = on;
    syncRenderButtons();
  }
  function setSpotShadows(on: boolean): void {
    currentHandle?.setSpotShadows?.(on);
  }
  function setPointShadows(on: boolean): void {
    currentHandle?.setPointShadows?.(on);
  }
  function setDepthPrepass(on: boolean): void {
    if (!currentHandle) return;
    currentHandle.scene.settings.depthPrepass = on;
    syncRenderButtons();
  }
  function setSsao(on: boolean): void {
    if (!currentHandle) return;
    currentHandle.scene.settings.ssao.enabled = on;
    syncRenderButtons();
  }
  function setClusteredLighting(on: boolean): void {
    if (!currentHandle) return;
    currentHandle.scene.settings.clusteredLighting = on;
    syncRenderButtons();
  }
  /**
   * Which half of the cluster grid build runs on the device (Phase 13.4). Same grid either way, so
   * flipping it while the demo runs is a valid A/B: the picture must not move. `auto` (the startup
   * value) fills on the GPU on a real device and on the CPU when there is no WebGPU device to fill it.
   */
  function setLightCulling(mode: "auto" | "cpu" | "gpu"): void {
    engine.renderer.lightCulling = mode;
    syncRenderButtons();
  }
  /**
   * Where batch visibility is decided (Phase 13.5): `forge.objects.cull` on the device, or the CPU
   * twin. Both write the same visibility buffer the vertex stage reads, so the picture must not move —
   * that is what the A/B in `tools/browser-check.mjs` asserts. `auto` (the startup value) picks the
   * device path on a real device and the twin on a mock one.
   */
  function setObjectCulling(mode: "auto" | "cpu" | "gpu"): void {
    engine.renderer.objectCulling = mode;
    syncRenderButtons();
  }
  /** The HiZ stage of the object culler (Phase 13.5): conservative, so turning it off may add draws. */
  function setOcclusionCulling(on: boolean): void {
    engine.renderer.occlusionCulling = on;
    syncRenderButtons();
  }
  /**
   * How `forge.main` submits its draws (Phase 13.6): through the culler's indirect records — one per
   * batch, with the instance count the cull pass decided — or as one direct draw per batch, where the
   * visibility word collapses a culled batch in the vertex stage instead. Both draw the same frame,
   * which is what the A/B in `tools/browser-check.mjs` asserts; the difference is that a zero-instance
   * record never runs the batch's vertex shader at all.
   */
  function setIndirectDraws(on: boolean): void {
    engine.renderer.indirectDraws = on;
    syncRenderButtons();
  }
  /**
   * A draw distance over every renderable in the active scene (0 = none): the object culler's
   * per-batch distance test, driven from the outside so the browser gate can make the device cull a
   * batch that the frame *did* build — a batch the camera can see, dropped by the culler alone. That
   * is the case where an indirect record with zero instances and a clip-collapsed direct draw differ
   * in what they cost, which is the one thing a pixel comparison cannot see.
   */
  function setObjectDistance(metres: number): void {
    const scene = currentHandle?.scene;
    if (!scene) return;
    // The limits the active scene shipped with, captured on the first override and put back by a
    // negative argument: a scene that culls its own props (grass at 28 m, terrain at 1.2 km) must not
    // have them rewritten by a check that only meant to turn the knob for one frame.
    sceneDistanceLimits ??= new Map(
      scene.world
        .liveEntityIds()
        .map((id) => [id, scene.world.facade(id)?.get(Renderable)?.maxDistance ?? 0] as const),
    );
    for (const id of scene.world.liveEntityIds()) {
      const renderable = scene.world.facade(id)?.get(Renderable);
      if (!renderable) continue;
      renderable.maxDistance = metres < 0 ? (sceneDistanceLimits.get(id) ?? 0) : metres;
    }
    if (metres < 0) sceneDistanceLimits = null;
    syncRenderButtons();
  }
  /**
   * Many-light rig (Phase 13.3): `count` static point lamps over the active scene, so the demo — and
   * the browser gate — can drive more lights than the old fixed 16-entry uniform list could carry.
   * Static on purpose: with the loop frozen the frame is bit-reproducible, which is what the
   * clustering pixel A/B in `tools/browser-check.mjs` needs. Pass 0 to take them back out.
   *
   * `tight` stacks them into one small ball instead of spreading them over a grid. Every lamp then
   * lands in the same cluster, the cluster's candidate count goes past the 32-per-cluster cap, and the
   * fill has to evict — the one code path the spread-out rig never reaches. It is also what makes the
   * GPU fill's eviction rule checkable on a real device: both fills must keep the same 32 lamps, and a
   * different tie-break or ordering would change which small pools of light are on the ground. The
   * intensities are distinct on purpose, so "the same 32" is not a matter of taste.
   */
  function setStressLights(count: number, tight = false): void {
    const scene = currentHandle?.scene;
    if (!scene) return;
    for (const lamp of stressLamps) scene.destroyEntity(lamp);
    stressLamps = [];
    const wanted = Math.max(0, Math.floor(count));
    const side = Math.max(1, Math.ceil(Math.sqrt(wanted)));
    const stepX = 10 / Math.max(1, side - 1);
    const stepZ = 8 / Math.max(1, side - 1);
    for (let i = 0; i < wanted; i++) {
      const x = tight ? 0.06 * Math.cos(i * 2.4) : ((i % side) - (side - 1) / 2) * stepX;
      const z = tight ? 0.06 * Math.sin(i * 2.4) : (Math.floor(i / side) - (side - 1) / 2) * stepZ;
      // Low and tight on purpose: a 1.8 m pool of light on the ground reads clearly on camera and
      // covers a handful of clusters, so the spread rig demonstrates "many lights", not "many lights
      // all in the same cluster" (which is what the 32-per-cluster cap is for — and what the stacked
      // rig is for). The stacked lamps are dimmer and shorter-ranged so that 32 of them do not blow
      // the tone mapper out to white, which would hide which 32 they are.
      const entity = scene.createTransformedEntity(`stress-lamp-${i}`, new Vec3(x, tight ? 0.55 : 0.75 + (i % 3) * 0.45, z));
      const lamp = new Light();
      lamp.kind = "point";
      lamp.range = tight ? 1.2 : 1.8;
      lamp.intensity = tight ? 0.9 + 0.35 * (i % 7) : 11;
      lamp.castShadow = false;
      // Spread the hues so the grid reads as separate lamps rather than one wash of white.
      const t = (i / Math.max(1, wanted - 1)) * Math.PI * 2;
      lamp.setColor(0.6 + 0.4 * Math.sin(t), 0.6 + 0.4 * Math.sin(t + 2.09), 0.6 + 0.4 * Math.sin(t + 4.19));
      scene.world.addComponent(entity.id, lamp);
      stressLamps.push(entity);
    }
    syncRenderButtons();
  }
  function setCascadeDebug(on: boolean): void {
    if (!currentHandle) return;
    currentHandle.scene.settings.shadow.debugCascades = on;
    syncRenderButtons();
  }
  btnHdr?.addEventListener("click", () => setHdr(!currentHandle?.scene.settings.hdr));
  btnBloom?.addEventListener("click", () => setBloom(!currentHandle?.scene.settings.bloom.enabled));
  btnShadows?.addEventListener("click", () => setShadows(!currentHandle?.scene.settings.shadow.enabled));
  btnPrepass?.addEventListener("click", () => setDepthPrepass(!currentHandle?.scene.settings.depthPrepass));
  btnSsao?.addEventListener("click", () => setSsao(!currentHandle?.scene.settings.ssao.enabled));
  btnClustered?.addEventListener("click", () => setClusteredLighting(!currentHandle?.scene.settings.clusteredLighting));
  btnStress?.addEventListener("click", () => setStressLights(stressLamps.length > 0 ? 0 : 36));
  btnCascades?.addEventListener("click", () => setCascadeDebug(!currentHandle?.scene.settings.shadow.debugCascades));
  syncRenderButtons();

  // The browser gate freezes the animation so two readbacks differ only by the toggle between them.
  let animating = true;
  /** Per-entity `Renderable.maxDistance` before the first `setObjectDistance` override. */
  let sceneDistanceLimits: Map<EntityId, number> | null = null;

  // Animation & HUD loop
  let last = performance.now();
  let firstError: string | null = null;
  let shownError: string | null = null;

  const overrideEye = new Vec3();
  const overrideTarget = new Vec3();
  const overrideRotation = new Quat();
  const frameLoop = (): void => {
    const now = performance.now();
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;

    if (currentHandle && animating) {
      currentHandle.update(dt);
      const follow = currentHandle.followTarget?.();
      if (follow && controls) controls.target.set(follow.x, follow.y, follow.z);
    }
    updateLoadingOverlay(now);
    // Recomputed every frame so the surface constraint tracks terrain that streams in under a
    // stationary camera; it is a few trig ops plus (on the terrain scene) two height samples.
    const override = currentHandle && animating ? currentHandle.cameraOverride?.() ?? null : null;
    if (override && currentHandle) {
      const t = currentHandle.cameraEntity.transform;
      t.position = overrideEye.set(override.eye[0], override.eye[1], override.eye[2]);
      if (override.rotation) t.rotation = overrideRotation.set(override.rotation[0], override.rotation[1], override.rotation[2], override.rotation[3]);
      else t.lookAt(overrideTarget.set(override.target[0], override.target[1], override.target[2]));
    } else {
      controls?.update();
    }

    const st = engine.stats();
    const health = st.deviceLost
      ? "DEVICE LOST"
      : st.deviceFatal
        ? "GPU FAILED — reload the page"
        : st.gpuErrors > 0
          ? `gpu errors ${st.gpuErrors}`
          : "gpu ok";
    const r = st.render;
    const path = r.hdr ? `hdr rgba16float${r.bloomMips > 0 ? ` · bloom ${r.bloomMips} mips` : ""}` : "ldr direct";
    const shadowMaps =
      `${r.shadowCascades > 0 ? `csm ${r.shadowCascades}x` : ""}${r.shadowCascades > 0 && (r.spotShadowMaps > 0 || r.pointShadowMaps > 0) ? " + " : ""}` +
      `${r.spotShadowMaps > 0 ? `spot ${r.spotShadowMaps}x` : ""}${r.spotShadowMaps > 0 && r.pointShadowMaps > 0 ? " + " : ""}${r.pointShadowMaps > 0 ? `point ${r.pointShadowMaps}x${r.pointShadowMaps * 6}f` : ""}`;
    const shadows = shadowMaps ? `${shadowMaps} (${r.shadowsDrawn} draws, ${r.shadowsCulled} culled)` : "shadows off";
    const sky = r.sky ? `sky ${r.skySamples} spp` : "sky off";
    const depth = r.depthPrepass ? `prepass ${r.prepassDraws} draws  ·  ${r.ssao ? "ssao half-res" : "ssao off"}` : "no prepass  ·  ssao off";
    // The device path's counters arrive one frame late (a readback cannot be known sooner), so the
    // first frames after a switch read zero tested while the words are already being written.
    const cull =
      `${engine.renderer.objectCulling} cull${engine.renderer.occlusionCulling && engine.renderer.objectCulling === "gpu" ? "+hiz" : ""}` +
      (r.cullTested > 0
        ? ` ${r.cullTested} tested (${r.cullFrustum} off-screen, ${r.cullDistance} distant, ${r.cullOccluded} occluded)` +
          ` → ${r.cullVisible} drawn${engine.renderer.indirectDraws ? `, ${r.indirectDraws} indirect (${r.cullRecordZeroed} zero)` : ""}`
        : " (counters pending)");
    // Per-instance population culling (Phase A): instances in vs drawn, a frame or two late.
    const popCull =
      r.populationCullBatches > 0
        ? `pop cull${engine.renderer.populationOcclusion ? "+hiz" : ""} ${r.populationCullBatches} batches: ${r.populationInstancesTested} in → ${r.populationInstancesDrawn} drawn` +
          ` (${r.populationCulledFrustum} off-screen, ${r.populationCulledDistance} distant, ${r.populationCulledOccluded} occluded, ${r.populationCulledBatch} batch-culled)`
        + `\npop dist ×${engine.renderer.populationDistanceScale} fade ${Math.round(engine.renderer.populationFadeFraction * 100)}%`
        + (r.populationShadowDraws > 0
          ? `  ·  pop shadow ${engine.renderer.populationShadowCulling} ${r.populationShadowDraws} draws: ${r.populationShadowInstancesTested} in → ${r.populationShadowInstancesDrawn} drawn`
          : "")
        : r.populationBatches > 0
          ? `pop cull per-batch (${r.populationInstances} instances in ${r.populationBatches} batches)`
          : "";
    const fill = r.clusterFill === "gpu" ? "gpu fill" : r.clusterFill === "cpu" ? "cpu fill" : "";
    const lights = r.clusteredLighting
      ? `lights ${r.lights}  ·  clustered ${r.clusteredLights} over ${r.clustersUsed} clusters (${r.clusterIndices} indices, cap ${r.maxLightsPerCluster}, ${fill})${r.lightsDropped ? "  ·  DROPPED" : ""}`
      : `lights ${r.lights} in the fixed uniform list${r.lightsDropped ? "  ·  DROPPED" : ""}`;
    const aliased = r.aliasedBytes > 0 ? `  (${(r.aliasedBytes / 1024).toFixed(0)} KiB aliased)` : "";
    hud.textContent =
      `scene [${activeSceneName.toUpperCase()}]  frame ${st.frame}  fps ${st.fps.toFixed(1)}\n` +
      `draws ${st.drawCalls}  tris ${st.triangles}  instances ${st.instances}\n` +
      `sim ${st.simTimeMs.toFixed(2)}ms  render ${st.renderTimeMs.toFixed(2)}ms\n` +
      `${path}  ·  ${shadows}  ·  ${sky}\n` +
      `${depth}  ·  ${cull}\n` +
      (popCull ? `${popCull}\n` : "") +
      `${lights}\n` +
      `graph ${r.passes} passes (${r.culledPasses} culled)  ${r.transientTextures} transients → ${r.physicalTextures} textures${aliased}\n` +
      `${where}  ${canvas.width}x${canvas.height}  ${health}`;
    // Phase 23 reference contract: the Mars scene folds public engine diagnostics and its own
    // streaming/particle/traversal state into one HUD + browser snapshot. GPU time stays explicitly
    // n/a when timestamp queries are unsupported or have not resolved; it is never estimated.
    if (activeSceneName === "mars-showcase") {
      const reference = (currentHandle as MarsShowcaseSceneHandle | null)?.marsReferenceState?.();
      if (reference) {
        const ms = (value: number | null): string => value === null ? "n/a" : `${value.toFixed(2)}ms`;
        const count = (value: number | null): string => value === null ? "n/a" : String(value);
        const memory = reference.telemetry.gpuMemoryBytes;
        const fps = reference.telemetry.fps;
        hud.textContent +=
          `\nref ${reference.status.toUpperCase()} · fps ${fps === null ? "n/a" : fps.toFixed(1)} · cpu ${ms(reference.telemetry.cpuFrameMs)} gpu ${ms(reference.telemetry.gpuFrameMs)}` +
          ` · physics ${ms(reference.telemetry.physicsMs)} terrain ${ms(reference.telemetry.terrainMs)} stream ${ms(reference.telemetry.streamingMs)}` +
          `\nref particles ${reference.telemetry.particleCount} · visible ${count(reference.telemetry.visibleObjects)}` +
          ` · chunks ${reference.telemetry.loadedChunks} · gpu mem ${memory === null ? "n/a" : `${(memory / 1048576).toFixed(1)}MB`}` +
          `\ntraverse ${reference.traversal.distanceMeters.toFixed(1)}m / ${reference.traversal.visitedChunks} chunks` +
          ` · moving ${reference.traversal.movingSeconds.toFixed(1)}s · gaps ${reference.traversal.terrainGapFrames}` +
          `\ngpu world ${reference.gpuWorld.objectCulling}/${reference.gpuWorld.indirectDrawsEnabled ? "indirect" : "direct"}` +
          ` · managed ${count(reference.gpuWorld.managedBatches)} batches / ${count(reference.gpuWorld.managedInstances)} instances` +
          ` · cpu-out ${count(reference.gpuWorld.cpuRejectedInstances)}` +
          ` · recent visible ${count(reference.gpuWorld.objectBatchesVisible)}/${count(reference.gpuWorld.objectBatchesTested)}`;
        if (reference.acceptance) {
          const acceptance = reference.acceptance;
          hud.textContent +=
            `\naccept ${acceptance.passed ? "PASS" : "WARMING"} · moving ${acceptance.movingSeconds.toFixed(1)}s/${acceptance.thresholds.movingSeconds}s` +
            ` · path ${acceptance.distanceMeters.toFixed(1)}m · chunks ${acceptance.visitedChunks}` +
            ` · terrain gaps ${acceptance.terrainGapSeconds.toFixed(2)}s · dry violations ${acceptance.dryEnvironmentViolations}` +
            `\ncameras ${acceptance.cameraModes.join(",") || "—"} · env samples ${acceptance.environmentSamples}` +
            ` · ready ${acceptance.modelReady ? "model" : "model?"}/${acceptance.terrainReady ? "terrain" : "terrain?"}` +
            ` · crater route ${reference.craterRoute.passed ? "ready" : "missing"} · asset errors ${acceptance.modelErrors}`;
        }
      }
    }
    const extra = currentHandle?.overlay?.();
    if (activeSceneName === "alpine-rescue") {
      if (rescueHud) rescueHud.textContent = extra ?? "";
    } else if (extra) {
      hud.textContent += `\n${extra}`;
    }

    // Overlays first: the renderer consumes its debug-line buffer during the frame it draws, so a
    // line pushed here lands in this frame's debug pass rather than the next one.
    inspector.drawOverlays();
    profiler.tick(now);
    inspector.tick(now);

    if (st.lastError && st.lastError !== shownError) {
      firstError ??= st.lastError;
      shownError = st.lastError;
      const latest = st.lastError === firstError ? "" : `\n\nlatest:\n${st.lastError}`;
      showError(`GPU errors: ${st.gpuErrors}\n\nfirst:\n${firstError}${latest}`);
    }

    requestAnimationFrame(frameLoop);
  };
  requestAnimationFrame(frameLoop);

  // Interface for browser check and dev tooling
  (window as unknown as { __forge: Record<string, unknown> }).__forge = {
    backend: (engine.gpu as unknown as { caps?: { backend?: string } }).caps?.backend ?? "webgpu",
    /** Current demo selection, exposed for browser verification and local tooling. */
    get sceneName(): string {
      return activeSceneName;
    },
    stats: () => engine.stats(),
    /** UI gallery handle (UIManager, gallery, GPU overlay stats) on `?scene=ui`, else null. */
    ui: () => (activeSceneName === "ui" ? (currentHandle as UIShowcaseHandle | null) : null),
    profilerReport: () => engine.profiler.report(16),
    setProfilerVisible: (visible: boolean) => profiler.setVisible(visible),
    /** Floating Profiler panel geometry (visible · rect · docked edges) for the browser gate. */
    profilerLayout: () => profiler.layout(),
    /** The panel's frame timeline: history, columns, selection and the readout (browser gate). */
    profilerTimeline: () => profilerTimeline(),
    setInspectorVisible: (visible: boolean) => inspector.setVisible(visible),
    setConsoleVisible: (visible: boolean) => consolePanel.setVisible(visible),
    consoleState: () => consolePanel.state(),
    executeConsole: (input: string) => consolePanel.execute(input),
    /** Inspector state (tab · rows · selection · overlays) and geometry for the browser gate. */
    inspectorState: () => inspector.state(),
    inspectorLayout: () => inspector.layout(),
    /** Force one refresh now, for a gate that just changed something and wants it reflected. */
    inspectorRefresh: () => inspector.tick(1e12),
    get scene(): Scene {
      return currentHandle!.scene;
    },
    engine,
    loadScene,
    setToneMapping,
    setHdr,
    setBloom,
    setShadows,
    setSpotShadows,
    setPointShadows,
    setDepthPrepass,
    setSsao,
    setClusteredLighting,
    /** Whether the active scene shades its local lights through the cluster grid. */
    clusteredLighting: () => !!currentHandle?.scene.settings.clusteredLighting,
    setLightCulling,
    /** Which half of the cluster grid build the renderer runs on the device (Phase 13.4). */
    lightCulling: () => engine.renderer.lightCulling,
    setObjectCulling,
    /** Who decides batch visibility (Phase 13.5): "gpu" runs forge.objects.cull, "cpu" the twin. */
    objectCulling: () => engine.renderer.objectCulling,
    setOcclusionCulling,
    /** Whether the object culler's HiZ stage runs (Phase 13.5). */
    occlusionCulling: () => engine.renderer.occlusionCulling,
    /** Per-instance population culling (Phase A) and its HiZ stage; both A/B-able like the batch culler. */
    setPopulationCulling: (on: boolean) => {
      engine.renderer.populationCulling = !!on;
    },
    populationCulling: () => engine.renderer.populationCulling,
    setPopulationOcclusion: (on: boolean) => {
      engine.renderer.populationOcclusion = !!on;
    },
    populationOcclusion: () => engine.renderer.populationOcclusion,
    /** Device culling of population shadow casters (fe-31): "all", "cascades" (low tier) or "off". */
    setPopulationShadowCulling: (mode: "all" | "cascades" | "off") => {
      engine.renderer.populationShadowCulling = mode;
    },
    populationShadowCulling: () => engine.renderer.populationShadowCulling,
    /** Population draw-distance multiplier and fade share (fe-31). */
    setPopulationDistance: (scale: number, fadeFraction?: number) => {
      engine.renderer.populationDistanceScale = scale;
      if (fadeFraction !== undefined) engine.renderer.populationFadeFraction = fadeFraction;
    },
    populationDistance: () => ({ scale: engine.renderer.populationDistanceScale, fade: engine.renderer.populationFadeFraction }),
    setIndirectDraws,
    /** Whether forge.main submits through the culler's indirect records (Phase 13.6). */
    indirectDraws: () => engine.renderer.indirectDraws,
    setObjectDistance,
    setStressLights,
    /** How many rig lamps are in the scene right now (0 when the rig is off). */
    stressLights: () => stressLamps.length,
    setCascadeDebug,
    /** Debug AABB overlay: renderer-wide renderable bounds + the Mars rover footprint boxes. */
    setDebugBounds: (on: boolean) => setBounds(!!on),
    debugBounds: () => boundsOn,
    /** Mars showcase: re-run the GLB fetch (the loading screen's Retry button). */
    retryModelLoad: () => {
      (currentHandle as MarsShowcaseSceneHandle | null)?.retryModelLoad?.();
    },
    setAnimating: (on: boolean) => {
      animating = on;
    },
    /** Whether the demo loop is running its scene `update`. A gate that drives input must check it. */
    animating: () => animating,
    /** Pass names the render graph executed last frame (what the gate asserts against). */
    renderPasses: () => engine.stats().renderPasses,
    /**
     * Phase 17.1: the multiple-scattering LUT the device built, as `(rgb = J_ms / sunIntensity,
     * a = mean rho)` per texel in stored order, and the CPU twin of the same table for the last sky
     * frame. `npm run check:browser` compares the two — the real-WebGPU evidence for the compute
     * passes. Both are diagnostics: the reference costs ~100 ms to build.
     */
    multiScatteringLut: () => engine.renderer.readMultiScatteringLut(),
    multiScatteringBuilds: () => engine.renderer.multiScatteringBuilds,
    multiScatteringReference: () => Array.from(engine.renderer.multiScatteringReference().data),
    /** Camera eye / orbit target / distance — the browser gate asserts zoom & pan against this. */
    camera: () => controls?.state() ?? null,
    /** Re-aim the orbit camera (radians / metres; omitted values keep their current setting). */
    setOrbit: (azimuth?: number, elevation?: number, distance?: number) => {
      if (!controls) return false;
      if (Number.isFinite(azimuth)) controls.azimuth = azimuth!;
      if (Number.isFinite(elevation)) controls.elevation = elevation!;
      if (Number.isFinite(distance)) controls.distance = distance!;
      return true;
    },
    /** Chassis speed/rpm while a vehicle scene is loaded; null otherwise. */
    vehicleState: () => currentHandle?.vehicleState?.() ?? null,
    /**
     * Vehicle playground (Phase 16.6): pose its wheel rig from fixed values so a gate can A/B wheel
     * geometry deterministically; `null` hands the rigs back to physics telemetry. A no-op elsewhere.
     */
    setWheelOverride: (override: { steer: number; travel: number; spin: number } | null) =>
      currentHandle?.setWheelOverride?.(override),
    /** Mars Dust Storm Survival run snapshot (course, guidance, finale); null on other scenes. */
    marsDustStormState: () => (activeSceneName === "mars-dust-storm" ? (currentHandle as MarsDustStormHandle | null)?.stormState?.() ?? null : null),
    /** Rover Course (fe-32): lamp positions + which hold spot-shadow slots; null on other scenes. */
    roverCourseLamps: () => (activeSceneName === "rover-course" ? (currentHandle as RoverCourseHandle | null)?.lampState?.() ?? null : null),
    /** Rover Course (fe-32): park the rover at (x, z) facing yaw (screenshots / checks). */
    roverCourseTeleport: (x: number, z: number, yaw?: number) =>
      activeSceneName === "rover-course" ? (currentHandle as RoverCourseHandle | null)?.teleport?.(x, z, yaw) ?? false : false,
    /** Hurricane (fe-33): storm clock/phase/category/wind snapshot; null on other scenes. */
    hurricaneState: () => (activeSceneName === "hurricane" ? (currentHandle as HurricaneSceneHandle | null)?.hurricaneState?.() ?? null : null),
    /** Hurricane: jump the storm clock to `seconds` (screenshots / checks); `paused` holds it there. */
    hurricaneSeek: (seconds: number, paused = false) => {
      if (activeSceneName !== "hurricane") return false;
      const handle = currentHandle as HurricaneSceneHandle | null;
      handle?.seek(seconds);
      handle?.setPaused(paused);
      return true;
    },
    /** Phase 18: Beacon Defense game state (score, wave, beacon, script stats) while that scene is loaded. */
    scriptingState: () => (activeSceneName === "scripting" ? (currentHandle as ScriptingSceneHandle | null)?.state() ?? null : null),
    /** City Streets run snapshot (timer, penalties, finish, traffic); null on other scenes. */
    cityState: () => (activeSceneName === "city" ? (currentHandle as CitySceneHandle | null)?.snapshot() ?? null : null),
    /** City Streets gate/screenshot hook: place the truck, pick a camera, optionally freeze the traffic. */
    cityPlace: (x: number, z: number, yaw = 0, camera: CityCameraMode = "chase", pauseTraffic = false) => {
      if (activeSceneName !== "city") return false;
      const h = currentHandle as CitySceneHandle;
      h.placeTruck(x, z, yaw);
      h.setCameraMode(camera);
      h.setTrafficPaused(pauseTraffic);
      return true;
    },
    /** City Streets screenshot hook: a free camera from `eye` to `target`. */
    cityLook: (eye: [number, number, number], target: [number, number, number]) => {
      if (activeSceneName !== "city") return false;
      (currentHandle as CitySceneHandle).lookAt(eye, target);
      return true;
    },
    /** City Streets: start a new run (new finish line), seeded when given. */
    cityNewRun: (seed?: number) => {
      if (activeSceneName !== "city") return false;
      (currentHandle as CitySceneHandle).newRun(seed);
      return true;
    },
    /** fe-37: off-road hill lap/camera snapshot while that scene is loaded. */
    offroadState: () => (activeSceneName === "offroad" ? (currentHandle as OffroadSceneHandle | null)?.snapshot() ?? null : null),
    /** fe-37 gate/screenshot hook: place the car at arc length `s` and pick a camera mode. */
    offroadPlace: (s: number, lateral = 0, camera: "chase" | "cab" | "orbit" = "chase", yawOffset = 0) => {
      if (activeSceneName !== "offroad") return false;
      const h = currentHandle as OffroadSceneHandle;
      h.setCameraMode(camera);
      h.placeAt(s, lateral, yawOffset);
      return true;
    },
    /** fe-37b gate/screenshot hook: switch the off-road weather; grip at (s, lateral) for gates. */
    offroadWeather: (name: OffroadWeather) => {
      if (activeSceneName !== "offroad") return false;
      (currentHandle as OffroadSceneHandle).setWeather(name);
      return true;
    },
    /** fe-37b screenshot hook: free camera from (s, lateral, height) looking at (s2, lateral2, height2) above the ground. */
    offroadLook: (a: [number, number, number], b: [number, number, number]) => {
      if (activeSceneName !== "offroad") return false;
      const h = currentHandle as OffroadSceneHandle;
      const pa = h.trackPoint(a[0], a[1]);
      const pb = h.trackPoint(b[0], b[1]);
      h.lookAt([pa[0], pa[1] + a[2], pa[2]], [pb[0], pb[1] + b[2], pb[2]]);
      return true;
    },
    offroadGrip: (s: number, lateral: number) => (activeSceneName === "offroad" ? (currentHandle as OffroadSceneHandle).gripAt(s, lateral) : null),
    /**
     * Hurricane (fe-34) debug: "waterspout" forces one offshore, "strike" fires a bolt (held on
     * screen when `hold`), "hold"/"release" freeze lightning + waterspouts. False on other scenes.
     */
    hurricaneDebug: (action: "waterspout" | "strike" | "cloudflash" | "hold" | "release", hold = false) => {
      if (activeSceneName !== "hurricane") return false;
      const handle = currentHandle as HurricaneSceneHandle | null;
      if (!handle) return false;
      if (action === "waterspout") return handle.forceWaterspout();
      if (action === "strike") return handle.forceStrike(hold);
      if (action === "cloudflash") return handle.forceCloudFlash(hold);
      handle.holdEffects(action === "hold");
      return true;
    },
    /** Mars Orbit Explorer (fe-39): state and test/screenshot hooks. */
    marsOrbitState: () => (activeSceneName === "mars-orbit" ? (currentHandle as MarsOrbitHandle | null)?.marsOrbitState() ?? null : null),
    marsOrbitDive: (latDeg: number, lonDeg: number, opts?: { hours?: number; ls?: number }) => {
      if (activeSceneName === "mars-orbit") (currentHandle as MarsOrbitHandle | null)?.diveTo(latDeg, lonDeg, opts);
    },
    marsOrbitReturn: () => {
      if (activeSceneName === "mars-orbit") (currentHandle as MarsOrbitHandle | null)?.returnToOrbit();
    },
    marsOrbitFocus: (latDeg: number, lonDeg: number) => {
      if (activeSceneName === "mars-orbit") (currentHandle as MarsOrbitHandle | null)?.focusOn(latDeg, lonDeg);
    },
    marsOrbitSetLs: (ls: number) => {
      if (activeSceneName === "mars-orbit") (currentHandle as MarsOrbitHandle | null)?.setSolarLongitude(ls);
    },
    marsOrbitSetHours: (hours: number) => {
      if (activeSceneName === "mars-orbit") (currentHandle as MarsOrbitHandle | null)?.setLocalHours(hours);
    },
    marsOrbitSetSeasonRate: (solsPerSecond: number) => {
      if (activeSceneName === "mars-orbit") (currentHandle as MarsOrbitHandle | null)?.setSeasonRate(solsPerSecond);
    },
    marsOrbitDiagnostics: (visible: boolean) => {
      if (activeSceneName === "mars-orbit") (currentHandle as MarsOrbitHandle | null)?.setDiagnostics(visible);
    },
    marsOrbitZoom: (factor: number) => {
      if (activeSceneName === "mars-orbit") (currentHandle as MarsOrbitHandle | null)?.zoomOrbit(factor);
    },
    /** The live Scene of the Mars Orbit Explorer (browser checks poke at its settings; null elsewhere). */
    marsOrbitScene: () => (activeSceneName === "mars-orbit" ? currentHandle?.scene ?? null : null),
    marsOrbitPick: (x: number, y: number) =>
      activeSceneName === "mars-orbit" ? (currentHandle as MarsOrbitHandle | null)?.pickAt(x, y) ?? null : null,
    /** Mars Dust Storm: move the rover to (x, z) on the ground (browser checks / screenshots). */
    marsDustStormTeleport: (x: number, z: number) =>
      activeSceneName === "mars-dust-storm" ? (currentHandle as MarsDustStormHandle | null)?.teleport?.(x, z) ?? false : false,
    /** Mars Dust Storm (fe-29): simulate a wind throw of (dx, dz) m, lifted `up` m (screenshots / checks). */
    marsDustStormBlow: (dx: number, dz: number, up?: number) => {
      if (activeSceneName === "mars-dust-storm") (currentHandle as MarsDustStormHandle | null)?.debugBlow?.(dx, dz, up);
    },
    /** Mars Dust Storm: skip the finale clock ahead (slow software-GPU screenshot runs). */
    marsDustStormAdvanceFinale: (seconds: number) => {
      if (activeSceneName === "mars-dust-storm") (currentHandle as MarsDustStormHandle | null)?.advanceFinale?.(seconds);
    },
    /** Mission, cargo, relay, weather and vehicle snapshot while Alpine Rescue is loaded. */
    alpineRescueState: () => (currentHandle as AlpineRescueSceneHandle | null)?.snapshot?.() ?? null,
    /** Amazon launch, river-course, current, depth and landmark telemetry; null on other scenes. */
    amazonRiverState: () => (currentHandle as AmazonRiverSceneHandle | null)?.snapshot?.() ?? null,
    setAmazonGear: (position: "F" | "N" | "R") =>
      (currentHandle as AmazonRiverSceneHandle | null)?.setGear?.(position) ?? false,
    setAmazonTrim: (trim: number) => (currentHandle as AmazonRiverSceneHandle | null)?.setTrim?.(trim),
    setAmazonInput: (input: Parameters<AmazonRiverSceneHandle["setInput"]>[0]) =>
      (currentHandle as AmazonRiverSceneHandle | null)?.setInput?.(input),
    /** Gate/screenshot hook: park the Alpine Rescue truck on the road at arc length `s` (+ lateral offset). */
    rescuePlace: (s: number, lateral = 0) => {
      (currentHandle as AlpineRescueSceneHandle | null)?.placeTruck?.(s, lateral);
    },
    /** Gate/screenshot hook: set the Alpine Rescue snow pack depth in metres (0 … 0.55). */
    rescueSnowpack: (depthM: number) => {
      (currentHandle as AlpineRescueSceneHandle | null)?.setSnowpackDepth?.(depthM);
    },
    /** Try the current rescue interaction; returns false when the objective is out of reach. */
    interactRescue: () => (currentHandle as AlpineRescueSceneHandle | null)?.interact?.() ?? false,
    /** Set the Alpine Rescue weather target for a deterministic browser smoke check. */
    setRescueWeather: (preset: "clear" | "overcast" | "rain" | "storm") => {
      (currentHandle as AlpineRescueSceneHandle | null)?.setWeatherTarget?.(preset);
    },
    /** Fountain emitted/capacity/ready while the particle scene is loaded; null otherwise (no fake alive). */
    particleState: () => currentHandle?.particleState?.() ?? null,
    /** Toggle the trail-ribbon draw (Phase 12.4/12.7) in the loaded particle scene. */
    setParticleRibbons: (on: boolean) => currentHandle?.setParticleRibbons?.(!!on),
    /** Mars showcase: rover model state, dust counts and pose; null on other scenes. */
    marsState: () => {
      const handle = currentHandle as MarsShowcaseSceneHandle | null;
      return handle?.marsState?.() ?? null;
    },
    /** Mars showcase: scrub the deterministic solar clock (hours), without changing the rover route. */
    setMarsSolarTime: (hours: number) => {
      if (activeSceneName === "mars-showcase")
        (currentHandle as MarsShowcaseSceneHandle | null)?.setMarsSolarTime?.(hours);
    },
    /** Phase 23.2: select a dry Mars weather profile; null outside Mars Showcase. */
    setMarsWeather: (mode: MarsWeatherMode) => {
      if (activeSceneName === "mars-showcase")
        (currentHandle as MarsShowcaseSceneHandle | null)?.setMarsWeather?.(mode);
    },
    /** Phase 23.7: switch the Mars reference camera (chase, cockpit, free, cinematic). */
    setMarsCameraMode: (mode: "chase" | "cockpit" | "free" | "cinematic") => {
      if (activeSceneName === "mars-showcase")
        (currentHandle as MarsShowcaseSceneHandle | null)?.setMarsCameraMode?.(mode);
    },
    /** Phase 23.7: set a fixed Mars free-camera pose for screenshots and browser gates. */
    setMarsCameraLookAt: (eye: [number, number, number], target: [number, number, number]) => {
      if (activeSceneName === "mars-showcase")
        (currentHandle as MarsShowcaseSceneHandle | null)?.setMarsCameraLookAt?.(eye, target);
    },
    /** Phase 23: versioned telemetry/streaming/traversal contract; null outside Mars Showcase. */
    marsReferenceState: () => {
      const handle = currentHandle as MarsShowcaseSceneHandle | null;
      return activeSceneName === "mars-showcase" ? handle?.marsReferenceState?.() ?? null : null;
    },
    /** Phase 24 GPU-driven workload counters (`forge.gpu-world/1`); null outside Mars Showcase. */
    gpuWorldState: () => {
      const handle = currentHandle as MarsShowcaseSceneHandle | null;
      return activeSceneName === "mars-showcase" ? handle?.marsReferenceState?.()?.gpuWorld ?? null : null;
    },
    /** Start a fresh continuous-traversal accounting window at the rover's current position. */
    resetMarsReferenceTraversal: () => {
      if (activeSceneName === "mars-showcase")
        (currentHandle as MarsShowcaseSceneHandle | null)?.resetMarsReferenceTraversal?.();
    },
    /** Phase 23.9: start the generic Forge input recorder on the Mars rover channel. */
    startMarsReplay: () => {
      if (activeSceneName === "mars-showcase")
        (currentHandle as MarsShowcaseSceneHandle | null)?.startMarsReplay?.();
    },
    /** Phase 23.9: stop Mars recording and return the portable replay document. */
    stopMarsReplay: () => {
      if (activeSceneName !== "mars-showcase") return null;
      return (currentHandle as MarsShowcaseSceneHandle | null)?.stopMarsReplay?.() ?? null;
    },
    /** Phase 23.9: play a portable Mars recording and expose exact state-hash divergences. */
    playMarsReplay: (recording: Parameters<NonNullable<MarsShowcaseSceneHandle["playMarsReplay"]>>[0]) => {
      if (activeSceneName !== "mars-showcase") return null;
      return (currentHandle as MarsShowcaseSceneHandle | null)?.playMarsReplay?.(recording) ?? null;
    },
    /** Phase 23.9: current Mars recording/playback status. */
    marsReplayState: () => {
      if (activeSceneName !== "mars-showcase") return null;
      return (currentHandle as MarsShowcaseSceneHandle | null)?.marsReplayState?.() ?? null;
    },
    /** Ported Mars generator inspector (`?scene=mars-generator`): site, fidelity, generation mode. */
    marsGeneratorState: () => {
      const handle = currentHandle as MarsGeneratorSceneHandle | null;
      return handle?.marsGeneratorState?.() ?? null;
    },
    /** Mars showcase: raise (true) or stow (false) the camera mast; null on other scenes. */
    setMast: (deployed: boolean) => {
      const handle = currentHandle as MarsShowcaseSceneHandle | null;
      handle?.setMast?.(deployed);
    },
    /** Skinned-arm scene (Phase 16.5): skinned-batch/joint counters; null on other scenes. */
    skinningState: () => (currentHandle as SkinningSceneHandle | null)?.skinningState?.() ?? null,
    /** Skinned-arm scene: freeze the idle wave on the pose at `t` for a pixel A/B. */
    setSkinPose: (t: number) => {
      (currentHandle as SkinningSceneHandle | null)?.setSkinPose?.(t);
    },
    /** glTF skin scene (Phase 16.1f): load/clip/skinned-batch state; null on other scenes. */
    gltfSkinState: () => (currentHandle as GltfSkinSceneHandle | null)?.gltfSkinState?.() ?? null,
    /** glTF skin scene: freeze the imported clip at `t` seconds. */
    setGltfSkinMaterialFeature: (feature: GltfMaterialFeature, on: boolean) => {
      (currentHandle as GltfSkinSceneHandle | null)?.setGltfSkinMaterialFeature?.(feature, on);
    },
    setGltfSkinTime: (t: number) => {
      (currentHandle as GltfSkinSceneHandle | null)?.setGltfSkinTime?.(t);
    },
    /** Mars showcase: unfold (true) or stow (false) the robotic arm; a no-op on other scenes. */
    setArm: (deployed: boolean) => {
      const handle = currentHandle as MarsShowcaseSceneHandle | null;
      handle?.setArm?.(deployed);
    },
    /** Sky scene: scrub the day/night clock (hours) and read the sun back; null on other scenes. */
    setTimeOfDay: (hours: number) => {
      const handle = currentHandle as SkySceneHandle | null;
      handle?.setTimeOfDay?.(hours);
    },
    setPlanet: (planet: "earth" | "mars") => {
      const handle = currentHandle as SkySceneHandle | null;
      handle?.setPlanet?.(planet);
    },
    /** Sky scene: the planet the panel/keys currently have active; null on other scenes. */
    skyPlanet: () => {
      const handle = currentHandle as SkySceneHandle | null;
      return handle?.planetState?.() ?? null;
    },
    setSky: (on: boolean) => {
      const scene = currentHandle?.scene;
      if (!scene) return;
      if (on) scene.setSky();
      else scene.settings.skyEnabled = false;
    },
    /** Weather scene: snap + hold a preset; null on other scenes. */
    setWeather: (preset: "clear" | "overcast" | "rain" | "storm") => {
      const handle = currentHandle as WeatherSceneHandle | null;
      handle?.setWeather?.(preset);
    },
    /** Weather scene: pin the deck coverage (0..1) without changing the weather. */
    setCoverage: (coverage: number) => {
      const handle = currentHandle as WeatherSceneHandle | null;
      handle?.setCoverage?.(coverage);
    },
    /**
     * Weather scene: the Phase 17.3 cloud art knobs (`layers`, `thickness`, `surfaceShadows`,
     * `shadowStrength`, …), used by `check:browser` to A/B the deck's shadow on the ground.
     */
    setCloudOptions: (options: Record<string, unknown>) => {
      const handle = currentHandle as WeatherSceneHandle | null;
      handle?.setCloudOptions?.(options as never);
    },
    /** Weather scene: schedule a strike now; returns the strike count. */
    triggerLightning: () => {
      const handle = currentHandle as WeatherSceneHandle | null;
      handle?.triggerLightning?.();
      return handle?.lightning.strikeCount ?? 0;
    },
    /** Weather scene: flood the camera (true) or drain the lake (false). */
    setUnderwater: (on: boolean) => {
      const handle = currentHandle as WeatherSceneHandle | null;
      handle?.setUnderwater?.(on);
    },
    /** Thaw scene (fe-38): melt/shed/mud state, a fresh snowfall, the time scale, a deterministic step. */
    thawState: () => (currentHandle as ThawSceneHandle | null)?.thawState?.() ?? null,
    thawReset: () => (currentHandle as ThawSceneHandle | null)?.resetSnow?.(),
    thawTimeScale: (scale: number) => (currentHandle as ThawSceneHandle | null)?.setTimeScale?.(scale),
    thawAdvance: (realSeconds: number) => (currentHandle as ThawSceneHandle | null)?.advance?.(realSeconds),
    /** Weather scene: live weather/water/lightning state; null on other scenes. */
    weatherState: () => {
      const handle = currentHandle as WeatherSceneHandle | null;
      if (!handle?.weather) return null;
      const s = handle.scene.settings;
      return {
        windSpeed: handle.weather.state.windSpeed,
        temperatureC: handle.weather.state.temperatureC,
        precipitation: handle.weather.state.precipitation01,
        rainDrops: handle.rainDrops?.() ?? 0,
        storm: handle.weather.state.storm01,
        coverage: s.clouds.coverage,
        deckWind: [s.clouds.windX, s.clouds.windZ],
        deckLayers: s.clouds.layers,
        deckThickness: s.clouds.thickness,
        surfaceShadows: s.clouds.surfaceShadows,
        shadowStrength: s.clouds.shadowStrength,
        waterTime: s.water.time,
        waterLevel: s.water.level,
        strikes: handle.lightning.strikeCount,
        flash: handle.lightning.flashTotal,
        thunders: handle.lightning.thunderCount,
        thunderPending: handle.lightning.pendingThunder.length,
        lastStrike: handle.lightning.strikes.length > 0 ? { ...handle.lightning.strikes[handle.lightning.strikes.length - 1]!.position } : null,
        surface: { ...s.surface },
        grip: handle.weather.grip,
        fogDensity: s.fog.density,
        underwater: engine.stats().render.underwater,
        clouds: engine.stats().render.clouds,
      };
    },
    environmentState: () => {
      const cycle = currentHandle?.scene.object<DayNightCycle>("dayNight");
      if (!cycle) return null;
      const s = currentHandle!.scene.settings;
      return {
        time: cycle.timeOfDay,
        timeScale: cycle.timeScale,
        paused: cycle.timeScale === 0,
        elevationDeg: cycle.elevationDeg,
        azimuthDeg: cycle.azimuthDeg,
        isDay: cycle.isDay,
        lightIntensity: cycle.sunLightIntensity,
        ambient: [s.ambientColor.r, s.ambientColor.g, s.ambientColor.b],
        fog: [s.fog.color.r, s.fog.color.g, s.fog.color.b],
        skyEnabled: s.skyEnabled,
        sky: engine.stats().render.sky,
      };
    },
    /**
     * Analytic gravity check on this page's GPUDevice. The mock device records the dispatch and
     * returns `gpuExecuted: false`; a real adapter that ran the compute shader returns true.
     */
    runParticleGravityCheck: (options?: ParticleGravityCheckOptions) => runParticleGravityCheck(engine.gpu.device, options ?? {}),
    /** Deterministic offscreen oracle: same-seed fountains with/without trail ribbons (Phase 12.4/12.7). */
    runParticleRibbonCheck: async () => {
      const running = engine.isRunning;
      const resumeAnimation = animating;
      animating = false;
      engine.stop();
      try {
        await engine.gpu.device.queue.onSubmittedWorkDone();
        const { runParticleRibbonCheck } = await import("./diag/particleRibbonCheck.js");
        return await runParticleRibbonCheck();
      } finally {
        animating = resumeAnimation;
        if (running) engine.start();
      }
    },
    /** Real-renderer pixel oracle on a small offscreen device; pause this device during the check. */
    runTerrainLayerCheck: async () => {
      const running = engine.isRunning;
      const resumeAnimation = animating;
      animating = false;
      engine.stop();
      try {
        await engine.gpu.device.queue.onSubmittedWorkDone();
        const { runTerrainLayerCheck } = await import("./diag/terrainLayerCheck.js");
        return await runTerrainLayerCheck();
      } finally {
        animating = resumeAnimation;
        if (running) engine.start();
      }
    },
    /** Reversible terrain material comparison; does not regenerate geometry or alter driving. */
    setTerrainLayers: (enabled: boolean) => currentHandle?.scene.object<TerrainWorld>("TerrainWorld")?.setLayeredMaterialsEnabled(enabled),
    /** Terrain surface height at a world XZ (null outside the terrain demo). */
    terrainHeightAt: (x: number, z: number) => {
      const terrain = currentHandle?.scene.object<TerrainWorld>("TerrainWorld");
      return terrain ? terrain.getHeightAt(x, z) : null;
    },
    /** Toolbar hamburger: open/close the DEMO SCENE / TONE MAPPING / RENDERING panels. */
    toolbarMenu: {
      isOpen: () => toolbarMenu.isOpen(),
      open: () => toolbarMenu.open(),
      close: () => toolbarMenu.close(),
      toggle: () => toolbarMenu.toggle(),
    },
    dispose: () => {
      toolbarMenu.dispose();
      engine.stop();
      currentHandle?.dispose?.();
      engine.dispose();
    },
    resize: (w: number, h: number) => {
      canvas.width = Math.floor(w);
      canvas.height = Math.floor(h);
    },
  };

  // Device-side diagnostics: `?diag=1`, or any host that injects `window.__forgeDiagEndpoint`
  // (the sandbox dev server does; `npm run demo` does not). Loaded on demand so the normal demo
  // path carries none of it — see src/diag/iosReport.ts for what the panel measures and why.
  const diagParams = new URLSearchParams(window.location.search);
  const diagEndpoint = (window as unknown as { __forgeDiagEndpoint?: string }).__forgeDiagEndpoint;
  if (diagParams.get("diag") === "1" || diagEndpoint) {
    void import("./diag/iosReport.js").then((mod) => {
      mod.installIosReport(
        {
          canvas,
          forge: (window as unknown as { __forge: DiagForge }).__forge,
          gpu: engine.gpu as unknown,
          platform: engine.platform as unknown,
        },
        { tag: activeSceneName, toggles: diagParams.get("diagToggles") !== "0" },
      );
    });
  }
}

main().catch((error: unknown) => {
  showError(error instanceof Error ? (error.stack ?? error.message) : String(error));
  hud.textContent = "engine failed to start";
  (window as unknown as { __forgeError: string }).__forgeError = String(error instanceof Error ? error.message : error);
});
