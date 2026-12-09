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
  let stageRecipe: OriginalThreeGameHandle["artRecipe"] = null;
  const ownedGeometries: THREE.BufferGeometry[] = [];
  let heroGroup: THREE.Group | null = null;
  let heroVisual: THREE.Group | null = null;
  let simTime = 0;
  let heroYaw = 0;
  let heroLift = 0;
  let pulseEnergy = 0;
  let actionCount = 0;

  const disposeStage = () => {
    stageMaterials?.dispose();
    stageMaterials = null;
    for (const geometry of ownedGeometries) geometry.dispose();
    ownedGeometries.length = 0;
  };

  const activateFocus = () => {
    if (!game || game.phase !== "playing") return;
    actionCount += 1;
    pulseEnergy = 1;
    game.context.setStatusText(`已激活 ${actionCount}`);
  };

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
        stageRecipe = ctx.artRecipe;
        stageMaterials = createStarterCraftStageMaterials(stageRecipe ?? artRecipe, {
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
        const visual = new THREE.Group();
        hero.add(visual);

        const coreGeo = new THREE.OctahedronGeometry(0.68, 1);
        ownedGeometries.push(coreGeo);
        const core = new THREE.Mesh(coreGeo, stageMaterials.heroPrimary.material);
        core.castShadow = true;
        core.receiveShadow = true;
        visual.add(core);

        const ringGeo = new THREE.TorusGeometry(1.02, 0.08, 16, 48);
        ownedGeometries.push(ringGeo);
        const ring = new THREE.Mesh(ringGeo, stageMaterials.heroAccent.material);
        ring.rotation.x = Math.PI * 0.36;
        ring.castShadow = true;
        ring.receiveShadow = true;
        visual.add(ring);

        markStageSelectable(hero, {
          objectId: "hero-focus",
          kind: "hero",
          label: "Hero Focus",
        });

        ctx.scene.add(hero);
        ctx.setFocalObject(hero);
        heroGroup = hero;
        heroVisual = visual;
      },
      onReset(ctx, seed) {
        void ctx;
        void seed;
        simTime = 0;
        heroYaw = 0;
        heroLift = 0;
        pulseEnergy = 0;
        actionCount = 0;
      },
      onTouchAction(actionId, active) {
        if (active && actionId === "action") activateFocus();
      },
      onFixedStep(ctx, fixedDt) {
        pulseEnergy = Math.max(0, pulseEnergy - fixedDt * 2.8);
        if (ctx.reducedMotion) return;
        simTime += fixedDt;
        heroYaw = simTime * 0.55 + pulseEnergy * 0.4;
        heroLift = Math.sin(simTime * 1.8) * 0.08 + pulseEnergy * 0.14;
      },
      onFrame(ctx, dt) {
        void dt;
        if (!heroVisual) return;
        heroVisual.rotation.y = ctx.reducedMotion ? 0 : heroYaw;
        heroVisual.position.y = ctx.reducedMotion ? 0 : heroLift;
      },
      onObjectPatch(entityId, _patch, ctx) {
        if (entityId === "world-art-recipe" && ctx.artRecipe && ctx.artRecipe !== stageRecipe) {
          stageRecipe = ctx.artRecipe;
          stageMaterials?.applyRecipe(stageRecipe);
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
    disposeStage();
    const unavailable = error instanceof Error && error.message.startsWith("WebGL2 context unavailable");
    root.setAttribute("role", "status");
    root.textContent = unavailable
      ? "当前浏览器无法开启 WebGL 2，无法运行此 3D 游戏。"
      : "3D 游戏启动失败。";
    if (!unavailable) throw error;
  }

  if (game) {
    const activeGame = game;
    const onFocusInput = () => {
      activeGame.unlockAudio();
      activateFocus();
      activeGame.context.triggerAudioEvent(actionCount === 1 ? "first_action" : "action");
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.repeat || ev.defaultPrevented || activeGame.phase !== "playing") return;
      if (ev.target instanceof Element && ev.target.closest("button, input, textarea, select, [contenteditable]")) return;
      if (ev.code === "Space" || ev.code === "Enter") {
        ev.preventDefault();
        onFocusInput();
      }
    };
    const canvas = activeGame.renderer.domElement;
    const onCanvasPointerDown = (ev: PointerEvent) => {
      if (ev.button !== 0 || activeGame.phase !== "playing") return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const pick = activeGame.pickAtNormalized((ev.clientX - rect.left) / rect.width, (ev.clientY - rect.top) / rect.height);
      if (pick?.objectId === "hero-focus") onFocusInput();
    };
    window.addEventListener("keydown", onKeyDown);
    canvas.addEventListener("pointerdown", onCanvasPointerDown);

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
    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) return;
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("keydown", onKeyDown);
      canvas.removeEventListener("pointerdown", onCanvasPointerDown);
      disposeBridge();
      disposeStage();
      activeGame.dispose();
    };
    window.addEventListener("pagehide", onPageHide);
  }
}
