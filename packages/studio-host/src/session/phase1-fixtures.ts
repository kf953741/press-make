import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  AssetsManifestSchema,
  EditableEntityBindingSchema,
  GameConfigSchema,
  type AssetsManifest,
  type EditCommand,
  type EditCommandApplyPolicy,
  type EditPatchValue,
  type EditableEntityBinding,
  type EngineAdapter,
  type GameConfig,
  type StagePatchAck,
} from "@pressmake/protocol";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { writePhase1RealFixtureSources } from "./phase1-real-sources.js";

export type Phase1FixtureId = "coastal-kart-3d" | "ceramic-studio-3d" | "clockwork-puzzle-2d";

export interface Phase1FixtureDefinition {
  readonly id: Phase1FixtureId;
  readonly name: string;
  readonly category: "racing_3d" | "static_object_3d" | "puzzle_mechanism";
  readonly engineId: "three-3d" | "phaser-2d";
  readonly baselineSkeletonId: string;
  readonly cameraEntityId: string;
  readonly config: GameConfig;
  readonly assetsManifest: AssetsManifest;
  readonly entities: readonly EditableEntityBinding[];
}

export interface Phase1LiveStageMirror {
  readonly fixtureId: Phase1FixtureId;
  readonly phase: "playing";
  readonly tick: number;
  readonly restartCount: number;
  getAppliedRevision(): number;
  getEntityProps(entityId: string): Record<string, EditPatchValue>;
  getTuningValues(): Record<string, number | boolean>;
  applyEditCommand(
    cmd: EditCommand,
    documentRevision: number,
  ): StagePatchAck;
}

const DUMMY_HASH_A = "1".repeat(64);
const DUMMY_HASH_B = "2".repeat(64);
const DUMMY_HASH_C = "3".repeat(64);

export const PHASE1_FIXTURES: Readonly<Record<Phase1FixtureId, Phase1FixtureDefinition>> = {
  "coastal-kart-3d": {
    id: "coastal-kart-3d",
    name: "Coastal Kart 3D",
    category: "racing_3d",
    engineId: "three-3d",
    baselineSkeletonId: "skyward-drift",
    cameraEntityId: "main-camera",
    config: GameConfigSchema.parse({
      schemaVersion: 1,
      specs: [
        { key: "topSpeed", label: "最高车速", type: "number", unit: "m/s", min: 20, max: 60, step: 1, defaultValue: 38, category: "feel" },
        { key: "turnRate", label: "转向灵敏度", type: "number", unit: "rad/s", min: 1.5, max: 5.5, step: 0.25, defaultValue: 3.25, category: "feel" },
        { key: "driftGrip", label: "漂移抓地力", type: "number", unit: "x", min: 0.4, max: 1.6, step: 0.05, defaultValue: 0.95, category: "feel" },
        { key: "boostMultiplier", label: "冲刺倍率", type: "number", unit: "x", min: 1.2, max: 2.4, step: 0.05, defaultValue: 1.65, category: "feel" },
        { key: "chaseDistance", label: "追尾镜头距离", type: "number", unit: "m", min: 3.6, max: 10.0, step: 0.2, defaultValue: 5.8, category: "presentation" },
        { key: "reducedMotion", label: "减弱镜头晃动", type: "boolean", defaultValue: false, category: "accessibility" },
      ],
      values: {
        topSpeed: 38,
        turnRate: 3.25,
        driftGrip: 0.95,
        boostMultiplier: 1.65,
        chaseDistance: 5.8,
        reducedMotion: false,
      },
    }),
    assetsManifest: AssetsManifestSchema.parse({
      schemaVersion: 1,
      slots: [
        {
          slotId: "hero-kart-model",
          kind: "sprite",
          label: "主角卡丁车涂装",
          adoptedHash: DUMMY_HASH_A,
          adoptedPath: "assets/hero-glider.png",
          expectedWidth: 64,
          expectedHeight: 64,
          maxAspectDelta: 0.2,
          provenance: { source: "procedural", license: "MIT" },
        },
        {
          slotId: "track-banner",
          kind: "poster",
          label: "海岸赛道横幅",
          adoptedHash: DUMMY_HASH_B,
          adoptedPath: "assets/title-backdrop.png",
          expectedWidth: 128,
          expectedHeight: 72,
          maxAspectDelta: 0.2,
          provenance: { source: "procedural", license: "MIT" },
        },
      ],
    }),
    entities: [
      EditableEntityBindingSchema.parse({
        entityId: "hero-kart",
        sceneId: "sky-archipelago",
        label: "主角卡丁车",
        kind: "vehicle",
        tuningKeys: ["topSpeed", "turnRate", "driftGrip", "boostMultiplier"],
        assetSlotId: "hero-kart-model",
        aliases: ["卡丁车", "赛车", "主角车", "车身", "kart", "car", "hero"],
        editableProps: [
          { key: "color", label: "车身颜色", group: "material", type: "color", defaultValue: "#ef4444", applyPolicy: "live", aliases: ["涂装", "漆面"] },
          { key: "roughness", label: "漆面粗糙度", group: "material", type: "number", min: 0, max: 1, step: 0.05, defaultValue: 0.3, applyPolicy: "live" },
          { key: "metalness", label: "金属质感", group: "material", type: "number", min: 0, max: 1, step: 0.05, defaultValue: 0.45, applyPolicy: "live" },
          { key: "scale", label: "车身缩放", group: "transform", type: "number", min: 0.6, max: 2.0, step: 0.05, unit: "x", defaultValue: 1, applyPolicy: "live" },
          { key: "posY", label: "底盘离地高度", group: "transform", type: "number", min: 0, max: 3, step: 0.1, unit: "m", defaultValue: 0.4, applyPolicy: "live" },
          { key: "boostGlow", label: "尾焰发光", group: "prop", type: "boolean", defaultValue: true, applyPolicy: "live", aliases: ["喷射光效"] },
        ],
        props: {
          color: "#ef4444",
          roughness: 0.3,
          metalness: 0.45,
          scale: 1,
          posY: 0.4,
          boostGlow: true,
        },
      }),
      EditableEntityBindingSchema.parse({
        entityId: "main-camera",
        sceneId: "sky-archipelago",
        label: "追尾镜头",
        kind: "camera",
        tuningKeys: ["chaseDistance", "reducedMotion"],
        assetSlotId: null,
        aliases: ["镜头", "相机", "主镜头", "camera", "chase camera"],
        editableProps: [
          { key: "chaseDistance", label: "追尾镜头距离", group: "camera", type: "number", min: 3.6, max: 10.0, step: 0.2, unit: "m", defaultValue: 5.8, applyPolicy: "live" },
          { key: "fov", label: "镜头视野角", group: "camera", type: "number", min: 45, max: 95, step: 1, unit: "deg", defaultValue: 64, applyPolicy: "live" },
          { key: "cameraHeight", label: "镜头高度", group: "camera", type: "number", min: 1.4, max: 6.6, step: 0.2, unit: "m", defaultValue: 3.0, applyPolicy: "live" },
          { key: "cameraTilt", label: "随动倾角", group: "camera", type: "number", min: 0, max: 0.35, step: 0.05, unit: "rad", defaultValue: 0.15, applyPolicy: "live" },
          { key: "damping", label: "镜头阻尼", group: "camera", type: "number", min: 0.1, max: 1, step: 0.05, defaultValue: 0.4, applyPolicy: "live" },
        ],
        props: {
          chaseDistance: 5.8,
          fov: 64,
          cameraHeight: 3.0,
          cameraTilt: 0.15,
          damping: 0.4,
        },
      }),
      EditableEntityBindingSchema.parse({
        entityId: "checkpoint-gate",
        sceneId: "sky-archipelago",
        label: "海湾拱门",
        kind: "prop",
        tuningKeys: [],
        assetSlotId: "track-banner",
        aliases: ["拱门", "检查点", "gate", "arch"],
        editableProps: [
          { key: "color", label: "拱门主色", group: "material", type: "color", defaultValue: "#38bdf8", applyPolicy: "live" },
          { key: "posX", label: "拱门横移", group: "transform", type: "number", min: -20, max: 20, step: 0.5, unit: "m", defaultValue: 0, applyPolicy: "live" },
          { key: "scale", label: "拱门缩放", group: "transform", type: "number", min: 0.5, max: 2.5, step: 0.1, unit: "x", defaultValue: 1, applyPolicy: "live" },
        ],
        props: { color: "#38bdf8", posX: 0, scale: 1 },
      }),
    ],
  },

  "ceramic-studio-3d": {
    id: "ceramic-studio-3d",
    name: "Ceramic Pottery Studio 3D",
    category: "static_object_3d",
    engineId: "three-3d",
    baselineSkeletonId: "blank",
    cameraEntityId: "studio-camera",
    config: GameConfigSchema.parse({
      schemaVersion: 1,
      playtestMode: "generic-interactive",
      specs: [
        { key: "wheelSpinSpeed", label: "拉坯转盘速度", type: "number", unit: "rpm", min: 10, max: 120, step: 5, defaultValue: 45, category: "feel" },
        { key: "sculptStrength", label: "塑形力度", type: "number", unit: "x", min: 0.2, max: 2.0, step: 0.1, defaultValue: 0.9, category: "feel" },
        { key: "claySmoothness", label: "陶泥平滑度", type: "number", unit: "x", min: 0.1, max: 1.0, step: 0.05, defaultValue: 0.65, category: "presentation" },
        { key: "orbitDamping", label: "环绕镜头阻尼", type: "number", min: 0.05, max: 0.95, step: 0.05, defaultValue: 0.35, category: "presentation" },
        { key: "reducedMotion", label: "减弱镜头晃动", type: "boolean", defaultValue: false, category: "accessibility" },
      ],
      values: {
        wheelSpinSpeed: 45,
        sculptStrength: 0.9,
        claySmoothness: 0.65,
        orbitDamping: 0.35,
        reducedMotion: false,
      },
    }),
    assetsManifest: AssetsManifestSchema.parse({
      schemaVersion: 1,
      slots: [
        {
          slotId: "clay-vase-mesh",
          kind: "sprite",
          label: "陶艺器皿纹理",
          adoptedHash: DUMMY_HASH_A,
          adoptedPath: "assets/clay-vase.png",
          expectedWidth: 64,
          expectedHeight: 64,
          maxAspectDelta: 0.2,
          provenance: { source: "procedural", license: "MIT" },
        },
        {
          slotId: "studio-backdrop",
          kind: "poster",
          label: "工坊暖光背景",
          adoptedHash: DUMMY_HASH_C,
          adoptedPath: "assets/studio-backdrop.png",
          expectedWidth: 128,
          expectedHeight: 72,
          maxAspectDelta: 0.2,
          provenance: { source: "procedural", license: "MIT" },
        },
      ],
    }),
    entities: [
      EditableEntityBindingSchema.parse({
        entityId: "ceramic-vase",
        sceneId: "main",
        label: "陶艺花瓶",
        kind: "focal",
        tuningKeys: ["wheelSpinSpeed", "sculptStrength", "claySmoothness"],
        assetSlotId: "clay-vase-mesh",
        aliases: ["花瓶", "陶器", "陶胚", "坯体", "vase", "pottery", "clay"],
        editableProps: [
          { key: "color", label: "釉面颜色", group: "material", type: "color", defaultValue: "#c26d48", applyPolicy: "live", aliases: ["釉色", "陶色"] },
          { key: "roughness", label: "表面粗糙度", group: "material", type: "number", min: 0.05, max: 1.0, step: 0.05, defaultValue: 0.65, applyPolicy: "live" },
          { key: "metalness", label: "金属釉度", group: "material", type: "number", min: 0, max: 1, step: 0.05, defaultValue: 0.05, applyPolicy: "live" },
          { key: "glazeFinish", label: "釉面质感", group: "material", type: "string", options: ["raw_clay", "matte", "satin", "glossy"], defaultValue: "raw_clay", applyPolicy: "live", aliases: ["釉面"] },
          { key: "scale", label: "器皿缩放", group: "transform", type: "number", min: 0.5, max: 2.2, step: 0.05, unit: "x", defaultValue: 1, applyPolicy: "live" },
          { key: "posY", label: "器皿高度", group: "transform", type: "number", min: 0, max: 3, step: 0.05, unit: "m", defaultValue: 0.75, applyPolicy: "live" },
          { key: "rotY", label: "器皿朝向", group: "transform", type: "number", min: -3.1, max: 3.1, step: 0.1, unit: "rad", defaultValue: 0, applyPolicy: "live" },
        ],
        props: {
          color: "#c26d48",
          roughness: 0.65,
          metalness: 0.05,
          glazeFinish: "raw_clay",
          scale: 1,
          posY: 0.75,
          rotY: 0,
        },
      }),
      EditableEntityBindingSchema.parse({
        entityId: "studio-camera",
        sceneId: "main",
        label: "工坊主镜头",
        kind: "camera",
        tuningKeys: ["orbitDamping", "reducedMotion"],
        assetSlotId: null,
        aliases: ["镜头", "相机", "静物镜头", "camera", "studio camera"],
        editableProps: [
          { key: "orbitDistance", label: "观察距离", group: "camera", type: "number", min: 2.0, max: 9.0, step: 0.2, unit: "m", defaultValue: 4.8, applyPolicy: "live" },
          { key: "fov", label: "镜头焦距视角", group: "camera", type: "number", min: 28, max: 75, step: 1, unit: "deg", defaultValue: 46, applyPolicy: "live" },
          { key: "cameraHeight", label: "机位高度", group: "camera", type: "number", min: 0.5, max: 5.0, step: 0.1, unit: "m", defaultValue: 2.1, applyPolicy: "live" },
          { key: "cameraPitch", label: "俯拍倾角", group: "camera", type: "number", min: -0.9, max: 0.5, step: 0.05, unit: "rad", defaultValue: -0.25, applyPolicy: "live" },
          { key: "orbitDamping", label: "环绕阻尼", group: "camera", type: "number", min: 0.05, max: 0.95, step: 0.05, defaultValue: 0.35, applyPolicy: "live" },
        ],
        props: {
          orbitDistance: 4.8,
          fov: 46,
          cameraHeight: 2.1,
          cameraPitch: -0.25,
          orbitDamping: 0.35,
        },
      }),
      EditableEntityBindingSchema.parse({
        entityId: "key-lamp",
        sceneId: "main",
        label: "工坊主灯",
        kind: "prop",
        tuningKeys: [],
        assetSlotId: "studio-backdrop",
        aliases: ["主灯", "灯光", "台灯", "lamp", "light"],
        editableProps: [
          { key: "color", label: "灯光色温", group: "material", type: "color", defaultValue: "#fff1d6", applyPolicy: "live" },
          { key: "intensity", label: "灯光亮度", group: "prop", type: "number", min: 0.2, max: 4.0, step: 0.1, defaultValue: 1.6, applyPolicy: "live", aliases: ["亮度", "光照强度"] },
          { key: "posX", label: "灯位横向", group: "transform", type: "number", min: -8, max: 8, step: 0.2, unit: "m", defaultValue: 2.4, applyPolicy: "live" },
        ],
        props: { color: "#fff1d6", intensity: 1.6, posX: 2.4 },
      }),
    ],
  },

  "clockwork-puzzle-2d": {
    id: "clockwork-puzzle-2d",
    name: "Clockwork Mechanism Puzzle 2D",
    category: "puzzle_mechanism",
    engineId: "phaser-2d",
    baselineSkeletonId: "cozy-garden",
    cameraEntityId: "puzzle-camera",
    config: GameConfigSchema.parse({
      schemaVersion: 1,
      playtestMode: "sandbox-pointer",
      touchControls: "none",
      defaultSeed: 42,
      specs: [
        { key: "gearSnapAngle", label: "齿轮步进角度", type: "number", unit: "deg", min: 15, max: 90, step: 15, defaultValue: 30, category: "feel" },
        { key: "conveyorSpeed", label: "传送带速度", type: "number", unit: "px/s", min: 40, max: 240, step: 10, defaultValue: 110, category: "feel" },
        { key: "hintDelaySec", label: "解谜提示延迟", type: "number", unit: "s", min: 2, max: 30, step: 1, defaultValue: 10, category: "difficulty" },
        { key: "cameraZoom", label: "棋盘镜头缩放", type: "number", unit: "x", min: 0.7, max: 1.8, step: 0.05, defaultValue: 1.0, category: "presentation" },
        { key: "reducedMotion", label: "减弱齿轮震动", type: "boolean", defaultValue: false, category: "accessibility" },
      ],
      values: {
        gearSnapAngle: 30,
        conveyorSpeed: 110,
        hintDelaySec: 10,
        cameraZoom: 1.0,
        reducedMotion: false,
      },
    }),
    assetsManifest: AssetsManifestSchema.parse({
      schemaVersion: 1,
      slots: [
        {
          slotId: "brass-gear-sprite",
          kind: "sprite",
          label: "黄铜主齿轮贴图",
          adoptedHash: DUMMY_HASH_A,
          adoptedPath: "assets/garden-tile.png",
          expectedWidth: 64,
          expectedHeight: 64,
          maxAspectDelta: 0.2,
          provenance: { source: "procedural", license: "MIT" },
        },
        {
          slotId: "workshop-bg",
          kind: "poster",
          label: "钟表工坊背景",
          adoptedHash: DUMMY_HASH_B,
          adoptedPath: "assets/title-backdrop.png",
          expectedWidth: 128,
          expectedHeight: 72,
          maxAspectDelta: 0.2,
          provenance: { source: "procedural", license: "MIT" },
        },
      ],
    }),
    entities: [
      EditableEntityBindingSchema.parse({
        entityId: "master-gear",
        sceneId: "garden-glade",
        label: "主驱动齿轮",
        kind: "mechanism",
        tuningKeys: ["gearSnapAngle", "conveyorSpeed"],
        assetSlotId: "brass-gear-sprite",
        aliases: ["齿轮", "主齿轮", "gear", "master gear", "cog"],
        editableProps: [
          { key: "tint", label: "齿轮着色", group: "material", type: "color", defaultValue: "#d4a24c", applyPolicy: "live", aliases: ["颜色"] },
          { key: "opacity", label: "不透明度", group: "material", type: "number", min: 0.2, max: 1.0, step: 0.05, defaultValue: 1.0, applyPolicy: "live" },
          { key: "posX", label: "齿轮横坐标", group: "transform", type: "number", min: 40, max: 920, step: 10, unit: "px", defaultValue: 320, applyPolicy: "live" },
          { key: "posY", label: "齿轮纵坐标", group: "transform", type: "number", min: 40, max: 540, step: 10, unit: "px", defaultValue: 260, applyPolicy: "live" },
          { key: "scale", label: "齿轮缩放", group: "transform", type: "number", min: 0.5, max: 2.0, step: 0.1, unit: "x", defaultValue: 1.0, applyPolicy: "live" },
          { key: "rotDeg", label: "初始角度", group: "transform", type: "number", min: 0, max: 360, step: 15, unit: "deg", defaultValue: 0, applyPolicy: "live" },
          { key: "toothCount", label: "齿轮齿数", group: "prop", type: "number", min: 6, max: 24, step: 2, defaultValue: 12, applyPolicy: "next_restart", aliases: ["齿数"] },
        ],
        props: {
          tint: "#d4a24c",
          opacity: 1.0,
          posX: 320,
          posY: 260,
          scale: 1.0,
          rotDeg: 0,
          toothCount: 12,
        },
      }),
      EditableEntityBindingSchema.parse({
        entityId: "puzzle-camera",
        sceneId: "garden-glade",
        label: "解谜俯视镜头",
        kind: "camera",
        tuningKeys: ["cameraZoom", "reducedMotion"],
        assetSlotId: null,
        aliases: ["镜头", "相机", "棋盘镜头", "camera", "puzzle camera"],
        editableProps: [
          { key: "cameraZoom", label: "镜头缩放", group: "camera", type: "number", min: 0.7, max: 1.8, step: 0.05, unit: "x", defaultValue: 1.0, applyPolicy: "live" },
          { key: "offsetX", label: "镜头横向偏移", group: "camera", type: "number", min: -240, max: 240, step: 10, unit: "px", defaultValue: 0, applyPolicy: "live" },
          { key: "offsetY", label: "镜头纵向偏移", group: "camera", type: "number", min: -180, max: 180, step: 10, unit: "px", defaultValue: 0, applyPolicy: "live" },
          { key: "damping", label: "镜头缓动", group: "camera", type: "number", min: 0.05, max: 0.95, step: 0.05, defaultValue: 0.3, applyPolicy: "live" },
        ],
        props: {
          cameraZoom: 1.0,
          offsetX: 0,
          offsetY: 0,
          damping: 0.3,
        },
      }),
      EditableEntityBindingSchema.parse({
        entityId: "exit-gate",
        sceneId: "garden-glade",
        label: "密室出口门",
        kind: "goal",
        tuningKeys: ["hintDelaySec"],
        assetSlotId: "workshop-bg",
        aliases: ["出口门", "密室门", "机关门", "exit gate", "door"],
        editableProps: [
          { key: "tint", label: "门框颜色", group: "material", type: "color", defaultValue: "#22c55e", applyPolicy: "live" },
          { key: "posX", label: "出口横坐标", group: "transform", type: "number", min: 40, max: 920, step: 10, unit: "px", defaultValue: 760, applyPolicy: "live" },
          { key: "visible", label: "显示出口门", group: "transform", type: "boolean", defaultValue: true, applyPolicy: "live" },
          { key: "locked", label: "初始锁定状态", group: "prop", type: "boolean", defaultValue: true, applyPolicy: "live", aliases: ["锁定"] },
        ],
        props: { tint: "#22c55e", posX: 760, visible: true, locked: true },
      }),
    ],
  },
};

/**
 * Materializes a real buildable workspace for one of the 3 Phase 1 fixtures while keeping
 * the original engine templates completely untouched as regression baselines.
 */
export async function materializePhase1FixtureWorkspace(
  fixtureId: Phase1FixtureId,
  targetDir: string,
): Promise<{
  fixture: Phase1FixtureDefinition;
  engine: EngineAdapter;
  workspaceDir: string;
}> {
  const fixture = PHASE1_FIXTURES[fixtureId];
  const engine: EngineAdapter =
    fixture.engineId === "three-3d" ? new Three3DEngineAdapter() : new Phaser2DEngineAdapter();

  await mkdir(targetDir, { recursive: true });
  await engine.scaffold(targetDir, fixture.baselineSkeletonId, fixture.name);

  // Preserve original template's existing assets.manifest.json when asset files must exist on disk,
  // while replacing config.json and writing declared src/editable-document.json.
  const existingManifestPath = path.join(targetDir, "src", "assets.manifest.json");
  let manifestToWrite = fixture.assetsManifest;
  try {
    const existingRaw = JSON.parse(await readFile(existingManifestPath, "utf8"));
    const existingParsed = AssetsManifestSchema.safeParse(existingRaw);
    if (existingParsed.success && existingParsed.data.slots.length > 0) {
      // Map fixture logical slots onto real existing baseline asset files so builds stay 100% self-contained!
      const fallbackFile = existingParsed.data.slots[0]!;
      manifestToWrite = AssetsManifestSchema.parse({
        schemaVersion: 1,
        slots: fixture.assetsManifest.slots.map((slot, idx) => {
          const backing = existingParsed.data.slots[idx] ?? fallbackFile;
          return {
            ...slot,
            adoptedPath: backing.adoptedPath,
            adoptedHash: backing.adoptedHash,
          };
        }),
      });
    }
  } catch {
    // Keep fixture manifest as-is.
  }

  await writeFile(
    path.join(targetDir, "src", "config.json"),
    `${JSON.stringify(fixture.config, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    existingManifestPath,
    `${JSON.stringify(manifestToWrite, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(targetDir, "src", "editable-document.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        fixtureId: fixture.id,
        category: fixture.category,
        cameraEntityId: fixture.cameraEntityId,
        entities: fixture.entities,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  // Write real playable Three.js / Phaser gameplay source for each distinct genre fixture
  // without ever modifying baseline product templates under packages/engines/*/templates/.
  await writePhase1RealFixtureSources(fixture, targetDir);

  return { fixture, engine, workspaceDir: targetDir };
}

/**
 * In-process live stage runtime mirror matching `stage-bridge.ts` ACK semantics,
 * ensuring mid-run parameter/material/transform/camera patches hot-apply without restarting.
 */
export function createPhase1LiveStageMirror(fixtureId: Phase1FixtureId): Phase1LiveStageMirror {
  const fixture = PHASE1_FIXTURES[fixtureId];
  const tuningValues: Record<string, number | boolean> = { ...fixture.config.values };
  const entityProps = new Map<string, Record<string, EditPatchValue>>(
    fixture.entities.map((e) => [e.entityId, { ...e.props }]),
  );
  const entityById = new Map(fixture.entities.map((e) => [e.entityId, e]));
  let appliedRevision = 0;
  let tick = 120;
  const restartCount = 0;

  return {
    fixtureId,
    phase: "playing",
    get tick() {
      return tick;
    },
    get restartCount() {
      return restartCount;
    },
    getAppliedRevision: () => appliedRevision,
    getEntityProps: (entityId) => ({ ...(entityProps.get(entityId) ?? {}) }),
    getTuningValues: () => ({ ...tuningValues }),
    applyEditCommand(cmd, documentRevision): StagePatchAck {
      const applyPolicy: EditCommandApplyPolicy = cmd.applyPolicy;
      if (cmd.target.kind === "param") {
        const applied: Record<string, EditPatchValue> = {};
        for (const [k, v] of Object.entries(cmd.patch)) {
          if (typeof v === "number" || typeof v === "boolean") {
            tuningValues[k] = v;
            applied[k] = v;
            for (const ent of fixture.entities) {
              if (ent.tuningKeys.includes(k) && ent.editableProps.some((p) => p.key === k)) {
                const props = entityProps.get(ent.entityId) ?? {};
                props[k] = v;
                entityProps.set(ent.entityId, props);
              }
            }
          }
        }
        if (documentRevision > appliedRevision) appliedRevision = documentRevision;
        tick += 1;
        return {
          ok: true,
          operationId: cmd.operationId,
          appliedRevision,
          entityId: "__tuning__",
          appliedProps: applied,
          applyPolicy,
        };
      }

      if (cmd.target.kind === "asset_slot") {
        if (documentRevision > appliedRevision) appliedRevision = documentRevision;
        return {
          ok: true,
          operationId: cmd.operationId,
          appliedRevision,
          entityId: cmd.target.entityId ?? cmd.target.slotId,
          appliedProps: { ...cmd.patch },
          applyPolicy,
        };
      }
      if (cmd.target.kind === "ui_skin") {
        return { ok: false, operationId: cmd.operationId, appliedRevision, appliedProps: {}, applyPolicy,
          error: "UI skins are applied through the verified asset bundle" };
      }

      const entityId =
        cmd.target.kind === "camera"
          ? (cmd.target.entityId ?? cmd.target.cameraId ?? fixture.cameraEntityId)
          : cmd.target.entityId;
      const entity = entityById.get(entityId);
      if (!entity) {
        return {
          ok: false,
          operationId: cmd.operationId,
          appliedRevision,
          entityId,
          appliedProps: {},
          applyPolicy,
          error: `Unknown stage entity: ${entityId}`,
        };
      }

      const current = entityProps.get(entityId) ?? {};
      const applied: Record<string, EditPatchValue> = {};
      for (const [k, v] of Object.entries(cmd.patch)) {
        current[k] = v;
        applied[k] = v;
        if (k in tuningValues && (typeof v === "number" || typeof v === "boolean")) {
          tuningValues[k] = v;
        }
      }
      entityProps.set(entityId, current);
      if (documentRevision > appliedRevision) appliedRevision = documentRevision;
      tick += 1;
      return {
        ok: true,
        operationId: cmd.operationId,
        appliedRevision,
        entityId,
        appliedProps: applied,
        applyPolicy,
      };
    },
  };
}
