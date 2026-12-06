import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkbenchI18n } from "../i18n.js";
import type { StudioProjectSnapshot } from "../types.js";
import {
  computeVersionPopoverPosition,
  createVersionHistoryController,
  deriveVersionPillState,
  resolveQuickRollbackTarget,
} from "./index.js";

class FakeClassList {
  private readonly tokens = new Set<string>();
  add(...names: string[]) {
    for (const n of names) if (n) this.tokens.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.tokens.delete(n);
  }
  toggle(name: string, force?: boolean): boolean {
    const next = force !== undefined ? force : !this.tokens.has(name);
    if (next) this.tokens.add(name);
    else this.tokens.delete(name);
    return next;
  }
  contains(name: string): boolean {
    return this.tokens.has(name);
  }
  setFromString(raw: string) {
    this.tokens.clear();
    for (const part of raw.split(/\s+/)) if (part) this.tokens.add(part);
  }
  toString() {
    return [...this.tokens].join(" ");
  }
}

class SafeElement {
  readonly tagName: string;
  id = "";
  type = "";
  disabled = false;
  title = "";
  offsetWidth = 352;
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly children: SafeElement[] = [];
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Array<(ev: { stopPropagation(): void; preventDefault(): void }) => void>>();
  private _text = "";
  rect = { left: 140, top: 8, right: 210, bottom: 35, width: 70, height: 27 };
  focused = false;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get className(): string {
    return this.classList.toString();
  }

  get childElementCount(): number {
    return this.children.length;
  }
  set className(val: string) {
    this.classList.setFromString(val);
  }

  get innerHTML(): string {
    throw new Error("innerHTML read forbidden in version-history tests");
  }
  set innerHTML(_val: string) {
    throw new Error("innerHTML write forbidden in version-history tests");
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(val: string) {
    this.children.length = 0;
    this._text = val;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === "id") this.id = value;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  append(...nodes: SafeElement[]): void {
    for (const n of nodes) this.children.push(n);
  }
  appendChild(node: SafeElement): SafeElement {
    this.children.push(node);
    return node;
  }
  replaceChildren(...nodes: SafeElement[]): void {
    this.children.length = 0;
    for (const n of nodes) this.children.push(n);
  }
  addEventListener(type: string, fn: (ev: { stopPropagation(): void; preventDefault(): void }) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(): void {}
  contains(node: unknown): boolean {
    return node === this || this.children.some((child) => child.contains(node));
  }
  click(): void {
    if (this.disabled) return;
    for (const fn of this.listeners.get("click") ?? []) {
      fn({ stopPropagation() {}, preventDefault() {} });
    }
  }
  focus(): void {
    this.focused = true;
  }
  getBoundingClientRect() {
    return this.rect;
  }

  querySelector<T extends SafeElement = SafeElement>(selector: string): T | null {
    if (selector.startsWith("#")) {
      const targetId = selector.slice(1);
      return this.find((el) => el.id === targetId) as T | null;
    }
    if (selector.startsWith("[data-ver-action=")) {
      const match = /^\[data-ver-action="([^"]+)"\]$/.exec(selector);
      if (match) return this.find((el) => el.dataset.verAction === match[1]) as T | null;
    }
    return null;
  }

  find(pred: (el: SafeElement) => boolean): SafeElement | null {
    for (const child of this.children) {
      if (pred(child)) return child;
      const nested = child.find(pred);
      if (nested) return nested;
    }
    return null;
  }

  findAll(pred: (el: SafeElement) => boolean, out: SafeElement[] = []): SafeElement[] {
    for (const child of this.children) {
      if (pred(child)) out.push(child);
      child.findAll(pred, out);
    }
    return out;
  }
}

function makeSnapshot(opts: {
  revisions?: Array<{ revision: number; parentRevision: number | null; summary: string }>;
  previewRev?: number | null;
  skeletonId?: string;
  needsRepair?: boolean;
}): StudioProjectSnapshot {
  const revisions = (opts.revisions ?? []).map((r) => ({
    revision: r.revision,
    parentRevision: r.parentRevision,
    summary: r.summary,
    sourceRev: "a".repeat(64),
    artifactDigestHex: "b".repeat(64),
    artifactDigestLabel: `digest-v${r.revision}`,
    evidenceId: `ev-${r.revision}`,
    piActiveLeafId: null,
    createdAt: "2026-12-07T00:00:00.000Z",
  }));
  return {
    projectSessionId: "sess-1",
    project: {
      projectId: "proj-1",
      name: "Test Game",
      engineId: "phaser-2d",
      skeletonId: opts.skeletonId ?? "sunlit-cove",
    },
    workspaceDir: "/tmp/proj-1",
    pointers: {
      previewRev: opts.previewRev !== undefined ? opts.previewRev : (revisions.at(-1)?.revision ?? null),
      casVersion: 2,
      updatedAt: "2026-12-07T00:00:00.000Z",
    },
    syncState: { projectId: "proj-1", syncedCasVersion: 2, activeAttemptId: null, updatedAt: "2026-12-07T00:00:00.000Z" },
    bootstrapState: revisions.length > 0 ? "ready" : "uninitialized",
    busyByOtherProcess: false,
    needsRepair: Boolean(opts.needsRepair),
    activeTurn: null,
    revisions,
    config: null,
    assetsManifest: null,
    preview: null,
  } as unknown as StudioProjectSnapshot;
}

describe("version-history pure helpers", () => {
  it("anchors #verPopover directly below #verBtn with 8px viewport clamping", () => {
    const normal = computeVersionPopoverPosition(
      { left: 168, top: 8, right: 238, bottom: 35, width: 70, height: 27 },
      352,
      1440,
      900,
    );
    expect(normal).toEqual({ left: 168, top: 41, maxHeight: 460 });

    // Clamps to right margin when anchor is near right edge
    const nearRight = computeVersionPopoverPosition(
      { left: 720, top: 8, right: 790, bottom: 35, width: 70, height: 27 },
      352,
      800,
      600,
    );
    expect(nearRight.left).toBe(800 - 352 - 8);
    expect(nearRight.top).toBe(41);

    // Clamps to left margin if anchor is offscreen left
    const offLeft = computeVersionPopoverPosition(
      { left: -20, top: 8, right: 40, bottom: 35, width: 60, height: 27 },
      352,
      1024,
      768,
    );
    expect(offLeft.left).toBe(8);

    const short = computeVersionPopoverPosition(
      { left: 215, top: 78, right: 240, bottom: 106, width: 25, height: 28 }, 352, 245, 135,
    );
    expect(short.left).toBe(8);
    expect(short.top + short.maxHeight).toBeLessThan(78);
    expect(short.top).toBeGreaterThanOrEqual(8);
  });

  it("derives honest bilingual pill labels and keeps template draft clickable", () => {
    const zh = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    const en = createWorkbenchI18n({ initialLocale: "en-US", storage: null });

    // Clean saved v3
    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: 3,
        hasDirty: false,
        isBlankPreV1: false,
        revisionCount: 3,
        syncPending: false,
        needsRepair: false,
        locale: "zh-CN",
        t: zh.t,
      }),
    ).toMatchObject({ label: "v3", disabled: false, tone: "clean", showDot: false });

    // Unsaved live edits on v3
    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: 3,
        hasDirty: true,
        isBlankPreV1: false,
        revisionCount: 3,
        syncPending: false,
        needsRepair: false,
        locale: "zh-CN",
        t: zh.t,
      }),
    ).toMatchObject({ label: "v3 · 未保存", disabled: false, tone: "unsaved", showDot: true });

    // Template draft before v1 -> MUST NOT BE DISABLED!
    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: null,
        hasDirty: false,
        isBlankPreV1: false,
        revisionCount: 0,
        syncPending: false,
        needsRepair: false,
        locale: "zh-CN",
        t: zh.t,
      }),
    ).toMatchObject({ label: "草稿 · 未保存", disabled: false, tone: "unsaved", showDot: true });

    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: null,
        hasDirty: false,
        isBlankPreV1: false,
        revisionCount: 0,
        syncPending: false,
        needsRepair: false,
        locale: "en-US",
        t: en.t,
      }),
    ).toMatchObject({ label: "Draft · Unsaved", disabled: false, tone: "unsaved" });

    // Blank project
    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: null,
        hasDirty: false,
        isBlankPreV1: true,
        revisionCount: 0,
        syncPending: false,
        needsRepair: false,
        locale: "zh-CN",
        t: zh.t,
      }),
    ).toMatchObject({ label: "空白", disabled: false, tone: "clean" });

    // No project -> disabled
    expect(
      deriveVersionPillState({
        hasProject: false,
        mountedRev: null,
        hasDirty: false,
        isBlankPreV1: false,
        revisionCount: 0,
        syncPending: false,
        needsRepair: false,
        locale: "en-US",
        t: en.t,
      }),
    ).toMatchObject({ label: "History", disabled: true, tone: "empty" });
  });

  it("resolves previous rollback target v(N-1) via parentRevision or highest earlier revision", () => {
    const snap = makeSnapshot({
      revisions: [
        { revision: 1, parentRevision: null, summary: "init" },
        { revision: 2, parentRevision: 1, summary: "jump feel" },
        { revision: 3, parentRevision: 2, summary: "boss wave" },
      ],
      previewRev: 3,
    });
    expect(resolveQuickRollbackTarget(snap, 3)).toBe(2);

    const single = makeSnapshot({
      revisions: [{ revision: 1, parentRevision: null, summary: "init" }],
      previewRev: 1,
    });
    expect(resolveQuickRollbackTarget(single, 1)).toBeNull();
  });
});

describe("createVersionHistoryController DOM behavior (zero innerHTML)", () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;

  beforeEach(() => {
    const resizeListeners = new Set<() => void>();
    (globalThis as unknown as { document: unknown }).document = {
      createElement: (tag: string) => new SafeElement(tag),
      createElementNS: (_ns: string, tag: string) => new SafeElement(tag),
      activeElement: null,
      addEventListener() {},
      removeEventListener() {},
    };
    (globalThis as unknown as { window: unknown }).window = {
      innerWidth: 1440,
      innerHeight: 900,
      addEventListener: (_type: string, fn: () => void) => resizeListeners.add(fn),
      removeEventListener: (_type: string, fn: () => void) => resizeListeners.delete(fn),
    };
  });

  afterEach(() => {
    (globalThis as unknown as { document: unknown }).document = prevDoc;
    (globalThis as unknown as { window: unknown }).window = prevWin;
  });

  function createHarness() {
    const verBtn = new SafeElement("button");
    const verBtnDot = new SafeElement("span");
    const verBtnLabel = new SafeElement("span");
    const verPopover = new SafeElement("div");
    const statusTitle = new SafeElement("span");
    statusTitle.id = "ver-pop-status-title";
    const statusSub = new SafeElement("p");
    statusSub.id = "ver-pop-status-sub";
    const rollbackLatencyBadge = new SafeElement("span");
    rollbackLatencyBadge.id = "rollback-latency-badge";
    const quickActions = new SafeElement("div");
    quickActions.id = "ver-pop-quick-actions";
    const divider = new SafeElement("div");
    divider.id = "ver-pop-divider";
    const listLabel = new SafeElement("div");
    listLabel.id = "ver-pop-list-label";
    const verList = new SafeElement("div");
    verList.id = "ver-list";
    verPopover.append(statusTitle, statusSub, rollbackLatencyBadge, quickActions, divider, listLabel, verList);
    return { verBtn, verBtnDot, verBtnLabel, verPopover, verList, rollbackLatencyBadge, statusTitle, statusSub, quickActions };
  }

  it("opens anchored below #verBtn, renders 1-click rollback to v(N-1) with re-entry lock, and shows current badge", async () => {
    const h = createHarness();
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    let resolveRollback!: () => void;
    const onRollbackToRevision = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRollback = resolve;
        }),
    );
    const snap = makeSnapshot({
      revisions: [
        { revision: 1, parentRevision: null, summary: "初版" },
        { revision: 2, parentRevision: 1, summary: "加入连击" },
        { revision: 3, parentRevision: 2, summary: "调整镜头" },
      ],
      previewRev: 3,
    });

    const controller = createVersionHistoryController({
      verBtn: h.verBtn as unknown as HTMLButtonElement,
      verBtnDot: h.verBtnDot as unknown as HTMLElement,
      verBtnLabel: h.verBtnLabel as unknown as HTMLElement,
      verPopover: h.verPopover as unknown as HTMLElement,
      verList: h.verList as unknown as HTMLElement,
      rollbackLatencyBadge: h.rollbackLatencyBadge as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedRevision: () => 3,
      hasUnsavedDraft: () => false,
      isBlankPreV1: () => false,
      isSyncPending: () => false,
      isWriteRunning: () => false,
      isProjectSwitching: () => false,
      isInAbCompare: () => false,
      canSaveTemplateV1: () => false,
      getLastRollbackBadge: () => "",
      getLocale: () => i18n.getLocale(),
      t: i18n.t,
      showToast: vi.fn(),
      onDiscardUnsavedDraft: vi.fn(async () => {}),
      onRollbackToRevision,
      onMountRevision: vi.fn(async () => {}),
      onStartAbCompare: vi.fn(async () => {}),
      onSaveTemplateAsV1: vi.fn(async () => {}),
    });

    controller.syncPill();
    expect(h.verBtn.disabled).toBe(false);
    expect(h.verBtnLabel.textContent).toBe("v3");

    controller.openPopover();
    expect(h.verPopover.classList.contains("open")).toBe(true);
    expect(h.verPopover.style.left).toBe("clamp(8px, 140px, calc(100vw - var(--pm-version-popover-width) - 8px))");
    expect(h.verPopover.style.top).toBe("clamp(8px, 41px, calc(100vh - 8px))");
    expect(h.verPopover.style.right).toBe("auto");

    const quickRb = h.verPopover.querySelector('[data-ver-action="quick-rollback"]');
    expect(quickRb).not.toBeNull();
    expect(quickRb!.textContent).toContain("一键回退到 v2");

    // Current badge appears on v3 row
    expect(h.verList.textContent).toContain("当前");
    expect(h.verList.textContent).toContain("回退到此版");
    expect(h.verList.textContent).toContain("A/B 对比");

    // Re-entry guard: rapid double click triggers rollback only once while in flight
    quickRb!.click();
    quickRb!.click();
    await Promise.resolve();
    expect(onRollbackToRevision).toHaveBeenCalledTimes(1);
    expect(onRollbackToRevision).toHaveBeenCalledWith(2, snap);

    resolveRollback();
    await Promise.resolve();
    controller.dispose();
  });

  it("allows opening template draft popover and offers Save as v1 action", async () => {
    const h = createHarness();
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    const onSaveTemplateAsV1 = vi.fn(async () => {}).mockRejectedValueOnce(new Error("disk unavailable"));
    const showToast = vi.fn();
    const snap = makeSnapshot({ revisions: [], previewRev: null, skeletonId: "sunlit-cove" });

    const controller = createVersionHistoryController({
      verBtn: h.verBtn as unknown as HTMLButtonElement,
      verBtnDot: h.verBtnDot as unknown as HTMLElement,
      verBtnLabel: h.verBtnLabel as unknown as HTMLElement,
      verPopover: h.verPopover as unknown as HTMLElement,
      verList: h.verList as unknown as HTMLElement,
      rollbackLatencyBadge: h.rollbackLatencyBadge as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedRevision: () => null,
      hasUnsavedDraft: () => true,
      isBlankPreV1: () => false,
      isSyncPending: () => false,
      isWriteRunning: () => false,
      isProjectSwitching: () => false,
      isInAbCompare: () => false,
      canSaveTemplateV1: () => true,
      getLastRollbackBadge: () => "",
      getLocale: () => i18n.getLocale(),
      t: i18n.t,
      showToast,
      onDiscardUnsavedDraft: vi.fn(async () => {}),
      onRollbackToRevision: vi.fn(async () => {}),
      onMountRevision: vi.fn(async () => {}),
      onStartAbCompare: vi.fn(async () => {}),
      onSaveTemplateAsV1,
    });

    controller.syncPill();
    expect(h.verBtn.disabled).toBe(false);
    expect(h.verBtnLabel.textContent).toBe("草稿 · 未保存");

    controller.openPopover();
    expect(h.statusSub.textContent).toContain("模板试玩草稿");
    const saveV1Btn = h.verPopover.querySelector('[data-ver-action="save-template-v1"]');
    expect(saveV1Btn).not.toBeNull();
    expect(saveV1Btn!.textContent).toContain("立即保存为 v1");
    expect(h.verPopover.querySelector('[data-ver-action="discard-unsaved"]')).not.toBeNull();
    saveV1Btn!.click();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.stringContaining("disk unavailable")));
    expect(controller.hasActionInFlight()).toBe(false);
    controller.openPopover();
    h.verPopover.querySelector('[data-ver-action="save-template-v1"]')!.click();
    expect(onSaveTemplateAsV1).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it("closes for a different session and rejects a stale row even when the target revision exists there", () => {
    const h = createHarness();
    const i18n = createWorkbenchI18n({ initialLocale: "en-US", storage: null });
    let snap = makeSnapshot({ revisions: [
      { revision: 1, parentRevision: null, summary: "<v1>" },
      { revision: 2, parentRevision: 1, summary: "Second version" },
    ] });
    const onRollbackToRevision = vi.fn(async () => {});
    const controller = createVersionHistoryController({
      verBtn: h.verBtn as unknown as HTMLButtonElement,
      verBtnDot: h.verBtnDot as unknown as HTMLElement,
      verBtnLabel: h.verBtnLabel as unknown as HTMLElement,
      verPopover: h.verPopover as unknown as HTMLElement,
      verList: h.verList as unknown as HTMLElement,
      rollbackLatencyBadge: h.rollbackLatencyBadge as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedRevision: () => snap.pointers.previewRev,
      hasUnsavedDraft: () => false,
      isBlankPreV1: () => false,
      isSyncPending: () => false,
      isWriteRunning: () => false,
      isProjectSwitching: () => false,
      isInAbCompare: () => false,
      canSaveTemplateV1: () => false,
      getLastRollbackBadge: () => "",
      getLocale: () => i18n.getLocale(),
      t: i18n.t,
      showToast: vi.fn(),
      onDiscardUnsavedDraft: vi.fn(async () => {}),
      onRollbackToRevision,
      onMountRevision: vi.fn(async () => {}),
      onStartAbCompare: vi.fn(async () => {}),
      onSaveTemplateAsV1: vi.fn(async () => {}),
    });
    controller.openPopover();
    const stale = h.verPopover.querySelector('[data-ver-action="quick-rollback"]')!;
    expect(h.verList.textContent).toContain("<v1>");
    snap = { ...snap, projectSessionId: "sess-2" };
    stale.click();
    expect(onRollbackToRevision).not.toHaveBeenCalled();
    controller.syncPill();
    expect(controller.isOpen()).toBe(false);
    expect(h.verBtn.getAttribute("aria-expanded")).toBe("false");
    controller.openPopover();
    stale.click();
    expect(onRollbackToRevision).not.toHaveBeenCalled();
    controller.dispose();
  });
});
