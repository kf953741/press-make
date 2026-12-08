import * as THREE from "three";
import {
  createOriginalThreeGame,
  markStageSelectable,
  type OriginalThreeGameHandle,
} from "@pressmake/three-runtime";
import {
  createStarterCraftStageMaterials,
  resolveStarterCraftQuality,
  type StarterCraftStageMaterialsHandle,
} from "@pressmake/three-runtime/craft";
import {
  createStageDirectEditBridge,
  type StageTuningParamSpec,
} from "@pressmake/game-sdk";
import artRecipe from "./art-recipe.json";
import configData from "./config.json";
import lookSpec from "./look-spec.json";

export const initialConfig = configData;

const root = document.getElementById("three-root");
if (root) {
  let game: OriginalThreeGameHandle | null = null;
  let stageMaterials: StarterCraftStageMaterialsHandle | null = null;
  const ownedGeometries: THREE.BufferGeometry[] = [];
  let heroGroup: THREE.Group | null = null;
  let simTime = 0;
  let heroYaw = 0;
  let heroY = 0.95;
  let pulseEnergy = 0;
  let actionCount = 0;

  try {
    game = createOriginalThreeGame({
      container: root,
      lookSpec,
      artRecipe,
      config: configData,
      title: document.title || "Untitled 3D Game",
      controlsHintDesktop: "Space / 点击激活焦点",
      controlsHintMobile: "点按底部按钮激活焦点",
      touchActions: [{ id: "action", label: "激活", kind: "button", side: "right", accent: true }],
      onInit(ctx) {
        stageMaterials = createStarterCraftStageMaterials(ctx.artRecipe ?? artRecipe, {
          quality: resolveStarterCraftQuality(ctx.renderer),
          seed: ctx.seed,
        });

        const plinthGeo = new THREE.CylinderGeometry(2.6, 2.9, 0.36, 32);
        ownedGeometries.push(plinthGeo);
        const plinth = new THREE.Mesh(plinthGeo, stageMaterials.ground.material);
        plinth.position.y = -0.18;
        plinth.receiveShadow = true;
        ctx.scene.add(plinth);

        const hero = new THREE.Group();
        hero.name = "hero-focus";
        hero.position.set(0, 0.95, 0);

        const coreGeo = new THREE.OctahedronGeometry(0.68, 1);
        ownedGeometries.push(coreGeo);
        const core = new THREE.Mesh(coreGeo, stageMaterials.heroPrimary.material);
        core.castShadow = true;
        core.receiveShadow = true;
        hero.add(core);

        const ringGeo = new THREE.TorusGeometry(1.02, 0.08, 16, 48);
        ownedGeometries.push(ringGeo);
        const ring = new THREE.Mesh(ringGeo, stageMaterials.heroAccent.material);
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
        pulseEnergy = 0;
        actionCount = 0;
        if (heroGroup) {
          heroGroup.position.y = heroY;
          heroGroup.rotation.set(0, heroYaw, 0);
          heroGroup.scale.setScalar(1);
        }
        ctx.shell.setReducedMotion(Boolean(ctx.tuning.reducedMotion));
      },
      onTouchAction(actionId, active) {
        if (!active || actionId !== "action" || !game || game.phase !== "playing") return;
        actionCount += 1;
        pulseEnergy = 1;
        game.context.setStatusText(`已激活 ${actionCount}`);
      },
      onFixedStep(ctx, fixedDt) {
        if (!heroGroup) return;
        pulseEnergy = Math.max(0, pulseEnergy - fixedDt * 2.8);
        if (ctx.tuning.reducedMotion) return;
        simTime += fixedDt;
        heroYaw = simTime * 0.55 + pulseEnergy * 0.4;
        heroY = 0.95 + Math.sin(simTime * 1.8) * 0.08 + pulseEnergy * 0.14;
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
      onObjectPatch(entityId, _patch, ctx) {
        if (entityId === "world-art-recipe" && ctx.artRecipe) {
          stageMaterials?.applyRecipe(ctx.artRecipe);
        }
      },
      getState() {
        return {
          metrics: {
            actionCount,
          },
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
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.repeat || activeGame.phase !== "playing") return;
      if (ev.code === "Space" || ev.code === "Enter") {
        ev.preventDefault();
        activeGame.unlockAudio();
        actionCount += 1;
        pulseEnergy = 1;
        activeGame.context.setStatusText(`已激活 ${actionCount}`);
        activeGame.context.triggerAudioEvent(actionCount === 1 ? "first_action" : "action");
      }
    };
    window.addEventListener("keydown", onKeyDown);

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
        window.removeEventListener("keydown", onKeyDown);
        disposeBridge();
        stageMaterials?.dispose();
        stageMaterials = null;
        for (const geo of ownedGeometries) geo.dispose();
        ownedGeometries.length = 0;
        activeGame.dispose();
      },
      { once: true },
    );
  }
}
