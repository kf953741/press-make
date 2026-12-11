import * as THREE from 'three';
import {
  createFixedStepPresentation,
  createStageDirectEditBridge,
  lerpPresentationAngle,
  lerpPresentationValue,
} from '@pressmake/game-sdk';
import { createConfiguredGltfLoader } from '@pressmake/three-runtime/actor-loader';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import type { CameraViewMode, CarState, PlayMode, ShotMode, TuningValues } from './types';
import { getCircuitTrack } from './track';
import { createWetRoadRig } from './road';
import { loadHeroSupercarFleet, type HeroCarRig } from './car';
import { buildKitbashCity } from './city';
import { createUnboundVfxSystem } from './unboundVfx';
import { createPostFxPipeline } from './postfx';
import { createRacingAudioEngine } from './audio';
import { createMinimapRenderer } from './minimap';
import { StreetRaceSimulation, type PlayerInputState } from './race';
import config from './config.json';

declare global {
  interface Window {
    __UNBOUND_READY__?: boolean;
    __setShot?: (shot: ShotMode) => void;
    __stepFrames?: (n: number) => void;
    __pmSampleNow?: () => void;
    __PRESSMAKE__?: { isReady: () => boolean; getSnapshot: () => unknown };
  }
}

const FOG_COLOR = new THREE.Color(0x06101e);
const FOG_DENSITY = 0.0052;
const FIXED_DT = 1 / 60;

function formatRaceTime(sec: number): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  const whole = Math.floor(rem);
  const cs = Math.floor((rem - whole) * 100);
  return `${String(mins).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function ordinalPlace(rank: number): string {
  if (rank === 1) return '1ST PLACE';
  if (rank === 2) return '2ND PLACE';
  if (rank === 3) return '3RD PLACE';
  return `${rank}TH PLACE`;
}

async function boot() {
  const loadStatus = document.getElementById('load-status')!;
  const loadingEl = document.getElementById('loading')!;
  const canvas = document.getElementById('webgl') as HTMLCanvasElement;
  const speedLinesCanvas = document.getElementById('speedlines') as HTMLCanvasElement;
  const minimapCanvas = document.getElementById('minimap') as HTMLCanvasElement;

  // HUD elements
  const posValEl = document.getElementById('pos-val')!;
  const lapValEl = document.getElementById('lap-val')!;
  const timeValEl = document.getElementById('time-val')!;
  const bestValEl = document.getElementById('best-val')!;
  const countdownPillEl = document.getElementById('countdown-pill')!;
  const countdownNumEl = document.getElementById('countdown-num')!;
  const wrongWayEl = document.getElementById('wrong-way-pill')!;
  const btnRecoverEl = document.getElementById('btn-recover')!;
  const speedValEl = document.getElementById('speed-val')!;
  const gearValEl = document.getElementById('gear-val')!;
  const nitroFillEl = document.getElementById('nitro-fill')!;
  const driftFillEl = document.getElementById('drift-fill')!;
  const perfLineEl = document.getElementById('perf-line')!;
  const tagBannerEl = document.getElementById('tag-banner')!;
  const tagTextEl = document.getElementById('tag-text')!;
  const raceClusterEl = document.getElementById('race-cluster')!;
  const minimapCardEl = document.getElementById('minimap-card')!;
  const btnCamEl = document.getElementById('btn-cam')!;
  const btnModeEl = document.getElementById('btn-mode')!;
  const btnMuteEl = document.getElementById('btn-mute')!;
  const btnRestartEl = document.getElementById('btn-restart')!;
  const showroomBarEl = document.getElementById('showroom-bar')!;
  const modeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.mode-btn'));
  const touchLeftPad = document.getElementById('touch-left-pad')!;
  const touchRightPad = document.getElementById('touch-right-pad')!;
  const finishOverlayEl = document.getElementById('finish-overlay')!;
  const finishRankTextEl = document.getElementById('finish-rank-text')!;
  const finTimeEl = document.getElementById('fin-time')!;
  const finBestEl = document.getElementById('fin-best')!;
  const finSpeedEl = document.getElementById('fin-speed')!;
  const finDriftEl = document.getElementById('fin-drift')!;
  const standingsListEl = document.getElementById('standings-list')!;
  const btnRaceAgainEl = document.getElementById('btn-race-again')!;
  const btnFinishCruiseEl = document.getElementById('btn-finish-cruise')!;

  const params = new URLSearchParams(window.location.search);
  const requestedSeed = Number(params.get('seed') ?? 42);
  let seed = Number.isSafeInteger(requestedSeed) ? requestedSeed : 42;
  const sceneId = params.get('scene')?.trim() || 'nightline';
  const tuning: TuningValues = { ...config.values };
  const initialShotParam = params.get('shot') as ShotMode | null;
  const hideHud = params.get('hud') === '0';
  if (hideHud) {
    document.getElementById('hud')!.style.display = 'none';
    tagBannerEl.style.display = 'none';
  }

  // === 1. WebGL2 Renderer ===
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

  const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.15, 760);

  // === 2. Shanghai Bund 2K HDRI ===
  loadStatus.textContent = 'Loading Shanghai Bund 2K HDRI Environment...';
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const rgbeLoader = new RGBELoader();
  const hdrTex = await rgbeLoader.loadAsync('./assets/hdri/shanghai_bund_2k.hdr');
  hdrTex.mapping = THREE.EquirectangularReflectionMapping;
  const envRT = pmrem.fromEquirectangular(hdrTex);
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.92;
  scene.background = hdrTex;
  scene.backgroundBlurriness = 0.08;
  scene.backgroundIntensity = 0.26;
  pmrem.dispose();

  const hemiLight = new THREE.HemisphereLight(0x2e4a7c, 0x0b101d, 0.72);
  scene.add(hemiLight);

  const moonRim = new THREE.DirectionalLight(0x90beff, 1.45);
  moonRim.position.set(-45, 72, 35);
  scene.add(moonRim);

  const cityBounce = new THREE.DirectionalLight(0xff429e, 0.65);
  cityBounce.position.set(55, 24, -40);
  scene.add(cityBounce);

  // === 3. Build Closed Circuit Track, Wet Asphalt Mirror, City & 4-Car Fleet ===
  loadStatus.textContent = 'Building Closed Neon Circuit, 1024p Wet Mirror & Supercar Fleet...';
  const track = getCircuitTrack();
  const gltfLoader = createConfiguredGltfLoader();

  const [roadRig, fleet, cityRig] = await Promise.all([
    createWetRoadRig(renderer, track, FOG_COLOR, FOG_DENSITY),
    loadHeroSupercarFleet(gltfLoader),
    buildKitbashCity(gltfLoader, track),
  ]);

  scene.add(roadRig.group);
  scene.add(cityRig.group);
  scene.add(fleet.player.root);
  for (const rRig of fleet.rivals) {
    scene.add(rRig.root);
  }

  // === 4. VFX, PostFX, Audio & Minimap ===
  const vfx = createUnboundVfxSystem(speedLinesCanvas);
  scene.add(vfx.worldGroup);
  fleet.player.vfxMount.add(vfx.carAttachGroup);

  const postfx = createPostFxPipeline(renderer, scene, camera);
  const audio = createRacingAudioEngine();
  const minimap = createMinimapRenderer(minimapCanvas, track);

  // === 5. Race Simulation & Events ===
  let finishShown = false;
  let goBannerTimer = 0;

  const populateFinishOverlay = (rank: number) => {
    finishRankTextEl.textContent = ordinalPlace(rank);
    finTimeEl.textContent = formatRaceTime(raceSim.raceTime);
    const best = raceSim.player.bestLapTime > 0 ? formatRaceTime(raceSim.player.bestLapTime) : formatRaceTime(raceSim.raceTime);
    finBestEl.textContent = best;
    finSpeedEl.textContent = `${Math.round(raceSim.player.maxSpeedKmh)} KM/H`;
    finDriftEl.textContent = `${Math.round(raceSim.player.driftDistance)} M`;

    const standings = raceSim.getStandings();
    standingsListEl.innerHTML = '';
    standings.forEach((r, idx) => {
      const row = document.createElement('div');
      row.className = `standing-row${r.isPlayer ? ' player' : ''}`;
      const timeTxt = r.finished
        ? formatRaceTime(r.finishTime)
        : `LAP ${r.lap}/${tuning.laps}`;
      row.innerHTML = `<span>#${idx + 1} &nbsp; ${r.name}</span><span>${timeTxt}</span>`;
      row.style.borderLeftColor = r.colorHex;
      standingsListEl.appendChild(row);
    });
    finishOverlayEl.hidden = false;
  };

  const raceSim = new StreetRaceSimulation(track, tuning, seed, {
    onCountdownTick(step) {
      if (step === 3) {
        roadRig.setStartLights('red');
        audio.playCountdownBeep(false);
      } else if (step === 2) {
        roadRig.setStartLights('red');
        audio.playCountdownBeep(false);
      } else if (step === 1) {
        roadRig.setStartLights('amber');
        audio.playCountdownBeep(false);
      } else {
        roadRig.setStartLights('green');
        audio.playCountdownBeep(true);
        goBannerTimer = 0.9;
      }
    },
    onBoostPad(racer) {
      if (racer.isPlayer) audio.playBoostPad();
    },
    onCheckpoint(index, label) {
      roadRig.pulseCheckpoint(index);
      audio.playCheckpoint();
      raceSim.showBanner(label, 1.3);
    },
    onLapComplete() {
      audio.playLapComplete();
    },
    onFinish(playerRank) {
      audio.playFinish(playerRank === 1);
      if (!finishShown) {
        finishShown = true;
        populateFinishOverlay(playerRank);
      }
    },
    onCollision(pos, awayDir, strength) {
      vfx.emitImpactSparks(pos, awayDir, Math.round(6 + strength * 10));
      audio.playCollision(strength);
    },
    onGearShift() {
      audio.playGearShift();
    },
  });

  // === 6. Camera, Mode & Input State ===
  let cameraView: CameraViewMode = 'chase';
  let activeShot: ShotMode = initialShotParam ?? 'chase';
  let simTime = 0;
  let renderTime = 0;
  let tick = 0;
  let accumulator = 0;
  let fpsSmooth = 60;
  let lastPerfUpdate = 0;

  interface RacerRenderPose {
    x: number;
    y: number;
    z: number;
    heading: number;
    visualYaw: number;
    wheelSpin: number;
    steer: number;
    slipAngle: number;
    bodyPitch: number;
    bodyRoll: number;
    speed: number;
    driftAmount: number;
    driftDir: number;
    nitroAmount: number;
    nitroActive: boolean;
    braking: boolean;
    s: number;
  }

  const readRacerPose = (r: {
    pos: THREE.Vector3;
    heading: number;
    visualYaw: number;
    wheelSpin: number;
    steer: number;
    slipAngle: number;
    bodyPitch: number;
    bodyRoll: number;
    speed: number;
    driftAmount: number;
    driftDir: number;
    nitroAmount: number;
    nitroActive: boolean;
    braking: boolean;
    s: number;
  }): RacerRenderPose => ({
    x: r.pos.x,
    y: r.pos.y,
    z: r.pos.z,
    heading: r.heading,
    visualYaw: r.visualYaw,
    wheelSpin: r.wheelSpin,
    steer: r.steer,
    slipAngle: r.slipAngle,
    bodyPitch: r.bodyPitch,
    bodyRoll: r.bodyRoll,
    speed: r.speed,
    driftAmount: r.driftAmount,
    driftDir: r.driftDir,
    nitroAmount: r.nitroAmount,
    nitroActive: r.nitroActive,
    braking: r.braking,
    s: r.s,
  });

  const snapshotRacerPose = (src: RacerRenderPose): RacerRenderPose => ({ ...src });

  const blendRacerPose = (
    prev: Readonly<RacerRenderPose>,
    next: Readonly<RacerRenderPose>,
    alpha: number,
  ): RacerRenderPose => ({
    x: lerpPresentationValue(prev.x, next.x, alpha),
    y: lerpPresentationValue(prev.y, next.y, alpha),
    z: lerpPresentationValue(prev.z, next.z, alpha),
    heading: lerpPresentationAngle(prev.heading, next.heading, alpha),
    visualYaw: lerpPresentationAngle(prev.visualYaw, next.visualYaw, alpha),
    wheelSpin: lerpPresentationValue(prev.wheelSpin, next.wheelSpin, alpha),
    steer: lerpPresentationValue(prev.steer, next.steer, alpha),
    slipAngle: lerpPresentationValue(prev.slipAngle, next.slipAngle, alpha),
    bodyPitch: lerpPresentationValue(prev.bodyPitch, next.bodyPitch, alpha),
    bodyRoll: lerpPresentationValue(prev.bodyRoll, next.bodyRoll, alpha),
    speed: lerpPresentationValue(prev.speed, next.speed, alpha),
    driftAmount: lerpPresentationValue(prev.driftAmount, next.driftAmount, alpha),
    driftDir: lerpPresentationValue(prev.driftDir, next.driftDir, alpha),
    nitroAmount: lerpPresentationValue(prev.nitroAmount, next.nitroAmount, alpha),
    nitroActive: alpha >= 0.5 ? next.nitroActive : prev.nitroActive,
    braking: alpha >= 0.5 ? next.braking : prev.braking,
    s: track.wrapS(prev.s + track.signedDeltaS(prev.s, next.s) * alpha),
  });

  const createRenderCarState = (src: CarState): CarState => ({
    pos: src.pos.clone(),
    heading: src.heading,
    visualYaw: src.visualYaw,
    speed: src.speed,
    steer: src.steer,
    slipAngle: src.slipAngle,
    driftAmount: src.driftAmount,
    driftDir: src.driftDir,
    nitroAmount: src.nitroAmount,
    nitroActive: src.nitroActive,
    braking: src.braking,
    wheelSpin: src.wheelSpin,
    bodyPitch: src.bodyPitch,
    bodyRoll: src.bodyRoll,
    forward: src.forward.clone(),
    right: src.right.clone(),
    rearLeftWorld: src.rearLeftWorld.clone(),
    rearRightWorld: src.rearRightWorld.clone(),
    exhaustCenterWorld: src.exhaustCenterWorld.clone(),
    exhaustLeftWorld: src.exhaustLeftWorld.clone(),
    exhaustRightWorld: src.exhaustRightWorld.clone(),
    tailLeftWorld: src.tailLeftWorld.clone(),
    tailRightWorld: src.tailRightWorld.clone(),
  });

  const applyPoseToRenderCar = (pose: Readonly<RacerRenderPose>, target: CarState) => {
    target.pos.set(pose.x, pose.y, pose.z);
    target.heading = pose.heading;
    target.visualYaw = pose.visualYaw;
    target.wheelSpin = pose.wheelSpin;
    target.steer = pose.steer;
    target.slipAngle = pose.slipAngle;
    target.bodyPitch = pose.bodyPitch;
    target.bodyRoll = pose.bodyRoll;
    target.speed = pose.speed;
    target.driftAmount = pose.driftAmount;
    target.driftDir = pose.driftDir;
    target.nitroAmount = pose.nitroAmount;
    target.nitroActive = pose.nitroActive;
    target.braking = pose.braking;
  };

  const renderPlayerCar = createRenderCarState(raceSim.player);
  const renderRivalCars = raceSim.rivals.map((r) => createRenderCarState(r));

  const playerPresentation = createFixedStepPresentation(
    readRacerPose(raceSim.player),
    snapshotRacerPose,
    blendRacerPose,
  );
  const rivalPresentations = raceSim.rivals.map((r) =>
    createFixedStepPresentation(readRacerPose(r), snapshotRacerPose, blendRacerPose),
  );

  const captureAllPresentations = () => {
    playerPresentation.capture(readRacerPose(raceSim.player));
    for (let i = 0; i < rivalPresentations.length; i++) {
      rivalPresentations[i].capture(readRacerPose(raceSim.rivals[i]));
    }
  };

  const resetAllPresentations = () => {
    playerPresentation.reset(readRacerPose(raceSim.player));
    for (let i = 0; i < rivalPresentations.length; i++) {
      rivalPresentations[i].reset(readRacerPose(raceSim.rivals[i]));
    }
  };

  const keys = new Set<string>();
  const touchHeld = new Set<string>();

  const unlockAudioOnce = () => {
    void audio.unlock();
  };

  const updateTouchLayout = () => {
    const isCoarse = window.matchMedia('(pointer: coarse)').matches;
    const isNarrow = window.innerWidth <= 820;
    const showTouch = !hideHud && (isCoarse || isNarrow) && raceSim.playMode !== 'showroom' && !finishShown;
    touchLeftPad.hidden = !showTouch;
    touchRightPad.hidden = !showTouch;
  };

  const bindTouchButton = (id: string, actionKey: string) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    const onDown = (e: Event) => {
      e.preventDefault();
      unlockAudioOnce();
      touchHeld.add(actionKey);
      btn.classList.add('held');
    };
    const onUp = (e: Event) => {
      e.preventDefault();
      touchHeld.delete(actionKey);
      btn.classList.remove('held');
    };
    btn.addEventListener('pointerdown', onDown);
    btn.addEventListener('pointerup', onUp);
    btn.addEventListener('pointercancel', onUp);
    btn.addEventListener('pointerleave', onUp);
  };
  bindTouchButton('touch-left', 'left');
  bindTouchButton('touch-right', 'right');
  bindTouchButton('touch-forward', 'throttle');
  bindTouchButton('touch-drift', 'drift');
  bindTouchButton('touch-boost', 'nitro');

  const clearInput = () => {
    keys.clear();
    touchHeld.clear();
    document.querySelectorAll('.touch-btn.held').forEach((el) => el.classList.remove('held'));
  };

  const getPlayerInput = (): PlayerInputState => ({
    throttle: keys.has('w') || keys.has('arrowup') || touchHeld.has('throttle'),
    brake: keys.has('s') || keys.has('arrowdown'),
    left: keys.has('a') || keys.has('arrowleft') || touchHeld.has('left'),
    right: keys.has('d') || keys.has('arrowright') || touchHeld.has('right'),
    drift: keys.has(' ') || touchHeld.has('drift'),
    nitro: keys.has('shift') || touchHeld.has('nitro'),
  });

  const cycleCameraView = () => {
    const order: CameraViewMode[] = ['chase', 'close', 'hood'];
    const idx = order.indexOf(cameraView);
    cameraView = order[(idx + 1) % order.length];
    vfx.setWingsVisible(cameraView !== 'hood');
    btnCamEl.querySelector('span')!.textContent = `CAM: ${cameraView.toUpperCase()}`;
  };

  const syncModeUi = () => {
    const mode = raceSim.playMode;
    const isShowroom = mode === 'showroom';
    const isCruise = mode === 'cruise';

    btnModeEl.querySelector('span')!.textContent = isShowroom ? 'SHOWROOM' : isCruise ? 'CRUISE' : 'RACE';
    showroomBarEl.hidden = !isShowroom;
    raceClusterEl.hidden = isShowroom || isCruise;
    minimapCardEl.hidden = isShowroom;
    if (isShowroom) {
      countdownPillEl.hidden = true;
      wrongWayEl.hidden = true;
    }
    updateTouchLayout();
  };

  const setPlayMode = (nextMode: PlayMode) => {
    finishShown = false;
    finishOverlayEl.hidden = true;
    vfx.setWingsVisible(cameraView !== 'hood' && nextMode !== 'showroom' ? true : nextMode === 'showroom');

    if (nextMode === 'showroom') {
      raceSim.playMode = 'showroom';
      raceSim.phase = 'cruise';
      setShotMode('showroom', false);
    } else {
      raceSim.reset(seed, nextMode);
      accumulator = 0;
      resetAllPresentations();
      syncAllCarRigs();
      vfx.clearTrails(renderPlayerCar);
      snapCamera();
      roadRig.setStartLights(nextMode === 'racing' ? 'red' : 'green');
    }
    syncModeUi();
  };

  const recoverToTrack = () => {
    raceSim.recoverPlayerToTrack();
    resetAllPresentations();
    syncAllCarRigs();
    vfx.clearTrails(renderPlayerCar);
    snapCamera();
  };

  const cyclePlayMode = () => {
    const order: PlayMode[] = ['racing', 'cruise', 'showroom'];
    const idx = order.indexOf(raceSim.playMode);
    setPlayMode(order[(idx + 1) % order.length]);
  };

  const toggleMute = () => {
    unlockAudioOnce();
    const nextMuted = !audio.isMuted();
    audio.setMuted(nextMuted);
    btnMuteEl.querySelector('span')!.textContent = nextMuted ? 'SFX: OFF' : 'SFX: ON';
  };

  window.addEventListener('keydown', (e) => {
    unlockAudioOnce();
    const k = e.key.toLowerCase();
    if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', ' ', 'shift'].includes(k)) {
      e.preventDefault();
      keys.add(k);
      if (raceSim.playMode === 'showroom' && ['w', 'a', 's', 'd', 'arrowup'].includes(k)) {
        setPlayMode('cruise');
      }
    }
    if (k === 'c') cycleCameraView();
    if (k === 'v') cyclePlayMode();
    if (k === 'm') toggleMute();
    if (k === 'r') restart(seed);
    if (k === 'backspace' || k === 'f') {
      if (raceSim.playMode !== 'showroom') {
        recoverToTrack();
      }
    }
    if (raceSim.playMode === 'showroom') {
      if (k === '1') setShotMode('chase', false);
      if (k === '2') setShotMode('drift', false);
      if (k === '3') setShotMode('nitro', false);
      if (k === '4') setShotMode('showroom', false);
    }
  });
  window.addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
  window.addEventListener('pointerdown', unlockAudioOnce, { passive: true });
  window.addEventListener('blur', clearInput);

  btnCamEl.addEventListener('click', cycleCameraView);
  btnModeEl.addEventListener('click', cyclePlayMode);
  btnMuteEl.addEventListener('click', toggleMute);
  btnRestartEl.addEventListener('click', () => restart(seed));
  btnRecoverEl.addEventListener('click', () => {
    if (raceSim.playMode !== 'showroom') recoverToTrack();
  });
  btnRaceAgainEl.addEventListener('click', () => restart(seed));
  btnFinishCruiseEl.addEventListener('click', () => setPlayMode('cruise'));

  for (const btn of modeButtons) {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.shot as ShotMode;
      if (mode) setShotMode(mode, false);
    });
  }

  // === 7. Transform Sync & Camera ===
  const syncCarTransformAndAnchors = (state: CarState, rig: HeroCarRig) => {
    rig.root.position.copy(state.pos);
    rig.root.rotation.set(0, state.visualYaw, 0);
    rig.root.updateMatrixWorld(true);

    state.forward.set(-Math.sin(state.visualYaw), 0, -Math.cos(state.visualYaw)).normalize();
    state.right.set(Math.cos(state.visualYaw), 0, -Math.sin(state.visualYaw)).normalize();

    state.rearLeftWorld.copy(rig.anchors.rearLeft).applyMatrix4(rig.root.matrixWorld);
    state.rearRightWorld.copy(rig.anchors.rearRight).applyMatrix4(rig.root.matrixWorld);
    state.exhaustCenterWorld.copy(rig.anchors.exhaustCenter).applyMatrix4(rig.root.matrixWorld);
    state.exhaustLeftWorld.copy(rig.anchors.exhaustLeft).applyMatrix4(rig.root.matrixWorld);
    state.exhaustRightWorld.copy(rig.anchors.exhaustRight).applyMatrix4(rig.root.matrixWorld);
    state.tailLeftWorld.copy(rig.anchors.tailLeft).applyMatrix4(rig.root.matrixWorld);
    state.tailRightWorld.copy(rig.anchors.tailRight).applyMatrix4(rig.root.matrixWorld);
  };

  const syncAllCarRigs = () => {
    syncCarTransformAndAnchors(renderPlayerCar, fleet.player);
    for (let i = 0; i < fleet.rivals.length; i++) {
      syncCarTransformAndAnchors(renderRivalCars[i], fleet.rivals[i]);
    }
  };

  const camPos = new THREE.Vector3();
  const camLook = new THREE.Vector3();
  const desiredCamPos = new THREE.Vector3();
  const desiredCamLook = new THREE.Vector3();
  const tmpFwd = new THREE.Vector3();
  const tmpRight = new THREE.Vector3();
  let smoothCamHeading = 0;
  let smoothCamDist = 6.5;
  let smoothCamHeight = 2.55;
  let smoothCamLat = 0;
  const smoothLookRel = new THREE.Vector3(0, 1.18, -15);

  const computeRaceCamera = (
    snap: boolean,
    dt: number,
    p: CarState = renderPlayerCar,
    trackS: number = raceSim.player.s,
  ) => {
    const heading = p.heading;
    tmpFwd.set(-Math.sin(heading), 0, -Math.cos(heading)).normalize();
    tmpRight.set(Math.cos(heading), 0, -Math.sin(heading)).normalize();

    let targetFov = 58;
    let useCarRelativeChase = false;
    let targetDist = 6.5;
    let targetHeight = 2.55;
    let targetLat = 0;

    if (raceSim.playMode === 'showroom') {
      if (activeShot === 'drift') {
        targetFov = 50;
        desiredCamPos.copy(p.pos).addScaledVector(tmpFwd, -5.15).addScaledVector(tmpRight, -3.55);
        desiredCamPos.y = 1.38;
        desiredCamLook.copy(p.pos).addScaledVector(tmpFwd, 1.3).addScaledVector(tmpRight, 0.95).add(new THREE.Vector3(0, 0.78, 0));
      } else if (activeShot === 'nitro') {
        targetFov = 68;
        desiredCamPos.copy(p.pos).addScaledVector(tmpFwd, -6.75).addScaledVector(tmpRight, 0.85);
        desiredCamPos.y = 1.64;
        desiredCamLook.copy(p.pos).addScaledVector(tmpFwd, 11.0).add(new THREE.Vector3(0, 1.16, 0));
      } else if (activeShot === 'showroom') {
        targetFov = 42;
        const angle = 0.64 + Math.sin(renderTime * 0.25) * 0.08;
        const dist = 5.15;
        desiredCamPos.copy(p.pos).addScaledVector(p.forward, Math.cos(angle) * dist).addScaledVector(p.right, -Math.sin(angle) * dist);
        desiredCamPos.y = 0.94;
        desiredCamLook.copy(p.pos).addScaledVector(p.forward, -0.35).add(new THREE.Vector3(0, 0.72, 0));
      } else {
        targetFov = 60;
        desiredCamPos.copy(p.pos).addScaledVector(tmpFwd, -6.15).addScaledVector(tmpRight, 0.55);
        desiredCamPos.y = 1.68;
        desiredCamLook.copy(p.pos).addScaledVector(tmpFwd, 12.0).add(new THREE.Vector3(0, 1.05, 0));
      }
    } else if (raceSim.phase === 'finished') {
      // Victory slow-orbit camera around the car
      targetFov = 50;
      const orbitAngle = renderTime * 0.45;
      desiredCamPos
        .copy(p.pos)
        .addScaledVector(tmpFwd, Math.cos(orbitAngle) * 5.8)
        .addScaledVector(tmpRight, Math.sin(orbitAngle) * 5.8);
      desiredCamPos.y = 1.55;
      desiredCamLook.copy(p.pos).add(new THREE.Vector3(0, 0.78, 0));
    } else if (cameraView === 'hood') {
      targetFov = 66 + Math.min(p.speed / 85, 1) * 7 + p.nitroAmount * 9;
      desiredCamPos.copy(p.pos).addScaledVector(p.forward, 1.15).add(new THREE.Vector3(0, 1.04, 0));
      desiredCamLook.copy(p.pos).addScaledVector(p.forward, 18.0).add(new THREE.Vector3(0, 0.88, 0));
    } else if (cameraView === 'close') {
      useCarRelativeChase = true;
      const isNarrow = window.innerWidth < 600;
      const pullback = isNarrow ? 0.85 : 0;
      targetFov = 62 + Math.min(p.speed / 85, 1) * 7 + p.nitroAmount * 11;
      targetDist = 4.85 + pullback + p.nitroAmount * 0.40;
      targetHeight = 2.05 + (isNarrow ? 0.20 : 0);
      targetLat = p.steer * 0.30 - p.driftDir * p.driftAmount * 0.22;
      desiredCamLook.copy(tmpFwd).multiplyScalar(12.0);
      desiredCamLook.y = 1.05;
    } else {
      // Mainstream arcade racing chase camera: centered straight-line tracking, elevated over-roof sightline + subtle corner look-ahead
      useCarRelativeChase = true;
      const aheadSmp = track.sampleAtS(trackS + 18);
      const isNarrow = window.innerWidth < 600;
      const pullback = isNarrow ? 1.05 : 0;
      targetFov = 58 + Math.min(p.speed / 85, 1) * 6 + p.nitroAmount * 8;
      targetDist = 6.50 + pullback + p.nitroAmount * 0.55;
      targetHeight = 2.55 + (isNarrow ? 0.25 : 0);
      targetLat = p.steer * 0.35 - p.driftDir * p.driftAmount * 0.28;
      desiredCamLook
        .copy(aheadSmp.pos)
        .sub(p.pos)
        .multiplyScalar(0.14)
        .addScaledVector(tmpFwd, 12.5);
      desiredCamLook.y = 1.18;
    }

    if (useCarRelativeChase) {
      if (snap) {
        smoothCamHeading = heading;
        smoothCamDist = targetDist;
        smoothCamHeight = targetHeight;
        smoothCamLat = targetLat;
        smoothLookRel.copy(desiredCamLook);
        camera.fov = targetFov;
      } else {
        const k = 1 - Math.exp(-dt * 9.5);
        smoothCamHeading = lerpPresentationAngle(smoothCamHeading, heading, k);
        smoothCamDist = THREE.MathUtils.lerp(smoothCamDist, targetDist, k);
        smoothCamHeight = THREE.MathUtils.lerp(smoothCamHeight, targetHeight, k);
        smoothCamLat = THREE.MathUtils.lerp(smoothCamLat, targetLat, k);
        smoothLookRel.lerp(desiredCamLook, k);
        camera.fov = THREE.MathUtils.lerp(camera.fov, targetFov, k);
      }
      tmpFwd.set(-Math.sin(smoothCamHeading), 0, -Math.cos(smoothCamHeading)).normalize();
      tmpRight.set(Math.cos(smoothCamHeading), 0, -Math.sin(smoothCamHeading)).normalize();
      camPos
        .copy(p.pos)
        .addScaledVector(tmpFwd, -smoothCamDist)
        .addScaledVector(tmpRight, smoothCamLat);
      camPos.y = p.pos.y + smoothCamHeight;
      camLook.copy(p.pos).add(smoothLookRel);
    } else if (snap || cameraView === 'hood') {
      camPos.copy(desiredCamPos);
      camLook.copy(desiredCamLook);
      camera.fov = targetFov;
    } else {
      const k = 1 - Math.exp(-dt * 9.5);
      camPos.lerp(desiredCamPos, k);
      camLook.lerp(desiredCamLook, k);
      camera.fov = THREE.MathUtils.lerp(camera.fov, targetFov, k);
    }

    const shake =
      raceSim.playMode === 'showroom' || cameraView === 'hood' || tuning.reducedMotion
        ? 0
        : p.nitroAmount * 0.028 + p.driftAmount * 0.012;

    camera.position.set(
      camPos.x + Math.sin(renderTime * 47.0) * shake,
      camPos.y + Math.cos(renderTime * 53.0) * shake * 0.7,
      camPos.z,
    );
    camera.lookAt(camLook);
    camera.updateProjectionMatrix();
  };

  const snapCamera = () => {
    const playerPose = playerPresentation.sample(FIXED_DT, FIXED_DT);
    applyPoseToRenderCar(playerPose, renderPlayerCar);
    for (let i = 0; i < rivalPresentations.length; i++) {
      applyPoseToRenderCar(rivalPresentations[i].sample(FIXED_DT, FIXED_DT), renderRivalCars[i]);
    }
    syncAllCarRigs();
    computeRaceCamera(true, FIXED_DT, renderPlayerCar, playerPose.s);
  };

  const setShotMode = (shot: ShotMode, deterministic = false) => {
    activeShot = shot;
    raceSim.playMode = 'showroom';
    for (const btn of modeButtons) {
      btn.classList.remove('active', 'nitro-active');
      if (btn.dataset.shot === shot) {
        btn.classList.add(shot === 'nitro' ? 'nitro-active' : 'active');
      }
    }

    const sMap: Record<ShotMode, number> = {
      chase: 40,
      drift: 48,
      nitro: 56,
      showroom: 22,
    };
    const smp = track.sampleAtS(sMap[shot]);
    const p = raceSim.player;
    p.pos.copy(smp.pos).addScaledVector(smp.right, -1.2);
    p.s = smp.s;
    p.heading = smp.heading;

    if (shot === 'chase') {
      p.slipAngle = 0;
      p.driftDir = 0;
      p.visualYaw = smp.heading;
      p.speed = 61;
      p.steer = 0.06;
      p.driftAmount = 0;
      p.nitroAmount = 0;
      p.nitroActive = false;
      p.braking = false;
      p.bodyPitch = -0.012;
      p.bodyRoll = 0.015;
    } else if (shot === 'drift') {
      p.driftDir = 1;
      p.slipAngle = 0.49;
      p.visualYaw = smp.heading + 0.49;
      p.speed = 48;
      p.steer = -0.78;
      p.driftAmount = 0.96;
      p.nitroAmount = 0;
      p.nitroActive = false;
      p.braking = true;
      p.bodyPitch = 0.024;
      p.bodyRoll = 0.062;
    } else if (shot === 'nitro') {
      p.slipAngle = 0;
      p.driftDir = 0;
      p.visualYaw = smp.heading;
      p.speed = 88.5;
      p.steer = 0;
      p.driftAmount = 0;
      p.nitroAmount = 1.0;
      p.nitroActive = true;
      p.braking = false;
      p.bodyPitch = -0.032;
      p.bodyRoll = 0;
    } else {
      p.slipAngle = 0.14;
      p.driftDir = 0;
      p.visualYaw = smp.heading + 0.14;
      p.speed = 0;
      p.steer = -0.34;
      p.driftAmount = 0;
      p.nitroAmount = 0;
      p.nitroActive = false;
      p.braking = false;
      p.bodyPitch = 0;
      p.bodyRoll = 0;
    }

    resetAllPresentations();
    snapCamera();
    vfx.clearTrails(renderPlayerCar);
    if (shot === 'drift') vfx.seedDriftShowcase(renderPlayerCar);
    else if (shot === 'nitro') vfx.seedNitroShowcase(renderPlayerCar);
    else if (shot === 'chase') vfx.seedChaseShowcase(renderPlayerCar);

    syncModeUi();

    if (deterministic) {
      for (let i = 0; i < 8; i++) {
        renderAndUpdateVisuals(FIXED_DT, true, FIXED_DT);
      }
    }
  };

  const rivalPositions = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const rivalForwards = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];

  const renderAndUpdateVisuals = (dt: number, freezePose = false, sampleRemainder = FIXED_DT) => {
    const pSim = raceSim.player;

    if (!freezePose) {
      renderTime += dt;
    }

    if (raceSim.playMode === 'showroom' && !freezePose && activeShot !== 'showroom') {
      const ds = pSim.speed * dt * (activeShot === 'drift' ? 0.72 : 1);
      const nextS = track.wrapS(pSim.s + ds);
      const smp = track.sampleAtS(nextS);
      pSim.s = nextS;
      pSim.pos.copy(smp.pos).addScaledVector(smp.right, -1.2);
      pSim.heading = smp.heading;
      pSim.slipAngle = activeShot === 'drift' ? 0.47 : 0;
      pSim.visualYaw = smp.heading + pSim.slipAngle;
      pSim.wheelSpin += (pSim.speed * dt) / 0.36;
      playerPresentation.reset(readRacerPose(pSim));
    }

    const remainder = freezePose || raceSim.playMode === 'showroom' ? FIXED_DT : sampleRemainder;
    const playerPose = playerPresentation.sample(remainder, FIXED_DT);
    applyPoseToRenderCar(playerPose, renderPlayerCar);

    const rivalPoses = rivalPresentations.map((pres, i) => {
      const sampled = pres.sample(remainder, FIXED_DT);
      applyPoseToRenderCar(sampled, renderRivalCars[i]);
      return sampled;
    });

    syncAllCarRigs();

    fleet.player.updateVisuals(
      dt,
      renderTime,
      playerPose.wheelSpin,
      playerPose.steer * 0.65,
      playerPose.bodyPitch,
      playerPose.bodyRoll,
      playerPose.nitroAmount,
      playerPose.braking ? 1 : 0,
    );

    for (let i = 0; i < fleet.rivals.length; i++) {
      const rp = rivalPoses[i];
      const rc = renderRivalCars[i];
      fleet.rivals[i].updateVisuals(
        dt,
        renderTime,
        rp.wheelSpin,
        rp.steer * 0.65,
        rp.bodyPitch,
        rp.bodyRoll,
        rp.nitroAmount,
        rp.braking ? 1 : 0,
      );
      rivalPositions[i].copy(rc.pos);
      rivalForwards[i].copy(rc.forward);
    }

    computeRaceCamera(freezePose, dt, renderPlayerCar, playerPose.s);

    roadRig.update(
      renderTime,
      renderPlayerCar.pos,
      renderPlayerCar.forward,
      renderPlayerCar.right,
      playerPose.nitroAmount,
      playerPose.driftAmount,
      playerPose.braking ? 1 : 0,
      playerPose.speed,
      tuning.roadWetness,
      rivalPositions,
      rivalForwards,
    );
    cityRig.update(renderTime, renderPlayerCar.pos, playerPose.s);
    vfx.update(dt, renderTime, renderPlayerCar, camera);

    const speedNorm = Math.min(playerPose.speed / 85, 1.0);
    postfx.update(
      renderTime,
      playerPose.nitroAmount,
      raceSim.playMode === 'showroom' && activeShot === 'showroom' ? 0 : speedNorm,
      playerPose.driftAmount,
    );
    postfx.render();

    // HUD updates
    const kmh = Math.round(pSim.speed * 3.6);
    speedValEl.textContent = String(kmh);
    const gearNum = kmh < 5 ? 0 : kmh < 68 ? 1 : kmh < 120 ? 2 : kmh < 175 ? 3 : kmh < 235 ? 4 : kmh < 290 ? 5 : 6;
    gearValEl.textContent = gearNum === 0 ? 'N' : String(gearNum);
    nitroFillEl.style.width = `${Math.round((raceSim.playMode === 'showroom' && activeShot === 'nitro' ? 0.96 : raceSim.nitroGauge) * 100)}%`;
    driftFillEl.style.width = `${Math.round(Math.max(pSim.driftAmount, raceSim.playMode === 'showroom' && activeShot === 'drift' ? 0.94 : 0.08) * 100)}%`;

    if (raceSim.playMode === 'racing') {
      posValEl.textContent = String(raceSim.getPlayerPosition());
      lapValEl.innerHTML = `LAP <b>${pSim.lap}/${tuning.laps}</b>`;
      timeValEl.textContent = formatRaceTime(raceSim.raceTime);
      bestValEl.textContent = pSim.bestLapTime > 0 ? `BEST ${formatRaceTime(pSim.bestLapTime)}` : 'BEST --:--.--';
    }

    // Countdown overlay
    if (raceSim.playMode === 'racing' && raceSim.phase === 'countdown') {
      countdownPillEl.hidden = false;
      countdownPillEl.classList.remove('go');
      const txt = String(raceSim.countdownStep);
      if (countdownNumEl.textContent !== txt) {
        countdownNumEl.textContent = txt;
      }
    } else if (goBannerTimer > 0) {
      goBannerTimer = Math.max(0, goBannerTimer - dt);
      countdownPillEl.hidden = false;
      countdownPillEl.classList.add('go');
      countdownNumEl.textContent = 'GO!';
    } else {
      countdownPillEl.hidden = true;
    }

    // Event pop banner & wrong-way indicator
    if (raceSim.lastBannerTimer > 0 && raceSim.lastBannerText) {
      tagTextEl.textContent = raceSim.lastBannerText;
      tagBannerEl.classList.add('show');
    } else {
      tagBannerEl.classList.remove('show');
    }
    wrongWayEl.hidden = !pSim.wrongWay;

    if (raceSim.playMode !== 'showroom') {
      minimap.render(raceSim.racers);
    }

    audio.updateContinuous({
      speedKmh: kmh,
      throttle: getPlayerInput().throttle,
      driftAmount: pSim.driftAmount,
      nitroAmount: pSim.nitroAmount,
      gear: gearNum,
      isCountdown: raceSim.phase === 'countdown',
      revBoost: raceSim.launchRev,
    });
  };

  const stepFixedTick = () => {
    tick += 1;
    simTime = tick * FIXED_DT;
    raceSim.step(FIXED_DT, getPlayerInput());
    captureAllPresentations();
    window.__pmSampleNow?.();
  };

  window.__setShot = (shot: ShotMode) => setShotMode(shot, true);
  window.__stepFrames = (n: number) => {
    for (let i = 0; i < n; i++) {
      stepFixedTick();
      renderAndUpdateVisuals(FIXED_DT, true, FIXED_DT);
    }
  };

  const restart = (nextSeed = seed) => {
    seed = nextSeed;
    tick = 0;
    simTime = 0;
    renderTime = 0;
    accumulator = 0;
    lastPerfUpdate = 0;
    finishShown = false;
    goBannerTimer = 0;
    finishOverlayEl.hidden = true;
    clearInput();
    if (initialShotParam) {
      setShotMode(initialShotParam, true);
    } else {
      raceSim.reset(seed, 'racing');
      resetAllPresentations();
      snapCamera();
      vfx.clearTrails(renderPlayerCar);
      roadRig.setStartLights('red');
      syncModeUi();
      renderAndUpdateVisuals(FIXED_DT, true, FIXED_DT);
    }
  };

  const getStateSummary = () => ({
    sceneId,
    seed,
    phase: (raceSim.phase === 'finished' ? 'cleared' : 'playing') as 'playing' | 'cleared',
    tick,
    boostCharge: raceSim.nitroGauge,
  });

  const bridge = createStageDirectEditBridge({
    getObjects: () => [],
    tuningSpecs: [
      { key: 'laps', type: 'number', min: 1, max: 5, step: 1 },
      { key: 'aiDifficulty', type: 'number', min: 0.7, max: 1.25, step: 0.05 },
      { key: 'driftAssist', type: 'boolean' },
      { key: 'nitroPower', type: 'number', min: 0.7, max: 1.5, step: 0.05 },
      { key: 'roadWetness', type: 'number', min: 0.3, max: 1.2, step: 0.05 },
      { key: 'reducedMotion', type: 'boolean' },
    ],
    getTuning: () => ({ ...tuning }),
    onLiveTuningPatch: (patch) => {
      if (typeof patch.laps === 'number') tuning.laps = Math.max(1, Math.min(5, Math.round(patch.laps)));
      if (typeof patch.aiDifficulty === 'number') tuning.aiDifficulty = THREE.MathUtils.clamp(patch.aiDifficulty, 0.7, 1.25);
      if (typeof patch.driftAssist === 'boolean') tuning.driftAssist = patch.driftAssist;
      if (typeof patch.nitroPower === 'number') tuning.nitroPower = THREE.MathUtils.clamp(patch.nitroPower, 0.7, 1.5);
      if (typeof patch.roadWetness === 'number') tuning.roadWetness = THREE.MathUtils.clamp(patch.roadWetness, 0.3, 1.2);
      if (typeof patch.reducedMotion === 'boolean') tuning.reducedMotion = patch.reducedMotion;
      raceSim.setTuning({ ...tuning });
      return { ...tuning };
    },
    onRestart: restart,
    getStateSummary,
    isReady: () => window.__UNBOUND_READY__ === true,
    clearInputs: clearInput,
    suspendAudio: () => audio.suspend(),
  });
  const disposeBridge = bridge.mountPreviewBridge();
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) disposeBridge();
  });

  window.__PRESSMAKE__ = {
    isReady: () => window.__UNBOUND_READY__ === true,
    getSnapshot: () => {
      const p = raceSim.player;
      const aud = audio.getTelemetry();
      return {
        ...getStateSummary(),
        schemaVersion: 1,
        elapsedSec: simTime,
        objects: [],
        recentEvents: [],
        metrics: {
          mode: raceSim.playMode,
          racePhase: raceSim.phase,
          lap: p.lap,
          totalLaps: tuning.laps,
          position: raceSim.getPlayerPosition(),
          speedKmh: Math.round(p.speed * 3.6),
          nitro: Number(raceSim.nitroGauge.toFixed(3)),
          progress: Number((p.totalProgress / (track.totalLength * tuning.laps)).toFixed(4)),
          rivalsCount: raceSim.rivals.length,
          finished: raceSim.phase === 'finished',
          countdownRemaining: Number(Math.max(0, raceSim.countdownTimer).toFixed(2)),
          cameraMode: cameraView,
          boostPadHits: raceSim.boostPadHitCount,
          checkpoints: p.nextCheckpoint,
          wrongWay: p.wrongWay,
          trackLength: Number(track.totalLength.toFixed(1)),
          playerX: p.pos.x,
          playerY: p.pos.z,
          heading: p.heading,
          speed: p.speed,
          steer: p.steer,
          driftAmount: p.driftAmount,
          boostCharge: raceSim.nitroGauge,
          boosting: p.nitroActive,
          activeShot,
          modelLoaded: fleet.player.root.children.length > 0,
          reflectorWidth: roadRig.reflector.getRenderTarget().width,
          ...aud,
        },
      };
    },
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
    updateTouchLayout();
  });

  // Boot directly onto the 2x2 grid in Racing Mode (or deterministic shot if requested)
  const isDeterministicUrl = Boolean(initialShotParam);
  if (initialShotParam) {
    setShotMode(initialShotParam, true);
  } else {
    resetAllPresentations();
    snapCamera();
    vfx.clearTrails(renderPlayerCar);
    roadRig.setStartLights('red');
    syncModeUi();
    renderAndUpdateVisuals(FIXED_DT, true, FIXED_DT);
  }

  loadingEl.classList.add('hidden');
  window.__UNBOUND_READY__ = true;

  // Fixed-step simulation + render loop
  let prevTs = performance.now();

  const animate = (now: number) => {
    requestAnimationFrame(animate);
    const frameDt = Math.min((now - prevTs) / 1000, 0.05);
    prevTs = now;

    if (frameDt > 0.0001) {
      fpsSmooth = fpsSmooth * 0.92 + (1 / frameDt) * 0.08;
    }
    if (now - lastPerfUpdate > 250) {
      lastPerfUpdate = now;
      perfLineEl.innerHTML = `FPS <em>${Math.round(fpsSmooth)}</em> • CAM <em>${cameraView.toUpperCase()}</em> • REFLECTOR <em>1024P HDR</em>`;
    }

    if (!isDeterministicUrl) {
      accumulator = Math.min(accumulator + frameDt, FIXED_DT * 4);
      while (accumulator >= FIXED_DT) {
        stepFixedTick();
        accumulator -= FIXED_DT;
      }
    }
    renderAndUpdateVisuals(frameDt, isDeterministicUrl, isDeterministicUrl ? FIXED_DT : accumulator);
  };

  requestAnimationFrame(animate);
}

boot().catch((err) => {
  console.error('[unbound-nightline] Fatal boot error:', err);
  const el = document.getElementById('load-status');
  if (el) el.textContent = 'Error: ' + String(err);
});
