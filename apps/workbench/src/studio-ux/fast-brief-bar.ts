import {
  ART_RECIPE_FAMILY_IDS,
  ART_RECIPE_PRESETS,
  resolveArtRecipeForPrompt,
  type ArtRecipeFamilyId,
} from "@pressmake/protocol";
import {
  DEFAULT_WORKBENCH_LOCALE,
  I18N_DICTIONARIES,
  type I18nKey,
  type I18nParams,
  type WorkbenchLocale,
} from "../i18n.js";
import type { FastFirstPlayablePlanResponse, PressMakeDesktopBridge } from "../types.js";

export interface ArtRecipeUiCopy {
  readonly shortName: string;
  readonly description: string;
}

const ART_RECIPE_FAMILY_I18N_KEYS: Readonly<
  Record<ArtRecipeFamilyId, { readonly name: I18nKey; readonly desc: I18nKey }>
> = {
  "sunlit-craft-ceramic": {
    name: "artRecipe.family.sunlit-craft-ceramic.name",
    desc: "artRecipe.family.sunlit-craft-ceramic.desc",
  },
  "kinetic-arcade-coastal": {
    name: "artRecipe.family.kinetic-arcade-coastal.name",
    desc: "artRecipe.family.kinetic-arcade-coastal.desc",
  },
  "tactile-clockwork-diorama": {
    name: "artRecipe.family.tactile-clockwork-diorama.name",
    desc: "artRecipe.family.tactile-clockwork-diorama.desc",
  },
  "atmospheric-twilight-noir": {
    name: "artRecipe.family.atmospheric-twilight-noir.name",
    desc: "artRecipe.family.atmospheric-twilight-noir.desc",
  },
};

export function translateArtRecipeCopy(
  locale: WorkbenchLocale | undefined,
  key: I18nKey,
  params?: I18nParams,
): string {
  const resolvedLocale = locale ?? DEFAULT_WORKBENCH_LOCALE;
  const dict = I18N_DICTIONARIES[resolvedLocale] ?? I18N_DICTIONARIES[DEFAULT_WORKBENCH_LOCALE];
  const template = dict[key] ?? I18N_DICTIONARIES[DEFAULT_WORKBENCH_LOCALE][key];
  if (!params) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

export function getArtRecipeUiCopy(
  family: ArtRecipeFamilyId,
  locale: WorkbenchLocale = DEFAULT_WORKBENCH_LOCALE,
): ArtRecipeUiCopy {
  const keys = ART_RECIPE_FAMILY_I18N_KEYS[family];
  return {
    shortName: translateArtRecipeCopy(locale, keys.name),
    description: translateArtRecipeCopy(locale, keys.desc),
  };
}

export function getArtRecipeShortName(
  family: ArtRecipeFamilyId,
  locale: WorkbenchLocale = DEFAULT_WORKBENCH_LOCALE,
): string {
  return getArtRecipeUiCopy(family, locale).shortName;
}

export const ART_RECIPE_UI_COPY: Readonly<Record<ArtRecipeFamilyId, ArtRecipeUiCopy>> = {
  "sunlit-craft-ceramic": getArtRecipeUiCopy("sunlit-craft-ceramic", DEFAULT_WORKBENCH_LOCALE),
  "kinetic-arcade-coastal": getArtRecipeUiCopy("kinetic-arcade-coastal", DEFAULT_WORKBENCH_LOCALE),
  "tactile-clockwork-diorama": getArtRecipeUiCopy("tactile-clockwork-diorama", DEFAULT_WORKBENCH_LOCALE),
  "atmospheric-twilight-noir": getArtRecipeUiCopy("atmospheric-twilight-noir", DEFAULT_WORKBENCH_LOCALE),
};

export const ART_RECIPE_SHORT_NAMES: Readonly<Record<ArtRecipeFamilyId, string>> = {
  "sunlit-craft-ceramic": ART_RECIPE_UI_COPY["sunlit-craft-ceramic"].shortName,
  "kinetic-arcade-coastal": ART_RECIPE_UI_COPY["kinetic-arcade-coastal"].shortName,
  "tactile-clockwork-diorama": ART_RECIPE_UI_COPY["tactile-clockwork-diorama"].shortName,
  "atmospheric-twilight-noir": ART_RECIPE_UI_COPY["atmospheric-twilight-noir"].shortName,
};

/**
 * Attach the selected style to the outgoing prompt while preserving the creator's text.
 */
export function applyArtRecipePreferenceToPrompt(
  rawPrompt: string,
  family: ArtRecipeFamilyId | null,
  locale: WorkbenchLocale = DEFAULT_WORKBENCH_LOCALE,
): string {
  const base = rawPrompt.trim();
  if (!base || !family) return base;
  const preference = translateArtRecipeCopy(locale, "artRecipe.promptSuffix", {
    name: getArtRecipeShortName(family, locale),
  });
  return base.endsWith(preference) ? base : base + preference;
}

export interface FastBriefBarOptions {
  readonly container: HTMLElement | null;
  readonly desktop?: Pick<PressMakeDesktopBridge, "planFastFirstPlayable">;
  readonly inputEl?: HTMLInputElement | HTMLTextAreaElement | null;
  readonly debounceMs?: number;
  readonly placement?: "composer" | "welcome";
  readonly getLocale?: () => WorkbenchLocale;
  readonly onSelectRecipeFamily?: (family: ArtRecipeFamilyId | null) => void;
  readonly onPlanReady?: (plan: FastFirstPlayablePlanResponse) => void;
}

/**
 * Pure protocol-level deterministic helper kept for silent director planning.
 */
export function buildLocalFallbackFastPlan(
  rawPrompt: string,
  preferredArtRecipeFamily?: ArtRecipeFamilyId,
): FastFirstPlayablePlanResponse {
  const prompt = rawPrompt.trim();
  const recipe = preferredArtRecipeFamily
    ? ART_RECIPE_PRESETS[preferredArtRecipeFamily]
    : resolveArtRecipeForPrompt(prompt);
  const clauses = prompt
    .split(/[，。；！？,;!?\n]+/u)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  const hasDriving = /卡丁车|赛车|漂移|氮气|赛道|\b(?:kart|racing|drift)\b/iu.test(prompt);
  const hasTactile = /陶艺|陶轮|黏土|粘土|捏陶|拉坯|上釉|\b(?:pottery|ceramic|clay|sculpt)\b/iu.test(prompt);
  const hasPuzzle = /座钟|齿轮|机关盒|发条|解谜|\b(?:clockwork|gear|puzzle\s*box)\b/iu.test(prompt);
  const packs: Array<"action-driving" | "tactile-object-studio" | "rule-puzzle-mechanics"> = [];
  if (hasDriving) packs.push("action-driving");
  if (hasTactile) packs.push("tactile-object-studio");
  if (hasPuzzle) packs.push("rule-puzzle-mechanics");
  const isDeferredScope =
    /(?:\d+|[三四五六七八九十两])\s*(?:个|条|张|座|首)?[\u4e00-\u9fff]{0,6}(?:关卡|关|赛道|地图|章节)|完整战役|开放世界|多人联机/iu.test(
      prompt,
    );

  const explicitRequirements = clauses.map((clause, idx) => {
    const isDeferred =
      /(?:\d+|[三四五六七八九十两])\s*(?:个|条|张|座|首)?[\u4e00-\u9fff]{0,6}(?:关卡|关|赛道|地图|章节)|完整战役|开放世界|多人联机/iu.test(
        clause,
      );
    return {
      id: `req-${idx + 1}`,
      category: /不要|禁止|别用|无需|\bwithout\b/iu.test(clause)
        ? "exclusion"
        : isDeferred
          ? "scope"
          : "action",
      text: clause.slice(0, 220),
      mustPreserve: true as const,
      deliveredInFirstPlayable: !isDeferred,
      ...(isDeferred ? { deferredPhaseNote: "首版先交付完整核心切片，后续阶段按原范围扩展。" } : {}),
    };
  });

  const deferredIds = explicitRequirements
    .filter((r) => !r.deliveredInFirstPlayable)
    .map((r) => r.id);

  return {
    schemaVersion: 1,
    planningMode: "local_deterministic",
    routingDurationMs: 0.5,
    engineId: /2d|像素|横版|俯视/iu.test(prompt) ? "phaser-2d" : "three-3d",
    dimension: /2d|像素|横版|俯视/iu.test(prompt) ? "2d" : "3d",
    creationLane:
      packs.length > 0 ? "capability_composition" : "brand_new_rules",
    laneReason:
      packs.length > 0
        ? "匹配内置高质感能力包，直接组合进入快速首玩。"
        : "直接按受控行为模块进入快速首玩。",
    matchedCapabilityPacks: packs,
    capabilityModules: [],
    artRecipeFamily: recipe.family,
    artRecipe: recipe,
    intentRecord: {
      schemaVersion: 1,
      rawPrompt: prompt,
      normalizedTitle: (clauses[0] ?? prompt).slice(0, 36),
      explicitRequirements,
      firstPlayableScope: {
        summary: "首版交付 1 个完整核心玩法闭环（含错误恢复、结果结算与一键重开）。",
        coreAction: clauses[0] ?? prompt,
        primaryOutcome: "明确胜负或达成反馈，支持一键重开",
        errorRecoveryPath: "错误/碰撞/误操作具备清晰提示与可恢复路径",
        restartPath: "一键重开并完整重置状态",
        estimatedFirstPlayableSec: 45,
        milestones: ["initial", "core_action", "error_recovery", "success", "failure", "restart"],
      },
      stagedDelivery: {
        hasDeferredExplicitScope: isDeferredScope && deferredIds.length > 0,
        firstPlayableDeliverables: [
          "核心玩法可玩闭环",
          `画风：${ART_RECIPE_SHORT_NAMES[recipe.family]}`,
        ],
        deferredPhases:
          isDeferredScope && deferredIds.length > 0
            ? [
                {
                  phase: 2,
                  title: "阶段二扩展：兑现多关卡 / 大范围扩展需求",
                  preservedRequirementIds: deferredIds,
                  deliverables: deferredIds.map((id) => `兑现原始需求 ${id}`),
                  reason: "首版聚焦 1 个高质量核心切片，剩余范围保留在后续阶段兑现，绝不悄悄删减。",
                },
              ]
            : [],
      },
      followUpSuggestions: [],
    },
    deferredAsyncDoc: {
      status: "deferred_async",
      blocksFirstPlayable: false,
      triggerPolicy: "after_first_playable_ready",
      plannedSections: ["art_bible", "progression", "qa_matrix"],
      reason: "首版跳过冗长文档直接开做，完整长文档在首玩就绪后异步补全。",
    },
  };
}

/**
 * Calm, fixed-height Art Style light pill selector.
 * Renders once on mount with zero keystroke DOM rebuilds, zero height jumps, and zero engineering jargon.
 */
export class FastBriefBarController {
  private selectedRecipeOverride: ArtRecipeFamilyId | null = null;
  private menuOpen = false;
  private wrapEl: HTMLElement | null = null;
  private triggerBtn: HTMLButtonElement | null = null;
  private triggerDot: HTMLElement | null = null;
  private triggerLabel: HTMLElement | null = null;
  private menuEl: HTMLElement | null = null;
  private autoTitleEl: HTMLElement | null = null;
  private autoDescEl: HTMLElement | null = null;
  private readonly optionButtons = new Map<string, HTMLButtonElement>();
  private readonly optionCopyEls = new Map<ArtRecipeFamilyId, { nameEl: HTMLElement; descEl: HTMLElement }>();
  private readonly onDocumentPointerDown: (ev: Event) => void;
  private readonly onDocumentKeyDown: (ev: Event) => void;
  private docListenersAttached = false;

  constructor(private readonly opts: FastBriefBarOptions) {
    this.onDocumentPointerDown = (ev: Event) => {
      if (!this.menuOpen) return;
      const target = (ev as { target?: Node | null }).target ?? null;
      const root = this.opts.container;
      if (root && target && typeof root.contains === "function" && root.contains(target)) {
        return;
      }
      this.setMenuOpen(false);
    };
    this.onDocumentKeyDown = (ev: Event) => {
      if (!this.menuOpen) return;
      const key = ev as KeyboardEvent;
      if (key.defaultPrevented || key.isComposing || key.key !== "Escape") return;
      key.preventDefault();
      this.setMenuOpen(false);
      this.triggerBtn?.focus();
    };
    this.mount();
  }

  getSelectedRecipeFamily(): ArtRecipeFamilyId | null {
    return this.selectedRecipeOverride;
  }

  isMenuOpen(): boolean {
    return this.menuOpen;
  }

  decoratePrompt(rawPrompt: string): string {
    return applyArtRecipePreferenceToPrompt(rawPrompt, this.selectedRecipeOverride, this.getLocale());
  }

  private getLocale(): WorkbenchLocale {
    return this.opts.getLocale?.() ?? DEFAULT_WORKBENCH_LOCALE;
  }

  refreshLocale(): void {
    const locale = this.getLocale();
    if (this.triggerBtn) {
      this.triggerBtn.title = translateArtRecipeCopy(locale, "artRecipe.pillTriggerTitle");
    }
    if (this.menuEl) {
      this.menuEl.setAttribute("aria-label", translateArtRecipeCopy(locale, "artRecipe.pillMenuAria"));
    }
    if (this.autoTitleEl) {
      this.autoTitleEl.textContent = translateArtRecipeCopy(locale, "artRecipe.autoTitle");
    }
    if (this.autoDescEl) {
      this.autoDescEl.textContent = translateArtRecipeCopy(locale, "artRecipe.autoDesc");
    }
    for (const [familyId, els] of this.optionCopyEls) {
      const copy = getArtRecipeUiCopy(familyId, locale);
      els.nameEl.textContent = copy.shortName;
      els.descEl.textContent = copy.description;
    }
    this.syncTriggerAndOptions();
  }

  setMenuOpen(open: boolean): void {
    if (this.menuOpen === open) return;
    this.menuOpen = open;
    this.menuEl?.classList.toggle("hidden", !open);
    this.triggerBtn?.classList.toggle("open", open);
    this.triggerBtn?.setAttribute("aria-expanded", String(open));
    if (typeof window === "undefined") return;
    if (open && this.wrapEl?.classList.contains("is-welcome")) {
      this.positionWelcomeMenu();
      window.addEventListener("resize", this.positionWelcomeMenu);
      window.addEventListener("scroll", this.positionWelcomeMenu, true);
    } else if (!open) {
      window.removeEventListener("resize", this.positionWelcomeMenu);
      window.removeEventListener("scroll", this.positionWelcomeMenu, true);
      this.menuEl?.removeAttribute("style");
    }
  }

  private readonly positionWelcomeMenu = (): void => {
    const menu = this.menuEl;
    const trigger = this.triggerBtn;
    if (!menu || typeof trigger?.getBoundingClientRect !== "function") return;
    const anchor = trigger.getBoundingClientRect();
    const home = trigger.closest("#welcome-overlay")?.getBoundingClientRect();
    if (!anchor.width || !home || anchor.bottom <= home.top || anchor.top >= home.bottom) {
      this.setMenuOpen(false);
      return;
    }
    const margin = 12;
    const gap = 6;
    const width = Math.min(268, window.innerWidth - 2 * margin);
    const below = window.innerHeight - margin - anchor.bottom - gap;
    const above = anchor.top - gap - margin;
    const opensAbove = menu.scrollHeight > below && above > below;
    menu.style.left = `${Math.max(margin, Math.min(anchor.left, window.innerWidth - width - margin))}px`;
    menu.style.top = opensAbove ? "auto" : `${anchor.bottom + gap}px`;
    menu.style.bottom = opensAbove ? `${window.innerHeight - anchor.top + gap}px` : "auto";
    menu.style.maxHeight = `${Math.max(0, opensAbove ? above : below)}px`;
  };

  setPlacement(placement: "composer" | "welcome"): void {
    if (!this.wrapEl) return;
    this.wrapEl.classList.toggle("is-welcome", placement === "welcome");
    this.wrapEl.classList.toggle("is-composer", placement === "composer");
  }

  setSelectedRecipeFamily(family: ArtRecipeFamilyId | null, opts?: { silent?: boolean }): void {
    this.selectedRecipeOverride = family;
    this.syncTriggerAndOptions();
    this.setMenuOpen(false);
    if (!opts?.silent) {
      this.opts.onSelectRecipeFamily?.(family);
    }
  }

  selectRecipeFamily(family: ArtRecipeFamilyId | null): void {
    this.setSelectedRecipeFamily(family, { silent: false });
  }

  clear(): void {
    if (this.selectedRecipeOverride !== null) {
      this.selectedRecipeOverride = null;
      this.syncTriggerAndOptions();
    }
    this.setMenuOpen(false);
  }

  private openMenu(key?: "ArrowDown" | "ArrowUp"): void {
    this.setMenuOpen(true);
    const options = [...this.optionButtons.values()];
    const selected = this.optionButtons.get(this.selectedRecipeOverride ?? "auto");
    (key === "ArrowDown" ? options[0] : key === "ArrowUp" ? options.at(-1) : selected)?.focus({ preventScroll: true });
  }

  dispose(): void {
    this.setMenuOpen(false);
    if (this.docListenersAttached && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("pointerdown", this.onDocumentPointerDown);
      document.removeEventListener("keydown", this.onDocumentKeyDown);
      this.docListenersAttached = false;
    }
    this.optionButtons.clear();
    this.optionCopyEls.clear();
    this.wrapEl = null;
    this.triggerBtn = null;
    this.triggerDot = null;
    this.triggerLabel = null;
    this.menuEl = null;
    this.autoTitleEl = null;
    this.autoDescEl = null;
    this.opts.container?.replaceChildren();
  }

  private mount(): void {
    const root = this.opts.container;
    if (!root) return;
    root.classList.remove("hidden");
    root.replaceChildren();
    this.optionButtons.clear();
    this.optionCopyEls.clear();

    const locale = this.getLocale();
    const wrap = document.createElement("div");
    wrap.className = `pm-art-pill-wrap${this.opts.placement === "welcome" ? " is-welcome" : " is-composer"}`;
    wrap.dataset.artRecipeFamily = "auto";
    this.wrapEl = wrap;

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "pm-art-pill-btn";
    trigger.dataset.artPillTrigger = "true";
    trigger.setAttribute("aria-haspopup", "menu");
    trigger.setAttribute("aria-expanded", "false");
    trigger.title = translateArtRecipeCopy(locale, "artRecipe.pillTriggerTitle");

    const dot = document.createElement("span");
    dot.className = "pm-swatch-dot pm-art-pill-dot hidden";
    dot.setAttribute("aria-hidden", "true");

    const label = document.createElement("span");
    label.className = "pm-art-pill-label";
    label.textContent = translateArtRecipeCopy(locale, "artRecipe.pillTriggerAuto");

    const caret = document.createElement("span");
    caret.className = "pm-art-pill-caret";
    caret.setAttribute("aria-hidden", "true");
    caret.textContent = "▾";

    trigger.append(dot, label, caret);
    trigger.addEventListener("click", () => {
      if (this.menuOpen) this.setMenuOpen(false);
      else this.openMenu();
    });
    trigger.addEventListener("keydown", (ev) => {
      if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
      ev.preventDefault();
      this.openMenu(ev.key);
    });

    const menu = document.createElement("div");
    menu.className = "pm-art-pill-menu hidden";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", translateArtRecipeCopy(locale, "artRecipe.pillMenuAria"));
    menu.addEventListener("keydown", (ev) => {
      const options = [...this.optionButtons.values()];
      const index = options.indexOf(ev.target as HTMLButtonElement);
      if (index < 0) return;
      let next: number;
      switch (ev.key) {
        case "ArrowDown": next = (index + 1) % options.length; break;
        case "ArrowUp": next = (index + options.length - 1) % options.length; break;
        case "Home": next = 0; break;
        case "End": next = options.length - 1; break;
        default: return;
      }
      ev.preventDefault();
      options[next]?.focus();
    });
    wrap.addEventListener("focusout", (ev) => {
      if (ev.relatedTarget === trigger || (ev.relatedTarget && !wrap.contains(ev.relatedTarget as Node))) {
        this.setMenuOpen(false);
      }
    });

    const choose = (family: ArtRecipeFamilyId | null) => {
      this.selectRecipeFamily(family);
      trigger.focus();
    };

    // 1. Auto option
    const autoBtn = document.createElement("button");
    autoBtn.type = "button";
    autoBtn.tabIndex = -1;
    autoBtn.className = "pm-art-pill-option is-active";
    autoBtn.dataset.briefRecipe = "auto";
    autoBtn.setAttribute("role", "menuitemradio");
    autoBtn.setAttribute("aria-checked", "true");

    const autoIcon = document.createElement("span");
    autoIcon.className = "pm-art-pill-auto-icon";
    autoIcon.setAttribute("aria-hidden", "true");
    autoIcon.textContent = "✦";

    const autoMeta = document.createElement("span");
    autoMeta.className = "pm-art-pill-option-meta";
    const autoTitle = document.createElement("strong");
    autoTitle.textContent = translateArtRecipeCopy(locale, "artRecipe.autoTitle");
    const autoDesc = document.createElement("span");
    autoDesc.textContent = translateArtRecipeCopy(locale, "artRecipe.autoDesc");
    this.autoTitleEl = autoTitle;
    this.autoDescEl = autoDesc;
    autoMeta.append(autoTitle, autoDesc);

    const autoCheck = document.createElement("span");
    autoCheck.className = "pm-art-pill-check";
    autoCheck.setAttribute("aria-hidden", "true");
    autoCheck.textContent = "✓";

    autoBtn.append(autoIcon, autoMeta, autoCheck);
    autoBtn.addEventListener("click", () => choose(null));
    this.optionButtons.set("auto", autoBtn);
    menu.appendChild(autoBtn);

    // 2. Four curated plain-language art styles with 3 color swatches each
    for (const familyId of ART_RECIPE_FAMILY_IDS) {
      const preset = ART_RECIPE_PRESETS[familyId];
      const copy = getArtRecipeUiCopy(familyId, locale);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.tabIndex = -1;
      btn.className = "pm-art-pill-option";
      btn.dataset.briefRecipe = familyId;
      btn.setAttribute("role", "menuitemradio");
      btn.setAttribute("aria-checked", "false");

      const swatches = document.createElement("span");
      swatches.className = "pm-art-pill-swatches";
      swatches.setAttribute("aria-hidden", "true");
      for (const hex of [preset.palette.primary, preset.palette.secondary, preset.palette.accent]) {
        const sw = document.createElement("span");
        sw.className = "pm-swatch-dot";
        sw.style.backgroundColor = hex;
        sw.dataset.hex = hex;
        swatches.appendChild(sw);
      }

      const meta = document.createElement("span");
      meta.className = "pm-art-pill-option-meta";
      const name = document.createElement("strong");
      name.textContent = copy.shortName;
      const desc = document.createElement("span");
      desc.textContent = copy.description;
      this.optionCopyEls.set(familyId, { nameEl: name, descEl: desc });
      meta.append(name, desc);

      const check = document.createElement("span");
      check.className = "pm-art-pill-check";
      check.setAttribute("aria-hidden", "true");
      check.textContent = "✓";

      btn.append(swatches, meta, check);
      btn.addEventListener("click", () => choose(familyId));
      this.optionButtons.set(familyId, btn);
      menu.appendChild(btn);
    }

    wrap.append(trigger, menu);
    root.appendChild(wrap);

    this.triggerBtn = trigger;
    this.triggerDot = dot;
    this.triggerLabel = label;
    this.menuEl = menu;

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("pointerdown", this.onDocumentPointerDown);
      document.addEventListener("keydown", this.onDocumentKeyDown);
      this.docListenersAttached = true;
    }

    this.syncTriggerAndOptions();
  }

  private syncTriggerAndOptions(): void {
    const selected = this.selectedRecipeOverride;
    if (this.wrapEl) {
      this.wrapEl.dataset.artRecipeFamily = selected ?? "auto";
    }
    if (this.triggerBtn) {
      this.triggerBtn.classList.toggle("is-selected", selected !== null);
    }
    if (this.triggerDot) {
      if (selected) {
        const preset = ART_RECIPE_PRESETS[selected];
        this.triggerDot.classList.remove("hidden");
        this.triggerDot.style.background = `linear-gradient(135deg, ${preset.palette.primary}, ${preset.palette.accent})`;
      } else {
        this.triggerDot.classList.add("hidden");
        this.triggerDot.style.background = "";
      }
    }
    if (this.triggerLabel) {
      const locale = this.getLocale();
      this.triggerLabel.textContent = selected
        ? translateArtRecipeCopy(locale, "artRecipe.pillTriggerSelected", {
            name: getArtRecipeShortName(selected, locale),
          })
        : translateArtRecipeCopy(locale, "artRecipe.pillTriggerAuto");
    }
    const activeKey = selected ?? "auto";
    for (const [key, btn] of this.optionButtons) {
      const active = key === activeKey;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-checked", String(active));
    }
  }
}

export function createFastBriefBar(options: FastBriefBarOptions): FastBriefBarController {
  return new FastBriefBarController(options);
}
