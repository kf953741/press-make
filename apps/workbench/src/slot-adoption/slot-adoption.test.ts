import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssetSlotEntry } from "@pressmake/protocol";
import {
  getExplicitSelectedObjectAssetSlot,
  resolveComposerQuickSlotApplyState,
} from "../creator-flow.js";
import {
  SLOT_ADOPT_MAX_IMAGE_BYTES,
  buildModel3dAiGeneratorContext,
  buildModel3dSlotSummary,
  canMutateSlotAdoption,
  computeSlotAdoptionPopoverLayout,
  createSlotAdoptionController,
  extractSessionReferenceImages,
  formatModel3dSourceBadge,
  formatShortHash,
  formatSlotBytes,
  isUnverifiedInlineRejection,
  resolveExplicitStageSlot,
  resolveModel3dPreviewCandidatePaths,
  validateReferenceImageDataUrlForSlot,
  type SlotAdoptionControllerOptions,
} from "./index.js";

const VALID_1X1_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const HERO_DRONE_SLOT: AssetSlotEntry = {
  slotId: "hero-drone",
  kind: "sprite",
  label: "主角霓虹战机",
  adoptedHash: "bb16769a2199f934901e30bed3bfd330d5401ef584ce7ea8d6dd1f28d45b487c",
  adoptedPath: "assets/hero-drone.png",
  expectedWidth: 64,
  expectedHeight: 64,
  maxAspectDelta: 0.15,
  provenance: { source: "procedural", license: "MIT" },
};

const POSTER_SLOT: AssetSlotEntry = {
  slotId: "title-backdrop",
  kind: "poster",
  label: "开局霓虹矩阵海报",
  adoptedHash: "e48a20becd2a6976bb6bfab4579c08cb6ca04ef403c65da6d705b90cd6e32a41",
  adoptedPath: "assets/title-backdrop.png",
  expectedWidth: 160,
  expectedHeight: 90,
  maxAspectDelta: 0.25,
  provenance: { source: "procedural", license: "MIT" },
};

describe("Wave 2A-1 Slot Adoption Model, Validation, Anchoring & Craft Guardrails", () => {
  it("resolves explicit assetSlotId strictly and never guesses when assetSlotId is absent", () => {
    const explicitObj = {
      objectId: "hero-drone",
      sceneId: "neon-arena",
      label: "主角霓虹战机",
      kind: "player",
      assetSlotId: "hero-drone",
    };
    const heuristicOnlyObj = {
      objectId: "hero-drone",
      sceneId: "neon-arena",
      label: "主角霓虹战机",
      kind: "player",
    };

    expect(getExplicitSelectedObjectAssetSlot(explicitObj, [HERO_DRONE_SLOT, POSTER_SLOT])?.slotId).toBe("hero-drone");
    expect(getExplicitSelectedObjectAssetSlot(heuristicOnlyObj, [HERO_DRONE_SLOT, POSTER_SLOT])).toBeNull();
    expect(
      resolveExplicitStageSlot({
        selectedObject: explicitObj,
        manifestSlots: [HERO_DRONE_SLOT],
      })?.slotId,
    ).toBe("hero-drone");
    expect(
      resolveExplicitStageSlot({
        selectedObject: heuristicOnlyObj,
        manifestSlots: [HERO_DRONE_SLOT],
      }),
    ).toBeNull();
  });

  it("exposes Composer quick-apply shortcut ONLY when explicit assetSlotId is selected AND reference attachments exist", () => {
    const selectedObj = {
      objectId: "hero-drone",
      sceneId: "neon-arena",
      label: "主角霓虹战机",
      kind: "player",
      assetSlotId: "hero-drone",
    };
    const att = {
      id: "att-1",
      name: "neon-ship.png",
      mediaType: "image/png" as const,
      dataUrl: VALID_1X1_PNG_DATA_URL,
    };

    const hiddenNoAtt = resolveComposerQuickSlotApplyState({
      selectedObject: selectedObj,
      slots: [HERO_DRONE_SLOT],
      attachments: [],
    });
    expect(hiddenNoAtt.visible).toBe(false);

    const visible = resolveComposerQuickSlotApplyState({
      selectedObject: selectedObj,
      slots: [HERO_DRONE_SLOT],
      attachments: [att],
    });
    expect(visible.visible).toBe(true);
    expect(visible.slot?.slotId).toBe("hero-drone");
    expect(visible.primaryAttachment?.id).toBe("att-1");
    expect(visible.attachmentCount).toBe(1);
  });

  it("validates static PNG/JPEG/WebP data URLs and blocks SVG/script disguises, oversized payloads, and aspect violations", () => {
    expect(
      validateReferenceImageDataUrlForSlot(VALID_1X1_PNG_DATA_URL, HERO_DRONE_SLOT, { width: 64, height: 64 }),
    ).toMatchObject({ ok: true, mediaType: "image/png" });

    // SVG disguised with data:image/png;base64 prefix
    const disguisedSvg = `data:image/png;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64")}`;
    expect(validateReferenceImageDataUrlForSlot(disguisedSvg, HERO_DRONE_SLOT)).toEqual({
      ok: false,
      code: "invalid_format",
    });

    // Direct SVG data URL
    expect(
      validateReferenceImageDataUrlForSlot("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", HERO_DRONE_SLOT),
    ).toEqual({ ok: false, code: "invalid_format" });

    // Aspect ratio mismatch on sprite (200x50 = 4:1 vs 1:1)
    expect(
      validateReferenceImageDataUrlForSlot(VALID_1X1_PNG_DATA_URL, HERO_DRONE_SLOT, { width: 200, height: 50 }),
    ).toMatchObject({
      ok: false,
      code: "aspect_mismatch",
      actualWidth: 200,
      actualHeight: 50,
      expectedWidth: 64,
      expectedHeight: 64,
    });

    // Poster allows wide 16:9 ratio
    expect(
      validateReferenceImageDataUrlForSlot(VALID_1X1_PNG_DATA_URL, POSTER_SLOT, { width: 320, height: 180 }),
    ).toMatchObject({ ok: true });

    // Oversized base64 exceeding 16 MiB limit
    const hugeBase64 = "A".repeat(Math.ceil(((SLOT_ADOPT_MAX_IMAGE_BYTES + 1024) * 4) / 3));
    expect(
      validateReferenceImageDataUrlForSlot(`data:image/png;base64,${hugeBase64}`, HERO_DRONE_SLOT),
    ).toMatchObject({ ok: false, code: "too_large", maxMb: 16 });
  });

  it("clamps popover coordinates inside viewport at 1440x900 and narrow 960x720 edges without clipping", () => {
    const standard = computeSlotAdoptionPopoverLayout(
      { top: 56, bottom: 88, left: 460, right: 720, width: 260, height: 32 },
      { width: 324, height: 360 },
      { width: 1440, height: 900 },
    );
    expect(standard.placement).toBe("below");
    expect(standard.left).toBe(460);
    expect(standard.top).toBe(96);
    expect(standard.left + standard.width).toBeLessThanOrEqual(1440 - 12);
    expect(standard.top + 360).toBeLessThanOrEqual(900 - 12);

    // Near bottom-right corner -> flips above and clamps left edge
    const bottomRight = computeSlotAdoptionPopoverLayout(
      { top: 660, bottom: 690, left: 820, right: 940, width: 120, height: 30 },
      { width: 324, height: 360 },
      { width: 960, height: 720 },
    );
    expect(bottomRight.placement).toBe("above");
    expect(bottomRight.left).toBeLessThanOrEqual(960 - 324 - 12);
    expect(bottomRight.top).toBeGreaterThanOrEqual(12);
  });

  it("extracts and deduplicates session reference images from composer attachments and chat stream", () => {
    const makeContainer = (items: Array<{ src: string; alt: string }>) => ({
      querySelectorAll: () =>
        items.map((item) => ({
          getAttribute: (name: string) => (name === "src" ? item.src : name === "alt" ? item.alt : null),
          src: item.src,
          alt: item.alt,
        })),
    });

    const refs = extractSessionReferenceImages(
      makeContainer([{ src: VALID_1X1_PNG_DATA_URL, alt: "ref-ship.png" }]),
      makeContainer([
        { src: VALID_1X1_PNG_DATA_URL, alt: "duplicate.png" },
        { src: "data:image/svg+xml;base64,PHN2Zz4=", alt: "unsafe.svg" },
      ]),
    );
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ name: "ref-ship.png", source: "composer", mediaType: "image/png" });
  });

  it("enforces mutation guards, formatting helpers, Apple Craft CSS tokens, and zero innerHTML", async () => {
    expect(
      canMutateSlotAdoption({
        snapshot: null,
        projectSwitching: false,
        isAnyWriteRunning: false,
        isAbCompareActive: false,
        isSyncPending: false,
      }),
    ).toEqual({ ok: false, reason: "unavailable" });
    expect(
      canMutateSlotAdoption({
        snapshot: null,
        projectSwitching: false,
        isAnyWriteRunning: true,
        isAbCompareActive: false,
        isSyncPending: false,
      }),
    ).toEqual({ ok: false, reason: "busy" });

    expect(formatSlotBytes(2048)).toBe("2.0 KB");
    expect(formatShortHash("bb16769a2199f934")).toBe("bb16769a");
    expect(isUnverifiedInlineRejection("Inline image digest was not produced by a verified AI turn")).toBe(true);

    const css = await readFile(new URL("./slot-adoption.css", import.meta.url), "utf8");
    expect(css).toContain("backdrop-filter: blur(24px) saturate(180%)");
    expect(css).toContain("tabular-nums");
    expect(css).toContain('[data-theme="light"]');
    expect(css).not.toMatch(/#a855f7|#9333ea|#c026d3|#8b5cf6/i);

    const popoverTs = await readFile(new URL("./slot-adoption-popover.ts", import.meta.url), "utf8");
    const modelTs = await readFile(new URL("./slot-adoption-model.ts", import.meta.url), "utf8");
    expect(popoverTs).not.toMatch(/\.innerHTML\s*=/);
    expect(modelTs).not.toMatch(/\.innerHTML\s*=/);
  });
});

class FakeSlotClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]): void {
    for (const t of tokens) if (t) this.set.add(t);
  }
  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
  }
  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token);
        return false;
      }
      this.set.add(token);
      return true;
    }
    if (force) this.set.add(token);
    else this.set.delete(token);
    return force;
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class FakeSlotElement {
  readonly tagName: string;
  readonly namespaceURI: string | null;
  id = "";
  className = "";
  readonly classList = new FakeSlotClassList();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeSlotElement[] = [];
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  parentElement: FakeSlotElement | null = null;
  textContent = "";
  title = "";
  src = "";
  alt = "";
  type = "";
  disabled = false;
  isConnected = true;

  constructor(tagName: string, namespaceURI: string | null = null) {
    this.tagName = tagName;
    this.namespaceURI = namespaceURI;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "id") this.id = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "src") this.src = "";
  }

  appendChild<T extends FakeSlotElement>(child: T): T {
    if (child.tagName === "#fragment") {
      for (const grandChild of [...child.children]) {
        grandChild.parentElement = this;
        this.children.push(grandChild);
      }
      child.children.length = 0;
      return child;
    }
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  insertBefore<T extends FakeSlotElement>(child: T, refNode: FakeSlotElement | null): T {
    const idx = refNode ? this.children.indexOf(refNode) : -1;
    child.parentElement = this;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    return child;
  }

  append(...nodes: FakeSlotElement[]): void {
    for (const n of nodes) this.appendChild(n);
  }

  replaceChildren(...nodes: FakeSlotElement[]): void {
    for (const c of this.children) c.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    return this.children.some((c) => c.contains(target));
  }

  getBoundingClientRect() {
    return { top: 60, bottom: 90, left: 400, right: 540, width: 140, height: 30 };
  }

  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  click(): void {
    for (const cb of this.listeners.get("click") ?? []) cb({ target: this });
  }

  querySelectorAll(): FakeSlotElement[] {
    return [];
  }

  collectAllText(): string[] {
    const out: string[] = [];
    if (this.textContent) out.push(this.textContent);
    for (const c of this.children) out.push(...c.collectAllText());
    return out;
  }

  findFirst(predicate: (el: FakeSlotElement) => boolean): FakeSlotElement | null {
    if (predicate(this)) return this;
    for (const c of this.children) {
      const hit = c.findFirst(predicate);
      if (hit) return hit;
    }
    return null;
  }
}

const origSlotDoc = globalThis.document;
const origSlotWin = globalThis.window;

afterEach(() => {
  if (origSlotDoc === undefined) {
    // @ts-expect-error restore node global
    delete globalThis.document;
  } else {
    globalThis.document = origSlotDoc;
  }
  if (origSlotWin === undefined) {
    // @ts-expect-error restore node global
    delete globalThis.window;
  } else {
    globalThis.window = origSlotWin;
  }
});

const MODEL3D_HERO_SLOT: AssetSlotEntry = {
  slotId: "hero-astral-blade",
  kind: "model3d",
  label: "星刃剑豪",
  adoptedHash: "c3a04ef403c65da6d705b90cd6e32a41bb16769a2199f934901e30bed3bfd330",
  adoptedPath: "assets/models/hero-astral-blade.glb",
  maxAspectDelta: 0.2,
  provenance: {
    source: "generated",
    provider: "voxa3d",
    model: "textured",
    prompt: "银蓝金甲星辰剑客，无底座",
    license: "Creator Generated",
  },
};

describe("P1-7: model3d Slot Adoption Popover Preview, Summary Card & AI 3D Replacement Entry", () => {
  it("formats model3d source badges, resolves candidate thumbnails, and builds AI generator context", () => {
    expect(formatModel3dSourceBadge(MODEL3D_HERO_SLOT.provenance)).toBe("Voxa 3D");
    expect(formatModel3dSourceBadge({ source: "user-upload", license: "MIT" })).toBe("本地导入");
    expect(formatModel3dSourceBadge({ source: "procedural", license: "MIT" })).toBe("内置 3D 模型");

    const paths = resolveModel3dPreviewCandidatePaths(MODEL3D_HERO_SLOT);
    expect(paths).toContain("assets/models/hero-astral-blade.preview.webp");
    expect(paths).toContain("assets/models/hero-astral-blade.png");
    expect(paths).toContain("assets/previews/hero-astral-blade.png");

    const summary = buildModel3dSlotSummary(MODEL3D_HERO_SLOT, { bytes: 832_840, triangleCount: 10_000 });
    expect(summary.title).toBe("星刃剑豪");
    expect(summary.sourceTag).toBe("Voxa 3D");
    expect(summary.sizeLabel).toBe("813.3 KB");
    expect(summary.metaLine).toContain("10,000 面");
    expect(summary.metaLine).toContain("已接入舞台");

    const genCtx = buildModel3dAiGeneratorContext(MODEL3D_HERO_SLOT);
    expect(genCtx).toEqual({
      slotId: "hero-astral-blade",
      label: "星刃剑豪",
      adoptedPath: "assets/models/hero-astral-blade.glb",
      suggestedPrompt: "银蓝金甲星辰剑客，无底座",
    });
  });

  it("renders Apple Craft 3D summary card (no bare GLB box), upgrades to preview thumbnail when available, and launches AI 3D replacement", async () => {
    const fakeDocument = {
      documentElement: new FakeSlotElement("html"),
      createElement: (tag: string) => new FakeSlotElement(tag),
      createElementNS: (ns: string, tag: string) => new FakeSlotElement(tag, ns),
      createDocumentFragment: () => new FakeSlotElement("#fragment"),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const fakeWindow = {
      innerWidth: 1440,
      innerHeight: 900,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: vi.fn(),
    };
    globalThis.document = fakeDocument as unknown as Document;
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;

    const appWindow = new FakeSlotElement("div");
    const stageFrameBox = new FakeSlotElement("div");
    const selectionChip = new FakeSlotElement("div");
    const btnSelAsset = new FakeSlotElement("button");
    selectionChip.appendChild(btnSelAsset);
    const composerSelectionChip = new FakeSlotElement("div");
    const btnClearComposerSelection = new FakeSlotElement("button");
    composerSelectionChip.appendChild(btnClearComposerSelection);
    const composerAttachmentsRow = new FakeSlotElement("div");
    const chatScroll = new FakeSlotElement("div");

    const onOpen3dAiGenerator = vi.fn();
    let returnThumb = false;
    const readWorkspaceMediaAsset = vi.fn(async ({ relPath }: { relPath: string }) => {
      if (returnThumb && relPath === "assets/models/hero-astral-blade.preview.webp") {
        return { kind: "image", dataUrl: VALID_1X1_PNG_DATA_URL, bytes: 1200, width: 256, height: 256 };
      }
      if (relPath === "assets/models/hero-astral-blade.glb") {
        return { kind: "model3d", bytes: 832_840, glb: { triangleCount: 10_000, materialCount: 1 } };
      }
      throw new Error("ENOENT");
    });

    const selectedObj = {
      objectId: "hero-astral-blade",
      sceneId: "arena",
      label: "星刃剑豪",
      kind: "player",
      assetSlotId: "hero-astral-blade",
    };

    const controller = createSlotAdoptionController({
      appWindow: appWindow as unknown as HTMLElement,
      stageFrameBox: stageFrameBox as unknown as HTMLElement,
      selectionChip: selectionChip as unknown as HTMLElement,
      btnSelAsset: btnSelAsset as unknown as HTMLElement,
      composerSelectionChip: composerSelectionChip as unknown as HTMLElement,
      btnClearComposerSelection: btnClearComposerSelection as unknown as HTMLElement,
      composerAttachmentsRow: composerAttachmentsRow as unknown as HTMLElement,
      chatScroll: chatScroll as unknown as HTMLElement,
      desktop: { readWorkspaceMediaAsset } as unknown as SlotAdoptionControllerOptions["desktop"],
      stage: {
        getLastProjection: () => null,
        getAbState: () => null,
      } as unknown as SlotAdoptionControllerOptions["stage"],
      state: {
        project: {
          snapshot: {
            project: { projectId: "proj-moba", name: "MOBA" },
            projectSessionId: "55555555-5555-4555-8555-555555555555",
            pointers: { previewRev: 8, casVersion: 8 },
            assetsManifest: { schemaVersion: 1, slots: [MODEL3D_HERO_SLOT] },
          },
          projectSwitching: false,
        },
        turn: { isMutatingTurn: false, activeTurnToken: null, activeTurnPhase: null },
        stage: { selectedObject: selectedObj },
      } as unknown as SlotAdoptionControllerOptions["state"],
      t: (key) => key,
      isAnyWriteRunning: () => false,
      isSyncPendingSnapshot: () => false,
      showToast: vi.fn(),
      updateStatusChrome: vi.fn(),
      refreshSnapshot: vi.fn(async () => null),
      mountPreviewRevision: vi.fn(async () => {}),
      onOpenAssetsWorkshop: vi.fn(),
      onOpen3dAiGenerator,
      onAfterMutationSync: vi.fn(),
    });

    controller.syncSelectedObject(selectedObj);
    controller.openForSelectedObject();
    await new Promise((r) => setTimeout(r, 10));

    const popoverEl = appWindow.findFirst((el) => el.id === "slot-adoption-popover")!;
    expect(popoverEl).toBeTruthy();

    // 1) No bare "GLB" dead placeholder text!
    const allTexts = popoverEl.collectAllText();
    expect(allTexts).not.toContain("GLB");
    expect(allTexts.some((txt) => txt.includes("星刃剑豪"))).toBe(true);
    expect(allTexts.some((txt) => txt.includes("Voxa 3D"))).toBe(true);
    expect(allTexts.some((txt) => txt.includes("813.3 KB"))).toBe(true);
    expect(popoverEl.findFirst((el) => el.className.includes("pm-slot-model3d-emblem"))).toBeTruthy();

    // 2) AI 3D regeneration button exists alongside local model import, and triggers callback with slot context
    const aiBtn = popoverEl.findFirst((el) => el.dataset.slotAction === "ai-generate-3d")!;
    expect(aiBtn).toBeTruthy();
    expect(aiBtn.collectAllText().join("")).toContain("用 AI 重新生成 3D 替换");
    const localBtn = popoverEl.findFirst((el) => el.dataset.slotAction === "pick-local")!;
    expect(localBtn).toBeTruthy();
    expect(localBtn.textContent).toBe("导入本地 3D 模型…");

    aiBtn.click();
    expect(onOpen3dAiGenerator).toHaveBeenCalledWith({
      slotId: "hero-astral-blade",
      label: "星刃剑豪",
      adoptedPath: "assets/models/hero-astral-blade.glb",
      suggestedPrompt: "银蓝金甲星辰剑客，无底座",
    });
    expect(controller.isPopoverOpen()).toBe(false);

    // 3) When an associated preview thumbnail exists, renders the actual <img> preview instead of emblem!
    returnThumb = true;
    controller.resetForProjectChange();
    controller.syncSelectedObject(selectedObj);
    controller.openForSelectedObject();
    await new Promise((r) => setTimeout(r, 10));
    const thumbImg = popoverEl.findFirst((el) => el.className.includes("pm-slot-model3d-thumb"));
    expect(thumbImg).toBeTruthy();
    expect(thumbImg?.src).toBe(VALID_1X1_PNG_DATA_URL);

    controller.dispose();
  });
});
