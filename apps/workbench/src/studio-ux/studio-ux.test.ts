import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ART_RECIPE_FAMILY_IDS,
  ART_RECIPE_PRESETS,
  readArtRecipePromptPreference,
  resolveArtRecipeForPrompt,
  type ArtRecipeFamilyId,
  type CreatorSessionSnapshot,
  type DispatchEditCommandResponse,
  type EditCommand,
  type FixedVersionSharePayload,
  type PlaytestShareFeedback,
} from "@pressmake/protocol";
import type { WorkbenchLocale } from "../i18n.js";
import { CreatorSessionClient } from "../session/creator-session-client.js";
import type { SingleStageController } from "../stage-controller.js";
import type {
  ExportTargetsGroupedResponse,
  FastFirstPlayablePlanResponse,
  FeelABReplayResponse,
  FourLayerQualificationReportResponse,
  ImportShareFeedbackResponse,
  PressMakeDesktopBridge,
  StudioProjectSnapshot,
} from "../types.js";
import { createArtRecipeSwitcher } from "./art-recipe-switcher.js";
import {
  applyArtRecipePreferenceToPrompt,
  buildLocalFallbackFastPlan,
  createFastBriefBar,
} from "./fast-brief-bar.js";
import { createFeelABPanel } from "./feel-ab-panel.js";
import {
  buildFallbackExportTargetsGrouped,
  buildFallbackQualificationReport,
  renderGroupedExportTargets,
  renderQualificationBadges,
} from "./qualification-badge.js";
import { createShareFeedbackPanel } from "./share-feedback-panel.js";

class FakeClassList {
  private readonly classes = new Set<string>();
  constructor(private readonly sync?: (cls: string) => void) {}
  add(...tokens: string[]): void {
    for (const t of tokens) if (t) this.classes.add(t);
    this.flush();
  }
  remove(...tokens: string[]): void {
    for (const t of tokens) this.classes.delete(t);
    this.flush();
  }
  toggle(token: string, force?: boolean): boolean {
    const next = force !== undefined ? force : !this.classes.has(token);
    if (next) this.classes.add(token);
    else this.classes.delete(token);
    this.flush();
    return next;
  }
  contains(token: string): boolean {
    return this.classes.has(token);
  }
  setFromString(raw: string): void {
    this.classes.clear();
    for (const part of raw.split(/\s+/)) if (part) this.classes.add(part);
  }
  toString(): string {
    return [...this.classes].join(" ");
  }
  private flush(): void {
    this.sync?.(this.toString());
  }
}

class FakeElement {
  readonly tagName: string;
  id = "";
  private _className = "";
  readonly classList: FakeClassList;
  textContent: string | null = "";
  title = "";
  type = "";
  value = "";
  placeholder = "";
  src = "";
  alt = "";
  min = "";
  max = "";
  step = "";
  rows = 0;
  readOnly = false;
  disabled = false;
  selected = false;
  open = false;
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string | undefined> = {};
  readonly attrs = new Map<string, string>();
  readonly children: FakeElement[] = [];
  private readonly listeners = new Map<string, Array<(ev?: unknown) => void>>();

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    this.classList = new FakeClassList((cls) => {
      this._className = cls;
    });
  }

  get className(): string {
    return this._className;
  }

  set className(val: string) {
    this._className = val;
    this.classList.setFromString(val);
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === "id") this.id = value;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }

  appendChild(node: FakeElement): FakeElement {
    this.children.push(node);
    return node;
  }

  replaceChildren(...nodes: FakeElement[]): void {
    this.children.length = 0;
    this.children.push(...nodes);
  }

  addEventListener(type: string, fn: (ev?: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (ev?: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatch(type: string, ev?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  click(): void {
    if (this.disabled) return;
    this.dispatch("click");
  }

  focus(): void {
    // no-op
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    for (const child of this.children) {
      if (child.contains(target)) return true;
    }
    return false;
  }

  findAll(predicate: (node: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      if (predicate(node)) out.push(node);
      for (const child of node.children) visit(child);
    };
    visit(this);
    return out;
  }

  allText(): string {
    const parts: string[] = [];
    const visit = (node: FakeElement) => {
      if (node.textContent) parts.push(node.textContent);
      for (const child of node.children) visit(child);
    };
    visit(this);
    return parts.join(" ");
  }
}

function makeProjectSnapshot(): StudioProjectSnapshot {
  return {
    projectSessionId: "sess-ux-1",
    project: {
      projectId: "proj-ux-1",
      name: "Coastal Kart",
      engineId: "three-3d",
      skeletonId: "skyward-drift",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    workspaceDir: "/workspace/coastal-kart",
    pointers: {
      previewRev: 1,
      casVersion: 1,
      workerEpoch: 1,
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    syncState: { syncedCasVersion: 1, pendingSyncSourceRev: null },
    bootstrapState: "ready",
    config: {
      schemaVersion: 1,
      specs: [
        {
          key: "steerResponsiveness",
          label: "转向灵敏度",
          type: "number",
          min: 0.5,
          max: 4.0,
          step: 0.1,
          defaultValue: 1.8,
          unit: "x",
          category: "feel",
        },
      ],
      values: { steerResponsiveness: 1.8 },
    },
    assetsManifest: null,
    constraints: null,
    preview: null,
    revisions: [
      {
        revision: 1,
        parentRevision: null,
        projectId: "proj-ux-1",
        commandId: "cmd-1",
        sourceRev: "a".repeat(64),
        artifactDigestHex: "b".repeat(64),
        artifactDigestLabel: "bbbbbbbbbbbb",
        evidenceId: "ev-1",
        piActiveLeafId: null,
        summary: "v1 playable",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    busyByOtherProcess: false,
    needsRepair: false,
    activeTurn: null,
    costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalCostUsd: 0 },
  } as unknown as StudioProjectSnapshot;
}

function makeCreatorSnap(overrides?: Partial<CreatorSessionSnapshot>): CreatorSessionSnapshot {
  return {
    projectId: "proj-ux-1",
    projectSessionId: "sess-ux-1",
    projectSessionEpoch: 2,
    documentRevision: 1,
    activeRuntimeRevision: 1,
    lastStageAckRevision: 1,
    dirty: false,
    canUndo: false,
    canRedo: false,
    undoCount: 0,
    redoCount: 0,
    lastCheckpointId: "chk-v1-abc",
    documentView: {
      schemaVersion: 1,
      projectId: "proj-ux-1",
      engineId: "three-3d",
      skeletonId: "skyward-drift",
      documentRevision: 1,
      specs: [
        {
          key: "steerResponsiveness",
          label: "转向灵敏度",
          type: "number",
          min: 0.5,
          max: 4.0,
          step: 0.1,
          defaultValue: 1.8,
          unit: "x",
          category: "feel",
        },
      ],
      values: { steerResponsiveness: 1.8 },
      entities: [
        {
          entityId: "hero-kart",
          sceneId: "track-1",
          label: "主角卡丁车",
          kind: "vehicle",
          tuningKeys: ["steerResponsiveness"],
          assetSlotId: null,
          editableProps: [
            { key: "color", label: "车身主色", group: "material", type: "color", defaultValue: "#2563eb", applyPolicy: "live" },
          ],
          props: { color: "#2563eb" },
        },
        {
          entityId: "world-art-recipe",
          sceneId: "main",
          label: "视觉家族 (ArtRecipe)",
          kind: "art_recipe",
          tuningKeys: [],
          assetSlotId: null,
          editableProps: [
            {
              key: "artRecipeId",
              label: "视觉家族",
              group: "material",
              type: "string",
              options: [...ART_RECIPE_FAMILY_IDS],
              defaultValue: "kinetic-arcade-coastal",
              applyPolicy: "live",
            },
          ],
          props: { artRecipeId: "kinetic-arcade-coastal" },
        },
      ],
      assetSlots: [],
      cameraEntityId: "main-camera",
    },
    ...overrides,
  };
}

describe("Workbench Phase 2/3 Modular Studio UX", () => {
  const docListeners = new Map<string, Array<(ev?: unknown) => void>>();

  beforeEach(() => {
    docListeners.clear();
    vi.stubGlobal("document", {
      createElement: (tag: string) => new FakeElement(tag),
      addEventListener: (type: string, fn: (ev?: unknown) => void) => {
        const list = docListeners.get(type) ?? [];
        list.push(fn);
        docListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: (ev?: unknown) => void) => {
        const list = docListeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("1. Calm Art Style pill selector mounts once with plain-language options, zero typing flicker, and clean prompt binding", () => {
    const container = new FakeElement("div");
    const input = new FakeElement("textarea");
    const planSpy = vi.fn();
    const onSelect = vi.fn();
    const pill = createFastBriefBar({
      container: container as unknown as HTMLElement,
      inputEl: input as unknown as HTMLTextAreaElement,
      desktop: { planFastFirstPlayable: planSpy },
      placement: "composer",
      onSelectRecipeFamily: onSelect,
    });

    const trigger = container.findAll((n) => n.dataset.artPillTrigger === "true")[0]!;
    const menu = container.findAll((n) => n.classList.contains("pm-art-pill-menu"))[0]!;
    expect(trigger.allText()).toContain("画风：自动");
    expect(menu.classList.contains("hidden")).toBe(true);

    // Typing causes zero DOM rebuilds, zero planning RPCs, and zero internal engineering jargon
    input.value = "做一个漂移赛车游戏";
    input.dispatch("input");
    input.value = "做一个漂移赛车游戏，不要弹窗";
    input.dispatch("input");
    expect(planSpy).not.toHaveBeenCalled();
    expect(container.findAll((n) => n.dataset.artPillTrigger === "true")[0]).toBe(trigger);

    const allText = container.allText();
    expect(allText).not.toContain("全新自研规则");
    expect(allText).not.toContain("能力包组合");
    expect(allText).not.toContain("显式需求");
    expect(allText).not.toContain("首版范围 vs 后续扩展");
    expect(allText).not.toContain("创作前规划");
    expect(allText).toContain("自动匹配");
    expect(allText).toContain("温暖粘土");
    expect(allText).toContain("明快卡通");
    expect(allText).toContain("精致微缩");
    expect(allText).toContain("暮光氛围");

    // Open menu -> select 暮光氛围 -> updates pill without mutating live input text
    trigger.click();
    expect(pill.isMenuOpen()).toBe(true);
    expect(menu.classList.contains("hidden")).toBe(false);

    const noirBtn = container.findAll((n) => n.dataset.briefRecipe === "atmospheric-twilight-noir")[0]!;
    noirBtn.click();
    expect(pill.getSelectedRecipeFamily()).toBe("atmospheric-twilight-noir");
    expect(pill.isMenuOpen()).toBe(false);
    expect(trigger.allText()).toContain("画风：暮光氛围");
    expect(input.value).toBe("做一个漂移赛车游戏，不要弹窗");
    expect(onSelect).toHaveBeenLastCalledWith("atmospheric-twilight-noir");
    expect(pill.decoratePrompt(input.value)).toBe("做一个漂移赛车游戏，不要弹窗；画风：暮光氛围。");

    // Open menu and close via Escape & outside pointerdown
    trigger.click();
    expect(pill.isMenuOpen()).toBe(true);
    for (const fn of docListeners.get("keydown") ?? []) fn({ key: "Escape", preventDefault: vi.fn() });
    expect(pill.isMenuOpen()).toBe(false);

    trigger.click();
    expect(pill.isMenuOpen()).toBe(true);
    for (const fn of docListeners.get("pointerdown") ?? []) fn({ target: new FakeElement("div") });
    expect(pill.isMenuOpen()).toBe(false);

    // Switch back to 自动匹配 clears preference
    trigger.click();
    const autoBtn = container.findAll((n) => n.dataset.briefRecipe === "auto")[0]!;
    autoBtn.click();
    expect(pill.getSelectedRecipeFamily()).toBeNull();
    expect(trigger.allText()).toContain("画风：自动");
    expect(pill.decoratePrompt("做一个漂移赛车游戏")).toBe("做一个漂移赛车游戏");
    expect(applyArtRecipePreferenceToPrompt("旧文本；画风：手绘水彩。", null)).toBe("旧文本；画风：手绘水彩。");
    expect(applyArtRecipePreferenceToPrompt("旧文本；画风：手绘水彩。", "atmospheric-twilight-noir"))
      .toBe("旧文本；画风：手绘水彩。；画风：暮光氛围。");

    // Deterministic fallback plan helper still works cleanly for silent director routing
    const fallback = buildLocalFallbackFastPlan("做一款海边卡丁车漂移竞速，包含 6 条赛道，不要微交易");
    expect(fallback.artRecipeFamily).toBe("kinetic-arcade-coastal");
    expect(fallback.intentRecord.explicitRequirements.length).toBeGreaterThanOrEqual(3);

    pill.dispose();
  });

  it("2. ArtRecipeSwitcher renders 4 curated visual family cards with swatches, applies via EditCommand, and supports undo", async () => {
    const container = new FakeElement("section");
    let currentSnap = makeCreatorSnap();
    const projectSnap = makeProjectSnapshot();
    const stageApplied: Array<{ recipeId: string; rev?: number }> = [];

    const desktop = {
      getCreatorSessionState: vi.fn(async () => currentSnap),
      dispatchEditCommand: vi.fn(),
      listArtRecipes: vi.fn(async () => ({
        defaultFamilyId: "sunlit-craft-ceramic" as const,
        recipes: ART_RECIPE_FAMILY_IDS.map((id) => ART_RECIPE_PRESETS[id]),
      })),
      applyArtRecipe: vi.fn(async ({ recipeId }: { recipeId: ArtRecipeFamilyId }) => {
        const recipe = ART_RECIPE_PRESETS[recipeId];
        const nextRev = currentSnap.documentRevision + 1;
        currentSnap = makeCreatorSnap({
          documentRevision: nextRev,
          dirty: true,
          canUndo: true,
          undoCount: 1,
          documentView: {
            ...currentSnap.documentView,
            documentRevision: nextRev,
            entities: currentSnap.documentView.entities.map((e) =>
              e.entityId === "world-art-recipe"
                ? { ...e, props: { ...e.props, artRecipeId: recipeId } }
                : e,
            ),
          },
        });
        return {
          result: {
            status: "accepted" as const,
            operationId: "op-art-1",
            normalizedPatch: { artRecipeId: recipeId },
            impactScope: "object_prop" as const,
            documentRevision: nextRev,
            requiresBuild: false,
            applyPolicy: "live" as const,
          },
          snapshot: currentSnap,
          recipe,
          runtimeBinding: {} as never,
          entityId: "world-art-recipe" as const,
        };
      }),
      undoEditCommand: vi.fn(async () => {
        const nextRev = currentSnap.documentRevision + 1;
        currentSnap = makeCreatorSnap({
          documentRevision: nextRev,
          dirty: false,
          canUndo: false,
          canRedo: true,
          undoCount: 0,
          redoCount: 1,
        });
        const appliedCommand: EditCommand = {
          operationId: "undo-art-1",
          projectSessionEpoch: 2,
          expectedDocumentRevision: nextRev - 1,
          target: { kind: "material", entityId: "world-art-recipe" },
          patch: { artRecipeId: "kinetic-arcade-coastal" },
          applyPolicy: "live",
          source: "undo_redo",
        };
        return {
          result: {
            status: "accepted" as const,
            operationId: "undo-art-1",
            normalizedPatch: { artRecipeId: "kinetic-arcade-coastal" },
            impactScope: "object_prop" as const,
            documentRevision: nextRev,
            requiresBuild: false,
            applyPolicy: "live" as const,
          },
          snapshot: currentSnap,
          appliedCommand,
        };
      }),
      ackStageRevision: vi.fn(async (req) => ({
        accepted: true,
        ack: { ok: true, appliedRevision: req.appliedRevision, appliedProps: {}, applyPolicy: "live" as const },
        snapshot: currentSnap,
      })),
    } as unknown as PressMakeDesktopBridge;

    const stage = {
      getBridgeMode: () => "connected",
      bridge: {
        patchObject: vi.fn(async (entityId: string, patch: Record<string, string>, opts?: { documentRevision?: number }) => {
          expect(entityId).toBe("world-art-recipe");
          const recipeId = patch.artRecipeId!;
          stageApplied.push({ recipeId, ...(opts?.documentRevision !== undefined ? { rev: opts.documentRevision } : {}) });
          return {
            ok: true,
            objectId: "world-art-recipe",
            appliedKeys: ["artRecipeId"],
            rejectedKeys: [],
            props: { artRecipeId: recipeId },
            appliedRevision: opts?.documentRevision ?? 2,
            applyPolicy: "live" as const,
            ack: {
              ok: true,
              appliedRevision: opts?.documentRevision ?? 2,
              entityId: "world-art-recipe",
              appliedProps: { artRecipeId: recipeId },
              applyPolicy: "live" as const,
            },
          };
        }),
      },
    } as unknown as SingleStageController;

    const creatorSession = new CreatorSessionClient({
      desktop,
      stage,
      getProjectSnapshot: () => projectSnap,
    });
    await creatorSession.syncFromProject(projectSnap);

    const switcher = createArtRecipeSwitcher({
      container: container as unknown as HTMLElement,
      desktop,
      creatorSession,
      stage,
      getProjectSnapshot: () => projectSnap,
    });
    await switcher.loadCatalog();

    const cards = container.findAll((n) => Boolean(n.dataset.artRecipeId));
    expect(cards).toHaveLength(4);
    expect(cards.map((c) => c.dataset.artRecipeId)).toEqual([...ART_RECIPE_FAMILY_IDS]);
    expect(container.findAll((n) => n.className === "pm-art-swatch")).toHaveLength(12);
    const barText = container.allText();
    expect(barText).toContain("画风");
    expect(barText).toContain("温暖粘土");
    expect(barText).toContain("明快卡通");
    expect(barText).toContain("精致微缩");
    expect(barText).toContain("暮光氛围");
    expect(barText).not.toContain("ArtRecipe");
    expect(barText).not.toContain("温润陶艺手作");

    // Switch to sunlit-craft-ceramic
    const ceramicCard = cards.find((c) => c.dataset.artRecipeId === "sunlit-craft-ceramic")!;
    ceramicCard.click();
    await vi.waitFor(() => expect(switcher.getActiveFamilyId()).toBe("sunlit-craft-ceramic"));
    expect(desktop.applyArtRecipe).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "proj-ux-1", recipeId: "sunlit-craft-ceramic" }),
    );
    await vi.waitFor(() => expect(stageApplied.map((a) => a.recipeId)).toEqual(["sunlit-craft-ceramic"]));
    expect(creatorSession.canUndoDraft()).toBe(true);

    // Undo restores kinetic-arcade-coastal!
    const undoBtn = container.findAll((n) => n.dataset.artAction === "undo")[0]!;
    expect(undoBtn.disabled).toBe(false);
    undoBtn.click();
    await vi.waitFor(() => expect(switcher.getActiveFamilyId()).toBe("kinetic-arcade-coastal"));
    expect(desktop.undoEditCommand).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(stageApplied.map((a) => a.recipeId)).toEqual([
      "sunlit-craft-ceramic", "kinetic-arcade-coastal",
    ]));
  });

  it("2b. FastBriefBar and ArtRecipeSwitcher localize cleanly between zh-CN and en-US with English Style suffix parsing", async () => {
    let locale: WorkbenchLocale = "en-US";
    const pillContainer = new FakeElement("div");
    const pill = createFastBriefBar({
      container: pillContainer as unknown as HTMLElement,
      placement: "welcome",
      getLocale: () => locale,
    });

    const trigger = pillContainer.findAll((n) => n.dataset.artPillTrigger === "true")[0]!;
    const menu = pillContainer.findAll((n) => n.classList.contains("pm-art-pill-menu"))[0]!;
    expect(trigger.allText()).toContain("Style: Auto");
    expect(trigger.title).toContain("Choose art style");
    expect(menu.getAttribute("aria-label")).toBe("Select art style");
    const enMenuText = pillContainer.allText();
    expect(enMenuText).toContain("Auto Match");
    expect(enMenuText).toContain("Match style to your game idea");
    expect(enMenuText).toContain("Warm Clay");
    expect(enMenuText).toContain("Bright Arcade");
    expect(enMenuText).toContain("Miniature Craft");
    expect(enMenuText).toContain("Twilight Noir");
    expect(enMenuText).not.toMatch(/[\u4e00-\u9fff]/u);

    const clayBtn = pillContainer.findAll((n) => n.dataset.briefRecipe === "sunlit-craft-ceramic")[0]!;
    clayBtn.click();
    expect(trigger.allText()).toContain("Style: Warm Clay");
    const decoratedEn = pill.decoratePrompt("Make a harbor boat game");
    expect(decoratedEn).toBe("Make a harbor boat game; Style: Warm Clay.");
    expect(readArtRecipePromptPreference(decoratedEn)).toEqual({
      family: "sunlit-craft-ceramic",
      brief: "Make a harbor boat game",
    });
    expect(resolveArtRecipeForPrompt(decoratedEn).family).toBe("sunlit-craft-ceramic");
    expect(applyArtRecipePreferenceToPrompt("Make a drift game", "kinetic-arcade-coastal", "en-US")).toBe(
      "Make a drift game; Style: Bright Arcade.",
    );

    // Live locale switch en-US -> zh-CN -> en-US updates pill in place without losing selected recipe or DOM identity
    locale = "zh-CN";
    pill.refreshLocale();
    expect(pillContainer.findAll((n) => n.dataset.artPillTrigger === "true")[0]).toBe(trigger);
    expect(trigger.allText()).toContain("画风：温暖粘土");
    expect(pillContainer.allText()).toContain("自动匹配");
    expect(pill.decoratePrompt("做一个赛车游戏")).toBe("做一个赛车游戏；画风：温暖粘土。");

    locale = "en-US";
    pill.refreshLocale();
    expect(trigger.allText()).toContain("Style: Warm Clay");
    pill.dispose();

    // ArtRecipeSwitcher renders localized cards, Original button, Undo/Redo, and status pill in en-US and re-renders on switch
    const switcherContainer = new FakeElement("section");
    const projectSnap = makeProjectSnapshot();
    const baseSnap = makeCreatorSnap();
    let currentSnap: CreatorSessionSnapshot = {
      ...baseSnap,
      documentView: {
        ...baseSnap.documentView,
        entities: baseSnap.documentView.entities.map((e) =>
          e.entityId === "world-art-recipe"
            ? {
                ...e,
                editableProps: [
                  {
                    key: "artRecipeId",
                    label: "Art Style",
                    group: "material",
                    type: "string",
                    options: ["original", ...ART_RECIPE_FAMILY_IDS],
                    defaultValue: "kinetic-arcade-coastal",
                    applyPolicy: "live",
                  },
                ],
              }
            : e,
        ),
      },
    };
    const desktop = {
      getCreatorSessionState: vi.fn(async () => currentSnap),
      dispatchEditCommand: vi.fn(),
      listArtRecipes: vi.fn(async () => ({
        defaultFamilyId: "sunlit-craft-ceramic" as const,
        recipes: ART_RECIPE_FAMILY_IDS.map((id) => ART_RECIPE_PRESETS[id]),
      })),
      applyArtRecipe: vi.fn(async ({ recipeId }: { recipeId: ArtRecipeFamilyId }) => {
        const recipe = ART_RECIPE_PRESETS[recipeId];
        const nextRev = currentSnap.documentRevision + 1;
        currentSnap = {
          ...currentSnap,
          documentRevision: nextRev,
          dirty: true,
          canUndo: true,
          undoCount: 1,
          documentView: {
            ...currentSnap.documentView,
            documentRevision: nextRev,
            entities: currentSnap.documentView.entities.map((e) =>
              e.entityId === "world-art-recipe"
                ? { ...e, props: { ...e.props, artRecipeId: recipeId } }
                : e,
            ),
          },
        };
        return {
          result: {
            status: "accepted" as const,
            operationId: "op-art-en-1",
            normalizedPatch: { artRecipeId: recipeId },
            impactScope: "object_prop" as const,
            documentRevision: nextRev,
            requiresBuild: false,
            applyPolicy: "live" as const,
          },
          snapshot: currentSnap,
          recipe,
          runtimeBinding: {} as never,
          entityId: "world-art-recipe" as const,
        };
      }),
      ackStageRevision: vi.fn(async (req) => ({
        accepted: true,
        ack: { ok: true, appliedRevision: req.appliedRevision, appliedProps: {}, applyPolicy: "live" as const },
        snapshot: currentSnap,
      })),
    } as unknown as PressMakeDesktopBridge;

    const stage = {
      getBridgeMode: () => "connected",
      bridge: {
        patchObject: vi.fn(
          async (
            _entityId: string,
            patch: Record<string, string>,
            opts?: { documentRevision?: number; operationId?: string },
          ) => ({
            ok: true,
            objectId: "world-art-recipe",
            appliedKeys: ["artRecipeId"],
            rejectedKeys: [],
            props: { artRecipeId: patch.artRecipeId! },
            appliedRevision: opts?.documentRevision ?? 2,
            applyPolicy: "live" as const,
            ack: {
              ok: true,
              appliedRevision: opts?.documentRevision ?? 2,
              ...(opts?.operationId ? { operationId: opts.operationId } : {}),
              entityId: "world-art-recipe",
              appliedProps: { artRecipeId: patch.artRecipeId! },
              applyPolicy: "live" as const,
            },
          }),
        ),
      },
    } as unknown as SingleStageController;

    const creatorSession = new CreatorSessionClient({
      desktop,
      stage,
      getProjectSnapshot: () => projectSnap,
    });
    await creatorSession.syncFromProject(projectSnap);

    const switcher = createArtRecipeSwitcher({
      container: switcherContainer as unknown as HTMLElement,
      desktop,
      creatorSession,
      stage,
      getProjectSnapshot: () => projectSnap,
      getLocale: () => locale,
    });
    await switcher.loadCatalog();

    const enSwitcherText = switcherContainer.allText();
    expect(enSwitcherText).toContain("Style");
    expect(enSwitcherText).toContain("Warm Clay");
    expect(enSwitcherText).toContain("Bright Arcade");
    expect(enSwitcherText).toContain("Miniature Craft");
    expect(enSwitcherText).toContain("Twilight Noir");
    expect(enSwitcherText).toContain("Original");
    expect(enSwitcherText).toContain("Undo");
    expect(enSwitcherText).toContain("Redo");
    expect(enSwitcherText).not.toMatch(/[\u4e00-\u9fff]/u);

    const noirCard = switcherContainer.findAll((n) => n.dataset.artRecipeId === "atmospheric-twilight-noir")[0]!;
    noirCard.click();
    await vi.waitFor(() => expect(switcherContainer.allText()).toContain("Applied · ⌘Z to undo"));

    locale = "zh-CN";
    switcher.refreshLocale();
    const zhSwitcherText = switcherContainer.allText();
    expect(zhSwitcherText).toContain("画风");
    expect(zhSwitcherText).toContain("温暖粘土");
    expect(zhSwitcherText).toContain("原始画风");
    expect(zhSwitcherText).toContain("撤销");
    expect(zhSwitcherText).toContain("重做");
    expect(zhSwitcherText).toContain("已切换 · ⌘Z 可撤销");

    switcher.dispose();
  });

  it("3. FeelABPanel runs zero-wall-clock replay from fixed bookmark and adopts variant B via EditCommand", async () => {
    const container = new FakeElement("section");
    let currentSnap = makeCreatorSnap();
    const projectSnap = makeProjectSnapshot();
    const replayMock: FeelABReplayResponse = {
      projectId: "proj-ux-1",
      bookmarkId: "bm-core-action",
      bookmarkLabel: "核心动作主片段",
      capabilityPack: "action-driving",
      seed: 101,
      totalTicks: 110,
      wallClockMs: 2.4,
      deterministic: true,
      variantA: { steerResponsiveness: 1.8 },
      variantB: { steerResponsiveness: 2.4 },
      metrics: [
        { key: "meanTurnRadiusMeters", labelZh: "平均过弯半径", unit: "m", valueA: 12.4, valueB: 9.8, delta: -2.6, betterDirection: "lower" },
        { key: "brakingDistanceMeters", labelZh: "制动距离", unit: "m", valueA: 8.1, valueB: 7.9, delta: -0.2, betterDirection: "lower" },
      ],
      summaryZh: "已从固定书签完成 110 步无墙钟重放，检测到 2 项手感指标变化。",
    };

    const dispatched: unknown[] = [];
    const desktop = {
      getCreatorSessionState: vi.fn(async () => currentSnap),
      dispatchEditCommand: vi.fn(async ({ command }): Promise<DispatchEditCommandResponse> => {
        dispatched.push(command);
        currentSnap = makeCreatorSnap({
          documentRevision: currentSnap.documentRevision + 1,
          dirty: true,
          canUndo: true,
          undoCount: 1,
        });
        return {
          result: {
            status: "accepted",
            operationId: command.operationId,
            normalizedPatch: command.patch,
            impactScope: "declared_param",
            documentRevision: currentSnap.documentRevision,
            requiresBuild: false,
            applyPolicy: "live",
          },
          snapshot: currentSnap,
        };
      }),
      runFeelABReplay: vi.fn(async (req: { variantB: Record<string, number> }) =>
        ({ ...replayMock, variantB: req.variantB })),
    } as unknown as PressMakeDesktopBridge;

    const creatorSession = new CreatorSessionClient({
      desktop,
      stage: { getBridgeMode: () => "disconnected" } as unknown as SingleStageController,
      getProjectSnapshot: () => projectSnap,
    });
    await creatorSession.syncFromProject(projectSnap);

    const panel = createFeelABPanel({
      container: container as unknown as HTMLElement,
      desktop,
      creatorSession,
      getProjectSnapshot: () => projectSnap,
    });
    panel.render();

    const runBtn = container.findAll((n) => n.dataset.feelAction === "run")[0]!;
    runBtn.click();
    await vi.waitFor(() => expect(panel.getLastResult()?.bookmarkId).toBe("bm-core-action"));

    const text = container.allText();
    expect(text).toContain("平均过弯半径");
    expect(text).toContain("-2.6 m");
    expect(text).toContain("制动距离");

    const adoptBtn = container.findAll((n) => n.dataset.feelAction === "adopt")[0]!;
    expect(adoptBtn.disabled).toBe(false);
    adoptBtn.click();
    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    expect(dispatched[0]).toMatchObject({
      target: { kind: "param", key: "steerResponsiveness" },
      source: "slider",
      projectSessionEpoch: 2,
      expectedDocumentRevision: 1,
    });

    await panel.runComparison();
    expect(panel.getLastResult()).not.toBeNull();
    currentSnap = makeCreatorSnap({ documentRevision: currentSnap.documentRevision + 1 });
    await creatorSession.syncFromProject(projectSnap);
    await expect(panel.adoptVariantB()).resolves.toBe(false);
    expect(dispatched).toHaveLength(1);
  });

  it("4. Qualification badges report 4 honest layers without fake 100-score, and grouped exports default-expand 3 core Web targets while collapsing scaffolds", () => {
    const qualContainer = new FakeElement("section");
    const report: FourLayerQualificationReportResponse = buildFallbackQualificationReport(makeProjectSnapshot());
    renderQualificationBadges(qualContainer as unknown as HTMLElement, report, { variant: "detailed" });

    const qualText = qualContainer.allText();
    expect(qualText).toContain("工程可运行");
    expect(qualText).toContain("显式需求");
    expect(qualText).toContain("目标设备");
    expect(qualText).toContain("审美偏好");
    expect(qualText).toContain("待真机验证");
    expect(qualText).toContain("待真人盲评");
    // Must NEVER pretend desktop emulation passed mobile or display fake "100分" ship score!
    expect(qualText).not.toContain("质量 100 分=放行");
    const deviceLayer = qualContainer.findAll((n) => n.dataset.qualLayer === "target_device_budget")[0]!;
    expect(deviceLayer.dataset.qualStatus).toBe("unverified_on_target_device");

    // Grouped export targets
    const exportContainer = new FakeElement("section");
    const grouped: ExportTargetsGroupedResponse = buildFallbackExportTargetsGrouped();
    const coreClicks: string[] = [];
    const extClicks: string[] = [];
    renderGroupedExportTargets(exportContainer as unknown as HTMLElement, grouped, {
      engineId: "three-3d",
      canExportBuilt: true,
      onTriggerCoreTarget: (id) => coreClicks.push(id),
      onSelectExtensionTarget: (id) => extClicks.push(id),
    });

    const coreCards = exportContainer.findAll((n) => Boolean(n.dataset.coreExportId));
    expect(coreCards.map((c) => c.dataset.coreExportId)).toEqual([
      "fixed-link-qr",
      "itch-zip",
      "single-file-html",
    ]);

    const advDetails = exportContainer.findAll((n) => n.id === "export-extensions-details")[0]!;
    expect(advDetails.open).toBe(false); // Collapsed by default!
    const scaffoldTags = advDetails.findAll((n) => n.className === "pm-scaffold-tag");
    expect(scaffoldTags.length).toBeGreaterThanOrEqual(4);
    expect(scaffoldTags.every((t) => t.textContent === "脚手架")).toBe(true);

    coreCards[1]!.click();
    expect(coreClicks).toEqual(["itch-zip"]);
    const wechatChip = advDetails.findAll((n) => n.dataset.extensionTargetId === "wechat-minigame")[0]!;
    wechatChip.click();
    expect(extClicks).toEqual(["wechat-minigame"]);
  });

  it("5. ShareFeedbackPanel generates honest LAN share bundle, imports stateful feedback, locates entity, and dispatches targeted EditCommand fix", async () => {
    const container = new FakeElement("section");
    let currentSnap = makeCreatorSnap();
    let projectSnap = makeProjectSnapshot();
    const sharePayload: FixedVersionSharePayload = {
      schemaVersion: 1,
      shareId: "share-lan-1",
      projectId: "proj-ux-1",
      projectTitle: "Coastal Kart",
      channel: "lan_qr",
      requiresCredentials: false,
      hostingProvider: "lan-preview",
      isPubliclyReachable: false,
      shareCheckpointId: "chk-v1-abc",
      documentRevision: 1,
      artifactDigest: "b".repeat(64),
      shareUrl: "http://192.168.1.9:43210/s/tok/?pm_share_chk=chk-v1-abc",
      qrSvg: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
      targetDeviceProfile: "ios_safari_min",
      honestChannelNotice: "Zero-config LAN QR preview (same Wi-Fi network only; not publicly reachable on the internet).",
      createdAt: "2026-12-01T00:00:00.000Z",
    };

    const feedback: PlaytestShareFeedback = {
      schemaVersion: 1,
      feedbackId: "fb-turn2-1",
      shareId: "share-lan-1",
      shareCheckpointId: "chk-v1-abc",
      artifactDigest: "b".repeat(64),
      sceneId: "track-1",
      entityId: "hero-kart",
      replayBookmark: {
        schemaVersion: 1,
        bookmarkId: "bm-turn-2",
        label: "2号弯入弯",
        milestone: "core_action",
        seed: 101,
        rngState: 99,
        tick: 42,
        elapsedSec: 0.7,
        documentRevision: 1,
        paramValues: { steerResponsiveness: 1.8 },
        entityProps: { "hero-kart": { color: "#2563eb" } },
        moduleSnapshots: {},
      },
      deviceProfile: "ios_safari_min",
      category: "feel_issue",
      note: "2号弯 <em>转向重</em> & 车身颜色偏暗",
      submittedAt: "2026-12-01T00:10:00.000Z",
    };

    const importResp: ImportShareFeedbackResponse = {
      stored: { feedback, shareChannel: "lan_qr", status: "open" },
      shareBindingStatus: "matched_registered_share",
      focusedSceneId: "track-1",
      focusedEntityId: "hero-kart",
      bookmarkId: "bm-turn-2",
      bookmarkTick: 42,
      bookmarkLabel: "2号弯入弯",
      candidateEditableTargets: [
        { kind: "material", key: "color", entityId: "hero-kart", label: "主角卡丁车 · 车身主色" },
      ],
      sessionSnapshot: currentSnap,
      allFeedbacks: [{ feedback, shareChannel: "lan_qr", status: "open" }],
    };

    const dispatched: unknown[] = [];
    const located: unknown[] = [];

    const desktop = {
      getCreatorSessionState: vi.fn(async () => currentSnap),
      dispatchEditCommand: vi.fn(async ({ command }): Promise<DispatchEditCommandResponse> => {
        dispatched.push(command);
        currentSnap = makeCreatorSnap({
          documentRevision: currentSnap.documentRevision + 1,
          dirty: true,
          canUndo: true,
        });
        return {
          result: {
            status: "accepted",
            operationId: command.operationId,
            normalizedPatch: command.patch,
            impactScope: "object_prop",
            documentRevision: currentSnap.documentRevision,
            requiresBuild: false,
            applyPolicy: "live",
          },
          snapshot: currentSnap,
        };
      }),
      createStatefulShareBundle: vi.fn(async () => ({
        sharePayload,
        existingFeedbacks: [],
      })),
      importShareFeedback: vi.fn(async () => importResp),
    } as unknown as PressMakeDesktopBridge;

    const creatorSession = new CreatorSessionClient({
      desktop,
      stage: { getBridgeMode: () => "disconnected" } as unknown as SingleStageController,
      getProjectSnapshot: () => projectSnap,
    });
    await creatorSession.syncFromProject(projectSnap);

    const panel = createShareFeedbackPanel({
      container: container as unknown as HTMLElement,
      desktop,
      creatorSession,
      getProjectSnapshot: () => projectSnap,
      onLocateFeedbackTarget: (ctx) => located.push(ctx),
    });
    panel.render();

    // Generate LAN share bundle
    const genBtn = container.findAll((n) => n.dataset.shareAction === "generate")[0]!;
    genBtn.click();
    await vi.waitFor(() => expect(panel.getActiveShare()?.shareId).toBe("share-lan-1"));
    expect(container.allText()).toContain("LAN 免配置 · 仅限同 Wi-Fi");

    // Import stateful feedback JSON
    await panel.importFeedbackText(JSON.stringify(feedback));
    const renderedText = container.allText();
    expect(renderedText).toContain("手感问题");
    expect(renderedText).toContain(feedback.note);
    expect(container.findAll((node) => node.tagName === "EM")).toHaveLength(0);
    expect(renderedText).toContain("场景 track-1");
    expect(renderedText).toContain("对象 hero-kart");
    expect(renderedText).toContain("书签 bm-turn-2 @t42");

    // Click locate object button
    const locateBtn = container.findAll((n) => n.dataset.feedbackLocate === "fb-turn2-1")[0]!;
    locateBtn.click();
    expect(located).toHaveLength(1);
    expect(located[0]).toMatchObject({ sceneId: "track-1", entityId: "hero-kart", bookmarkId: "bm-turn-2" });

    // Apply targeted EditCommand fix directly from the feedback card
    const fixInput = container.findAll((n) => n.dataset.feedbackFixInput === "fb-turn2-1")[0]!;
    fixInput.value = "#ff6b35";
    const fixBtn = container.findAll((n) => n.dataset.feedbackQuickFix === "fb-turn2-1")[0]!;
    fixBtn.click();
    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    expect(dispatched[0]).toMatchObject({
      target: { kind: "material", entityId: "hero-kart" },
      patch: { color: "#ff6b35" },
      source: "inspector",
    });

    let finishShare!: (response: { sharePayload: FixedVersionSharePayload; existingFeedbacks: [] }) => void;
    vi.mocked(desktop.createStatefulShareBundle!).mockImplementationOnce(() =>
      new Promise((resolve) => { finishShare = resolve; }));
    const previous = panel.generateShareBundle();
    projectSnap = { ...projectSnap, projectSessionId: "replacement-session" };
    panel.reset();
    finishShare({ sharePayload, existingFeedbacks: [] });
    await expect(previous).resolves.toBeNull();
    expect(panel.getActiveShare()).toBeNull();
    expect(panel.getFeedbacks()).toHaveLength(0);
  });
});
