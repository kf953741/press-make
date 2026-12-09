import Phaser from "phaser";
import {
  createAudioDirector,
  createJuice2D,
  createStageDirectEditBridge,
  type LiveObjectPatchCallbackResult,
  type StageDirectEditObject,
  type StageEditablePropSpec,
  type StageEditablePropValue,
  type StageNormalizedRect,
  type StageTuningParamSpec,
} from "@pressmake/game-sdk";
import configData from "./config.json";

const audio = createAudioDirector();
const juice = createJuice2D({ audio });

const HERO_EDITABLE_PROPS: readonly StageEditablePropSpec[] = [
  {
    key: "color",
    label: "颜色",
    group: "material",
    type: "color",
    defaultValue: "#38bdf8",
    applyPolicy: "live",
    aliases: ["tint", "颜色", "涂装"],
  },
  {
    key: "scale",
    label: "视觉缩放",
    group: "transform",
    type: "number",
    min: 0.5,
    max: 2.5,
    step: 0.1,
    unit: "x",
    defaultValue: 1,
    applyPolicy: "live",
    aliases: ["size", "尺寸", "大小", "缩放"],
  },
  {
    key: "moveSpeed",
    label: "移动速度",
    group: "prop",
    type: "number",
    min: 80,
    max: 520,
    step: 20,
    unit: "px/s",
    defaultValue: 240,
    applyPolicy: "live",
    aliases: ["speed", "速度", "移速", "跑速"],
  },
];

const CAMERA_EDITABLE_PROPS: readonly StageEditablePropSpec[] = [
  {
    key: "zoom",
    label: "镜头缩放",
    group: "camera",
    type: "number",
    min: 0.5,
    max: 2,
    step: 0.1,
    defaultValue: 1,
    applyPolicy: "live",
    aliases: ["cameraZoom", "缩放"],
  },
];

function parseHexColorInt(hex: string): number | null {
  const raw = hex.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(raw)) {
    return Number.parseInt(raw.slice(1), 16);
  }
  if (/^#[0-9a-fA-F]{3}$/.test(raw)) {
    const [r, g, b] = raw.slice(1).split("");
    return Number.parseInt(`${r}${r}${g}${g}${b}${b}`, 16);
  }
  return null;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Projects a rendered Phaser game object's world bounds through `cameras.main`
 * into normalized `[0..1]` game-content coordinates (letterbox-safe under `Phaser.Scale.FIT`).
 */
function projectPhaserObjectBounds(
  scene: Phaser.Scene,
  target: (Phaser.GameObjects.Components.GetBounds & {
    readonly scrollFactorX?: number;
    readonly scrollFactorY?: number;
    readonly visible?: boolean;
  }) | null,
): StageNormalizedRect | undefined {
  const cam = scene.cameras?.main;
  const scaleW = scene.scale?.width ?? 0;
  const scaleH = scene.scale?.height ?? 0;
  if (!target || target.visible === false || !cam || cam.width <= 0 || cam.height <= 0 || scaleW <= 0 || scaleH <= 0) {
    return undefined;
  }
  const rect = target.getBounds();
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
    return undefined;
  }
  const sfX = typeof target.scrollFactorX === "number" ? target.scrollFactorX : 1;
  const sfY = typeof target.scrollFactorY === "number" ? target.scrollFactorY : 1;
  // Use Phaser's rendered camera matrix when clean; otherwise compute the exact
  // Phaser Camera.preRender affine transform without mutating camera render state.
  let m0: number;
  let m1: number;
  let m2: number;
  let m3: number;
  let m4: number;
  let m5: number;
  if (!cam.dirty && cam.worldView.width > 0 && cam.worldView.height > 0) {
    const m = cam.matrix.matrix;
    m0 = m[0]!;
    m1 = m[1]!;
    m2 = m[2]!;
    m3 = m[3]!;
    m4 = m[4]!;
    m5 = m[5]!;
  } else {
    const cos = Math.cos(cam.rotation);
    const sin = Math.sin(cam.rotation);
    const originX = cam.width * cam.originX;
    const originY = cam.height * cam.originY;
    const ox = Math.floor(cam.x + originX + 0.5);
    const oy = Math.floor(cam.y + originY + 0.5);
    m0 = cos * cam.zoomX;
    m1 = sin * cam.zoomX;
    m2 = -sin * cam.zoomY;
    m3 = cos * cam.zoomY;
    m4 = ox - originX * m0 - originY * m2;
    m5 = oy - originX * m1 - originY * m3;
  }
  const corners = [
    [rect.left, rect.top],
    [rect.right, rect.top],
    [rect.right, rect.bottom],
    [rect.left, rect.bottom],
  ] as const;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const [wx, wy] of corners) {
    const sx = wx - cam.scrollX * sfX;
    const sy = wy - cam.scrollY * sfY;
    const px = sx * m0 + sy * m2 + m4;
    const py = sx * m1 + sy * m3 + m5;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }

  const clipLeft = clamp(minX, cam.x, cam.x + cam.width);
  const clipTop = clamp(minY, cam.y, cam.y + cam.height);
  const clipRight = clamp(maxX, cam.x, cam.x + cam.width);
  const clipBottom = clamp(maxY, cam.y, cam.y + cam.height);
  const x = round4(clamp(clipLeft / scaleW, 0, 1));
  const y = round4(clamp(clipTop / scaleH, 0, 1));
  const x2 = round4(clamp(clipRight / scaleW, 0, 1));
  const y2 = round4(clamp(clipBottom / scaleH, 0, 1));
  const w = round4(x2 - x);
  const h = round4(y2 - y);
  return w > 0.002 && h > 0.002 ? { x, y, w, h } : undefined;
}

class BlankScene extends Phaser.Scene {
  private titleText: Phaser.GameObjects.Text | null = null;
  private heroBody: Phaser.GameObjects.Rectangle | null = null;
  private renderedHeroBounds: StageNormalizedRect | undefined;
  private cursors: Phaser.Types.Input.Keyboard.CursorKeys | null = null;
  private wasd: Record<"W" | "A" | "S" | "D", Phaser.Input.Keyboard.Key> | null = null;
  private ready = false;
  private tick = 0;
  private elapsedSeconds = 0;
  private effectsSettled = true;
  private score = 0;
  private seed = 42;
  private heroColor = "#38bdf8";
  private heroScale = 1;
  private heroMoveSpeed = 240;
  private cameraZoom = 1;
  onCreated: (() => void) | null = null;

  constructor() {
    super("main");
  }

  create(): void {
    const { width, height } = this.scale;
    this.cameras.main.setBackgroundColor("#0d1117");
    this.cameras.main.setZoom(this.cameraZoom);

    this.titleText = this.add
      .text(width / 2, height * 0.22, "Blank Phaser 2D Project", {
        fontSize: "20px",
        color: "#9ca3af",
      })
      .setOrigin(0.5)
      .setDepth(5);

    const fillInt = parseHexColorInt(this.heroColor) ?? 0x38bdf8;
    this.heroBody = this.add
      .rectangle(width / 2, height / 2, 128, 128, fillInt)
      .setStrokeStyle(3, 0xe6edf3, 0.85)
      .setScale(this.heroScale)
      .setDepth(10);

    if (this.input.keyboard) {
      this.cursors = this.input.keyboard.createCursorKeys();
      this.wasd = this.input.keyboard.addKeys("W,A,S,D") as Record<"W" | "A" | "S" | "D", Phaser.Input.Keyboard.Key>;
    }

    const triggerConfirm = () => {
      this.score += 1;
      this.effectsSettled = false;
      void audio.unlock();
      audio.playSynthCue("confirm", 0.4);
      juice.triggerImpact("light", {
        x: this.heroBody?.x ?? width / 2,
        y: this.heroBody?.y ?? height / 2,
        particles: false,
      });
    };
    this.input.on("pointerdown", triggerConfirm);
    this.input.keyboard?.on("keydown-SPACE", triggerConfirm);
    this.events.on(Phaser.Scenes.Events.RENDER, () => {
      this.renderedHeroBounds = projectPhaserObjectBounds(this, this.heroBody);
    });
    this.ready = true;
    this.onCreated?.();
    this.renderedHeroBounds = projectPhaserObjectBounds(this, this.heroBody);
  }

  override update(_time: number, delta: number): void {
    this.tick += 1;
    const dtSec = Math.min(delta, 50) / 1000;
    this.elapsedSeconds += dtSec;
    const snap = juice.step(dtSec);
    const cam = this.cameras.main;
    const targetScrollX = Math.abs(snap.camera.offsetX) > 1e-4 ? snap.camera.offsetX : 0;
    const targetScrollY = Math.abs(snap.camera.offsetY) > 1e-4 ? snap.camera.offsetY : 0;
    if (cam.scrollX !== targetScrollX || cam.scrollY !== targetScrollY) {
      cam.setScroll(targetScrollX, targetScrollY);
    }

    const squashScaleX = snap.squash.settled || Math.abs(snap.squash.scaleX - 1) < 0.004 ? 1 : snap.squash.scaleX;
    const squashScaleY = snap.squash.settled || Math.abs(snap.squash.scaleY - 1) < 0.004 ? 1 : snap.squash.scaleY;
    this.effectsSettled = targetScrollX === 0 && targetScrollY === 0 && squashScaleX === 1 && squashScaleY === 1;
    if (this.heroBody) {
      const moveX =
        Number(Boolean(this.cursors?.right?.isDown || this.wasd?.D?.isDown)) -
        Number(Boolean(this.cursors?.left?.isDown || this.wasd?.A?.isDown));
      const moveY =
        Number(Boolean(this.cursors?.down?.isDown || this.wasd?.S?.isDown)) -
        Number(Boolean(this.cursors?.up?.isDown || this.wasd?.W?.isDown));
      if (moveX !== 0 || moveY !== 0) {
        const len = Math.hypot(moveX, moveY) || 1;
        const halfW = this.heroBody.width / 2;
        const halfH = this.heroBody.height / 2;
        this.heroBody.x = clamp(this.heroBody.x + (moveX / len) * this.heroMoveSpeed * dtSec, halfW, this.scale.width - halfW);
        this.heroBody.y = clamp(this.heroBody.y + (moveY / len) * this.heroMoveSpeed * dtSec, halfH, this.scale.height - halfH);
      }
      const nextScaleX = this.heroScale * squashScaleX;
      const nextScaleY = this.heroScale * squashScaleY;
      if (this.heroBody.scaleX !== nextScaleX || this.heroBody.scaleY !== nextScaleY) {
        this.heroBody.setScale(nextScaleX, nextScaleY);
      }
    }
    if (this.titleText) {
      if (this.titleText.scaleX !== squashScaleX || this.titleText.scaleY !== squashScaleY) {
        this.titleText.setScale(squashScaleX, squashScaleY);
      }
    }
  }

  applyEditablePatch(
    objectId: string,
    patch: Record<string, StageEditablePropValue>,
    applyPolicy: "live" | "next_restart",
  ): LiveObjectPatchCallbackResult {
    if (objectId === "hero-actor" && this.heroBody) {
      let applied = false;
      if (typeof patch.color === "string") {
        const parsed = parseHexColorInt(patch.color);
        if (parsed === null) {
          return { ok: false, error: `Invalid hex color: ${patch.color}` };
        }
        this.heroColor = patch.color.trim().toLowerCase();
        this.heroBody.setFillStyle(parsed);
        applied = true;
      }
      if (typeof patch.scale === "number" && Number.isFinite(patch.scale)) {
        this.heroScale = clamp(patch.scale, 0.5, 2.5);
        this.heroBody.setScale(this.heroScale);
        applied = true;
      }
      if (typeof patch.moveSpeed === "number" && Number.isFinite(patch.moveSpeed)) {
        this.heroMoveSpeed = clamp(patch.moveSpeed, 80, 520);
        applied = true;
      }
      if (!applied) {
        return { ok: false, error: "No supported hero-actor properties in patch" };
      }
      return {
        ok: true,
        props: { color: this.heroColor, scale: this.heroScale, moveSpeed: this.heroMoveSpeed },
        applyPolicy,
      };
    }

    if (objectId === "main-camera" && this.cameras?.main) {
      if (typeof patch.zoom === "number" && Number.isFinite(patch.zoom)) {
        this.cameraZoom = clamp(patch.zoom, 0.5, 2);
        this.cameras.main.setZoom(this.cameraZoom);
        return { ok: true, props: { zoom: this.cameraZoom }, applyPolicy };
      }
      return { ok: false, error: "No supported main-camera properties in patch" };
    }

    return { ok: false, error: `Unknown editable object: ${objectId}` };
  }

  restartRun(nextSeed?: number): void {
    if (typeof nextSeed === "number" && Number.isSafeInteger(nextSeed)) {
      this.seed = nextSeed;
    }
    this.tick = 0;
    this.elapsedSeconds = 0;
    this.score = 0;
    if (this.heroBody) {
      this.heroBody.setPosition(this.scale.width / 2, this.scale.height / 2);
      this.heroBody.setScale(this.heroScale);
    }
    if (this.cameras?.main) {
      this.cameras.main.setScroll(0, 0);
      this.cameras.main.setZoom(this.cameraZoom);
    }
    this.renderedHeroBounds = projectPhaserObjectBounds(this, this.heroBody);
  }

  getBridgeObjects(): StageDirectEditObject[] {
    const heroBounds = this.renderedHeroBounds ?? (this.ready ? projectPhaserObjectBounds(this, this.heroBody) : undefined);
    return [
      {
        sceneId: "main",
        objectId: "scene-root",
        label: "Blank Scene",
        kind: "scene",
        zIndex: 0,
        visible: true,
        pickable: false,
        worldPos: { x: 0, y: 0 },
      },
      {
        sceneId: "main",
        objectId: "hero-actor",
        parentId: "scene-root",
        label: "主角",
        kind: "player",
        aliases: ["hero", "player", "主角", "角色"],
        zIndex: 10,
        visible: Boolean(this.ready && this.heroBody?.visible !== false && heroBounds),
        pickable: true,
        ...(heroBounds ? { screenBounds: heroBounds } : {}),
        ...(this.heroBody ? { worldPos: { x: round4(this.heroBody.x), y: round4(this.heroBody.y) } } : {}),
        editableProps: HERO_EDITABLE_PROPS,
        props: {
          color: this.heroColor,
          scale: this.heroScale,
          moveSpeed: this.heroMoveSpeed,
        },
      },
      {
        sceneId: "main",
        objectId: "main-camera",
        parentId: "scene-root",
        label: "主镜头",
        kind: "camera",
        aliases: ["camera", "main camera", "镜头", "相机", "主镜头"],
        zIndex: 0,
        visible: true,
        pickable: false,
        editableProps: CAMERA_EDITABLE_PROPS,
        props: {
          zoom: this.cameraZoom,
        },
      },
    ];
  }

  isSceneReady(): boolean {
    return this.ready;
  }

  getTick(): number {
    return this.tick;
  }

  getScore(): number {
    return this.score;
  }

  getSeed(): number {
    return this.seed;
  }

  getRuntimeMetrics(): {
    readonly score: number;
    readonly playerX: number;
    readonly playerY: number;
    readonly heroColor: string;
    readonly heroScale: number;
    readonly moveSpeed: number;
    readonly cameraZoom: number;
    readonly elapsedSeconds: number;
    readonly effectsSettled: boolean;
  } {
    return {
      score: this.score,
      playerX: round4(this.heroBody?.x ?? this.scale.width / 2),
      playerY: round4(this.heroBody?.y ?? this.scale.height / 2),
      heroColor: this.heroColor,
      heroScale: this.heroScale,
      moveSpeed: this.heroMoveSpeed,
      cameraZoom: this.cameraZoom,
      elapsedSeconds: this.elapsedSeconds,
      effectsSettled: this.effectsSettled,
    };
  }
}

export const initialConfig = configData;

const mainScene = new BlankScene();
const configRecord = configData as {
  specs?: readonly StageTuningParamSpec[];
  values?: Record<string, number | boolean>;
};
const tuningValues: Record<string, number | boolean> = {
  ...(configRecord.values ?? {}),
};

const stageBridge = createStageDirectEditBridge({
  getObjects: () => mainScene.getBridgeObjects(),
  ...(Array.isArray(configRecord.specs) && configRecord.specs.length > 0
    ? { tuningSpecs: configRecord.specs }
    : {}),
  getTuning: () => ({ ...tuningValues }),
  onLiveTuningPatch: (patch) => {
    Object.assign(tuningValues, patch);
    if (typeof patch.moveSpeed === "number") {
      mainScene.applyEditablePatch("hero-actor", { moveSpeed: patch.moveSpeed }, "live");
    }
    return { ...tuningValues };
  },
  onLiveObjectPatch: (objectId, patch, meta) =>
    mainScene.applyEditablePatch(objectId, patch, meta.applyPolicy),
  onRestart: (seed) => {
    mainScene.restartRun(seed);
  },
  getStateSummary: () => ({
    sceneId: "main",
    seed: mainScene.getSeed(),
    phase: "playing",
    tick: mainScene.getTick(),
    score: mainScene.getScore(),
  }),
  isReady: () => mainScene.isSceneReady(),
  suspendAudio: () => audio.stopAll(),
});

mainScene.onCreated = () => {
  stageBridge.hydrateInitialDocument();
};

const disposeBridge = stageBridge.mountPreviewBridge();
(window as unknown as { __PRESSMAKE__?: Record<string, unknown> }).__PRESSMAKE__ = {
  schemaVersion: 1,
  getSnapshot: () => ({
    schemaVersion: 1,
    sceneId: "main",
    seed: mainScene.getSeed(),
    phase: "playing",
    tick: mainScene.getTick(),
    metrics: mainScene.getRuntimeMetrics(),
    objects: mainScene.getBridgeObjects().map((o) => ({
      sceneId: o.sceneId ?? "main",
      objectId: o.objectId,
      kind: o.kind,
      label: o.label,
      ...(o.screenBounds ? { screenBounds: o.screenBounds } : {}),
      ...(o.worldPos ? { worldPos: o.worldPos } : {}),
      ...(o.props ? { props: o.props } : {}),
    })),
  }),
  reset: (nextSeed?: number) => {
    mainScene.restartRun(nextSeed);
  },
};
window.addEventListener(
  "beforeunload",
  () => {
    disposeBridge();
    void audio.dispose();
  },
  { once: true },
);

new Phaser.Game({
  type: Phaser.AUTO,
  parent: "phaser-root",
  width: 1280,
  height: 720,
  backgroundColor: "#0d1117",
  scale: {
    mode: Phaser.Scale.FIT,
    autoCenter: Phaser.Scale.CENTER_BOTH,
  },
  scene: [mainScene],
});
