import {
  createFixedStepPresentation,
  createStageDirectEditBridge,
  lerpPresentationAngle,
  lerpPresentationValue,
  samplePlaytestSimulationTick,
} from "@pressmake/game-sdk";
import * as T from "three";
import { loadKartFleetRacer } from "@pressmake/three-runtime/kart-fleet-art";
import { ContactBus } from "@pressmake/three-runtime";
import { bindSceneLiveArtRecipe } from "@pressmake/three-runtime/live-art-recipe";
import { createWorldPresentation } from "@pressmake/three-runtime/world-presentation";
import { createTerrainSurface } from "@pressmake/three-runtime/terrain-surface";
import { createPathSurface } from "@pressmake/three-runtime/path-surface";
import { createSignatureEffects } from "@pressmake/three-runtime/hero-presentation";
import { createFollowCamera3C } from "@pressmake/three-runtime/camera";
import { createKartInputState } from "@pressmake/three-runtime/kart-drift-physics";
import configData from "./config.json";
import {
  BOOST_PAD_FRACTIONS,
  DT,
  TOTAL_LAPS,
  angle,
  fleet,
  makeRace,
  track,
  type ItemKind,
} from "./race";
import { floorTexture, warehouse } from "./art";
import { heroAppearance } from "./appearance";
import { ITEM_META, createItemSystem } from "./items";
import { createArcadeAudio } from "./audio";
import { createArcadeEffects, type BoostFlamePalette } from "./effects";
import { createRaceHud, formatRaceTime } from "./hud";

export const initialConfig = configData;

const el = <E extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as E;
const shell = el("game-shell");
const root = el("three-root");
const launch = new URLSearchParams(location.search);
const seed = (Number(launch.get("seed")) || 0) | 0;
const sceneId = launch.get("scene") || "main";
const skipCountdownQuery = launch.get("nocountdown") === "1";

el("race-format").textContent = heroAppearance.caption;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const touchMedia = matchMedia("(pointer: coarse)");
const lowCore =
  typeof navigator !== "undefined" &&
  typeof navigator.hardwareConcurrency === "number" &&
  navigator.hardwareConcurrency <= 2;

let renderer: T.WebGLRenderer | null = null;
try {
  renderer = new T.WebGLRenderer({ antialias: !lowCore, powerPreference: "high-performance" });
} catch {
  el("menu").hidden = true;
  el("unavailable").hidden = false;
}
if (renderer) {
  (document.getElementById("btn-start") as HTMLButtonElement).disabled = true;
}
if (renderer) {
  void mount(renderer).catch((error) => {
    console.error(error);
    el("menu").hidden = true;
    el("unavailable").hidden = false;
  });
}

async function mount(renderer: T.WebGLRenderer) {
  const scene = new T.Scene();
  scene.background = new T.Color("#192536");
  const camera = new T.PerspectiveCamera(58, innerWidth / innerHeight, 0.085, 190);
  renderer.domElement.setAttribute("aria-label", "玩具仓库卡丁车赛道");
  renderer.domElement.tabIndex = -1;
  root.append(renderer.domElement);

  const world = createWorldPresentation(renderer, scene, camera, {
    look: "stylized-cel",
    preset: "night-city",
    sky: false,
    assets: { hdrUrl: "./assets/art-kit/hdri/night-city.hdr" },
    iblIntensity: 0.39,
    sunDirection: [-0.52, 1, 0.57],
    sunColor: "#ffdbad",
    sunIntensity: 1.18,
    hemiSkyColor: "#cadfff",
    hemiGroundColor: "#4c3e57",
    hemiIntensity: 0.83,
    shadowExtent: 28,
    shadowMapSize: lowCore ? 512 : 1024,
    exposure: 0.88,
    fogColor: "#192536",
    fogStart: 24,
    fogEnd: 111,
    reducedMotion,
    autoDowngrade: false,
  });

  const texture = floorTexture();
  texture.repeat.set(4.4, 4.4);
  createTerrainSurface(scene, {
    width: 145,
    depth: 113,
    originX: -3,
    originZ: -2,
    cellSize: 3,
    sampler: () => -0.075,
    shading: "pbr",
    map: texture,
    palette: { baseColor: "#aebbc7" },
    receiveShadow: true,
  });

  const path = createPathSurface(scene, track, {
    look: "stylized-cel",
    lighting: world.lighting,
    surfaceStyle: "stylized-circuit",
    baseColor: "#56668a",
    kerbs: { allTrack: true, width: 0.47, colorA: "#fff0cc", colorB: "#e66a42", blockLength: 1.65 },
    parapets: { wallHeight: 0.43, wallWidth: 0.22, stuccoColor: "#255e6a", capColor: "#91e6d4", pillarSpacing: 9 },
    chevrons: false,
    dashedMarkings: true,
    boostPads: {
      stations: BOOST_PAD_FRACTIONS.map((f) => track.totalLength * f),
      width: 2.55,
      length: 4.8,
      color: "#52f7d8",
    },
  });

  const finish = warehouse(scene, seed);
  const bus = new ContactBus();
  const audio = createArcadeAudio(bus, fleet[0]!.id);
  const hud = createRaceHud();

  const recentEvents: string[] = [];
  function pushEvent(name: string) {
    recentEvents.push(name);
    if (recentEvents.length > 16) recentEvents.shift();
  }

  let follow: ReturnType<typeof createFollowCamera3C> | null = null;
  let arcadeVfx: ReturnType<typeof createArcadeEffects> | null = null;

  const race = makeRace(bus, path.boostPads, seed, {
    onCountdownStage(stage) {
      audio.playCountdown(stage);
      if (stage === 0) pushEvent("race-go");
    },
    onStartLaunch(result) {
      audio.playStartLaunch(result);
      if (result === "perfect") {
        pushEvent("perfect-start");
        hud.showBanner("PERFECT START!", "完美起步 · 火箭喷射！", "cyan", 1.75);
        follow?.triggerImpulse(0.95);
      } else if (result === "good") {
        pushEvent("good-start");
        hud.showToast("顺利起步！", 1.0);
      }
    },
    onDriftTierUp(tier) {
      audio.playDriftTierUp(tier);
      pushEvent(`drift-tier-${tier}`);
    },
    onDriftReleaseBoost(tier) {
      audio.playDriftReleaseBoost(tier);
      pushEvent(`drift-boost-lv${tier}`);
      const labels = ["", "LV1 蓝火小喷！", "LV2 橙金强喷！", "LV3 紫金超喷！"] as const;
      const tones = ["gold", "cyan", "gold", "purple"] as const;
      if (tier >= 2) {
        hud.showBanner(labels[tier]!, "", tones[tier]!, 1.1);
      } else {
        hud.showToast(labels[1]!, 1.0);
      }
      follow?.triggerImpulse(0.35 + tier * 0.22);
    },
    onLapComplete(completedLap, lapTime, isBest, isFinalLap) {
      audio.playLapComplete(isFinalLap);
      pushEvent(isFinalLap ? "final-lap" : `lap-${completedLap}-done`);
      if (isFinalLap) {
        hud.showBanner(
          "FINAL LAP! · 最后一圈",
          `第 ${completedLap} 圈 ${formatRaceTime(lapTime)}${isBest ? " · 最快圈速!" : ""}`,
          "coral",
          2.4,
        );
        follow?.triggerImpulse(0.6);
      } else {
        hud.showBanner(
          `LAP ${completedLap + 1} / ${TOTAL_LAPS}`,
          `第 ${completedLap} 圈 ${formatRaceTime(lapTime)}${isBest ? " · BEST LAP" : ""}`,
          "gold",
          1.7,
        );
      }
    },
    onCarBump(x, y, z, intensity, involvesPlayer) {
      arcadeVfx?.emitImpactSparks(x, y, z, 0xffd066, 10);
      if (involvesPlayer) {
        audio.playCarBump(intensity);
        follow?.addTrauma(0.28 * intensity);
        pushEvent("car-bump");
      }
    },
    onShieldBlock(carIndex, x, y, z) {
      arcadeVfx?.emitPulseExplosion(x, y, z, true);
      if (carIndex === 0) {
        hud.showToast("能量护盾抵挡攻击！", 1.3);
        pushEvent("shield-block");
      }
    },
  });

  const items = createItemSystem(scene, seed, {
    onBoxPickup(x, y, z, isPlayer) {
      arcadeVfx?.emitItemBoxShatter(x, y, z);
      if (isPlayer) {
        audio.playBoxPickup();
        pushEvent("item-pickup");
      }
    },
    onRouletteTick() {
      audio.playRouletteTick();
    },
    onRouletteLock(item) {
      audio.playRouletteLock();
      pushEvent(`item-ready-${item}`);
      hud.showToast(`获得道具 · ${ITEM_META[item].label} (按 Space 使用)`, 1.6);
    },
    onItemUsed(item, carIndex) {
      if (carIndex !== 0) return;
      audio.playItemUse(item);
      pushEvent(`item-use-${item}`);
      if (item === "nitro") {
        hud.showBanner("NITRO BOOST!", "氮气涡轮全开！", "purple", 1.35);
        follow?.triggerImpulse(1.0);
      } else if (item === "pulse") {
        hud.showToast("发射玩具脉冲弹！", 1.1);
        follow?.triggerImpulse(0.35);
      } else if (item === "shield") {
        hud.showBanner("PLASMA SHIELD", "能量护盾激活 · 免疫减速", "mint", 1.35);
      }
    },
    onPulseHit(_targetIdx, targetName, blockedByShield, x, y, z) {
      arcadeVfx?.emitPulseExplosion(x, y, z, blockedByShield);
      audio.playPulseHit();
      pushEvent(blockedByShield ? "pulse-blocked" : "pulse-hit");
      hud.showBanner(
        blockedByShield ? `${targetName} 的护盾挡下了脉冲弹` : `脉冲弹命中 ${targetName}！`,
        blockedByShield ? "" : "对手打转失速！",
        blockedByShield ? "mint" : "cyan",
        1.4,
      );
      follow?.addTrauma(0.22);
    },
  });

  const paths = {
    kart_dart: "./assets/art-kit/models/kart-fleet/kart_dart.glb",
    kart_manta: "./assets/art-kit/models/kart-fleet/kart_manta.glb",
    driver_ace: "./assets/art-kit/models/kart-fleet/driver_ace.glb",
    driver_nova: "./assets/art-kit/models/kart-fleet/driver_nova.glb",
  };
  const pairs = [
    ["kart_dart", "driver_ace"],
    ["kart_manta", "driver_nova"],
    ["kart_dart", "driver_nova"],
    ["kart_manta", "driver_ace"],
  ] as const;

  const [, actors] = await Promise.all([
    world.ready.catch(() => {}),
    Promise.all(
      fleet.map((item, i) =>
        loadKartFleetRacer(scene, {
          bodyUrl: paths[pairs[i]![0]],
          driverUrl: paths[pairs[i]![1]],
          objectId: item.id,
          role: i === 0 ? "player" : "rival",
          look: "stylized-cel",
          lighting: world.lighting,
          outline: false,
          vehicleLights: false,
          contactShadowOpacity: 0.62,
          ...(i === 0 ? heroAppearance.options : {}),
        }),
      ),
    ),
  ]);

  const hero = actors[0]!;
  const heroSkinnedMeshes: T.SkinnedMesh[] = [];
  hero.root.traverse((obj) => {
    const skinned = obj as T.SkinnedMesh;
    if (skinned.isSkinnedMesh && skinned.skeleton) heroSkinnedMeshes.push(skinned);
  });
  const heroSkinned = heroSkinnedMeshes[0] ?? null;
  const initialDriverQuats = heroSkinned
    ? heroSkinned.skeleton.bones.map((bone) => bone.quaternion.toArray() as [number, number, number, number])
    : [];

  function getDriverPoseSample() {
    const bones = heroSkinned?.skeleton.bones ?? [];
    let poseDelta = 0;
    let poseChecksum = 0;
    for (let i = 0; i < bones.length; i++) {
      const q = bones[i]!.quaternion;
      const init = initialDriverQuats[i];
      if (init) {
        poseDelta += Math.abs(q.x - init[0]) + Math.abs(q.y - init[1]) + Math.abs(q.z - init[2]) + Math.abs(q.w - init[3]);
      }
      poseChecksum += (q.x * 1.3 + q.y * 2.1 + q.z * 3.7 + q.w * 5.3) * ((i % 13) + 1);
    }
    return {
      boneCount: bones.length,
      poseDelta: Number(poseDelta.toFixed(4)),
      poseChecksum: Number(poseChecksum.toFixed(4)),
    };
  }

  if (lowCore) {
    for (let i = 1; i < actors.length; i++) {
      actors[i]!.root.traverse((obj) => {
        if ((obj as T.Mesh).isMesh) obj.castShadow = false;
      });
    }
  }

  world.setHeroObject(hero.root);
  follow = createFollowCamera3C(camera, track, bus, {
    framing: "low-three-quarter-drift",
    distance: 6.3,
    height: 3.15,
    baseFov: 60,
    boostFovKick: 10,
    lookAhead: 4.8,
    portraitPullback: 2.45,
    driftLateralOffset: 0.65,
    reducedMotion,
  });

  const signatureVfx = createSignatureEffects(scene, bus, {
    look: "stylized-cel",
    objectId: fleet[0]!.id,
    track,
    heroMount: hero.body,
    wheelTrackHalf: 0.915,
    tireWidth: 0.34,
    exhaustOffsets: [[-0.48, 0.50, 1.50], [0.48, 0.50, 1.50]],
    seed,
    reducedMotion,
    intensity: 0.32,
    maxShards: 16,
  });

  // Keep cel smoke from obstructing the chase camera; our arcade VFX provides crisp low-profile smoke & colored sparks
  if (signatureVfx.celSmoke) {
    signatureVfx.celSmoke.group.visible = false;
  }

  arcadeVfx = createArcadeEffects(
    scene,
    hero.body,
    actors.map((a) => a.root),
    el<HTMLCanvasElement>("speed-lines"),
    reducedMotion,
  );

  // Keybindings: WASD / Arrows drive, Shift drift, Space / E item, Ctrl / X nitro
  const input = createKartInputState({
    drift: ["ShiftLeft", "ShiftRight"],
    nitro: ["ControlLeft", "ControlRight", "KeyX", "AltLeft", "AltRight"],
    miniBoost: ["ArrowUp", "KeyW"],
  });

  type Phase = "menu" | "playing" | "cleared" | "failed";
  let phase: Phase = "menu";
  let touch = touchMedia.matches;
  let muted = false;
  let activeTick = 0;
  let contacts = 0;
  let driveCue = false;
  let driftAttempts = 0;
  let displayedTurn = "";
  let finalRank = 0;
  let launchSkidding = false;
  let itemUsePending = false;
  let celebrationOrbitTime = 0;

  const player = race.cars[0]!.state;
  const held = new Map<number, HTMLButtonElement>();
  const controls = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-control]"));
  const gameKeys = new Set([
    "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
    "KeyW", "KeyA", "KeyS", "KeyD",
    "ShiftLeft", "ShiftRight",
    "Space", "KeyE",
    "ControlLeft", "ControlRight", "KeyX", "AltLeft", "AltRight",
  ]);

  bus.subscribe((e) => {
    if (e.objectId !== fleet[0]!.id) return;
    contacts++;
    if (e.kind === "boost_ignite") {
      pushEvent(e.tag || "boost");
      if (e.tag === "boost-pad") {
        audio.playBoostPad();
        arcadeVfx?.emitBoostPadPulse(e.position[0], e.position[1], e.position[2]);
        hud.showToast("踏中加速带 · 涡轮冲刺！", 1.2);
        follow?.triggerImpulse(0.65);
      } else if (e.tag === "nitro" && race.extras[0]!.itemNitroTime <= 0) {
        hud.showToast("氮气加速！", 1.2);
      }
    }
    if (e.kind === "hazard_hit") {
      pushEvent(e.tag || "wall-contact");
      arcadeVfx?.emitImpactSparks(e.position[0], e.position[1], e.position[2], 0xff9f43, 12);
      follow?.addTrauma(e.tag === "wall-crash" ? 0.42 : 0.2);
      hud.showToast(e.tag === "wall-crash" ? "撞击护栏 · 反打回正" : "轻擦护栏", 1.0);
    }
  });

  function clearInput() {
    input.reset();
    itemUsePending = false;
    held.clear();
    controls.forEach((b) => b.classList.remove("held"));
  }

  function layout() {
    shell.dataset.phase = phase;
    shell.dataset.input = touch ? "touch" : "keyboard";
    const playing = phase === "playing";
    el("menu").hidden = phase !== "menu";
    el("result").hidden = phase !== "failed" && phase !== "cleared";
    for (const id of ["race-readout", "progress", "race-bottom", "btn-hud-restart"]) {
      el(id).hidden = !playing;
    }
    el("touch-controls").hidden = !playing || !touch;
    if (!playing) {
      el("countdown-overlay").hidden = true;
      el("event-banner").hidden = true;
    }
  }

  function computeDisplayedTurn() {
    const ahead = track.sampleAtS(player.trackS + 23);
    const nowSample = track.sampleAtS(player.trackS);
    const bend = angle(ahead.heading - nowSample.heading);
    displayedTurn =
      race.started && Math.abs(angle(nowSample.heading - player.heading)) > 1.8
        ? "方向反了 · 掉头"
        : player.checkpointIndex === 3 && player.lapProgress > 0.95
          ? "直行冲线"
          : Math.abs(bend) > 0.27
            ? bend > 0
              ? "左弯"
              : "右弯"
            : "沿路缘前进";
  }

  function reset() {
    race.reset({ skipCountdown: skipCountdownQuery });
    items.reset();
    clearInput();
    phase = "playing";
    activeTick = 0;
    contacts = 0;
    driftAttempts = 0;
    driveCue = false;
    launchSkidding = false;
    computeDisplayedTurn();
    finalRank = 0;
    celebrationOrbitTime = 0;
    recentEvents.length = 0;
    signatureVfx.reset(seed);
    arcadeVfx?.reset();
    hud.reset();
    audio.reset();
    audio.unlock();
    if (!skipCountdownQuery) {
      audio.playCountdown(3);
    }
    acc = 0;
    resetRenderPoses();
    const poses = sampleRenderPoses(DT);
    updateActors(0, poses);
    follow?.reset(toRenderCameraTarget(poses[0]!));
    layout();
    hud.update({ dt: 0, race, items, touch, displayedTurn, finalRank });
    renderer.domElement.focus({ preventScroll: true });
  }

  el("btn-start").addEventListener("click", reset);
  el("btn-restart").addEventListener("click", reset);
  el("btn-hud-restart").addEventListener("click", reset);
  el("btn-mute").addEventListener("click", () => {
    muted = !muted;
    audio.setMuted(muted);
    el("btn-mute").textContent = muted ? "×" : "♪";
    el("btn-mute").setAttribute("aria-pressed", String(muted));
  });

  window.addEventListener("keydown", (e) => {
    audio.unlock();
    if (phase === "menu" && (e.code === "Enter" || e.code === "Space")) {
      if (!(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        reset();
      }
      return;
    }
    if ((phase === "cleared" || phase === "failed") && (e.code === "Enter" || e.code === "KeyR")) {
      e.preventDefault();
      reset();
      return;
    }
    if (phase !== "playing" || !gameKeys.has(e.code)) return;
    if (e.target instanceof HTMLButtonElement && e.code === "Space") return;
    e.preventDefault();
    if (touch) {
      touch = false;
      layout();
    }
    if ((e.code === "Space" || e.code === "KeyE") && !e.repeat) {
      itemUsePending = true;
      return;
    }
    input.onKeyDown(e.code, e.repeat);
  });

  window.addEventListener("keyup", (e) => {
    if (e.code !== "Space" && e.code !== "KeyE") {
      input.onKeyUp(e.code);
    }
  });
  window.addEventListener("blur", clearInput);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearInput();
  });

  shell.addEventListener(
    "pointerdown",
    (e) => {
      audio.unlock();
      if (e.pointerType === "touch" && !touch) {
        touch = true;
        layout();
      }
    },
    true,
  );

  function releaseTouch(e: PointerEvent) {
    const b = held.get(e.pointerId);
    if (!b) return;
    held.delete(e.pointerId);
    if (!Array.from(held.values()).includes(b)) {
      b.classList.remove("held");
      const ctrl = b.dataset.control!;
      if (ctrl !== "Space") input.onKeyUp(ctrl);
    }
  }

  for (const b of controls) {
    b.addEventListener("pointerdown", (e) => {
      if (phase !== "playing") return;
      e.preventDefault();
      b.setPointerCapture(e.pointerId);
      held.set(e.pointerId, b);
      b.classList.add("held");
      const ctrl = b.dataset.control!;
      if (ctrl === "Space") {
        itemUsePending = true;
      } else {
        input.onKeyDown(ctrl);
      }
    });
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
      b.addEventListener(type, releaseTouch);
    }
  }

  function complete() {
    finalRank = race.order.indexOf(0) + 1;
    phase = finalRank === 1 ? "cleared" : "failed";
    celebrationOrbitTime = 0;
    pushEvent(`finished-${finalRank}`);
    audio.playFinishFanfare(finalRank);
    audio.updateContinuous({
      speed: 0,
      carveIntensity: 0,
      boosting: false,
      drifting: false,
      driftTier: 0,
      revLevel: 0,
      active: false,
    });
    // Clear active boost flames cleanly for celebration orbit shot
    signatureVfx.update(1.0, {
      ...player,
      boost: 0,
      boosting: false,
      drifting: false,
      position: [player.x, player.y, player.z],
      slip: 0,
      viewportAspect: camera.aspect,
    });
    clearInput();
    layout();
    hud.renderResult(race, finalRank);
    el("btn-restart").focus({ preventScroll: true });
  }

  function step() {
    const touchDrift = Array.from(held.values()).some((button) => button.dataset.control === "ShiftLeft");
    input.setTouchInput({ throttle: touchDrift ? 1 : 0 });
    const controlsInput = input.consumeInput({ autoMiniBoost: true });

    // Consume pending item activation (Space / E / Touch Item button)
    if (itemUsePending) {
      itemUsePending = false;
      const used = items.usePlayerItem(race);
      if (!used && race.countdownDone && player.nitroSlots > 0) {
        // Fallback: if no item held, fire drift-charged nitro canister if available
        (controlsInput as { nitroPressed?: boolean }).nitroPressed = true;
      }
    }

    const oldDrift = player.drifting;
    race.step(controlsInput);
    items.step(race);
    activeTick = race.tick;
    computeDisplayedTurn();

    if (race.started && !driveCue) {
      driveCue = true;
      pushEvent("race-launch");
    }
    if (controlsInput.driftPressed && race.countdownDone) {
      driftAttempts++;
      if (!player.drifting && player.speed < 7.5) {
        hud.showToast("先加速，再按住 Shift 转向漂移", 1.0);
      }
    }
    if (player.drifting && !oldDrift) {
      pushEvent("drift-start");
    }

    signatureVfx.update(DT, {
      ...player,
      position: [player.x, player.y, player.z],
      slip: player.visualSlipAngle,
      viewportAspect: camera.aspect,
    });

    const launchGrip = race.countdownDone && controlsInput.throttle > 0.8 && race.raceClock < 0.72 && player.speed > 0.5;
    if (launchGrip) {
      signatureVfx.skids?.stamp(player.x, player.y, player.z, player.heading, 0.34, 0, player.trackS);
      if (player.tick % 2 === 0) {
        bus.emit({
          kind: "ground_carve",
          tick: player.tick,
          position: [player.x, player.y, player.z],
          normal: player.normal,
          velocity: [player.vx, player.vy, player.vz],
          speed: player.speed,
          surface: "asphalt",
          intensity: 0.28,
          objectId: fleet[0]!.id,
          tag: "launch-grip",
        });
      }
    } else if (launchSkidding) {
      signatureVfx.skids?.breakTrack();
    }
    launchSkidding = launchGrip;

    if (race.playerFinished && phase === "playing") {
      complete();
    }
  }

  function cameraTarget() {
    const bend = track.sampleAtS(player.trackS + Math.min(12, 4 + player.speed * 0.38));
    const anticipation = angle(bend.heading - player.heading);
    const heading = player.heading + T.MathUtils.clamp(anticipation, -0.54, 0.54) * (player.speed > 1 ? 0.46 : 0);
    return { ...player, heading, slip: player.visualSlipAngle };
  }

  function resize() {
    const w = root.clientWidth;
    const h = root.clientHeight;
    world.resize(w, h, Math.min(devicePixelRatio || 1, 1.55));
    arcadeVfx?.resizeSpeedCanvas(w, h);
    camera.aspect = w / Math.max(1, h);
    camera.zoom = camera.aspect < 1 ? 0.88 : 1;
    camera.updateProjectionMatrix();
  }
  window.addEventListener("resize", resize);
  resize();
  layout();
  follow.reset(cameraTarget());

  let last = performance.now();
  let acc = 0;
  let presentationTime = 0;

  type RacePose = typeof player & {
    cameraHeading: number;
    spinoutAngle: number;
    visualPitchOffset: number;
    visualRollOffset: number;
  };
  const snapshotPose = (r: RacePose): RacePose => ({ ...r, normal: [...r.normal] });
  const readRenderPose = (index: number): RacePose => {
    const car = race.cars[index]!.state;
    const ex = race.extras[index]!;
    return {
      ...car,
      cameraHeading: index === 0 ? cameraTarget().heading : car.heading,
      spinoutAngle: ex.spinoutAngle,
      visualPitchOffset: ex.visualPitchOffset,
      visualRollOffset: ex.visualRollOffset,
    };
  };
  const blendPose = (a: Readonly<RacePose>, b: Readonly<RacePose>, f: number): RacePose => {
    const l = lerpPresentationValue;
    return {
      ...b,
      x: l(a.x, b.x, f),
      y: l(a.y, b.y, f),
      z: l(a.z, b.z, f),
      heading: lerpPresentationAngle(a.heading, b.heading, f),
      cameraHeading: lerpPresentationAngle(a.cameraHeading, b.cameraHeading, f),
      speed: l(a.speed, b.speed, f),
      steerAngle: l(a.steerAngle, b.steerAngle, f),
      visualSlipAngle: lerpPresentationAngle(a.visualSlipAngle, b.visualSlipAngle, f),
      boost: l(a.boost, b.boost, f),
      spinoutAngle: l(a.spinoutAngle, b.spinoutAngle, f),
      visualPitchOffset: l(a.visualPitchOffset, b.visualPitchOffset, f),
      visualRollOffset: l(a.visualRollOffset, b.visualRollOffset, f),
      normal: [l(a.normal[0], b.normal[0], f), l(a.normal[1], b.normal[1], f), l(a.normal[2], b.normal[2], f)],
    };
  };

  const poseTracks = actors.map((_, i) => createFixedStepPresentation(readRenderPose(i), snapshotPose, blendPose));
  function resetRenderPoses() {
    poseTracks.forEach((p, i) => p.reset(readRenderPose(i)));
  }
  function sampleRenderPoses(remainder: number) {
    return poseTracks.map((p) => p.sample(remainder, DT));
  }
  function toRenderCameraTarget(p: Readonly<RacePose>) {
    return { ...p, heading: p.cameraHeading, slip: p.visualSlipAngle };
  }

  function updateActors(dt: number, poses: ReadonlyArray<Readonly<RacePose>>) {
    actors.forEach((actor, i) => {
      const p = poses[i]!;
      actor.root.position.set(p.x, p.y, p.z);
      actor.root.rotation.y = p.heading + p.spinoutAngle;
      actor.body.rotation.x = p.visualPitchOffset;
      actor.body.rotation.z = p.visualRollOffset;
      actor.setMotion({
        dt,
        speed: p.speed,
        steer: p.steerAngle,
        slip: p.visualSlipAngle,
        boost: p.boost,
        groundNormal: p.normal,
        reducedMotion,
      });
    });
  }

  function resolveFlamePalette(): BoostFlamePalette {
    const ex = race.extras[0]!;
    if (ex.itemNitroTime > 0 || ex.tierBoostLevel === 3) return "purple";
    if (ex.perfectStartTime > 0 || ex.tierBoostLevel === 1) return "blue";
    if (ex.tierBoostLevel === 2 || player.padBoostTime > 0 || player.miniBoostTime > 0) return "gold";
    if (player.nitroTime > 0) return "purple";
    return "none";
  }

  function frame(now: number) {
    const dt = Math.min(Math.max((now - last) / 1000, 0), 0.22);
    last = now;

    if (phase === "playing") {
      acc += dt;
      while (acc >= DT && phase === "playing") {
        step();
        samplePlaytestSimulationTick();
        poseTracks.forEach((p, i) => p.capture(readRenderPose(i)));
        acc -= DT;
      }
    } else if (phase === "cleared" || phase === "failed") {
      // Gentle post-race victory coasting while camera orbits!
      acc += dt;
      while (acc >= DT) {
        race.step({ throttle: 0, brake: 0, steer: 0, drift: false });
        poseTracks.forEach((p, i) => p.capture(readRenderPose(i)));
        acc -= DT;
      }
    } else {
      acc = 0;
    }

    const poses = sampleRenderPoses(phase === "menu" ? DT : acc);
    updateActors(dt, poses);
    items.updateVisuals(dt);

    if (phase === "menu") {
      const p = player;
      const f = new T.Vector3(-Math.sin(p.heading), 0, -Math.cos(p.heading));
      const right = new T.Vector3(-f.z, 0, f.x);
      const mobile = camera.aspect < 1;
      const foot = hero.root.position;
      camera.position
        .copy(foot)
        .addScaledVector(f, mobile ? 4.1 : 4.2)
        .addScaledVector(right, mobile ? 1.26 : 2.05)
        .add(new T.Vector3(0, mobile ? 1.87 : 1.9, 0));
      camera.lookAt(
        foot
          .clone()
          .addScaledVector(f, mobile ? 0 : 0.5)
          .addScaledVector(right, mobile ? 0 : 1.5)
          .add(new T.Vector3(0, mobile ? 1.7 : 0.99, 0)),
      );
    } else if (phase === "cleared" || phase === "failed") {
      // Elegant celebration orbit camera framing hero kart on the right side of the result card
      celebrationOrbitTime += dt;
      const foot = hero.root.position;
      const orbitAngle = poses[0]!.heading + 0.55 + celebrationOrbitTime * 0.45;
      const dist = camera.aspect < 1 ? 5.6 : 5.1;
      const camX = foot.x + Math.sin(orbitAngle) * dist;
      const camZ = foot.z + Math.cos(orbitAngle) * dist;
      const camY = foot.y + (camera.aspect < 1 ? 2.4 : 2.15) + Math.sin(celebrationOrbitTime * 1.1) * 0.18;
      camera.position.lerp(new T.Vector3(camX, camY, camZ), Math.min(1, dt * 4.5));
      camera.fov += (52 - camera.fov) * Math.min(1, dt * 4);
      camera.updateProjectionMatrix();
      // Shift look target slightly left in camera space so the kart sits nicely on the right half on desktop
      const rightVec = new T.Vector3(Math.cos(orbitAngle), 0, -Math.sin(orbitAngle));
      const lookOffset = camera.aspect < 1 ? 0 : -1.05;
      camera.lookAt(foot.x + rightVec.x * lookOffset, foot.y + 0.95, foot.z + rightVec.z * lookOffset);
    } else {
      follow?.update(toRenderCameraTarget(poses[0]!), dt);
    }

    if (phase === "playing") {
      audio.updateContinuous({
        speed: player.speed,
        carveIntensity: Math.abs(player.visualSlipAngle),
        boosting: player.boosting,
        drifting: player.drifting,
        driftTier: race.extras[0]!.driftTier,
        revLevel: race.revLevel,
        active: true,
      });
      hud.update({ dt, race, items, touch, displayedTurn, finalRank });
    }

    const playerExtra = race.extras[0]!;
    arcadeVfx?.update({
      dt,
      playerX: poses[0]!.x,
      playerY: poses[0]!.y,
      playerZ: poses[0]!.z,
      playerHeading: poses[0]!.heading,
      playerSpeedKmh: player.speedKmh,
      playerDrifting: phase === "playing" && player.drifting,
      playerDriftTier: playerExtra.driftTier,
      playerRevving: phase === "playing" && !race.countdownDone && race.revLevel > 0.2,
      boostIntensity: phase === "playing" ? poses[0]!.boost : 0,
      flamePalette: phase === "playing" ? resolveFlamePalette() : "none",
      shieldTimers: race.extras.map((ex) => ex.shieldTimer),
      projectiles: items.getActiveProjectiles(),
    });

    presentationTime += dt;
    path.update(presentationTime);
    world.update({
      time: presentationTime,
      dt,
      focus: hero.root.position,
      boost: phase === "playing" ? poses[0]!.boost * 0.55 : 0,
      drift: poses[0]!.visualSlipAngle,
      speedNorm: poses[0]!.speed / 35,
    });
    world.render(dt);
    requestAnimationFrame(frame);
  }

  function bounds(object: T.Object3D, index?: number) {
    camera.updateMatrixWorld();
    const box =
      index === undefined
        ? new T.Box3().setFromObject(object)
        : new T.Box3(new T.Vector3(-1.04, 0, -1.4), new T.Vector3(1.04, 1.72, 1.43)).applyMatrix4(
            new T.Matrix4().compose(object.position, object.quaternion, new T.Vector3(1, 1, 1)),
          );
    if (box.isEmpty()) return undefined;
    const v = new T.Vector3();
    let l = 1, r = 0, t = 1, b = 0;
    for (const x of [box.min.x, box.max.x]) {
      for (const y of [box.min.y, box.max.y]) {
        for (const z of [box.min.z, box.max.z]) {
          v.set(x, y, z).project(camera);
          if (v.z > 1 || v.z < -1) continue;
          const nx = (v.x + 1) / 2;
          const ny = (1 - v.y) / 2;
          l = Math.min(l, nx);
          r = Math.max(r, nx);
          t = Math.min(t, ny);
          b = Math.max(b, ny);
        }
      }
    }
    l = Math.max(0, l);
    t = Math.max(0, t);
    r = Math.min(1, r);
    b = Math.min(1, b);
    if (r > l && b > t) return { x: l, y: t, w: r - l, h: b - t };
  }

  const liveArt = bindSceneLiveArtRecipe({
    scene,
    renderer,
    world,
    tintMaterials: true,
  });

  function getSceneObjects() {
    return [
      ...fleet.map((f, i) => ({
        sceneId,
        objectId: f.id,
        kind: i === 0 ? "player" : "rival",
        label: f.name,
        screenBounds: bounds(actors[i]!.root, i),
      })),
      { sceneId, objectId: "finish-line", kind: "finish", label: "起点 / 终点", screenBounds: bounds(finish) },
    ];
  }

  function getProjectionObjects() {
    return [...getSceneObjects(), liveArt.getDescriptor(sceneId)];
  }

  const stageBridge = createStageDirectEditBridge({
    getObjects: () => getProjectionObjects(),
    tuningSpecs: [],
    getTuning: () => ({}),
    onLiveObjectPatch: (objectId, patch, meta) => {
      const res = liveArt.applyObjectPatch(objectId, patch, {
        ...(meta.documentRevision !== undefined ? { documentRevision: meta.documentRevision } : {}),
        ...(meta.operationId ? { operationId: meta.operationId } : {}),
        applyPolicy: meta.applyPolicy,
      });
      if (!res) {
        return {
          ok: false,
          appliedRevision: meta.documentRevision ?? 0,
          applyPolicy: meta.applyPolicy,
          error: `Unsupported object patch target "${objectId}"`,
        };
      }
      return {
        ok: res.ok,
        appliedRevision: res.appliedRevision,
        applyPolicy: res.applyPolicy,
        props: res.props,
        ...(res.error ? { error: res.error } : {}),
      };
    },
    onRestart: () => {
      reset();
    },
    clearInputs: clearInput,
    suspendAudio: () => {
      audio.updateContinuous({
        speed: 0,
        carveIntensity: 0,
        boosting: false,
        drifting: false,
        driftTier: 0,
        revLevel: 0,
        active: false,
      });
    },
    getStateSummary: () => ({
      sceneId,
      seed,
      phase,
      tick: activeTick,
      score: Math.round(race.extras[0]!.totalProgress * 1000),
      ringsPassed: player.checkpointIndex,
      totalRings: 4,
      hull: 1,
      maxHull: 1,
      boostCharge: Math.min(1, (player.nitroSlots + player.nitroGauge) / 2),
    }),
    isReady: () => true,
  });

  const cleanupBridge = stageBridge.mountPreviewBridge();
  window.addEventListener("pagehide", (event) => {
    if (event.persisted) return;
    cleanupBridge();
    liveArt.dispose();
  });

  Object.assign(window, {
    __PRESSMAKE__: {
      getSnapshot() {
        const w = world.getTelemetry();
        const ex = race.extras[0]!;
        return {
          schemaVersion: 1,
          sceneId,
          seed,
          phase,
          tick: activeTick,
          metrics: {
            rendererBackend: "webgl2",
            degraded: false,
            postProcessActive: w.postProcessActive,
            iblLoaded: w.iblLoaded,
            lookPreset: world.look,
            renderCapabilityTier: w.tier,
            heroAssetKind: "glb-hero",
            foregroundBoxCityRatio: 0,
            rank: finalRank || race.standings().indexOf(0) + 1,
            rivalCount: 3,
            playerX: player.x,
            playerY: player.z,
            actorArt: heroAppearance.caption,
            raceStarted: race.started,
            countdownDone: race.countdownDone,
            countdownStage: race.countdownStage,
            raceTime: Number(race.raceClock.toFixed(3)),
            lap: Math.min(TOTAL_LAPS, player.lap),
            totalLaps: TOTAL_LAPS,
            lapProgress: Number(player.lapProgress.toFixed(4)),
            bestLapTime: Number(race.bestLapTime.toFixed(3)),
            finalLap: race.finalLapTriggered,
            perfectStart: race.launchResult === "perfect",
            driftTier: ex.driftTier,
            heldItem: items.heldItem ?? "none",
            itemsPickedUp: items.itemsPickedUp,
            itemsUsed: items.itemsUsed,
            pulseHits: items.pulseHits,
            shieldActive: ex.shieldTimer > 0,
            checkpoints: player.checkpointIndex,
            finished: race.playerFinished,
            speed: player.speedKmh,
            driftSuccess: player.miniBoostCount > 0 || ex.tierBoostLevel > 0,
            driftAttempts,
            drifting: player.drifting,
            padBoosted: player.padBoostCount > 0,
            boostSource: player.boostSource,
            wallHits: player.wallImpactCount,
            turn: displayedTurn,
            contactEventsCount: contacts,
            articulatedWheels: hero.getHeroInfo().articulatedWheels,
            frontWheelCount: hero.wheelRig.frontWheelCount,
            rearWheelCount: hero.wheelRig.rearWheelCount,
            driverArticulation: String(hero.root.userData.pressmakeDriverArticulation ?? "unknown"),
            driverBoneCount: heroSkinned?.skeleton.bones.length ?? 0,
            surfaceTrailPoints: signatureVfx.getStats().skidPoints,
            ...audio.getTelemetry(),
          },
          recentEvents: [...recentEvents],
          objects: getSceneObjects(),
        };
      },
      getDriverPoseSample,
      getProjectionObjects,
      applyObjectPatch(
        objectId: string,
        patch: Record<string, unknown>,
        meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" },
      ) {
        return (
          liveArt.applyObjectPatch(objectId, patch, meta) ?? {
            ok: false,
            objectId,
            appliedKeys: [],
            rejectedKeys: Object.keys(patch ?? {}),
            props: {},
            appliedRevision: meta?.documentRevision ?? 0,
            applyPolicy: meta?.applyPolicy ?? "live",
            error: `Unknown object "${objectId}"`,
            ack: {
              ok: false,
              ...(meta?.operationId ? { operationId: meta.operationId } : {}),
              appliedRevision: meta?.documentRevision ?? 0,
              entityId: objectId,
              appliedProps: {},
              applyPolicy: meta?.applyPolicy ?? "live",
              error: `Unknown object "${objectId}"`,
            },
          }
        );
      },
      debugGrantItem(kind: ItemKind) {
        items.grantItemForTest(kind);
      },
    },
  });

  (document.getElementById("btn-start") as HTMLButtonElement).disabled = false;
  requestAnimationFrame(frame);
}
