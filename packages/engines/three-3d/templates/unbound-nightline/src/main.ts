import * as THREE from 'three';
import { createStageDirectEditBridge } from '@pressmake/game-sdk';
import { createConfiguredGltfLoader } from '@pressmake/three-runtime/actor-loader';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import type { CarState, ShotMode } from './types';
import { createWetRoadRig, getRoadCenterX, getRoadHeading, ROAD_HALF_WIDTH, TRACK_PERIOD } from './road';
import { loadHeroSupercar } from './car';
import { buildKitbashCity } from './city';
import { createUnboundVfxSystem } from './unboundVfx';
import { createPostFxPipeline } from './postfx';
import config from './config.json';

declare global {
  interface Window {
    __UNBOUND_READY__?: boolean;
    __setShot?: (shot: ShotMode) => void;
    __stepFrames?: (n: number) => void;
    __PRESSMAKE__?: { isReady: () => boolean; getSnapshot: () => unknown };
  }
}

const FOG_COLOR = new THREE.Color(0x06101e);
const FOG_DENSITY = 0.0054;

// Curated prime curve anchor where overhead gantry, neon pylons, and skyscraper canyon frame the shot!
const HERO_BASE_Z = -176.0;

const SHOT_META: Record<ShotMode, { label: string; banner: string; showBanner: boolean }> = {
  chase: { label: 'HERO CHASE', banner: '', showBanner: false },
  drift: { label: 'COMIC DRIFT VFX', banner: 'DRIFT CHAIN x4 // UNBOUND SMOKE', showBanner: true },
  nitro: { label: 'BURST NITROUS WINGS', banner: 'BURST NITROUS // +300% OVERDRIVE', showBanner: true },
  showroom: { label: 'WET REFLECTION SHOWROOM', banner: 'CLEARCOAT IBL // PLANAR MIRROR', showBanner: false },
};

async function boot() {
  const loadStatus = document.getElementById('load-status')!;
  const loadingEl = document.getElementById('loading')!;
  const canvas = document.getElementById('webgl') as HTMLCanvasElement;
  const speedLinesCanvas = document.getElementById('speedlines') as HTMLCanvasElement;

  // HUD elements
  const speedValEl = document.getElementById('speed-val')!;
  const gearValEl = document.getElementById('gear-val')!;
  const nitroFillEl = document.getElementById('nitro-fill')!;
  const driftFillEl = document.getElementById('drift-fill')!;
  const perfLineEl = document.getElementById('perf-line')!;
  const tagBannerEl = document.getElementById('tag-banner')!;
  const tagTextEl = document.getElementById('tag-text')!;
  const modeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.mode-btn'));

  const params = new URLSearchParams(window.location.search);
  const requestedSeed = Number(params.get('seed') ?? 42);
  let seed = Number.isSafeInteger(requestedSeed) ? requestedSeed : 42;
  const sceneId = params.get('scene')?.trim() || 'nightline';
  const tuning = { ...config.values };
  const initialShotParam = params.get('shot') as ShotMode | null;
  const hideHud = params.get('hud') === '0';
  if (hideHud) {
    document.getElementById('hud')!.style.display = 'none';
    tagBannerEl.style.display = 'none';
  }

  // === 1. WebGL2 Renderer with ACESFilmicToneMapping ===
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
    stencil: false,
    preserveDrawingBuffer: true,
  });
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  renderer.setPixelRatio(dpr);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.00;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  scene.background = FOG_COLOR.clone();
  scene.fog = new THREE.FogExp2(FOG_COLOR, FOG_DENSITY);

  const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.15, 720);

  // === 2. Load Shanghai Bund 2K Night HDRI via RGBELoader + PMREMGenerator ===
  loadStatus.textContent = 'Loading Shanghai Bund 2K HDRI Environment...';
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const rgbeLoader = new RGBELoader();
  const hdrTex = await rgbeLoader.loadAsync('./assets/hdri/shanghai_bund_2k.hdr');
  hdrTex.mapping = THREE.EquirectangularReflectionMapping;
  const envRT = pmrem.fromEquirectangular(hdrTex);
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.92;
  // Dark moody night sky dome from the real Shanghai Bund HDRI (blurred nicely so neon skyline dominates!)
  scene.background = hdrTex;
  scene.backgroundBlurriness = 0.08;
  scene.backgroundIntensity = 0.26;
  pmrem.dispose();

  // Key nocturnal moonlight + atmospheric hemisphere fill for crisp metallic silhouette separation
  const hemiLight = new THREE.HemisphereLight(0x2e4a7c, 0x0b101d, 0.72);
  scene.add(hemiLight);

  const moonRim = new THREE.DirectionalLight(0x90beff, 1.45);
  moonRim.position.set(-45, 72, 35);
  scene.add(moonRim);

  const cityBounce = new THREE.DirectionalLight(0xff429e, 0.65);
  cityBounce.position.set(55, 24, -40);
  scene.add(cityBounce);

  // === 3. Load Wet Asphalt Planar Mirror Reflector + Hero Car + Kitbash City ===
  loadStatus.textContent = 'Building 1024p HDR Planar Mirror Wet Asphalt & Hero Supercar...';
  const gltfLoader = createConfiguredGltfLoader();
  const [roadRig, carRig, cityRig] = await Promise.all([
    createWetRoadRig(renderer, FOG_COLOR, FOG_DENSITY),
    loadHeroSupercar(gltfLoader),
    buildKitbashCity(gltfLoader),
  ]);

  scene.add(roadRig.group);
  scene.add(cityRig.group);
  scene.add(carRig.root);

  // === 4. Attach NFS Unbound 2D Comic/Graffiti VFX Engine ===
  const vfx = createUnboundVfxSystem(speedLinesCanvas);
  scene.add(vfx.worldGroup);
  carRig.vfxMount.add(vfx.carAttachGroup);

  // === 5. Real Cinema Post-Processing Pipeline (RenderPass -> UnrealBloom -> UnboundLens -> OutputPass) ===
  const postfx = createPostFxPipeline(renderer, scene, camera);

  // === 6. Driving State & Showcase Preset Controller ===
  const carState: CarState = {
    pos: new THREE.Vector3(getRoadCenterX(HERO_BASE_Z), 0, HERO_BASE_Z),
    heading: getRoadHeading(HERO_BASE_Z),
    visualYaw: getRoadHeading(HERO_BASE_Z),
    speed: 60,
    steer: 0,
    driftAmount: 0,
    driftDir: 1,
    nitroAmount: 0,
    nitroActive: false,
    braking: false,
    wheelSpin: 0,
    bodyPitch: 0,
    bodyRoll: 0,
    forward: new THREE.Vector3(0, 0, -1),
    right: new THREE.Vector3(1, 0, 0),
    rearLeftWorld: new THREE.Vector3(),
    rearRightWorld: new THREE.Vector3(),
    exhaustCenterWorld: new THREE.Vector3(),
    exhaustLeftWorld: new THREE.Vector3(),
    exhaustRightWorld: new THREE.Vector3(),
    tailLeftWorld: new THREE.Vector3(),
    tailRightWorld: new THREE.Vector3(),
  };

  let activeShot: ShotMode = initialShotParam && SHOT_META[initialShotParam] ? initialShotParam : 'chase';
  let manualControl = false;
  let simTime = 0;
  let nitroGauge = 0.86;
  let fpsSmooth = 60;
  let lastPerfUpdate = 0;
  let tick = 0;

  const keys = new Set<string>();
  window.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', ' ', 'shift'].includes(k)) {
      e.preventDefault();
      keys.add(k);
      if (activeShot !== 'showroom') manualControl = true;
      if (activeShot === 'showroom' && ['w', 'a', 's', 'd', 'arrowup'].includes(k)) {
        setShotMode('chase', false);
        manualControl = true;
      }
    }
    if (k === '1') setShotMode('chase', false);
    if (k === '2') setShotMode('drift', false);
    if (k === '3') setShotMode('nitro', false);
    if (k === '4') setShotMode('showroom', false);
    if (k === 'r') restart();
  });
  window.addEventListener('keyup', (e) => {
    keys.delete(e.key.toLowerCase());
  });
  const clearInput = () => keys.clear();
  window.addEventListener('blur', clearInput);

  for (const btn of modeButtons) {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.shot as ShotMode;
      if (mode) setShotMode(mode, false);
    });
  }

  const syncCarTransformAndAnchors = () => {
    carRig.root.position.copy(carState.pos);
    carRig.root.rotation.set(0, carState.visualYaw, 0);
    carRig.root.updateMatrixWorld(true);

    // Forward along -Z rotated by visualYaw
    carState.forward.set(-Math.sin(carState.visualYaw), 0, -Math.cos(carState.visualYaw)).normalize();
    carState.right.set(Math.cos(carState.visualYaw), 0, -Math.sin(carState.visualYaw)).normalize();

    carState.rearLeftWorld.copy(carRig.anchors.rearLeft).applyMatrix4(carRig.root.matrixWorld);
    carState.rearRightWorld.copy(carRig.anchors.rearRight).applyMatrix4(carRig.root.matrixWorld);
    carState.exhaustCenterWorld.copy(carRig.anchors.exhaustCenter).applyMatrix4(carRig.root.matrixWorld);
    carState.exhaustLeftWorld.copy(carRig.anchors.exhaustLeft).applyMatrix4(carRig.root.matrixWorld);
    carState.exhaustRightWorld.copy(carRig.anchors.exhaustRight).applyMatrix4(carRig.root.matrixWorld);
    carState.tailLeftWorld.copy(carRig.anchors.tailLeft).applyMatrix4(carRig.root.matrixWorld);
    carState.tailRightWorld.copy(carRig.anchors.tailRight).applyMatrix4(carRig.root.matrixWorld);
  };

  const camPos = new THREE.Vector3();
  const camLook = new THREE.Vector3();
  const desiredCamPos = new THREE.Vector3();
  const desiredCamLook = new THREE.Vector3();
  const tmpFwd = new THREE.Vector3();
  const tmpRight = new THREE.Vector3();

  const computeShowcaseCamera = (shot: ShotMode, snap: boolean, dt: number) => {
    const heading = carState.heading;
    tmpFwd.set(-Math.sin(heading), 0, -Math.cos(heading)).normalize();
    tmpRight.set(Math.cos(heading), 0, -Math.sin(heading)).normalize();

    let targetFov = 58;

    if (shot === 'chase') {
      // Iconic NFS low aggressive chase camera showing clearcoat Ferrari, glowing taillights & wet reflections
      targetFov = 58 + Math.min(carState.speed / 85, 1) * 7 + carState.nitroAmount * 12;
      desiredCamPos
        .copy(carState.pos)
        .addScaledVector(tmpFwd, -6.15 - carState.nitroAmount * 0.45)
        .addScaledVector(tmpRight, 0.55 + carState.steer * 0.45);
      desiredCamPos.y = 1.68;
      desiredCamLook
        .copy(carState.pos)
        .addScaledVector(tmpFwd, 12.0)
        .add(new THREE.Vector3(0, 1.05, 0));
    } else if (shot === 'drift') {
      // Dramatic low side-rear 3/4 drift hero angle: crystal-clear counter-steered Ferrari + grounded tires + opaque cel smoke & parabolic spark fountains!
      targetFov = 50;
      desiredCamPos
        .copy(carState.pos)
        .addScaledVector(tmpFwd, -5.15)
        .addScaledVector(tmpRight, -3.55);
      desiredCamPos.y = 1.38;
      desiredCamLook
        .copy(carState.pos)
        .addScaledVector(tmpFwd, 1.3)
        .addScaledVector(tmpRight, 0.95)
        .add(new THREE.Vector3(0, 0.78, 0));
    } else if (shot === 'nitro') {
      // High-octane wide burst-nitrous chase showcasing bold 2D graffiti wings, twin blue-cyan plasma jets & manga speedlines!
      targetFov = 68;
      desiredCamPos
        .copy(carState.pos)
        .addScaledVector(tmpFwd, -6.75)
        .addScaledVector(tmpRight, 0.85);
      desiredCamPos.y = 1.64;
      desiredCamLook
        .copy(carState.pos)
        .addScaledVector(tmpFwd, 11.0)
        .add(new THREE.Vector3(0, 1.16, 0));
    } else {
      // Showroom: ultra-low front-3/4 hero close-up showcasing liquid mirror clearcoat, headlights & wet mirror puddle!
      targetFov = 42;
      const orbit = Math.sin(simTime * 0.25) * 0.08;
      const angle = 0.64 + orbit;
      const dist = 5.15;
      // Place camera front-left of car looking back toward car + glowing neon gantry & skyscrapers behind
      desiredCamPos
        .copy(carState.pos)
        .addScaledVector(carState.forward, Math.cos(angle) * dist)
        .addScaledVector(carState.right, -Math.sin(angle) * dist);
      desiredCamPos.y = 0.94;
      desiredCamLook
        .copy(carState.pos)
        .addScaledVector(carState.forward, -0.35)
        .add(new THREE.Vector3(0, 0.72, 0));
    }

    if (snap) {
      camPos.copy(desiredCamPos);
      camLook.copy(desiredCamLook);
      camera.fov = targetFov;
    } else {
      const k = 1 - Math.exp(-dt * 8.5);
      camPos.lerp(desiredCamPos, k);
      camLook.lerp(desiredCamLook, k);
      camera.fov = THREE.MathUtils.lerp(camera.fov, targetFov, k);
    }

    // Subtle high-speed / nitro micro camera shake
    const shake = shot === 'showroom' || tuning.reducedMotion ? 0 : carState.nitroAmount * 0.028 + carState.driftAmount * 0.012;
    camera.position.set(
      camPos.x + Math.sin(simTime * 47.0) * shake,
      camPos.y + Math.cos(simTime * 53.0) * shake * 0.7,
      camPos.z,
    );
    camera.lookAt(camLook);
    camera.updateProjectionMatrix();
  };

  const updateHudButtons = (shot: ShotMode) => {
    for (const btn of modeButtons) {
      btn.classList.remove('active', 'nitro-active');
      if (btn.dataset.shot === shot) {
        btn.classList.add(shot === 'nitro' ? 'nitro-active' : 'active');
      }
    }
    const meta = SHOT_META[shot];
    if (meta.showBanner && !hideHud) {
      tagTextEl.textContent = meta.banner;
      tagBannerEl.classList.add('show');
    } else {
      tagBannerEl.classList.remove('show');
    }
  };

  const setShotMode = (shot: ShotMode, deterministic = false) => {
    activeShot = shot;
    manualControl = false;
    updateHudButtons(shot);

    // Position car at a curated sweet-spot on the sweeping wet neon curve
    const zMap: Record<ShotMode, number> = {
      chase: HERO_BASE_Z,
      drift: HERO_BASE_Z - 4,
      nitro: HERO_BASE_Z - 10,
      showroom: HERO_BASE_Z + 17,
    };
    const targetZ = zMap[shot];
    const roadX = getRoadCenterX(targetZ);
    const roadYaw = getRoadHeading(targetZ);

    if (shot === 'chase') {
      carState.pos.set(roadX - 1.2, 0, targetZ);
      carState.heading = roadYaw;
      carState.visualYaw = roadYaw;
      carState.speed = 61; // ~220 km/h
      carState.steer = 0.06;
      carState.driftAmount = 0;
      carState.nitroAmount = 0;
      carState.nitroActive = false;
      carState.braking = false;
      carState.bodyPitch = -0.012;
      carState.bodyRoll = 0.015;
    } else if (shot === 'drift') {
      carState.pos.set(roadX - 1.5, 0, targetZ);
      carState.heading = roadYaw;
      carState.driftDir = 1;
      // Dramatic 28-degree Unbound powerslide with strong visible counter-steer (~29 deg!) & dynamic suspension roll (wheels strictly at Y=0!)
      carState.visualYaw = roadYaw + 0.49;
      carState.speed = 48; // ~173 km/h
      carState.steer = -0.78; // * 0.65 => -0.51 rad (~29 deg crisp visible front counter-steer!)
      carState.driftAmount = 0.96;
      carState.nitroAmount = 0.0;
      carState.nitroActive = false;
      carState.braking = true;
      carState.bodyPitch = 0.024;
      carState.bodyRoll = 0.062;
    } else if (shot === 'nitro') {
      carState.pos.set(roadX - 0.6, 0, targetZ);
      carState.heading = roadYaw;
      carState.visualYaw = roadYaw;
      carState.speed = 88.5; // ~319 km/h
      carState.steer = 0.0;
      carState.driftAmount = 0;
      carState.nitroAmount = 1.0;
      carState.nitroActive = true;
      carState.braking = false;
      carState.bodyPitch = -0.032; // Aggressive squat on launch!
      carState.bodyRoll = 0.0;
    } else {
      // Showroom: car angled subtly across glistening wet mirror puddle, front wheels turned heroically!
      carState.pos.set(roadX - 1.6, 0, targetZ);
      carState.heading = roadYaw;
      carState.visualYaw = roadYaw + 0.14;
      carState.speed = 0;
      carState.steer = -0.34; // Front wheels turned heroically toward camera to show red brake calipers & rims!
      carState.driftAmount = 0;
      carState.nitroAmount = 0;
      carState.nitroActive = false;
      carState.braking = false;
      carState.bodyPitch = 0;
      carState.bodyRoll = 0;
    }

    syncCarTransformAndAnchors();
    vfx.clearTrails(carState);
    if (shot === 'drift') {
      vfx.seedDriftShowcase(carState);
    } else if (shot === 'nitro') {
      vfx.seedNitroShowcase(carState);
    } else if (shot === 'chase') {
      // Seed sleek high-speed crimson taillight motion trails behind the LED bar
      vfx.seedChaseShowcase(carState);
    }

    computeShowcaseCamera(shot, true, 0.016);
    if (deterministic) {
      // Run 8 warmup frames so shaders, Reflector, trails & smoke settle crisply
      for (let i = 0; i < 8; i++) {
        stepFrame(1 / 60, true);
      }
    }
  };

  // === 7. Frame Stepper (supports both live interactive driving & deterministic screenshot warmup) ===
  const stepFrame = (dt: number, freezePose = false) => {
    simTime += dt;
    tick += 1;

    if (manualControl) {
      const throttle = keys.has('w') || keys.has('arrowup') ? 1 : 0;
      const brake = keys.has('s') || keys.has('arrowdown') ? 1 : 0;
      const steerIn =
        (keys.has('a') || keys.has('arrowleft') ? 1 : 0) -
        (keys.has('d') || keys.has('arrowright') ? 1 : 0);
      const driftBtn = keys.has(' ');
      const nitroBtn = keys.has('shift') && nitroGauge > 0.05;

      carState.nitroActive = nitroBtn;
      if (nitroBtn) {
        nitroGauge = Math.max(0, nitroGauge - dt * 0.22);
        carState.nitroAmount = THREE.MathUtils.lerp(carState.nitroAmount, 1.0, dt * 8);
      } else {
        nitroGauge = Math.min(1, nitroGauge + dt * (0.08 + carState.driftAmount * 0.25));
        carState.nitroAmount = THREE.MathUtils.lerp(carState.nitroAmount, 0.0, dt * 6);
      }

      const maxSpeed = nitroBtn ? 92 : 66;
      const accel = throttle * (nitroBtn ? 42 : 24) - brake * 34;
      carState.speed = THREE.MathUtils.clamp(carState.speed + accel * dt - carState.speed * 0.14 * dt, 0, maxSpeed);
      carState.braking = brake > 0.1 || (driftBtn && carState.speed > 20);

      carState.steer = THREE.MathUtils.lerp(carState.steer, steerIn * 0.5, dt * 10);
      const turnRate = carState.steer * Math.min(carState.speed / 22, 1.35) * (driftBtn ? 1.55 : 1.05);
      carState.heading += turnRate * dt;

      const targetDrift = driftBtn && Math.abs(steerIn) > 0.05 && carState.speed > 18 ? 0.95 : 0;
      carState.driftAmount = THREE.MathUtils.lerp(carState.driftAmount, targetDrift, dt * 6.5);
      if (Math.abs(steerIn) > 0.05) carState.driftDir = -Math.sign(steerIn);

      const slipAngle = carState.driftAmount * 0.44 * Math.sign(carState.steer || 1);
      carState.visualYaw = carState.heading + slipAngle;
      carState.pos.x += -Math.sin(carState.heading) * carState.speed * dt;
      carState.pos.z += -Math.cos(carState.heading) * carState.speed * dt;

      // Keep inside road barriers gently
      const roadX = getRoadCenterX(carState.pos.z);
      const lat = carState.pos.x - roadX;
      const maxLat = ROAD_HALF_WIDTH - 1.35;
      if (Math.abs(lat) > maxLat) {
        carState.pos.x = roadX + Math.sign(lat) * maxLat;
      }
      // Seamless periodic track wrap
      if (carState.pos.z < -TRACK_PERIOD * 0.85) {
        carState.pos.z += TRACK_PERIOD;
        carState.pos.x = getRoadCenterX(carState.pos.z) + THREE.MathUtils.clamp(lat, -maxLat, maxLat);
        vfx.clearTrails(carState);
      }

      carState.wheelSpin += (carState.speed * dt) / 0.36;
      carState.bodyPitch = THREE.MathUtils.lerp(carState.bodyPitch, (brake * 0.03 - throttle * 0.015 - carState.nitroAmount * 0.025), dt * 8);
      carState.bodyRoll = THREE.MathUtils.lerp(carState.bodyRoll, -carState.steer * 0.075, dt * 8);
    } else if (!freezePose) {
      // Smooth live showcase autopilot on each mode
      if (activeShot === 'chase' || activeShot === 'nitro') {
        carState.pos.z -= carState.speed * dt;
        if (carState.pos.z < -TRACK_PERIOD * 0.82) {
          carState.pos.z += TRACK_PERIOD;
          vfx.clearTrails(carState);
        }
        const laneOff = activeShot === 'nitro' ? -0.6 : -1.2;
        carState.pos.x = getRoadCenterX(carState.pos.z) + laneOff;
        carState.heading = getRoadHeading(carState.pos.z);
        carState.visualYaw = carState.heading;
        carState.wheelSpin += (carState.speed * dt) / 0.36;
      } else if (activeShot === 'drift') {
        // Hold dramatic curve slide continuously along the sweeping road
        carState.pos.z -= carState.speed * dt * 0.72;
        if (carState.pos.z < -TRACK_PERIOD * 0.82) {
          carState.pos.z += TRACK_PERIOD;
          vfx.seedDriftShowcase(carState);
        }
        carState.pos.x = getRoadCenterX(carState.pos.z) - 1.4;
        carState.heading = getRoadHeading(carState.pos.z);
        carState.visualYaw = carState.heading + 0.47;
        carState.wheelSpin += (carState.speed * dt * 1.4) / 0.36;
      }
    }

    syncCarTransformAndAnchors();
    carRig.updateVisuals(
      dt,
      simTime,
      carState.wheelSpin,
      carState.steer * 0.65,
      carState.bodyPitch,
      carState.bodyRoll,
      carState.nitroAmount,
      carState.braking ? 1 : 0,
    );

    computeShowcaseCamera(activeShot, freezePose, dt);

    roadRig.update(
      simTime,
      carState.pos,
      carState.forward,
      carState.right,
      carState.nitroAmount,
      carState.driftAmount,
      carState.braking ? 1 : 0,
      carState.speed,
    );
    cityRig.update(simTime, carState.pos);
    vfx.update(dt, simTime, carState, camera);

    const speedNorm = Math.min(carState.speed / 85, 1.0);
    postfx.update(simTime, carState.nitroAmount, activeShot === 'showroom' ? 0 : speedNorm, carState.driftAmount);
    postfx.render();

    // Update HUD readouts
    const kmh = Math.round(carState.speed * 3.6);
    speedValEl.textContent = String(kmh);
    const gear = kmh < 5 ? 'N' : kmh < 68 ? '1' : kmh < 120 ? '2' : kmh < 175 ? '3' : kmh < 235 ? '4' : kmh < 290 ? '5' : '6';
    gearValEl.textContent = gear;
    nitroFillEl.style.width = `${Math.round((activeShot === 'nitro' ? 0.96 : nitroGauge) * 100)}%`;
    driftFillEl.style.width = `${Math.round(Math.max(carState.driftAmount, activeShot === 'drift' ? 0.94 : 0.14) * 100)}%`;
  };

  // Expose deterministic capture API for Playwright
  window.__setShot = (shot: ShotMode) => {
    setShotMode(shot, true);
  };
  window.__stepFrames = (n: number) => {
    for (let i = 0; i < n; i++) stepFrame(1 / 60, true);
  };

  const restart = (nextSeed = seed) => {
    seed = nextSeed;
    tick = 0;
    simTime = 0;
    lastPerfUpdate = 0;
    nitroGauge = 0.86;
    carState.wheelSpin = 0;
    clearInput();
    setShotMode('chase');
  };

  const getStateSummary = () => ({
    sceneId, seed, phase: 'playing' as const, tick, boostCharge: nitroGauge,
  });
  const bridge = createStageDirectEditBridge({
    getObjects: () => [],
    tuningSpecs: [{ key: 'reducedMotion', type: 'boolean' }],
    getTuning: () => ({ ...tuning }),
    onLiveTuningPatch: (patch) => {
      if (typeof patch.reducedMotion === 'boolean') tuning.reducedMotion = patch.reducedMotion;
      return { ...tuning };
    },
    onRestart: restart,
    getStateSummary,
    isReady: () => window.__UNBOUND_READY__ === true,
    clearInputs: clearInput,
  });
  const disposeBridge = bridge.mountPreviewBridge();
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) disposeBridge();
  });
  window.__PRESSMAKE__ = {
    isReady: () => window.__UNBOUND_READY__ === true,
    getSnapshot: () => ({
      ...getStateSummary(), schemaVersion: 1, elapsedSec: simTime, objects: [], recentEvents: [],
      metrics: {
        playerX: carState.pos.x, playerY: carState.pos.z, heading: carState.heading,
        speed: carState.speed, steer: carState.steer, driftAmount: carState.driftAmount,
        boostCharge: nitroGauge, boosting: carState.nitroActive,
        manualControl, activeShot, modelLoaded: carRig.root.children.length > 0,
        reflectorWidth: roadRig.reflector.getRenderTarget().width,
      },
    }),
  };

  window.addEventListener('resize', () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(nextDpr);
    renderer.setSize(w, h);
    postfx.resize(w, h, nextDpr);
    vfx.resizeOverlay(w, h);
  });

  // Initialize first shot & reveal scene
  const isDeterministicUrl = Boolean(initialShotParam);
  setShotMode(activeShot, isDeterministicUrl);
  loadingEl.classList.add('hidden');
  window.__UNBOUND_READY__ = true;

  // Main Animation Loop
  let prevTs = performance.now();
  const animate = (now: number) => {
    requestAnimationFrame(animate);
    const dt = Math.min((now - prevTs) / 1000, 0.05);
    prevTs = now;
    if (dt > 0.0001) {
      fpsSmooth = fpsSmooth * 0.92 + (1 / dt) * 0.08;
    }
    if (now - lastPerfUpdate > 250) {
      lastPerfUpdate = now;
      perfLineEl.innerHTML = `FPS <em>${Math.round(fpsSmooth)}</em> • MODE <em>${SHOT_META[activeShot].label}</em> • REFLECTOR <em>1024P HDR</em>`;
    }
    stepFrame(dt, isDeterministicUrl && !manualControl);
  };
  requestAnimationFrame(animate);
}

boot().catch((err) => {
  console.error('[route-a-unbound] Fatal boot error:', err);
  const el = document.getElementById('load-status');
  if (el) el.textContent = 'Error: ' + String(err);
});
