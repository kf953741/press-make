import {
  ART_RECIPE_FAMILY_IDS,
  ART_RECIPE_PRESETS,
  resolveArtRecipeForPrompt,
  type ArtRecipeFamilyId,
} from "@pressmake/protocol";
import type { FastFirstPlayablePlanResponse, PressMakeDesktopBridge } from "../types.js";

export const CREATION_LANE_LABELS: Readonly<
  Record<FastFirstPlayablePlanResponse["creationLane"], string>
> = {
  capability_composition: "能力包组合",
  hybrid_new_rules: "混合新规则",
  brand_new_rules: "全新自研规则",
};

export const CAPABILITY_PACK_LABELS: Readonly<Record<string, string>> = {
  "action-driving": "动作驾驶",
  "tactile-object-studio": "静物手作",
  "rule-puzzle-mechanics": "机关解谜",
};

export const ART_RECIPE_SHORT_NAMES: Readonly<Record<ArtRecipeFamilyId, string>> = {
  "sunlit-craft-ceramic": "温润陶艺手作",
  "kinetic-arcade-coastal": "明快动感街机",
  "tactile-clockwork-diorama": "精致微缩机关盒",
  "atmospheric-twilight-noir": "氛围暮光剪影",
};

export interface FastBriefBarOptions {
  readonly container: HTMLElement | null;
  readonly desktop: Pick<PressMakeDesktopBridge, "planFastFirstPlayable">;
  readonly inputEl?: HTMLInputElement | HTMLTextAreaElement | null;
  readonly debounceMs?: number;
  readonly onSelectRecipeFamily?: (family: ArtRecipeFamilyId) => void;
  readonly onPlanReady?: (plan: FastFirstPlayablePlanResponse) => void;
}

/**
 * Pure protocol-level deterministic fallback used when the desktop bridge does not expose
 * `planFastFirstPlayable` (e.g. legacy mock fixtures or isolated renderer unit tests).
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
        : "识别为原创自研规则，直接按受控行为模块进入快速首玩。",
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
          `统一视觉家族：${ART_RECIPE_SHORT_NAMES[recipe.family]}`,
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

export class FastBriefBarController {
  private lastPlan: FastFirstPlayablePlanResponse | null = null;
  private selectedRecipeOverride: ArtRecipeFamilyId | null = null;
  private lastPrompt = "";
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private reqSeq = 0;
  private scopeExpanded = false;
  private readonly inputHandler: (() => void) | null = null;
  private readonly blurOrResetHandler: (() => void) | null = null;

  constructor(private readonly opts: FastBriefBarOptions) {
    if (opts.inputEl) {
      this.inputHandler = () => {
        const text = opts.inputEl?.value ?? "";
        this.scheduleUpdate(text);
      };
      this.blurOrResetHandler = () => {
        if ((opts.inputEl?.value ?? "").trim().length < 3) {
          this.clear();
        }
      };
      opts.inputEl.addEventListener("input", this.inputHandler);
      opts.inputEl.addEventListener("change", this.blurOrResetHandler);
    }
  }

  syncWithInput(): void {
    if (!this.opts.inputEl) return;
    if (this.opts.inputEl.value.trim().length < 3) {
      this.clear();
    }
  }

  getLastPlan(): FastFirstPlayablePlanResponse | null {
    return this.lastPlan;
  }

  getSelectedRecipeFamily(): ArtRecipeFamilyId | null {
    return this.selectedRecipeOverride ?? this.lastPlan?.artRecipeFamily ?? null;
  }

  clear(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.reqSeq += 1;
    this.lastPrompt = "";
    this.lastPlan = null;
    this.selectedRecipeOverride = null;
    this.scopeExpanded = false;
    const root = this.opts.container;
    if (root) {
      root.classList.add("hidden");
      root.replaceChildren();
    }
  }

  dispose(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.opts.inputEl && this.inputHandler) {
      this.opts.inputEl.removeEventListener("input", this.inputHandler);
    }
    if (this.opts.inputEl && this.blurOrResetHandler) {
      this.opts.inputEl.removeEventListener("change", this.blurOrResetHandler);
    }
  }

  scheduleUpdate(rawPrompt: string): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    const trimmed = rawPrompt.trim();
    if (trimmed.length < 3) {
      this.clear();
      return;
    }
    const delay = this.opts.debounceMs ?? 120;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      const liveText = this.opts.inputEl ? this.opts.inputEl.value.trim() : trimmed;
      if (liveText.length < 3) {
        this.clear();
        return;
      }
      void this.updateForPrompt(liveText);
    }, delay);
  }

  async updateForPrompt(rawPrompt: string): Promise<FastFirstPlayablePlanResponse | null> {
    const trimmed = rawPrompt.trim();
    if (trimmed.length < 3) {
      this.clear();
      return null;
    }
    if (this.opts.inputEl && this.opts.inputEl.value.trim() !== trimmed) {
      if (this.opts.inputEl.value.trim().length < 3) {
        this.clear();
        return null;
      }
    }
    if (trimmed !== this.lastPrompt) {
      this.lastPrompt = trimmed;
    }
    const seq = ++this.reqSeq;
    let plan: FastFirstPlayablePlanResponse;
    try {
      if (typeof this.opts.desktop.planFastFirstPlayable === "function") {
        plan = await this.opts.desktop.planFastFirstPlayable({
          prompt: trimmed,
          ...(this.selectedRecipeOverride
            ? { preferredArtRecipeFamily: this.selectedRecipeOverride }
            : {}),
        });
      } else {
        plan = buildLocalFallbackFastPlan(trimmed, this.selectedRecipeOverride ?? undefined);
      }
    } catch {
      plan = buildLocalFallbackFastPlan(trimmed, this.selectedRecipeOverride ?? undefined);
    }
    if (seq !== this.reqSeq) return this.lastPlan;
    if (this.opts.inputEl && this.opts.inputEl.value.trim().length < 3) {
      this.clear();
      return null;
    }
    this.lastPlan = plan;
    this.render(plan);
    this.opts.onPlanReady?.(plan);
    return plan;
  }

  selectRecipeFamily(family: ArtRecipeFamilyId): void {
    this.selectedRecipeOverride = family;
    this.opts.onSelectRecipeFamily?.(family);
    if (this.lastPrompt.length >= 3) {
      void this.updateForPrompt(this.lastPrompt);
    } else if (this.lastPlan) {
      const recipe = ART_RECIPE_PRESETS[family];
      this.lastPlan = { ...this.lastPlan, artRecipeFamily: family, artRecipe: recipe };
      this.render(this.lastPlan);
    }
  }

  private render(plan: FastFirstPlayablePlanResponse): void {
    const root = this.opts.container;
    if (!root) return;
    root.classList.remove("hidden");
    root.replaceChildren();

    const bar = document.createElement("div");
    bar.className = "pm-fast-brief-inner";
    bar.dataset.creationLane = plan.creationLane;
    bar.dataset.artRecipeFamily = plan.artRecipeFamily;

    const topRow = document.createElement("div");
    topRow.className = "pm-fast-brief-row";

    // Lane + capability pack badge
    const laneWrap = document.createElement("div");
    laneWrap.className = "pm-fast-brief-badges";

    const laneChip = document.createElement("span");
    laneChip.className = "pm-studio-pill pm-studio-pill-lane";
    laneChip.textContent = CREATION_LANE_LABELS[plan.creationLane];
    laneChip.title = plan.laneReason;
    laneWrap.appendChild(laneChip);

    for (const packId of plan.matchedCapabilityPacks) {
      const packChip = document.createElement("span");
      packChip.className = "pm-studio-pill pm-studio-pill-pack";
      packChip.textContent = CAPABILITY_PACK_LABELS[packId] ?? packId;
      laneWrap.appendChild(packChip);
    }

    const reqCount = plan.intentRecord.explicitRequirements.length;
    const deferredCount = plan.intentRecord.explicitRequirements.filter(
      (r) => !r.deliveredInFirstPlayable,
    ).length;
    const reqChip = document.createElement("span");
    reqChip.className = "pm-studio-pill pm-studio-pill-req";
    reqChip.dataset.explicitCount = String(reqCount);
    reqChip.textContent =
      deferredCount > 0
        ? `保真 ${reqCount} 条需求（${deferredCount} 条后续扩展）`
        : `保真 ${reqCount} 条显式需求`;
    laneWrap.appendChild(reqChip);

    topRow.appendChild(laneWrap);

    // Inline 4-family quick art recipe picker (zero modal questionnaires)
    const familyGroup = document.createElement("div");
    familyGroup.className = "pm-fast-brief-families";
    familyGroup.setAttribute("role", "radiogroup");
    familyGroup.setAttribute("aria-label", "快速微调视觉家族");

    for (const familyId of ART_RECIPE_FAMILY_IDS) {
      const preset = ART_RECIPE_PRESETS[familyId];
      const active = plan.artRecipeFamily === familyId;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `pm-fast-brief-family-chip${active ? " is-active" : ""}`;
      btn.dataset.briefRecipe = familyId;
      btn.setAttribute("aria-pressed", String(active));
      btn.title = `${ART_RECIPE_SHORT_NAMES[familyId]}：${preset.summary}`;

      const dot = document.createElement("span");
      dot.className = "pm-swatch-dot";
      dot.style.background = `linear-gradient(135deg, ${preset.palette.primary}, ${preset.palette.accent})`;
      const label = document.createElement("span");
      label.textContent = ART_RECIPE_SHORT_NAMES[familyId];
      btn.append(dot, label);
      btn.addEventListener("click", () => this.selectRecipeFamily(familyId));
      familyGroup.appendChild(btn);
    }

    topRow.appendChild(familyGroup);
    bar.appendChild(topRow);

    // Collapsible First-Playable Scope vs Follow-up Expansion
    const details = document.createElement("details");
    details.className = "pm-fast-brief-scope";
    details.open = this.scopeExpanded;
    details.addEventListener("toggle", () => {
      this.scopeExpanded = details.open;
    });

    const summary = document.createElement("summary");
    summary.className = "pm-fast-brief-scope-summary";
    const summaryLeft = document.createElement("span");
    summaryLeft.textContent = plan.intentRecord.stagedDelivery.hasDeferredExplicitScope
      ? "首版范围 vs 后续扩展（含分阶段保留需求）"
      : "首版范围 vs 后续扩展";
    const summaryRight = document.createElement("span");
    summaryRight.className = "pm-fast-brief-async-tag";
    summaryRight.textContent = "直出首玩 · 长文档异步补全";
    summary.append(summaryLeft, summaryRight);
    details.appendChild(summary);

    const scopeBody = document.createElement("div");
    scopeBody.className = "pm-fast-brief-scope-body";

    const firstCol = document.createElement("div");
    firstCol.className = "pm-fast-brief-col";
    const firstTitle = document.createElement("strong");
    firstTitle.textContent = "首版直出范围";
    const firstDesc = document.createElement("p");
    firstDesc.textContent = plan.intentRecord.firstPlayableScope.summary;
    const reqList = document.createElement("ul");
    reqList.className = "pm-fast-brief-list";
    for (const req of plan.intentRecord.explicitRequirements.slice(0, 6)) {
      const li = document.createElement("li");
      const tag = document.createElement("span");
      tag.className = req.deliveredInFirstPlayable
        ? "pm-brief-tag is-first"
        : "pm-brief-tag is-deferred";
      tag.textContent = req.deliveredInFirstPlayable ? "首版" : "后续阶段";
      const txt = document.createElement("span");
      txt.textContent = req.text;
      li.append(tag, txt);
      reqList.appendChild(li);
    }
    firstCol.append(firstTitle, firstDesc, reqList);

    const nextCol = document.createElement("div");
    nextCol.className = "pm-fast-brief-col";
    const nextTitle = document.createElement("strong");
    nextTitle.textContent = "后续扩展与异步补全";
    const nextList = document.createElement("ul");
    nextList.className = "pm-fast-brief-list";
    if (plan.intentRecord.stagedDelivery.deferredPhases.length > 0) {
      for (const phase of plan.intentRecord.stagedDelivery.deferredPhases) {
        const li = document.createElement("li");
        li.textContent = `阶段 ${phase.phase}：${phase.title}`;
        nextList.appendChild(li);
      }
    } else if (plan.intentRecord.followUpSuggestions.length > 0) {
      for (const item of plan.intentRecord.followUpSuggestions.slice(0, 3)) {
        const li = document.createElement("li");
        li.textContent = item;
        nextList.appendChild(li);
      }
    } else {
      const li = document.createElement("li");
      li.textContent = "首玩可玩后可在不破坏主循环的前提下继续扩展关卡与细节素材。";
      nextList.appendChild(li);
    }
    const asyncNote = document.createElement("p");
    asyncNote.className = "pm-studio-muted";
    asyncNote.textContent = plan.deferredAsyncDoc.reason;
    nextCol.append(nextTitle, nextList, asyncNote);

    scopeBody.append(firstCol, nextCol);
    details.appendChild(scopeBody);
    bar.appendChild(details);
    root.appendChild(bar);
  }
}

export function createFastBriefBar(options: FastBriefBarOptions): FastBriefBarController {
  return new FastBriefBarController(options);
}
