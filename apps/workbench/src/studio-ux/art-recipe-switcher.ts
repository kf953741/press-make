import {
  ART_RECIPE_FAMILY_IDS,
  ART_RECIPE_PRESETS,
  type ArtRecipe,
  type ArtRecipeFamilyId,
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
  readonly desktop: Pick<PressMakeDesktopBridge, "listArtRecipes">;
  readonly creatorSession: CreatorSessionClient;
  readonly stage: Pick<SingleStageController, "getBridgeMode">;
  readonly getProjectSnapshot: () => StudioProjectSnapshot | null;
  readonly isStageBindingLive?: () => boolean;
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
    this.activeFamilyId = null;
  }

  private canSwitch(): boolean {
    return this.opts.creatorSession.canEditLive() &&
      this.opts.stage.getBridgeMode() === "connected" &&
      (this.opts.isStageBindingLive?.() ?? true);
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
        this.statusText = outcome.reason ?? "视觉家族切换被拒绝";
        this.opts.showToast?.(this.statusText, 2600);
        return false;
      }
      this.statusText = outcome.stageAck?.ok
        ? "舞台已确认 · ⌘Z 可撤销"
        : "已保存草稿 · 舞台尚未确认";
      this.opts.onApplied?.(card.recipe);
      return true;
    } finally {
      if (current()) {
        this.busy = false;
        this.render();
      }
    }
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
    const entityArtId = sessionSnap?.documentView.entities.find(
      (e) => e.entityId === "world-art-recipe",
    )?.props?.artRecipeId;
    this.activeFamilyId = (ART_RECIPE_FAMILY_IDS as readonly unknown[]).includes(entityArtId)
      ? entityArtId as ArtRecipeFamilyId
      : null;
    const canSwitch = this.canSwitch();

    const head = document.createElement("div");
    head.className = "pm-art-switcher-head";

    const titleWrap = document.createElement("div");
    titleWrap.className = "pm-art-switcher-title-wrap";
    const title = document.createElement("span");
    title.className = "pm-art-switcher-title";
    title.textContent = "视觉家族 (ArtRecipe)";
    const status = document.createElement("span");
    status.className = "pm-art-switcher-status";
    const currentStatus = this.statusRevision === sessionSnap?.documentRevision ? this.statusText : "";
    status.textContent = canSwitch ? currentStatus || "切换舞台色调与光照" : "当前舞台未开放视觉家族编辑";
    titleWrap.append(title, status);

    const actions = document.createElement("div");
    actions.className = "pm-art-switcher-actions";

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
    redoBtn.title = "重做视觉编辑（⌘⇧Z）";
    redoBtn.disabled = this.busy || !canSwitch || !this.opts.creatorSession.canRedoDraft();
    redoBtn.addEventListener("click", () => {
      this.statusText = "";
      void this.opts.creatorSession.redo();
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
      btn.disabled = this.busy || !canSwitch;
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
