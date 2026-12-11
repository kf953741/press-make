import {
  ART_RECIPE_FAMILY_IDS,
  ART_RECIPE_PRESETS,
  type ArtRecipe,
  type ArtRecipeFamilyId,
} from "@pressmake/protocol";
import { DEFAULT_WORKBENCH_LOCALE, type I18nKey, type WorkbenchLocale } from "../i18n.js";
import type { CreatorSessionClient } from "../session/creator-session-client.js";
import type { SingleStageController } from "../stage-controller.js";
import type { PressMakeDesktopBridge, StudioProjectSnapshot } from "../types.js";
import { getArtRecipeUiCopy, translateArtRecipeCopy } from "./fast-brief-bar.js";

export const ART_RECIPE_THUMBNAILS: Readonly<Record<ArtRecipeFamilyId, string>> = {
  "sunlit-craft-ceramic": "./media/art-style-sunlit-craft-ceramic.webp",
  "kinetic-arcade-coastal": "./media/art-style-kinetic-arcade-coastal.webp",
  "tactile-clockwork-diorama": "./media/art-style-tactile-clockwork-diorama.webp",
  "atmospheric-twilight-noir": "./media/art-style-atmospheric-twilight-noir.webp",
};

export function getArtRecipeThumbnailUrl(family: ArtRecipeFamilyId): string {
  return ART_RECIPE_THUMBNAILS[family];
}

export interface ArtRecipeCardMeta {
  readonly id: ArtRecipeFamilyId;
  readonly shortName: string;
  readonly subtitle: string;
  readonly thumbnailUrl: string;
  readonly swatches: readonly [string, string, string];
  readonly recipe: ArtRecipe;
}

export interface ArtRecipeSwitcherOptions {
  readonly container: HTMLElement | null;
  readonly desktop: Pick<PressMakeDesktopBridge, "listArtRecipes">;
  readonly creatorSession: CreatorSessionClient;
  readonly stage: Pick<SingleStageController, "getBridgeMode">;
  readonly getProjectSnapshot: () => StudioProjectSnapshot | null;
  readonly getLocale?: () => WorkbenchLocale;
  readonly isStageBindingLive?: () => boolean;
  readonly onApplied?: (recipe: ArtRecipe | null) => void;
  readonly showToast?: (msg: string, durationMs?: number) => void;
}

export function buildDefaultArtRecipeCards(
  recipes?: readonly ArtRecipe[],
  locale: WorkbenchLocale = DEFAULT_WORKBENCH_LOCALE,
): ArtRecipeCardMeta[] {
  const list =
    recipes && recipes.length > 0
      ? recipes
      : ART_RECIPE_FAMILY_IDS.map((id) => ART_RECIPE_PRESETS[id]);
  return list.map((recipe) => {
    const copy = getArtRecipeUiCopy(recipe.family, locale);
    return {
      id: recipe.family,
      shortName: copy?.shortName ?? recipe.displayName,
      subtitle: copy?.description ?? recipe.summary,
      thumbnailUrl: getArtRecipeThumbnailUrl(recipe.family),
      swatches: [recipe.palette.primary, recipe.palette.secondary, recipe.palette.accent] as const,
      recipe,
    };
  });
}

type SwitcherStatusState =
  | { readonly kind: "key"; readonly key: I18nKey }
  | { readonly kind: "raw"; readonly text: string };

export class ArtRecipeSwitcherPanel {
  private rawRecipes: readonly ArtRecipe[] | undefined;
  private cards: ArtRecipeCardMeta[];
  private activeFamilyId: ArtRecipeFamilyId | null = null;
  private busy = false;
  private request = 0;
  private statusState: SwitcherStatusState | null = null;
  private statusRevision: number | undefined;
  private readonly unsubscribe: () => void;

  constructor(private readonly opts: ArtRecipeSwitcherOptions) {
    this.cards = buildDefaultArtRecipeCards(undefined, this.getLocale());
    this.unsubscribe = this.opts.creatorSession.subscribe(() => this.render());
  }

  private getLocale(): WorkbenchLocale {
    return this.opts.getLocale?.() ?? DEFAULT_WORKBENCH_LOCALE;
  }

  private t(key: I18nKey): string {
    return translateArtRecipeCopy(this.getLocale(), key);
  }

  refreshLocale(): void {
    this.cards = buildDefaultArtRecipeCards(this.rawRecipes, this.getLocale());
    this.render();
  }

  async loadCatalog(): Promise<void> {
    if (typeof this.opts.desktop.listArtRecipes !== "function") {
      this.render();
      return;
    }
    try {
      const res = await this.opts.desktop.listArtRecipes();
      if (res?.recipes && res.recipes.length > 0) {
        this.rawRecipes = res.recipes;
        this.cards = buildDefaultArtRecipeCards(res.recipes, this.getLocale());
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
      this.statusState = null;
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
    this.statusState = null;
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
        this.statusState = outcome.reason
          ? { kind: "raw", text: outcome.reason }
          : { kind: "key", key: "artRecipe.switcherApplyFailed" };
        this.opts.showToast?.(outcome.reason ?? this.t("artRecipe.switcherApplyFailed"), 2600);
        return false;
      }
      this.statusState = {
        kind: "key",
        key: outcome.stageAck?.ok ? "artRecipe.switcherApplied" : "artRecipe.switcherSavedPending",
      };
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
        label: this.t("artRecipe.switcherRestoreLabel"),
      });
      if (!current()) return false;
      this.statusRevision = this.opts.creatorSession.getSnapshot()?.documentRevision;
      if (!outcome.ok) {
        this.statusState = outcome.reason
          ? { kind: "raw", text: outcome.reason }
          : { kind: "key", key: "artRecipe.switcherRestoreFailed" };
        this.opts.showToast?.(outcome.reason ?? this.t("artRecipe.switcherRestoreFailed"), 2600);
        return false;
      }
      this.statusState = {
        kind: "key",
        key: outcome.stageAck?.ok ? "artRecipe.switcherRestored" : "artRecipe.switcherSavedOriginal",
      };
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
    if (error instanceof Error && error.message) {
      this.statusState = { kind: "raw", text: error.message };
      this.opts.showToast?.(error.message, 2600);
    } else {
      this.statusState = { kind: "key", key: "artRecipe.switcherApplyFailed" };
      this.opts.showToast?.(this.t("artRecipe.switcherApplyFailed"), 2600);
    }
  }

  private resolveStatusText(): string {
    if (!this.statusState) return "";
    return this.statusState.kind === "key" ? this.t(this.statusState.key) : this.statusState.text;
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

    const locale = this.getLocale();
    const bar = document.createElement("div");
    bar.className = "pm-art-switcher-bar";

    const title = document.createElement("span");
    title.className = "pm-art-switcher-title";
    title.textContent = this.t("artRecipe.switcherTitle");

    const grid = document.createElement("div");
    grid.className = "pm-art-switcher-grid";
    grid.setAttribute("role", "group");
    grid.setAttribute("aria-label", this.t("artRecipe.switcherGroupAria"));

    for (const card of this.cards) {
      const copy = getArtRecipeUiCopy(card.id, locale);
      const shortName = copy?.shortName ?? card.shortName;
      const subtitle = copy?.description ?? card.subtitle;
      const isActive = this.activeFamilyId === card.id;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `pm-art-card${isActive ? " is-active" : ""}`;
      btn.dataset.artRecipeId = card.id;
      btn.setAttribute("aria-pressed", String(isActive));
      btn.disabled = this.busy || !canSwitch;
      btn.title = `${shortName} · ${subtitle}`;

      const thumbWrap = document.createElement("span");
      thumbWrap.className = "pm-art-thumb-wrap";
      thumbWrap.setAttribute("aria-hidden", "true");
      thumbWrap.style.background = `linear-gradient(135deg, ${card.swatches[0]}, ${card.swatches[1]})`;

      const thumb = document.createElement("img");
      thumb.className = "pm-art-thumb";
      thumb.src = card.thumbnailUrl;
      thumb.alt = "";
      thumb.width = 64;
      thumb.height = 36;
      thumb.decoding = "async";
      thumb.dataset.artThumb = card.id;
      thumbWrap.appendChild(thumb);

      const meta = document.createElement("span");
      meta.className = "pm-art-card-meta";
      const name = document.createElement("strong");
      name.className = "pm-art-card-name";
      name.textContent = shortName;
      const sub = document.createElement("span");
      sub.className = "pm-art-card-sub";
      sub.textContent = subtitle;
      meta.append(name, sub);

      btn.append(thumbWrap, meta);
      btn.addEventListener("click", () => {
        void this.applyRecipe(card.id);
      });
      grid.appendChild(btn);
    }

    const actions = document.createElement("div");
    actions.className = "pm-art-switcher-actions";

    const currentStatus =
      this.statusRevision === sessionSnap?.documentRevision ? this.resolveStatusText() : "";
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
      resetBtn.textContent = this.t("artRecipe.switcherOriginal");
      resetBtn.title = this.t("artRecipe.switcherOriginalTitle");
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
    undoBtn.textContent = this.t("artRecipe.switcherUndo");
    undoBtn.title = this.t("artRecipe.switcherUndoTitle");
    undoBtn.disabled = this.busy || !canSwitch || !this.opts.creatorSession.canUndoDraft();
    undoBtn.addEventListener("click", () => {
      this.statusState = null;
      void this.opts.creatorSession.undo();
    });

    const redoBtn = document.createElement("button");
    redoBtn.type = "button";
    redoBtn.className = "pm-ux-mini-btn";
    redoBtn.dataset.artAction = "redo";
    redoBtn.textContent = this.t("artRecipe.switcherRedo");
    redoBtn.title = this.t("artRecipe.switcherRedoTitle");
    redoBtn.disabled = this.busy || !canSwitch || !this.opts.creatorSession.canRedoDraft();
    redoBtn.addEventListener("click", () => {
      this.statusState = null;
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
