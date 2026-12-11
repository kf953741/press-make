import * as T from "three";
import { DT, fleet, track, type ItemKind, type RaceController } from "./race";

export interface ItemCallbacks {
  onBoxPickup?: (x: number, y: number, z: number, isPlayer: boolean) => void;
  onRouletteTick?: (preview: ItemKind) => void;
  onRouletteLock?: (item: ItemKind) => void;
  onItemUsed?: (item: ItemKind, carIndex: number) => void;
  onPulseHit?: (targetIndex: number, targetName: string, blockedByShield: boolean, x: number, y: number, z: number) => void;
}

interface ItemBoxInstance {
  readonly s: number;
  readonly lateral: number;
  readonly basePos: T.Vector3;
  readonly group: T.Group;
  readonly outerMesh: T.Mesh;
  readonly innerMesh: T.Mesh;
  respawnTimer: number;
  spawnAnim: number;
  phaseOffset: number;
}

interface PulseProjectile {
  active: boolean;
  ownerIndex: number;
  s: number;
  lateral: number;
  speed: number;
  life: number;
  targetIndex: number;
  x: number;
  y: number;
  z: number;
  mesh: T.Group;
}

export const ITEM_BOX_FRACTIONS = [0.21, 0.58, 0.78] as const;
const ITEM_BOX_LANES = [-3.3, 0, 3.3] as const;
const ITEM_BOX_RESPAWN_SEC = 6.0;
const ROULETTE_DURATION_SEC = 0.45;
const ALL_ITEMS: readonly ItemKind[] = ["nitro", "pulse", "shield"];

export interface ItemMeta {
  readonly id: ItemKind;
  readonly label: string;
  readonly shortLabel: string;
  readonly color: string;
  readonly icon: string;
}

export const ITEM_META: Record<ItemKind, ItemMeta> = {
  nitro: { id: "nitro", label: "氮气罐", shortLabel: "氮气", color: "#c56bff", icon: "⚡" },
  pulse: { id: "pulse", label: "玩具脉冲弹", shortLabel: "脉冲弹", color: "#38f3ff", icon: "◉" },
  shield: { id: "shield", label: "能量护盾", shortLabel: "护盾", color: "#58ffbf", icon: "⬡" },
};

function createQuestionTexture(): T.CanvasTexture {
  const cv = document.createElement("canvas");
  cv.width = 128;
  cv.height = 128;
  const ctx = cv.getContext("2d")!;
  const grad = ctx.createLinearGradient(0, 0, 128, 128);
  grad.addColorStop(0, "#38f3ff");
  grad.addColorStop(0.5, "#a76bff");
  grad.addColorStop(1, "#ff68a8");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 8;
  ctx.strokeRect(8, 8, 112, 112);
  ctx.fillStyle = "#ffffff";
  ctx.font = "900 84px system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.shadowColor = "#111824";
  ctx.shadowBlur = 10;
  ctx.fillText("?", 64, 68);
  const tex = new T.CanvasTexture(cv);
  tex.colorSpace = T.SRGBColorSpace;
  return tex;
}

export type ItemSystem = ReturnType<typeof createItemSystem>;

export function createItemSystem(scene: T.Scene, seed: number, callbacks: ItemCallbacks = {}) {
  const root = new T.Group();
  root.name = "ItemBoxesAndProjectiles";
  scene.add(root);

  // Deterministic PRNG for item rolls (reset on restart!)
  let rngState = ((seed || 42) * 1664525 + 1013904223) >>> 0;
  function nextRand(): number {
    rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0;
    return rngState / 4294967296;
  }

  const questionTex = createQuestionTexture();
  const outerGeo = new T.BoxGeometry(1.06, 1.06, 1.06);
  const innerGeo = new T.OctahedronGeometry(0.42, 0);
  const wireGeo = new T.EdgesGeometry(outerGeo);
  const outerMat = new T.MeshStandardMaterial({
    map: questionTex,
    emissiveMap: questionTex,
    emissive: new T.Color("#ffffff"),
    emissiveIntensity: 0.72,
    transparent: true,
    opacity: 0.78,
    roughness: 0.18,
    metalness: 0.12,
  });
  const innerMat = new T.MeshStandardMaterial({
    color: "#fff5b8",
    emissive: "#ffda55",
    emissiveIntensity: 1.35,
    roughness: 0.2,
    metalness: 0.2,
  });
  const wireMat = new T.LineBasicMaterial({ color: "#b6ffff", transparent: true, opacity: 0.85 });

  const boxes: ItemBoxInstance[] = [];
  let boxIdx = 0;
  for (const frac of ITEM_BOX_FRACTIONS) {
    const station = track.totalLength * frac;
    const frame = track.sampleAtS(station);
    for (const lane of ITEM_BOX_LANES) {
      const pos = new T.Vector3(
        frame.centerX + frame.rightX * lane,
        frame.roadHeight + 1.12,
        frame.centerZ + frame.rightZ * lane,
      );
      const group = new T.Group();
      group.position.copy(pos);
      const outerMesh = new T.Mesh(outerGeo, outerMat);
      const innerMesh = new T.Mesh(innerGeo, innerMat);
      const wire = new T.LineSegments(wireGeo, wireMat);
      outerMesh.add(wire);
      group.add(outerMesh, innerMesh);
      root.add(group);
      boxes.push({
        s: station,
        lateral: lane,
        basePos: pos,
        group,
        outerMesh,
        innerMesh,
        respawnTimer: 0,
        spawnAnim: 1,
        phaseOffset: boxIdx * 0.85,
      });
      boxIdx++;
    }
  }

  // Pooled Toy Pulse projectiles (up to 4 simultaneous)
  const pulseGeo = new T.SphereGeometry(0.46, 14, 12);
  const pulseRingGeo = new T.TorusGeometry(0.68, 0.08, 8, 22);
  const pulseCoreMat = new T.MeshStandardMaterial({
    color: "#52f7ff",
    emissive: "#2eeeff",
    emissiveIntensity: 2.2,
    roughness: 0.15,
  });
  const pulseRingMat = new T.MeshStandardMaterial({
    color: "#ff66c4",
    emissive: "#ff48b0",
    emissiveIntensity: 1.9,
    roughness: 0.2,
  });

  const projectiles: PulseProjectile[] = Array.from({ length: 4 }, () => {
    const mesh = new T.Group();
    const core = new T.Mesh(pulseGeo, pulseCoreMat);
    const ring = new T.Mesh(pulseRingGeo, pulseRingMat);
    ring.rotation.x = Math.PI * 0.5;
    mesh.add(core, ring);
    mesh.visible = false;
    root.add(mesh);
    return {
      active: false,
      ownerIndex: 0,
      s: 0,
      lateral: 0,
      speed: 56,
      life: 0,
      targetIndex: -1,
      x: 0,
      y: 0,
      z: 0,
      mesh,
    };
  });

  // Player item slot + roulette state
  let heldItem: ItemKind | null = null;
  let rollingItem: ItemKind | null = null;
  let pendingItem: ItemKind | null = null;
  let rouletteTimer = 0;
  let rouletteTickAccum = 0;
  let animTime = 0;
  let itemsPickedUp = 0;
  let itemsUsed = 0;
  let pulseHits = 0;

  function rollWeightedItem(rank: number): ItemKind {
    const r = nextRand();
    if (rank <= 1) {
      return r < 0.45 ? "shield" : r < 0.85 ? "nitro" : "pulse";
    }
    if (rank === 2) {
      return r < 0.45 ? "nitro" : r < 0.80 ? "pulse" : "shield";
    }
    return r < 0.50 ? "nitro" : r < 0.90 ? "pulse" : "shield";
  }

  function findNearestTargetAhead(race: RaceController, ownerIndex: number): number {
    const ownerS = race.cars[ownerIndex]!.state.trackS;
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < race.cars.length; i++) {
      if (i === ownerIndex) continue;
      let ds = race.cars[i]!.state.trackS - ownerS;
      if (ds < 0) ds += track.totalLength;
      if (ds > 1.5 && ds < bestDist) {
        bestDist = ds;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function spawnPulse(race: RaceController, ownerIndex: number) {
    const slot = projectiles.find((p) => !p.active);
    if (!slot) return;
    const owner = race.cars[ownerIndex]!.state;
    const fwdX = -Math.sin(owner.heading);
    const fwdZ = -Math.cos(owner.heading);
    slot.active = true;
    slot.ownerIndex = ownerIndex;
    slot.s = (owner.trackS + 2.4) % track.totalLength;
    slot.lateral = owner.lateralOffset;
    slot.speed = Math.max(54, owner.speed + 24);
    slot.life = 4.4;
    slot.targetIndex = findNearestTargetAhead(race, ownerIndex);
    slot.x = owner.x + fwdX * 2.2;
    slot.y = owner.y + 0.72;
    slot.z = owner.z + fwdZ * 2.2;
    slot.mesh.position.set(slot.x, slot.y, slot.z);
    slot.mesh.visible = true;
  }

  function usePlayerItem(race: RaceController): ItemKind | null {
    if (!race.countdownDone || race.playerFinished) return null;
    if (rouletteTimer > 0 && pendingItem) {
      // Allow eager players to snap-lock the roulette slightly early if > 60% done
      if (rouletteTimer < ROULETTE_DURATION_SEC * 0.4) {
        heldItem = pendingItem;
        pendingItem = null;
        rollingItem = null;
        rouletteTimer = 0;
        callbacks.onRouletteLock?.(heldItem);
      } else {
        return null;
      }
    }
    if (!heldItem) return null;
    const used = heldItem;
    heldItem = null;
    itemsUsed++;
    if (used === "nitro") {
      race.triggerNitroItem(0);
    } else if (used === "shield") {
      race.triggerShieldItem(0);
    } else if (used === "pulse") {
      spawnPulse(race, 0);
    }
    callbacks.onItemUsed?.(used, 0);
    return used;
  }

  function step(race: RaceController) {
    // 1. Update box respawn timers & collisions
    for (const box of boxes) {
      if (box.respawnTimer > 0) {
        box.respawnTimer = Math.max(0, box.respawnTimer - DT);
        if (box.respawnTimer === 0) {
          box.spawnAnim = 0.01;
          box.group.visible = true;
        }
        continue;
      }
      if (box.spawnAnim < 1) {
        box.spawnAnim = Math.min(1, box.spawnAnim + DT * 3.4);
      }

      if (!race.countdownDone) continue;

      for (let i = 0; i < race.cars.length; i++) {
        const s = race.cars[i]!.state;
        const dx = s.x - box.basePos.x;
        const dz = s.z - box.basePos.z;
        if (dx * dx + dz * dz < 1.9 * 1.9) {
          box.respawnTimer = ITEM_BOX_RESPAWN_SEC;
          box.spawnAnim = 0;
          box.group.visible = false;
          callbacks.onBoxPickup?.(box.basePos.x, box.basePos.y, box.basePos.z, i === 0);

          if (i === 0) {
            itemsPickedUp++;
            if (!heldItem && rouletteTimer <= 0) {
              const rank = race.standings().indexOf(0) + 1;
              pendingItem = rollWeightedItem(rank);
              rouletteTimer = ROULETTE_DURATION_SEC;
              rouletteTickAccum = 0;
              rollingItem = ALL_ITEMS[0]!;
            }
          } else {
            // AI occasionally activates a mini nitro or shield from boxes!
            const aiRoll = nextRand();
            if (aiRoll < 0.45) {
              race.triggerShieldItem(i);
            } else if (aiRoll < 0.85) {
              race.triggerNitroItem(i);
            }
          }
          break;
        }
      }
    }

    // 2. Roulette spin & lock
    if (rouletteTimer > 0) {
      rouletteTimer = Math.max(0, rouletteTimer - DT);
      rouletteTickAccum += DT;
      if (rouletteTickAccum >= 0.08) {
        rouletteTickAccum = 0;
        const idx = rollingItem ? (ALL_ITEMS.indexOf(rollingItem) + 1) % ALL_ITEMS.length : 0;
        rollingItem = ALL_ITEMS[idx]!;
        callbacks.onRouletteTick?.(rollingItem);
      }
      if (rouletteTimer === 0 && pendingItem) {
        heldItem = pendingItem;
        pendingItem = null;
        rollingItem = null;
        callbacks.onRouletteLock?.(heldItem);
      }
    }

    // 3. Step active Toy Pulse projectiles along spline + homing
    for (const p of projectiles) {
      if (!p.active) continue;
      p.life -= DT;
      if (p.life <= 0) {
        p.active = false;
        p.mesh.visible = false;
        continue;
      }

      p.s = (p.s + p.speed * DT) % track.totalLength;
      // Refresh homing target if needed
      if (p.targetIndex < 0 || p.targetIndex === p.ownerIndex) {
        p.targetIndex = findNearestTargetAhead(race, p.ownerIndex);
      }
      if (p.targetIndex >= 0) {
        const target = race.cars[p.targetIndex]!.state;
        const latDiff = target.lateralOffset - p.lateral;
        p.lateral += Math.max(-9.5 * DT, Math.min(9.5 * DT, latDiff * 5.2 * DT));
      } else {
        p.lateral *= Math.exp(-2.5 * DT);
      }

      const sample = track.sampleAtS(p.s, p.lateral);
      p.x = sample.centerX + sample.rightX * p.lateral;
      p.y = sample.roadHeight + 0.72;
      p.z = sample.centerZ + sample.rightZ * p.lateral;

      // Hit detection against any rival car
      for (let i = 0; i < race.cars.length; i++) {
        if (i === p.ownerIndex) continue;
        const target = race.cars[i]!.state;
        const dx = target.x - p.x;
        const dz = target.z - p.z;
        if (dx * dx + dz * dz < 2.35 * 2.35) {
          p.active = false;
          p.mesh.visible = false;
          const hitLanded = race.triggerSpinoutHit(i);
          if (hitLanded && p.ownerIndex === 0) pulseHits++;
          callbacks.onPulseHit?.(i, fleet[i]!.name, !hitLanded, target.x, target.y + 0.75, target.z);
          break;
        }
      }
    }
  }

  function updateVisuals(dt: number) {
    animTime += dt;
    for (const box of boxes) {
      if (!box.group.visible) continue;
      const t = animTime + box.phaseOffset;
      const s = box.spawnAnim < 1 ? 0.1 + 0.9 * (1 - Math.pow(1 - box.spawnAnim, 3)) : 1;
      box.group.scale.setScalar(s);
      box.group.position.y = box.basePos.y + Math.sin(t * 2.6) * 0.16;
      box.outerMesh.rotation.y = t * 1.45;
      box.outerMesh.rotation.x = Math.sin(t * 1.1) * 0.32;
      box.innerMesh.rotation.y = -t * 2.4;
      box.innerMesh.rotation.z = t * 1.8;
    }
    for (const p of projectiles) {
      if (!p.active) continue;
      p.mesh.position.set(p.x, p.y, p.z);
      p.mesh.rotation.y += dt * 9.5;
      p.mesh.rotation.x += dt * 5.2;
      const pulse = 1 + Math.sin(animTime * 22) * 0.14;
      p.mesh.scale.setScalar(pulse);
    }
  }

  function getActiveProjectiles(): ReadonlyArray<{ x: number; y: number; z: number }> {
    return projectiles.filter((p) => p.active);
  }

  function reset() {
    rngState = ((seed || 42) * 1664525 + 1013904223) >>> 0;
    heldItem = null;
    rollingItem = null;
    pendingItem = null;
    rouletteTimer = 0;
    rouletteTickAccum = 0;
    itemsPickedUp = 0;
    itemsUsed = 0;
    pulseHits = 0;
    for (const box of boxes) {
      box.respawnTimer = 0;
      box.spawnAnim = 1;
      box.group.visible = true;
      box.group.scale.setScalar(1);
      box.group.position.copy(box.basePos);
    }
    for (const p of projectiles) {
      p.active = false;
      p.mesh.visible = false;
    }
  }

  function grantItemForTest(kind: ItemKind) {
    heldItem = kind;
    rollingItem = null;
    pendingItem = null;
    rouletteTimer = 0;
  }

  return {
    step,
    updateVisuals,
    usePlayerItem,
    getActiveProjectiles,
    reset,
    grantItemForTest,
    get heldItem() { return heldItem; },
    get displayItem() { return rouletteTimer > 0 ? rollingItem : heldItem; },
    get isRolling() { return rouletteTimer > 0; },
    get itemsPickedUp() { return itemsPickedUp; },
    get itemsUsed() { return itemsUsed; },
    get pulseHits() { return pulseHits; },
  };
}
