import Phaser from "phaser";
import {
  createAudioDirector,
  createJuice2D,
  createStageDirectEditBridge,
  type StageDirectEditObject,
} from "@pressmake/game-sdk";
import configData from "./config.json";

const audio = createAudioDirector();
const juice = createJuice2D({ audio });

class BlankScene extends Phaser.Scene {
  private titleText: Phaser.GameObjects.Text | null = null;
  private ready = false;
  private tick = 0;

  constructor() {
    super("main");
  }

  create(): void {
    const { width, height } = this.scale;
    this.cameras.main.setBackgroundColor("#0d1117");
    this.titleText = this.add
      .text(width / 2, height / 2, "Blank Phaser 2D Project", {
        fontSize: "20px",
        color: "#9ca3af",
      })
      .setOrigin(0.5);

    const triggerConfirm = () => {
      void audio.unlock();
      audio.playSynthCue("confirm", 0.4);
      juice.triggerImpact("light", { x: width / 2, y: height / 2, particles: false });
    };
    this.input.on("pointerdown", triggerConfirm);
    this.input.keyboard?.on("keydown-SPACE", triggerConfirm);
    this.ready = true;
  }

  override update(_time: number, delta: number): void {
    this.tick += 1;
    const dtSec = Math.min(delta, 50) / 1000;
    const snap = juice.step(dtSec);
    const cam = this.cameras.main;
    cam.setScroll(snap.camera.offsetX, snap.camera.offsetY);
    if (this.titleText) {
      this.titleText.setScale(snap.squash.scaleX, snap.squash.scaleY);
    }
  }

  getBridgeObjects(): StageDirectEditObject[] {
    return [
      {
        sceneId: "main",
        objectId: "scene-root",
        label: "Blank Scene",
        kind: "scene",
        zIndex: 0,
        visible: true,
        worldPos: { x: 0, y: 0 },
      },
      {
        sceneId: "main",
        objectId: "title-banner",
        parentId: "scene-root",
        label: "Title Banner",
        kind: "prop",
        zIndex: 10,
        visible: this.ready,
        screenBounds: { x: 0.35, y: 0.45, w: 0.3, h: 0.1 },
      },
    ];
  }

  isSceneReady(): boolean {
    return this.ready;
  }

  getTick(): number {
    return this.tick;
  }
}

export const initialConfig = configData;

const mainScene = new BlankScene();
const tuningValues: Record<string, number | boolean> = {
  ...((configData as { values?: Record<string, number | boolean> }).values ?? {}),
};

const stageBridge = createStageDirectEditBridge({
  getObjects: () => mainScene.getBridgeObjects(),
  getTuning: () => ({ ...tuningValues }),
  onLiveTuningPatch: (patch) => {
    Object.assign(tuningValues, patch);
    return { ...tuningValues };
  },
  getStateSummary: () => ({
    sceneId: "main",
    seed: 42,
    phase: "playing",
    tick: mainScene.getTick(),
  }),
  isReady: () => mainScene.isSceneReady(),
  suspendAudio: () => audio.stopAll(),
});

const disposeBridge = stageBridge.mountPreviewBridge();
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
