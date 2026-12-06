import {
  ART_RECIPE_FAMILY_IDS,
  ART_RECIPE_PRESETS,
  type ArtRecipe,
  type ArtRecipeFamilyId,
} from "@pressmake/protocol";
import type { CreatorSessionClient } from "../session/creator-session-client.js";
import type { SingleStageController } from "../stage-controller.js";
import type { PressMakeDesktopBridge, StudioProjectSnapshot } from "../types.js";
import { ART_RECIPE_UI_COPY } from "./fast-brief-bar.js";

export interface ArtRecipeCardMeta {
  readonly id: ArtRecipeFamilyId;
  readonly shortName: string;
  readonly subtitle: string;
  readonly swatches: readonly [string, string, string];
  readonly recipe: ArtRecipe;
}

export interface ArtRecipeSwitcherOptions {
  readonly container: HTMLElement | null;
  readonly desktop: Pick<PressMakeDesktopBridge, "listArtRecipes">;
  readonly creatorSession: CreatorSessionClient;
  readonly stage: Pick<SingleStageController, "getBridgeMode">;
  readonly getProjectSnapshot: () => StudioProjectSnapshot | null;
  readonly isStageBindingLive?: () => boolean;
  readonly onApplied?: (recipe: ArtRecipe | null) => void;
  readonly showToast?: (msg: string, durationMs?: number) => void;
}

export function buildDefaultArtRecipeCards(recipes?: readonly ArtRecipe[]): ArtRecipeCardMeta[] {
  const list =
    recipes && recipes.length > 0
      ? recipes
      : ART_RECIPE_FAMILY_IDS.map((id) => ART_RECIPE_PRESETS[id]);
  return list.map((recipe) => {
    const copy = ART_RECIPE_UI_COPY[recipe.family];
    return {
      id: recipe.family,
      shortName: copy?.shortName ?? recipe.displayName,
      subtitle: copy?.description ?? recipe.summary,
      swatches: [recipe.palette.primary, recipe.palette.secondary, recipe.palette.accent] as const,
      recipe,
    };
  });
}

export class ArtRecipeSwitcherPanel {
  private cards: ArtRecipeCardMeta[] = buildDefaultArtRecipeCards();
  private activeFamilyId: ArtRecipeFamilyId | null = null;
  private busy = false;
  private request = 0;
  private statusText = "";
  private statusRevision: number | undefined;
  private readonly unsubscribe: () => void;

  constructor(private readonly opts: ArtRecipeSwitcherOptions) {
    this.unsubscribe = this.opts.creatorSession.subscribe(() => this.render());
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
    this.reset();
    this.unsubscribe();
  }

  reset(): void {
    this.request += 1;
    this.busy = false;
    this.statusText = "";
    this.statusRevision = undefined;
    this.activeFamilyId = null;
  }

  private canSwitch(): boolean {
    return this.opts.creatorSession.canEditLive() &&
      this.opts.stage.getBridgeMode() === "connected" &&
      (this.opts.isStageBindingLive?.() ?? true) &&
      Boolean(this.opts.creatorSession.getSnapshot()?.documentView.entities.some((entity) =>
        entity.entityId === "world-art-recipe" && entity.editableProps.some((prop) => prop.key === "artRecipeId"),
      ));
  }

  async applyRecipe(recipeId: ArtRecipeFamilyId): Promise<boolean> {
    const project = this.opts.getProjectSnapshot();
    const card = this.cards.find((item) => item.id === recipeId);
    if (!project || !card || this.busy || !this.canSwitch()) return false;
    const request = ++this.request;
    const current = () => request === this.request &&
      this.opts.getProjectSnapshot()?.projectSessionId === project.projectSessionId;

    this.busy = true;
    this.render();
    try {
      const outcome = await this.opts.creatorSession.applyArtRecipe(recipeId);
      if (!current()) return false;
      this.statusRevision = this.opts.creatorSession.getSnapshot()?.documentRevision;
      if (!outcome.ok) {
        this.statusText = outcome.reason ?? "画风切换未生效";
        this.opts.showToast?.(this.statusText, 2600);
        return false;
      }
      this.statusText = outcome.stageAck?.ok
        ? "已切换 · ⌘Z 可撤销"
        : "已保存 · 等待舞台同步";
      this.opts.onApplied?.(card.recipe);
      return true;
    } catch (error) {
      if (current()) this.reportError(error);
      return false;
    } finally {
      if (current()) {
        this.busy = false;
        this.render();
      }
    }
  }

  async restoreOriginal(): Promise<boolean> {
    const project = this.opts.getProjectSnapshot();
    if (!project || this.busy || !this.canSwitch()) return false;
    const request = ++this.request;
    const current = () => request === this.request &&
      this.opts.getProjectSnapshot()?.projectSessionId === project.projectSessionId;

    this.busy = true;
    this.render();
    try {
      const outcome = await this.opts.creatorSession.dispatchEdit({
        target: { kind: "material", entityId: "world-art-recipe" },
        patch: { artRecipeId: "original" },
        applyPolicy: "live",
        source: "inspector",
        label: "还原默认画风",
      });
      if (!current()) return false;
      this.statusRevision = this.opts.creatorSession.getSnapshot()?.documentRevision;
      if (!outcome.ok) {
        this.statusText = outcome.reason ?? "还原默认画风未生效";
        this.opts.showToast?.(this.statusText, 2600);
        return false;
      }
      this.statusText = outcome.stageAck?.ok ? "已还原默认" : "已保存默认";
      this.opts.onApplied?.(null);
      return true;
    } catch (error) {
      if (current()) this.reportError(error);
      return false;
    } finally {
      if (current()) {
        this.busy = false;
        this.render();
      }
    }
  }

  private reportError(error: unknown): void {
    this.statusRevision = this.opts.creatorSession.getSnapshot()?.documentRevision;
    this.statusText = error instanceof Error ? error.message : "画风切换未生效";
    this.opts.showToast?.(this.statusText, 2600);
  }

  render(): void {
    const root = this.opts.container;
    if (!root) return;
    const projectSnap = this.opts.getProjectSnapshot();
    if (!projectSnap || this.opts.isStageBindingLive?.() === false) {
      root.classList.add("hidden");
      root.replaceChildren();
      return;
    }

    root.classList.remove("hidden");
    root.replaceChildren();

    const sessionSnap = this.opts.creatorSession.getSnapshot();
    const artEntity = sessionSnap?.documentView.entities.find(
      (e) => e.entityId === "world-art-recipe",
    );
    const entityArtId = artEntity?.props?.artRecipeId;
    const supportsOriginal = Boolean(
      artEntity?.editableProps?.some(
        (spec) => spec.key === "artRecipeId" && spec.options?.includes("original"),
      ),
    );
    this.activeFamilyId = (ART_RECIPE_FAMILY_IDS as readonly unknown[]).includes(entityArtId)
      ? entityArtId as ArtRecipeFamilyId
      : null;
    const canSwitch = this.canSwitch();

    const bar = document.createElement("div");
    bar.className = "pm-art-switcher-bar";

    const title = document.createElement("span");
    title.className = "pm-art-switcher-title";
    title.textContent = "画风";

    const grid = document.createElement("div");
    grid.className = "pm-art-switcher-grid";
    grid.setAttribute("role", "group");
    grid.setAttribute("aria-label", "画风实时切换");

    for (const card of this.cards) {
      const isActive = this.activeFamilyId === card.id;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `pm-art-card${isActive ? " is-active" : ""}`;
      btn.dataset.artRecipeId = card.id;
      btn.setAttribute("aria-pressed", String(isActive));
      btn.disabled = this.busy || !canSwitch;
      btn.title = `${card.shortName} · ${card.subtitle}`;

      const swatches = document.createElement("span");
      swatches.className = "pm-art-swatches";
      swatches.setAttribute("aria-hidden", "true");
      for (const hex of card.swatches) {
        const sw = document.createElement("span");
        sw.className = "pm-art-swatch";
        sw.style.backgroundColor = hex;
        sw.dataset.hex = hex;
        swatches.appendChild(sw);
      }

      const meta = document.createElement("span");
      meta.className = "pm-art-card-meta";
      const name = document.createElement("strong");
      name.textContent = card.shortName;
      meta.append(name);

      btn.append(swatches, meta);
      btn.addEventListener("click", () => {
        void this.applyRecipe(card.id);
      });
      grid.appendChild(btn);
    }

    const actions = document.createElement("div");
    actions.className = "pm-art-switcher-actions";

    const currentStatus = this.statusRevision === sessionSnap?.documentRevision ? this.statusText : "";
    if (currentStatus) {
      const status = document.createElement("span");
      status.className = "pm-art-switcher-status";
      status.textContent = currentStatus;
      status.title = currentStatus;
      actions.appendChild(status);
    }

    if (supportsOriginal && this.activeFamilyId !== null) {
      const resetBtn = document.createElement("button");
      resetBtn.type = "button";
      resetBtn.className = "pm-ux-mini-btn";
      resetBtn.dataset.artAction = "reset";
      resetBtn.textContent = "默认";
      resetBtn.title = "还原模板默认画风";
      resetBtn.disabled = this.busy || !canSwitch;
      resetBtn.addEventListener("click", () => {
        void this.restoreOriginal();
      });
      actions.appendChild(resetBtn);
    }

    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "pm-ux-mini-btn";
    undoBtn.dataset.artAction = "undo";
    undoBtn.textContent = "撤销";
    undoBtn.title = "撤销上一次实时编辑（⌘Z）";
    undoBtn.disabled = this.busy || !canSwitch || !this.opts.creatorSession.canUndoDraft();
    undoBtn.addEventListener("click", () => {
      this.statusText = "";
      void this.opts.creatorSession.undo();
    });

    const redoBtn = document.createElement("button");
    redoBtn.type = "button";
    redoBtn.className = "pm-ux-mini-btn";
    redoBtn.dataset.artAction = "redo";
    redoBtn.textContent = "重做";
    redoBtn.title = "重做画风编辑（⌘⇧Z）";
    redoBtn.disabled = this.busy || !canSwitch || !this.opts.creatorSession.canRedoDraft();
    redoBtn.addEventListener("click", () => {
      this.statusText = "";
      void this.opts.creatorSession.redo();
    });

    actions.append(undoBtn, redoBtn);
    bar.append(title, grid, actions);
    root.append(bar);
  }
}

export function createArtRecipeSwitcher(options: ArtRecipeSwitcherOptions): ArtRecipeSwitcherPanel {
  return new ArtRecipeSwitcherPanel(options);
}
