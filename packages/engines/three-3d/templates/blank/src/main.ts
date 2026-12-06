import * as THREE from "three";
import {
  createOriginalThreeGame,
  markStageSelectable,
  type OriginalThreeGameHandle,
} from "@pressmake/three-runtime";
import {
  createStageDirectEditBridge,
  type StageTuningParamSpec,
} from "@pressmake/game-sdk";
import configData from "./config.json";
import lookSpec from "./look-spec.json";

export const initialConfig = configData;

const root = document.getElementById("three-root");
if (root) {
  let game: OriginalThreeGameHandle | null = null;
  let heroGroup: THREE.Group | null = null;
  let simTime = 0;
  let heroYaw = 0;
  let heroY = 0.95;

  try {
    game = createOriginalThreeGame({
      container: root,
      lookSpec,
      config: configData,
      title: document.title || "Untitled 3D Game",
      shellOptions: {
        cameraPosition: [0, 3.2, 6.4],
        cameraLookAt: [0, 0.9, 0],
      },
      onInit(ctx) {
        const plinth = new THREE.Mesh(
          new THREE.CylinderGeometry(2.6, 2.9, 0.36, 32),
          new THREE.MeshStandardMaterial({
            color: "#334155",
            roughness: 0.78,
            metalness: 0.12,
          }),
        );
        plinth.position.y = -0.18;
        plinth.receiveShadow = true;
        ctx.scene.add(plinth);

        const hero = new THREE.Group();
        hero.name = "hero-focus";
        hero.position.set(0, 0.95, 0);

        const core = new THREE.Mesh(
          new THREE.OctahedronGeometry(0.68, 1),
          new THREE.MeshStandardMaterial({
            color: "#f59e0b",
            roughness: 0.36,
            metalness: 0.28,
          }),
        );
        core.castShadow = true;
        core.receiveShadow = true;
        hero.add(core);

        const ring = new THREE.Mesh(
          new THREE.TorusGeometry(1.02, 0.08, 16, 48),
          new THREE.MeshStandardMaterial({
            color: "#38bdf8",
            roughness: 0.32,
            metalness: 0.45,
          }),
        );
        ring.rotation.x = Math.PI * 0.36;
        ring.castShadow = true;
        ring.receiveShadow = true;
        hero.add(ring);

        markStageSelectable(hero, {
          objectId: "hero-focus",
          kind: "hero",
          label: "Hero Focus",
        });

        ctx.scene.add(hero);
        ctx.setFocalObject(hero);
        heroGroup = hero;
        ctx.shell.setReducedMotion(Boolean(ctx.tuning.reducedMotion));
      },
      onReset(ctx, seed) {
        void seed;
        simTime = 0;
        heroYaw = 0;
        heroY = 0.95;
        if (heroGroup) {
          heroGroup.position.y = heroY;
          heroGroup.rotation.set(0, heroYaw, 0);
        }
        ctx.shell.setReducedMotion(Boolean(ctx.tuning.reducedMotion));
      },
      onFixedStep(ctx, fixedDt) {
        if (!heroGroup || ctx.tuning.reducedMotion) return;
        simTime += fixedDt;
        heroYaw = simTime * 0.55;
        heroY = 0.95 + Math.sin(simTime * 1.8) * 0.08;
        heroGroup.rotation.y = heroYaw;
        heroGroup.position.y = heroY;
      },
      onFrame(ctx, dt) {
        // Presentation/interpolation only; keep deterministic gameplay state inside onFixedStep.
        void dt;
        if (!heroGroup) return;
        heroGroup.rotation.y = ctx.tuning.reducedMotion ? 0 : heroYaw;
        heroGroup.position.y = ctx.tuning.reducedMotion ? 0.95 : heroY;
      },
      onTuningChange(values) {
        game?.shell.setReducedMotion(Boolean(values.reducedMotion));
      },
      getState() {
        return {
          objects: heroGroup
            ? [
                {
                  objectId: "hero-focus",
                  kind: "hero",
                  label: "Hero Focus",
                  object3d: heroGroup,
                  tuningKeys: ["reducedMotion"],
                },
              ]
            : [],
        };
      },
    });
  } catch (error) {
    const unavailable = error instanceof Error && error.message.startsWith("WebGL2 context unavailable");
    root.setAttribute("role", "status");
    root.textContent = unavailable
      ? "当前浏览器无法开启 WebGL 2，无法运行此 3D 游戏。"
      : "3D 游戏启动失败。";
    if (!unavailable) throw error;
  }

  if (game) {
    const activeGame = game;
    const tuningSpecs = activeGame
      .getTuningSpecs()
      .filter(
        (spec): spec is StageTuningParamSpec =>
          spec.type === "number" || spec.type === "boolean",
      );
    const stageBridge = createStageDirectEditBridge({
      getObjects: () => activeGame.getProjectionObjects(),
      tuningSpecs,
      getTuning: () => activeGame.getTuning(),
      onLiveTuningPatch: (patch) => activeGame.setTuning(patch),
      onLiveObjectPatch: (objectId, patch, meta) =>
        activeGame.applyObjectPatch(objectId, patch, {
          ...(meta.documentRevision !== undefined ? { documentRevision: meta.documentRevision } : {}),
          ...(meta.operationId ? { operationId: meta.operationId } : {}),
          applyPolicy: meta.applyPolicy,
        }),
      onRestart: (seed, autoPlay) => {
        activeGame.restart(seed, autoPlay ?? true);
      },
      getStateSummary: () => activeGame.getStateSummary(),
      isReady: () => activeGame.isReady(),
      depthOrder: "lower-first",
    });
    const disposeBridge = stageBridge.mountPreviewBridge();
    window.addEventListener(
      "beforeunload",
      () => {
        disposeBridge();
        activeGame.dispose();
      },
      { once: true },
    );
  }
}
