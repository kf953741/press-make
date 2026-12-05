import {
  ART_RECIPE_FAMILY_IDS,
  ART_RECIPE_PRESETS,
  type ArtRecipe,
  type ArtRecipeFamilyId,
  type EditPatchValue,
} from "@pressmake/protocol";
import type { CreatorSessionClient } from "../session/creator-session-client.js";
import type { SingleStageController } from "../stage-controller.js";
import type { PressMakeDesktopBridge, StudioProjectSnapshot } from "../types.js";

export interface ArtRecipeCardMeta {
  readonly id: ArtRecipeFamilyId;
  readonly shortName: string;
  readonly subtitle: string;
  readonly swatches: readonly [string, string, string];
  readonly recipe: ArtRecipe;
}

const SHORT_TITLES: Readonly<Record<ArtRecipeFamilyId, { title: string; subtitle: string }>> = {
  "sunlit-craft-ceramic": {
    title: "温润陶艺手作",
    subtitle: "暖日光 · 哑光陶土",
  },
  "kinetic-arcade-coastal": {
    title: "明快动感街机",
    subtitle: "明快海岸 · 高对比",
  },
  "tactile-clockwork-diorama": {
    title: "精致微缩机关盒",
    subtitle: "微缩漆面 · 精密黄铜",
  },
  "atmospheric-twilight-noir": {
    title: "氛围暮光剪影",
    subtitle: "雨夜霓虹 · 湿润反光",
  },
};

export interface ArtRecipeSwitcherOptions {
  readonly container: HTMLElement | null;
  readonly desktop: Pick<PressMakeDesktopBridge, "listArtRecipes" | "applyArtRecipe" | "ackStageRevision">;
  readonly creatorSession: CreatorSessionClient;
  readonly stage: Pick<SingleStageController, "getBridgeMode" | "bridge">;
  readonly getProjectSnapshot: () => StudioProjectSnapshot | null;
  readonly onApplied?: (recipe: ArtRecipe) => void;
  readonly showToast?: (msg: string, durationMs?: number) => void;
}

export function buildDefaultArtRecipeCards(recipes?: readonly ArtRecipe[]): ArtRecipeCardMeta[] {
  const list =
    recipes && recipes.length > 0
      ? recipes
      : ART_RECIPE_FAMILY_IDS.map((id) => ART_RECIPE_PRESETS[id]);
  return list.map((recipe) => {
    const copy = SHORT_TITLES[recipe.family];
    return {
      id: recipe.family,
      shortName: copy?.title ?? recipe.displayName,
      subtitle: copy?.subtitle ?? recipe.summary,
      swatches: [recipe.palette.primary, recipe.palette.secondary, recipe.palette.accent] as const,
      recipe,
    };
  });
}

export class ArtRecipeSwitcherPanel {
  private cards: ArtRecipeCardMeta[] = buildDefaultArtRecipeCards();
  private activeFamilyId: ArtRecipeFamilyId | null = null;
  private busy = false;
  private statusText = "";
  private readonly unsubscribe: () => void;

  constructor(private readonly opts: ArtRecipeSwitcherOptions) {
    this.unsubscribe = this.opts.creatorSession.subscribe((snap) => {
      const entity = snap?.documentView.entities.find((e) => e.entityId === "world-art-recipe");
      const rawId = entity?.props?.artRecipeId;
      if (
        typeof rawId === "string" &&
        (ART_RECIPE_FAMILY_IDS as readonly string[]).includes(rawId)
      ) {
        const nextId = rawId as ArtRecipeFamilyId;
        if (nextId !== this.activeFamilyId) {
          this.activeFamilyId = nextId;
          const card = this.cards.find((c) => c.id === nextId);
          if (card && snap) {
            void this.pushRecipeToStage(card.recipe, snap.documentRevision, "session-sync");
          }
        }
      }
      this.render();
    });
  }

  async loadCatalog(): Promise<void> {
    if (typeof this.opts.desktop.listArtRecipes !== "function") {
      this.render();
      return;
    }
    try {
      const res = await this.opts.desktop.listArtRecipes();
      if (res?.recipes && res.recipes.length > 0) {
        this.cards = buildDefaultArtRecipeCards(res.recipes);
      }
    } catch {
      // Keep canonical protocol fallback presets
    }
    this.render();
  }

  getActiveFamilyId(): ArtRecipeFamilyId | null {
    return this.activeFamilyId;
  }

  setVisibleForProject(hasProject: boolean): void {
    const root = this.opts.container;
    if (!root) return;
    if (!hasProject) {
      root.classList.add("hidden");
      this.activeFamilyId = null;
      this.statusText = "";
      return;
    }
    root.classList.remove("hidden");
    this.render();
  }

  dispose(): void {
    this.unsubscribe();
  }

  private async pushRecipeToStage(
    recipe: ArtRecipe,
    documentRevision: number,
    operationId: string,
  ): Promise<boolean> {
    if (this.opts.stage.getBridgeMode() !== "connected") return false;
    const bridge = this.opts.stage.bridge as SingleStageController["bridge"] & {
      applyArtRecipe?: (
        recipeId: ArtRecipeFamilyId,
        patch: Record<string, EditPatchValue>,
        opts?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" },
      ) => Promise<{ ack: { ok: boolean; appliedRevision: number; entityId?: string; appliedProps?: Record<string, EditPatchValue>; applyPolicy?: "live" | "next_restart"; operationId?: string; error?: string } } | null>;
    };
    const palettePatch: Record<string, EditPatchValue> = {
      primaryColor: recipe.palette.primary,
      secondaryColor: recipe.palette.secondary,
      accentColor: recipe.palette.accent,
      skyZenith: recipe.palette.skyZenith,
      fogColor: recipe.palette.fogColor,
      lighting: recipe.lightingRig.lighting,
      shadingModel: recipe.materialRules.shadingModel,
    };
    const res =
      typeof bridge.applyArtRecipe === "function"
        ? await bridge.applyArtRecipe(recipe.family, palettePatch, {
            documentRevision,
            operationId,
            applyPolicy: "live",
          })
        : await bridge.patchObject(
            "world-art-recipe",
            { artRecipeId: recipe.family, ...palettePatch },
            { documentRevision, operationId, applyPolicy: "live" },
          );
    const projectSnap = this.opts.getProjectSnapshot();
    const sessionSnap = this.opts.creatorSession.getSnapshot();
    if (
      res?.ack &&
      projectSnap &&
      sessionSnap &&
      typeof this.opts.desktop.ackStageRevision === "function"
    ) {
      try {
        await this.opts.desktop.ackStageRevision({
          projectId: projectSnap.project.projectId,
          projectSessionId: projectSnap.projectSessionId,
          projectSessionEpoch: sessionSnap.projectSessionEpoch,
          appliedRevision: res.ack.appliedRevision,
          ok: res.ack.ok,
          ...(res.ack.operationId ? { operationId: res.ack.operationId } : {}),
          ...(res.ack.entityId ? { entityId: res.ack.entityId } : {}),
          ...(res.ack.appliedProps ? { appliedProps: res.ack.appliedProps } : {}),
          ...(res.ack.applyPolicy ? { applyPolicy: res.ack.applyPolicy } : {}),
        });
      } catch {
        // Best-effort stage ack
      }
    }
    return Boolean(res?.ack?.ok);
  }

  async applyRecipe(recipeId: ArtRecipeFamilyId): Promise<boolean> {
    const projectSnap = this.opts.getProjectSnapshot();
    if (!projectSnap || this.busy) return false;
    const card = this.cards.find((c) => c.id === recipeId);
    if (!card) return false;

    this.busy = true;
    this.render();
    try {
      if (typeof this.opts.desktop.applyArtRecipe === "function") {
        const res = await this.opts.desktop.applyArtRecipe({
          projectId: projectSnap.project.projectId,
          projectSessionId: projectSnap.projectSessionId,
          recipeId,
        });
        if (res.result.status !== "accepted") {
          this.statusText = res.result.reason ?? "视觉家族切换被拒绝";
          this.opts.showToast?.(`切换失败：${this.statusText}`, 2600);
          return false;
        }
        this.activeFamilyId = res.recipe.family;
        if (res.snapshot) {
          this.opts.creatorSession.acceptSnapshot(res.snapshot);
        } else {
          await this.opts.creatorSession.syncFromProject(projectSnap);
        }
        const stageAcked = await this.pushRecipeToStage(
          res.recipe,
          res.result.documentRevision,
          res.result.operationId,
        );
        this.statusText = stageAcked
          ? `已切换「${card.shortName}」· 舞台已确认 · ⌘Z 可撤销`
          : `已切换「${card.shortName}」· 草稿 r${res.result.documentRevision} · ⌘Z 可撤销`;
        this.opts.onApplied?.(res.recipe);
        this.opts.showToast?.(`已应用视觉家族：${card.shortName}（⌘Z 可撤销）`, 2200);
        return true;
      }

      // Direct Phase 1 EditCommand fallback when desktop.applyArtRecipe is not mocked
      const outcome = await this.opts.creatorSession.dispatchEdit({
        target: { kind: "material", entityId: "world-art-recipe" },
        patch: {
          artRecipeId: card.recipe.id,
          primaryColor: card.recipe.palette.primary,
          secondaryColor: card.recipe.palette.secondary,
          accentColor: card.recipe.palette.accent,
          skyZenith: card.recipe.palette.skyZenith,
          fogColor: card.recipe.palette.fogColor,
          lighting: card.recipe.lightingRig.lighting,
          shadingModel: card.recipe.materialRules.shadingModel,
        },
        source: "inspector",
        applyPolicy: "live",
        label: `切换视觉家族：${card.shortName}`,
      });
      if (!outcome.ok) {
        this.statusText = outcome.reason ?? "当前项目尚未声明视觉家族实体";
        this.opts.showToast?.(`切换失败：${this.statusText}`, 2600);
        return false;
      }
      this.activeFamilyId = card.id;
      this.statusText = `已切换「${card.shortName}」· 草稿 r${outcome.result?.documentRevision ?? 0} · ⌘Z 可撤销`;
      this.opts.onApplied?.(card.recipe);
      return true;
    } catch (err) {
      this.statusText = err instanceof Error ? err.message : String(err);
      this.opts.showToast?.(`切换视觉家族失败：${this.statusText}`, 2800);
      return false;
    } finally {
      this.busy = false;
      this.render();
    }
  }

  render(): void {
    const root = this.opts.container;
    if (!root) return;
    const projectSnap = this.opts.getProjectSnapshot();
    if (!projectSnap) {
      root.classList.add("hidden");
      root.replaceChildren();
      return;
    }

    root.classList.remove("hidden");
    root.replaceChildren();

    const sessionSnap = this.opts.creatorSession.getSnapshot();
    const entityArtId = sessionSnap?.documentView.entities.find(
      (e) => e.entityId === "world-art-recipe",
    )?.props?.artRecipeId;
    if (
      typeof entityArtId === "string" &&
      (ART_RECIPE_FAMILY_IDS as readonly string[]).includes(entityArtId)
    ) {
      this.activeFamilyId = entityArtId as ArtRecipeFamilyId;
    }

    const head = document.createElement("div");
    head.className = "pm-art-switcher-head";

    const titleWrap = document.createElement("div");
    titleWrap.className = "pm-art-switcher-title-wrap";
    const title = document.createElement("span");
    title.className = "pm-art-switcher-title";
    title.textContent = "视觉家族 (ArtRecipe)";
    const status = document.createElement("span");
    status.className = "pm-art-switcher-status";
    status.textContent = this.statusText || "一键切换整体色板、光照与材质 · ⌘Z 随时撤销";
    titleWrap.append(title, status);

    const actions = document.createElement("div");
    actions.className = "pm-art-switcher-actions";

    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "pm-ux-mini-btn";
    undoBtn.dataset.artAction = "undo";
    undoBtn.textContent = "撤销";
    undoBtn.title = "撤销上一次实时编辑（⌘Z）";
    undoBtn.disabled = this.busy || !this.opts.creatorSession.canUndoDraft();
    undoBtn.addEventListener("click", () => {
      void this.opts.creatorSession.undo().then((out) => {
        if (out.ok) {
          this.statusText = `已撤销视觉切换 · r${out.snapshot?.documentRevision ?? 0}`;
          this.render();
        }
      });
    });

    const redoBtn = document.createElement("button");
    redoBtn.type = "button";
    redoBtn.className = "pm-ux-mini-btn";
    redoBtn.dataset.artAction = "redo";
    redoBtn.textContent = "重做";
    redoBtn.title = "重做视觉编辑（⌘⇧Z）";
    redoBtn.disabled = this.busy || !this.opts.creatorSession.canRedoDraft();
    redoBtn.addEventListener("click", () => {
      void this.opts.creatorSession.redo().then((out) => {
        if (out.ok) {
          this.statusText = `已重做视觉切换 · r${out.snapshot?.documentRevision ?? 0}`;
          this.render();
        }
      });
    });

    actions.append(undoBtn, redoBtn);
    head.append(titleWrap, actions);

    const grid = document.createElement("div");
    grid.className = "pm-art-switcher-grid";
    grid.setAttribute("role", "radiogroup");
    grid.setAttribute("aria-label", "4 套视觉家族一键切换");

    for (const card of this.cards) {
      const isActive = this.activeFamilyId === card.id;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `pm-art-card${isActive ? " is-active" : ""}`;
      btn.dataset.artRecipeId = card.id;
      btn.setAttribute("aria-pressed", String(isActive));
      btn.disabled = this.busy;
      btn.title = `${card.shortName} · ${card.recipe.summary}`;

      const swatches = document.createElement("div");
      swatches.className = "pm-art-swatches";
      for (const hex of card.swatches) {
        const sw = document.createElement("span");
        sw.className = "pm-art-swatch";
        sw.style.backgroundColor = hex;
        sw.dataset.hex = hex;
        swatches.appendChild(sw);
      }

      const meta = document.createElement("div");
      meta.className = "pm-art-card-meta";
      const name = document.createElement("strong");
      name.textContent = card.shortName;
      const sub = document.createElement("span");
      sub.textContent = card.subtitle;
      meta.append(name, sub);

      btn.append(swatches, meta);
      btn.addEventListener("click", () => {
        void this.applyRecipe(card.id);
      });
      grid.appendChild(btn);
    }

    root.append(head, grid);
  }
}

export function createArtRecipeSwitcher(options: ArtRecipeSwitcherOptions): ArtRecipeSwitcherPanel {
  return new ArtRecipeSwitcherPanel(options);
}
