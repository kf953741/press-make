export const FIXED_DT = 1 / 60;
export const SCENE_ID = "garden-glade";
export const WORLD_WIDTH = 1280;
export const WORLD_HEIGHT = 720;

export type GardenTool = "wall" | "path" | "cottage" | "flower";
export type RunPhase = "menu" | "playing" | "paused" | "upgrade" | "cleared" | "failed";

export interface CozyGardenTuningValues {
  brushRadius: number;
  flowerDensity: number;
  windStrength: number;
  sunWarmth: number;
  reducedMotion: boolean;
}

export interface StrokeNode {
  x: number;
  y: number;
  radius: number;
  isArch?: boolean;
}

export interface WallStroke {
  objectId: string;
  label: string;
  nodes: StrokeNode[];
}

export interface PathStroke {
  objectId: string;
  label: string;
  nodes: StrokeNode[];
  isBaseline: boolean;
}

export interface GardenCottage {
  objectId: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  roofColor: number;
  isBaseline: boolean;
  smokePhase: number;
}

export interface GardenFlower {
  x: number;
  y: number;
  color: number;
  size: number;
  stemHeight: number;
  phase: number;
  isBaseline: boolean;
}

export interface FlowerClusterRef {
  objectId: string;
  label: string;
  x: number;
  y: number;
  radius: number;
}

export interface GardenWell {
  objectId: string;
  label: string;
  x: number;
  y: number;
  radius: number;
}

export interface GardenButterfly {
  x: number;
  y: number;
  vx: number;
  vy: number;
  color: number;
  phase: number;
}

export interface SimEvent {
  event: "game_start" | "placed_structure" | "tool_changed" | "game_restart";
  tick: number;
  sceneId: string;
  objectId?: string;
  tool?: GardenTool;
  x?: number;
  y?: number;
  message?: string;
}

export interface SimState {
  phase: RunPhase;
  sceneId: string;
  seed: number;
  tick: number;
  score: number;
  activeTool: GardenTool;
  wallCount: number;
  pathCount: number;
  cottageCount: number;
  flowerCount: number;
  structureCount: number;
  walls: WallStroke[];
  paths: PathStroke[];
  cottages: GardenCottage[];
  flowers: GardenFlower[];
  flowerBeds: FlowerClusterRef[];
  well: GardenWell;
  butterflies: GardenButterfly[];
  recentEvents: string[];
}

const FLOWER_PALETTE = [0xffd166, 0xf28482, 0xc8a2f8, 0xfff3b0, 0xf6bd60, 0x9bf6ff] as const;
const ROOF_PALETTE = [0xd97757, 0xc8644a, 0xb85d4b, 0xcd7b54] as const;

/** Deterministic seeded PRNG (Mulberry32). */
export function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export class CozyGardenSim {
  state: SimState;
  private rng: () => number;
  private tuning: CozyGardenTuningValues;
  private nextId = 1;
  private activeWall: WallStroke | null = null;
  private activePath: PathStroke | null = null;
  private lastStampX = Number.NaN;
  private lastStampY = Number.NaN;

  constructor(initialTuning: CozyGardenTuningValues, seed = 42) {
    this.tuning = { ...initialTuning };
    this.rng = mulberry32(seed);
    this.state = this.createBaselineState(seed, "menu");
  }

  private createBaselineState(seed: number, phase: RunPhase): SimState {
    this.rng = mulberry32(seed);
    this.nextId = 1;
    this.activeWall = null;
    this.activePath = null;
    this.lastStampX = Number.NaN;
    this.lastStampY = Number.NaN;

    const jitterX = (this.rng() - 0.5) * 28;
    const jitterY = (this.rng() - 0.5) * 18;

    const starterCottage: GardenCottage = {
      objectId: "seed-cottage-1",
      label: "初始红瓦小屋",
      x: Math.round(560 + jitterX),
      y: Math.round(215 + jitterY),
      width: 74,
      height: 54,
      roofColor: ROOF_PALETTE[0],
      isBaseline: true,
      smokePhase: this.rng() * Math.PI * 2,
    };

    const well: GardenWell = {
      objectId: "seed-well-1",
      label: "青苔许愿井",
      x: Math.round(725 - jitterX * 0.6),
      y: Math.round(525 - jitterY * 0.6),
      radius: 26,
    };

    // Gentle baseline stepping stones near starter cottage
    const baselinePath: PathStroke = {
      objectId: "seed-path-1",
      label: "林间石板径",
      isBaseline: true,
      nodes: [
        { x: starterCottage.x + 14, y: starterCottage.y + 42, radius: 22 },
        { x: starterCottage.x + 38, y: starterCottage.y + 70, radius: 21 },
        { x: starterCottage.x + 70, y: starterCottage.y + 92, radius: 20 },
      ],
    };

    const flowers: GardenFlower[] = [];
    for (let i = 0; i < 14; i++) {
      const angle = (i / 14) * Math.PI * 2 + this.rng() * 0.35;
      const dist = 165 + this.rng() * 140;
      const fx = clamp(WORLD_WIDTH * 0.5 + Math.cos(angle) * dist * 1.15, 70, WORLD_WIDTH - 70);
      const fy = clamp(WORLD_HEIGHT * 0.5 + Math.sin(angle) * dist * 0.72, 70, WORLD_HEIGHT - 70);
      flowers.push({
        x: fx,
        y: fy,
        color: FLOWER_PALETTE[Math.floor(this.rng() * FLOWER_PALETTE.length)]!,
        size: 3.8 + this.rng() * 2.6,
        stemHeight: 9 + this.rng() * 6,
        phase: this.rng() * Math.PI * 2,
        isBaseline: true,
      });
    }

    const butterflies: GardenButterfly[] = [];
    for (let i = 0; i < 4; i++) {
      butterflies.push({
        x: 420 + this.rng() * 440,
        y: 190 + this.rng() * 340,
        vx: (this.rng() - 0.5) * 28,
        vy: (this.rng() - 0.5) * 22,
        color: i % 2 === 0 ? 0xffe082 : 0xffcdd2,
        phase: this.rng() * Math.PI * 2,
      });
    }

    return {
      phase,
      sceneId: SCENE_ID,
      seed,
      tick: 0,
      score: 0,
      activeTool: "wall",
      wallCount: 0,
      pathCount: 0,
      cottageCount: 1,
      flowerCount: flowers.length,
      structureCount: 0,
      walls: [],
      paths: [baselinePath],
      cottages: [starterCottage],
      flowers,
      flowerBeds: [],
      well,
      butterflies,
      recentEvents: [],
    };
  }

  getTuning(): CozyGardenTuningValues {
    return { ...this.tuning };
  }

  applyTuningPatch(patch: Partial<CozyGardenTuningValues>): void {
    this.tuning = { ...this.tuning, ...patch };
  }

  setTool(tool: GardenTool): SimEvent[] {
    if (this.state.activeTool === tool) return [];
    this.endStroke();
    this.state.activeTool = tool;
    const names: Record<GardenTool, string> = {
      wall: "已切换：弧形石墙画笔",
      path: "已切换：鹅卵石小径",
      cottage: "已切换：红瓦小屋",
      flower: "已切换：野花花丛",
    };
    return this.recordEvent({
      event: "tool_changed",
      tick: this.state.tick,
      sceneId: this.state.sceneId,
      tool,
      message: names[tool],
    });
  }

  start(): SimEvent[] {
    if (this.state.phase !== "menu") return [];
    this.state.phase = "playing";
    return this.recordEvent({
      event: "game_start",
      tick: this.state.tick,
      sceneId: this.state.sceneId,
      objectId: "seed-cottage-1",
      message: "点击或拖拽草地，开始砌筑石墙与花丛",
    });
  }

  restart(nextSeed?: number, autoPlay = true): SimEvent[] {
    const seed = nextSeed ?? this.state.seed;
    this.state = this.createBaselineState(seed, autoPlay ? "playing" : "menu");
    if (!autoPlay) return [];
    return this.recordEvent({
      event: "game_restart",
      tick: 0,
      sceneId: this.state.sceneId,
      objectId: "seed-cottage-1",
      message: "庭院已重置为初始空地",
    });
  }

  beginStroke(worldX: number, worldY: number, toolOverride?: GardenTool): SimEvent[] {
    if (this.state.phase !== "playing") return [];
    const tool = toolOverride ?? this.state.activeTool;
    const x = clamp(worldX, 32, WORLD_WIDTH - 32);
    const y = clamp(worldY, 32, WORLD_HEIGHT - 32);
    this.activeWall = null;
    this.activePath = null;
    this.lastStampX = x;
    this.lastStampY = y;

    if (tool === "wall") {
      const radius = Math.max(12, Math.round(this.tuning.brushRadius * 0.42));
      const isArch = this.overlapsAnyPath(x, y, radius + 12);
      const stroke: WallStroke = {
        objectId: `placed-wall-${this.nextId++}`,
        label: isArch ? "石砌拱门" : "弧形石墙",
        nodes: [{ x, y, radius, isArch }],
      };
      this.state.walls.push(stroke);
      this.activeWall = stroke;
      this.state.wallCount += 1;
      this.state.structureCount += 1;
      this.state.score += isArch ? 30 : 15;
      this.sproutFlowersNear(x, y, radius + 16, Math.max(1, Math.round(this.tuning.flowerDensity * 2)));
      return this.recordEvent({
        event: "placed_structure",
        tick: this.state.tick,
        sceneId: this.state.sceneId,
        objectId: stroke.objectId,
        tool,
        x,
        y,
        message: isArch ? "石墙跨越小径，生成了暖木拱门！" : undefined,
      });
    }

    if (tool === "path") {
      const radius = Math.max(14, Math.round(this.tuning.brushRadius * 0.56));
      const stroke: PathStroke = {
        objectId: `placed-path-${this.nextId++}`,
        label: "鹅卵石小径",
        nodes: [{ x, y, radius }],
        isBaseline: false,
      };
      this.state.paths.push(stroke);
      this.activePath = stroke;
      this.state.pathCount += 1;
      this.state.structureCount += 1;
      this.state.score += 10;
      this.sproutFlowersNear(x, y, radius + 14, Math.max(1, Math.round(this.tuning.flowerDensity * 1.5)));
      return this.recordEvent({
        event: "placed_structure",
        tick: this.state.tick,
        sceneId: this.state.sceneId,
        objectId: stroke.objectId,
        tool,
        x,
        y,
      });
    }

    if (tool === "cottage") {
      return this.placeCottage(x, y);
    }

    return this.placeFlowerCluster(x, y);
  }

  continueStroke(worldX: number, worldY: number, toolOverride?: GardenTool): SimEvent[] {
    if (this.state.phase !== "playing") return [];
    const tool = toolOverride ?? this.state.activeTool;
    const x = clamp(worldX, 32, WORLD_WIDTH - 32);
    const y = clamp(worldY, 32, WORLD_HEIGHT - 32);

    if (Number.isNaN(this.lastStampX) || Number.isNaN(this.lastStampY)) {
      return this.beginStroke(x, y, tool);
    }

    const dist = Math.hypot(x - this.lastStampX, y - this.lastStampY);

    if (tool === "wall") {
      const minStep = Math.max(18, this.tuning.brushRadius * 0.68);
      if (dist < minStep) return [];
      if (!this.activeWall) return this.beginStroke(x, y, "wall");
      const radius = Math.max(12, Math.round(this.tuning.brushRadius * 0.42));
      const isArch = this.overlapsAnyPath(x, y, radius + 12);
      this.activeWall.nodes.push({ x, y, radius, isArch });
      this.lastStampX = x;
      this.lastStampY = y;
      this.state.wallCount += 1;
      this.state.structureCount += 1;
      this.state.score += isArch ? 25 : 10;
      if (this.rng() < this.tuning.flowerDensity * 0.85) {
        this.sproutFlowersNear(x, y, radius + 18, 1);
      }
      return this.recordEvent({
        event: "placed_structure",
        tick: this.state.tick,
        sceneId: this.state.sceneId,
        objectId: this.activeWall.objectId,
        tool,
        x,
        y,
      });
    }

    if (tool === "path") {
      const minStep = Math.max(16, this.tuning.brushRadius * 0.58);
      if (dist < minStep) return [];
      if (!this.activePath) return this.beginStroke(x, y, "path");
      const radius = Math.max(14, Math.round(this.tuning.brushRadius * 0.56));
      this.activePath.nodes.push({ x, y, radius });
      this.lastStampX = x;
      this.lastStampY = y;
      this.state.pathCount += 1;
      this.state.structureCount += 1;
      this.state.score += 8;
      if (this.rng() < this.tuning.flowerDensity * 0.65) {
        this.sproutFlowersNear(x, y, radius + 14, 1);
      }
      return this.recordEvent({
        event: "placed_structure",
        tick: this.state.tick,
        sceneId: this.state.sceneId,
        objectId: this.activePath.objectId,
        tool,
        x,
        y,
      });
    }

    if (tool === "cottage") {
      const minStep = Math.max(66, this.tuning.brushRadius * 2.1);
      if (dist < minStep) return [];
      this.lastStampX = x;
      this.lastStampY = y;
      return this.placeCottage(x, y);
    }

    const flowerStep = Math.max(22, this.tuning.brushRadius * 0.8);
    if (dist < flowerStep) return [];
    this.lastStampX = x;
    this.lastStampY = y;
    return this.placeFlowerCluster(x, y);
  }

  endStroke(): void {
    this.activeWall = null;
    this.activePath = null;
    this.lastStampX = Number.NaN;
    this.lastStampY = Number.NaN;
  }

  step(): SimEvent[] {
    if (this.state.phase !== "playing") return [];
    this.state.tick += 1;
    const wind = this.tuning.reducedMotion ? 0.25 : this.tuning.windStrength;
    for (const b of this.state.butterflies) {
      b.phase += FIXED_DT * (3.2 + wind * 1.4);
      b.vx += Math.cos(b.phase * 0.45) * 14 * FIXED_DT + wind * 4 * FIXED_DT;
      b.vy += Math.sin(b.phase * 0.6) * 14 * FIXED_DT;
      const speed = Math.hypot(b.vx, b.vy);
      if (speed > 44) {
        b.vx = (b.vx / speed) * 44;
        b.vy = (b.vy / speed) * 44;
      }
      b.x += b.vx * FIXED_DT;
      b.y += b.vy * FIXED_DT;
      if (b.x < 60) { b.x = 60; b.vx = Math.abs(b.vx); }
      if (b.x > WORLD_WIDTH - 60) { b.x = WORLD_WIDTH - 60; b.vx = -Math.abs(b.vx); }
      if (b.y < 60) { b.y = 60; b.vy = Math.abs(b.vy); }
      if (b.y > WORLD_HEIGHT - 60) { b.y = WORLD_HEIGHT - 60; b.vy = -Math.abs(b.vy); }
    }
    return [];
  }

  private placeCottage(x: number, y: number): SimEvent[] {
    const scale = clamp(this.tuning.brushRadius / 34, 0.78, 1.38);
    const cottage: GardenCottage = {
      objectId: `placed-cottage-${this.nextId++}`,
      label: "花园小屋",
      x,
      y,
      width: Math.round(68 * scale),
      height: Math.round(50 * scale),
      roofColor: ROOF_PALETTE[Math.floor(this.rng() * ROOF_PALETTE.length)]!,
      isBaseline: false,
      smokePhase: this.rng() * Math.PI * 2,
    };
    this.state.cottages.push(cottage);
    this.state.cottageCount += 1;
    this.state.structureCount += 1;
    this.state.score += 40;
    this.sproutFlowersNear(x, y + cottage.height * 0.45, cottage.width * 0.7, Math.max(2, Math.round(this.tuning.flowerDensity * 4)));
    return this.recordEvent({
      event: "placed_structure",
      tick: this.state.tick,
      sceneId: this.state.sceneId,
      objectId: cottage.objectId,
      tool: "cottage",
      x,
      y,
      message: "一座温暖小屋落成！",
    });
  }

  private placeFlowerCluster(x: number, y: number): SimEvent[] {
    const count = Math.max(2, Math.round(this.tuning.flowerDensity * 5));
    this.sproutFlowersNear(x, y, this.tuning.brushRadius, count);
    const bed: FlowerClusterRef = {
      objectId: `placed-flower-${this.nextId++}`,
      label: "野花花丛",
      x,
      y,
      radius: this.tuning.brushRadius * 0.75,
    };
    this.state.flowerBeds.push(bed);
    this.state.structureCount += 1;
    this.state.score += 12;
    return this.recordEvent({
      event: "placed_structure",
      tick: this.state.tick,
      sceneId: this.state.sceneId,
      objectId: bed.objectId,
      tool: "flower",
      x,
      y,
    });
  }

  private sproutFlowersNear(cx: number, cy: number, spread: number, count: number): void {
    for (let i = 0; i < count; i++) {
      if (this.state.flowers.length >= 360) break;
      const angle = this.rng() * Math.PI * 2;
      const r = (0.35 + this.rng() * 0.75) * spread;
      this.state.flowers.push({
        x: clamp(cx + Math.cos(angle) * r, 24, WORLD_WIDTH - 24),
        y: clamp(cy + Math.sin(angle) * r, 24, WORLD_HEIGHT - 24),
        color: FLOWER_PALETTE[Math.floor(this.rng() * FLOWER_PALETTE.length)]!,
        size: 3.6 + this.rng() * 2.8,
        stemHeight: 8 + this.rng() * 7,
        phase: this.rng() * Math.PI * 2,
        isBaseline: false,
      });
    }
    this.state.flowerCount = this.state.flowers.length;
  }

  private overlapsAnyPath(x: number, y: number, distThresh: number): boolean {
    for (const p of this.state.paths) {
      for (const n of p.nodes) {
        if (Math.hypot(x - n.x, y - n.y) <= distThresh + n.radius * 0.5) return true;
      }
    }
    return false;
  }

  private recordEvent(ev: SimEvent): SimEvent[] {
    this.state.recentEvents.push(ev.event);
    if (this.state.recentEvents.length > 24) {
      this.state.recentEvents.splice(0, this.state.recentEvents.length - 24);
    }
    return [ev];
  }
}
