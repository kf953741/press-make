import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shouldReplayCommittedDraftPatches } from "../preview-stage.js";
import { SingleStageController } from "../stage-controller.js";
import type { PreviewSessionInfo, RevisionEvidenceResponse, StudioProjectSnapshot } from "../types.js";
import {
  MAX_VISIBLE_BUBBLES,
  computeMilestonePopoverPosition,
  createLiveGrowthController,
  isSafeAudioDataUrl,
  isSafeHexColor,
  isSafeImageDataUrl,
  parseLiveGrowthEvent,
  shouldDeferLiveAutoSwap,
  type AuditionAudioHandle,
} from "./index.js";

const CAND_UUID_1 = "11111111-1111-4111-8111-111111111111";
const CAND_UUID_2 = "22222222-2222-4222-8222-222222222222";
const CAND_UUID_3 = "33333333-3333-4333-8333-333333333333";
const CAND_UUID_4 = "44444444-4444-4444-8444-444444444444";

const TINY_PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8nAAAAAASUVORK5CYII=";
const TINY_PNG_DATA_URL_2 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const TINY_WAV_DATA_URL = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
const TINY_WAV_DATA_URL_2 = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQQAAAAA";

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
  src = "";
  alt = "";
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly children: SafeElement[] = [];
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Array<(ev: { stopPropagation(): void; preventDefault(): void }) => void>>();
  private _text = "";
  rect = { left: 160, top: 520, right: 272, bottom: 604, width: 112, height: 84 };

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(val: string) {
    this.classList.setFromString(val);
  }

  get childElementCount(): number {
    return this.children.length;
  }

  get innerHTML(): string {
    throw new Error("innerHTML read forbidden in live-growth tests");
  }
  set innerHTML(_val: string) {
    throw new Error("innerHTML write forbidden in live-growth tests");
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

  appendChild(node: SafeElement): SafeElement {
    this.children.push(node);
    return node;
  }
  append(...nodes: SafeElement[]): void {
    for (const n of nodes) this.children.push(n);
  }
  replaceChildren(...nodes: SafeElement[]): void {
    this.children.length = 0;
    for (const n of nodes) this.children.push(n);
  }
  addEventListener(
    type: string,
    fn: (ev: { stopPropagation(): void; preventDefault(): void }) => void,
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(): void {}
  dispatch(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn({ stopPropagation() {}, preventDefault() {} });
    }
  }
  click(): void {
    if (this.disabled) return;
    this.dispatch("click");
  }
  getBoundingClientRect() {
    return { ...this.rect };
  }

  findAll(predicate: (el: SafeElement) => boolean): SafeElement[] {
    const out: SafeElement[] = [];
    const walk = (node: SafeElement) => {
      if (predicate(node)) out.push(node);
      for (const child of node.children) walk(child);
    };
    walk(this);
    return out;
  }
  find(predicate: (el: SafeElement) => boolean): SafeElement | undefined {
    return this.findAll(predicate)[0];
  }
}

class FakeAudio implements AuditionAudioHandle {
  src: string;
  currentTime = 0;
  playCalls = 0;
  pauseCalls = 0;
  playing = false;
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(src: string) {
    this.src = src;
  }
  async play(): Promise<void> {
    this.playCalls += 1;
    this.playing = true;
  }
  pause(): void {
    this.pauseCalls += 1;
    this.playing = false;
  }
  addEventListener(type: "ended" | "error" | "pause", listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: "ended" | "error" | "pause", listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: "ended" | "error" | "pause"): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
}

function makeSnapshot(revisions: number[], previewRev: number | null, sessionId = "sess-1"): StudioProjectSnapshot {
  return {
    projectSessionId: sessionId,
    workspaceDir: "/tmp/demo-game",
    canonicalWorkspaceDir: "/tmp/demo-game",
    project: {
      projectId: "proj-1",
      name: "极光机甲赛",
      engineId: "three-3d",
      skeletonId: "blank",
      createdAt: "2026-12-08T00:00:00.000Z",
    } as StudioProjectSnapshot["project"],
    pointers: {
      projectId: "proj-1",
      updatedAt: "2026-12-08T01:00:00.000Z",
      workerEpoch: 1,
      previewRev,
      casVersion: Math.max(1, revisions.length),
      publishedRev: null,
      publishedDigestLabel: null,
    },
    revisions: revisions.map((rev) => ({
      revision: rev,
      parentRevision: rev > 1 ? rev - 1 : null,
      summary: rev === 1 ? "完成首版可玩骨架" : `第 ${rev} 版玩法与美术打磨`,
      artifactDigestHex: String(rev).repeat(64).slice(0, 64),
      createdAt: "2026-12-08T01:00:00.000Z",
      evidenceId: `ev-${rev}`,
      verificationTrack: "full",
    })) as unknown as StudioProjectSnapshot["revisions"],
    syncState: {
      syncedCasVersion: Math.max(1, revisions.length),
      pendingSyncSourceRev: null,
    } as StudioProjectSnapshot["syncState"],
    activeTurn: null,
    busyByOtherProcess: false,
    needsRepair: false,
    config: null,
    constraints: null,
    assets: [],
  } as unknown as StudioProjectSnapshot;
}

function makePreview(overrides: Partial<PreviewSessionInfo> = {}): PreviewSessionInfo {
  return {
    projectSessionId: "sess-1",
    baseUrl: "http://127.0.0.1:4123",
    origin: "http://127.0.0.1:4123",
    revision: 1,
    isPrebuiltSample: false,
    artifactDigestHex: "a".repeat(64),
    artifactDigestLabel: "aaaaaaaaaaaa",
    bridgeNonce: "nonce-1",
    frameAncestorsOrigin: "file://",
    seed: 42,
    sceneId: "main",
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("live-growth contract parsing & safety validation", () => {
  it("parses all 3 LiveGrowthEvent variants and rejects malformed payloads", () => {
    const building = parseLiveGrowthEvent({
      type: "live_preview_building",
      probeState: "editing_in_progress",
      message: "正在编写多文件改动...",
      keepingLastGood: true,
      timestamp: "2026-12-08T02:00:00.000Z",
    });
    expect(building).toMatchObject({
      type: "live_preview_building",
      probeState: "editing_in_progress",
      message: "正在编写多文件改动...",
      keepingLastGood: true,
    });

    const updated = parseLiveGrowthEvent({
      type: "live_preview_updated",
      candidateId: CAND_UUID_1,
      artifactDigestHex: "f".repeat(64),
      milestoneIndex: 2,
      stageKind: "model3d",
      badgeLabel: "✨ 新 3D 模型已生成 · 可查看",
      milestoneLabel: "换上3D角色",
      changedFiles: ["assets/hero.glb"],
      buildDurationMs: 140,
      muteByDefault: true,
      timestamp: "2026-12-08T02:00:10.000Z",
    });
    expect(updated).toMatchObject({
      type: "live_preview_updated",
      candidateId: CAND_UUID_1,
      stageKind: "model3d",
      milestoneIndex: 2,
      muteByDefault: true,
    });

    const bubble = parseLiveGrowthEvent({
      type: "live_growth_bubble",
      bubble: {
        bubbleId: "b-vfx-1",
        kind: "vfx",
        title: "新特效已生成",
        vfxSummary: {
          recipeId: "slash-gold",
          layerCount: 4,
          palette: ["#38BDF8", "url(bad)", "#FACC15"],
        },
        timestamp: "2026-12-08T02:00:12.000Z",
      },
    });
    expect(bubble?.type).toBe("live_growth_bubble");
    if (bubble?.type === "live_growth_bubble") {
      expect(bubble.bubble.vfxSummary?.palette).toEqual(["#38BDF8", "#FACC15"]);
    }

    expect(parseLiveGrowthEvent(null)).toBeNull();
    expect(parseLiveGrowthEvent({ type: "unknown_event" })).toBeNull();
    expect(parseLiveGrowthEvent({ type: "live_preview_building", probeState: "bad", message: "x" })).toBeNull();
    // Canonical @pressmake/protocol schema rejects non-UUID candidateId & short artifactDigestHex
    expect(
      parseLiveGrowthEvent({
        type: "live_preview_updated",
        candidateId: "not-a-uuid",
        artifactDigestHex: "f".repeat(64),
        milestoneIndex: 1,
        stageKind: "graybox",
        badgeLabel: "✨ 新画面可查看 · 亮屏骨架",
        milestoneLabel: "亮屏骨架",
        changedFiles: [],
        buildDurationMs: 10,
        muteByDefault: true,
        timestamp: "2026-12-08T02:00:10.000Z",
      }),
    ).toBeNull();
    expect(parseLiveGrowthEvent({ type: "live_preview_updated", candidateId: "", stageKind: "graybox" })).toBeNull();
    expect(parseLiveGrowthEvent({ type: "live_growth_bubble", bubble: { bubbleId: "b", kind: "invalid" } })).toBeNull();
  });

  it("skips committed-workspace draft patch replay for candidate / live-growth previews", () => {
    expect(
      shouldReplayCommittedDraftPatches({
        abActive: false,
        isCandidatePreview: true,
        bridgeConnected: true,
        viewingWorkspaceRevision: true,
        aiPreviewPending: false,
      }),
    ).toBe(false);

    expect(
      shouldReplayCommittedDraftPatches({
        abActive: false,
        isCandidatePreview: false,
        bridgeConnected: true,
        viewingWorkspaceRevision: true,
        aiPreviewPending: false,
      }),
    ).toBe(true);
  });

  it("strictly validates image/audio data URLs and hex color swatches", () => {
    expect(isSafeImageDataUrl(TINY_PNG_DATA_URL)).toBe(true);
    expect(isSafeImageDataUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBe(false);
    expect(isSafeImageDataUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeImageDataUrl("https://evil.example/a.png")).toBe(false);

    expect(isSafeAudioDataUrl(TINY_WAV_DATA_URL)).toBe(true);
    expect(isSafeAudioDataUrl("data:text/html;base64,PHNjcmlwdD4=")).toBe(false);
    expect(isSafeAudioDataUrl("file:///etc/passwd")).toBe(false);

    expect(isSafeHexColor("#38bdf8")).toBe(true);
    expect(isSafeHexColor("#fff")).toBe(true);
    expect(isSafeHexColor("#38bdf8aa")).toBe(true);
    expect(isSafeHexColor("url(javascript:alert(1))")).toBe(false);
    expect(isSafeHexColor("#123; color: red")).toBe(false);
  });
});

describe("SingleStageController muted live-growth preview helpers", () => {
  it("appends pm_muted=1 cleanly while preserving existing query params and posts pm:preview:setMuted to exact origin", async () => {
    const stage = new SingleStageController();
    const preview = makePreview({ baseUrl: "http://127.0.0.1:4123/?custom=keep" });

    const mutedUrl = stage.buildPreviewUrl(preview, true, true);
    expect(mutedUrl).toContain("custom=keep");
    expect(mutedUrl).toContain("seed=42");
    expect(mutedUrl).toContain("scene=main");
    expect(mutedUrl).toContain("pm_rev=1");
    expect(mutedUrl).toContain("pm_bridge=1");
    expect(mutedUrl).toContain("pm_muted=1");

    const unmutedUrl = stage.buildPreviewUrl(preview, true, false);
    expect(unmutedUrl).toContain("custom=keep");
    expect(unmutedUrl).not.toContain("pm_muted");

    // Preserve trailing slash on subpath baseUrls so relative ./assets and ./game.js resolve inside the subpath
    const subpathUrl = new URL(
      stage.buildPreviewUrl(makePreview({ baseUrl: "http://127.0.0.1:4123/draft" }), true, false),
    );
    expect(subpathUrl.pathname).toBe("/draft/");
    expect(subpathUrl.searchParams.get("pm_bridge")).toBe("1");

    // Safe no-op before mount
    expect(stage.setPreviewMuted(true)).toBe(false);

    const postMessage = vi.fn();
    let src = "about:blank";
    const iframe = Object.assign(new EventTarget(), {
      contentWindow: { postMessage },
    });
    Object.defineProperty(iframe, "src", {
      get: () => src,
      set: (url: string) => {
        src = url;
        queueMicrotask(() => iframe.dispatchEvent(new Event("load")));
      },
    });

    const res = await stage.mount(iframe as unknown as HTMLIFrameElement, {
      preview: makePreview(),
      enableBridge: false,
      muted: true,
    });
    expect(res.mounted).toBe(true);
    expect(src).toContain("pm_muted=1");
    expect(stage.isPreviewMuted()).toBe(true);

    expect(stage.setPreviewMuted(false)).toBe(true);
    expect(stage.isPreviewMuted()).toBe(false);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenCalledWith(
      { type: "pm:preview:setMuted", protocolVersion: 1, nonce: preview.bridgeNonce, requestSeq: 2, muted: false },
      "http://127.0.0.1:4123",
    );

    // Verified pm:preview:muteAck updates awaitingGesture state & rejects spoofed origins/sources
    const ackCb = vi.fn();
    stage.onMuteAck(ackCb);
    expect(
      stage.handleMuteAckMessageEvent({
        origin: "http://127.0.0.1:9999",
        source: iframe.contentWindow,
        data: { type: "pm:preview:muteAck", protocolVersion: 1, nonce: preview.bridgeNonce, requestSeq: 2, muted: false, awaitingGesture: true },
      }),
    ).toBeNull();
    expect(
      stage.handleMuteAckMessageEvent({
        origin: "http://127.0.0.1:4123",
        source: {},
        data: { type: "pm:preview:muteAck", protocolVersion: 1, nonce: preview.bridgeNonce, requestSeq: 2, muted: false, awaitingGesture: true },
      }),
    ).toBeNull();
    expect(ackCb).not.toHaveBeenCalled();

    const verifiedAck = stage.handleMuteAckMessageEvent({
      origin: "http://127.0.0.1:4123",
      source: iframe.contentWindow,
      data: { type: "pm:preview:muteAck", protocolVersion: 1, nonce: preview.bridgeNonce, requestSeq: 2, muted: false, awaitingGesture: true },
    });
    expect(verifiedAck).toEqual({ muted: false, awaitingGesture: true });
    expect(stage.isMuteAwaitingGesture()).toBe(true);
    expect(ackCb).toHaveBeenCalledWith({ muted: false, awaitingGesture: true });
  });

  it("checks stage ownership after capture and restores the previous URL and mute on a rejected candidate", async () => {
    const originalWindow = globalThis.window;
    const fakeWindow = new EventTarget();
    vi.stubGlobal("window", fakeWindow);
    const stage = new SingleStageController();
    const previous = makePreview({ revision: 1, bridgeNonce: "" });
    const candidate = makePreview({ isDraft: true, candidateId: CAND_UUID_1, origin: "http://127.0.0.1:4124", baseUrl: "http://127.0.0.1:4124" });
    const navigations: string[] = [];
    const target = {
      postMessage(data: { type: string }) {
        if (data.type !== "pm:preview:checkFrame") return;
        fakeWindow.dispatchEvent(Object.assign(new Event("message"), { source: target, origin: candidate.origin,
          data: { type: "pm:preview:frameReady", protocolVersion: 1, nonce: candidate.bridgeNonce, artifactDigestHex: candidate.artifactDigestHex },
        }));
      },
    };
    const iframe = Object.assign(new EventTarget(), { contentWindow: target });
    Object.defineProperty(iframe, "src", {
      get: () => navigations.at(-1) ?? "about:blank",
      set: (url: string) => {
        navigations.push(url);
        queueMicrotask(() => iframe.dispatchEvent(new Event("load")));
      },
    });
    const frame = iframe as unknown as HTMLIFrameElement;
    const settle = vi.fn(async (_accept: boolean) => false);
    const freeze = vi.fn((_url: string | null) => {});
    try {
      await stage.mount(frame, { preview: previous, muted: true, enableBridge: false });
      const currentUrl = navigations.at(-1);
      const run = await stage.mount(frame, {
        preview: candidate, enableBridge: false, captureFreezeFrame: true,
        captureRect: async () => TINY_PNG_DATA_URL,
        onFreezeFrame: freeze,
        candidateSwap: { canLeaveCurrentFrame: () => false, canRestore: () => true, settle },
      });
      expect(run.mounted).toBe(false);
      expect(navigations).toEqual([currentUrl]);
      expect(stage.getCurrentPreview()).toBe(previous);
      expect(settle.mock.calls).toEqual([[false]]);

      const rejected = await stage.mount(frame, {
        preview: candidate, enableBridge: false, captureFreezeFrame: true,
        captureRect: async () => TINY_PNG_DATA_URL,
        onFreezeFrame: freeze,
        candidateSwap: { canLeaveCurrentFrame: () => true, canRestore: () => true, settle },
      });
      expect(rejected.mounted).toBe(false);
      expect(settle.mock.calls).toEqual([[false], [true], [false]]);
      expect(navigations.some((url) => url.startsWith(candidate.origin))).toBe(true);
      expect(navigations.at(-1)).toBe(currentUrl);
      expect(stage.getCurrentPreview()).toBe(previous);
      expect(stage.isPreviewMuted()).toBe(true);
      expect(freeze.mock.calls.map(([url]) => url)).toEqual([null, TINY_PNG_DATA_URL, null]);
    } finally {
      stage.dispose();
      vi.stubGlobal("window", originalWindow);
    }
  });
});

describe("LiveGrowthController stage HUD, bubbles, audio audition & milestone timeline", () => {
  let prevDocument: unknown;
  let prevWindow: unknown;
  let hudEl: SafeElement;
  let bubblesEl: SafeElement;
  let timelineEl: SafeElement;

  beforeEach(() => {
    prevDocument = globalThis.document;
    prevWindow = globalThis.window;
    (globalThis as unknown as { document: unknown }).document = {
      createElement: (tag: string) => new SafeElement(tag),
      createElementNS: (_ns: string, tag: string) => new SafeElement(tag),
    };
    (globalThis as unknown as { window: unknown }).window = {
      innerWidth: 1280,
      innerHeight: 800,
    };
    hudEl = new SafeElement("div");
    bubblesEl = new SafeElement("aside");
    timelineEl = new SafeElement("section");
  });

  afterEach(() => {
    (globalThis as unknown as { document: unknown }).document = prevDocument;
    (globalThis as unknown as { window: unknown }).window = prevWindow;
  });

  it("handles calm live_preview_building, auto-mounts live_preview_updated muted, toggles unmute live, and captures thumbnail", async () => {
    let snap: StudioProjectSnapshot | null = makeSnapshot([], null);
    let mountedPreview: PreviewSessionInfo | null = null;
    const setPreviewMuted = vi.fn(() => true);
    const onMountLiveCandidate = vi.fn(async (candidateId: string) => {
      const digest = candidateId === CAND_UUID_1 ? "b".repeat(64) : "c".repeat(64);
      mountedPreview = makePreview({
        isDraft: true,
        candidateId,
        artifactDigestHex: digest,
        revision: null,
        turnToken: "turn-1",
      });
      return mountedPreview;
    });
    const onCaptureThumbnail = vi.fn(async () => TINY_PNG_DATA_URL);
    const onChromeUpdated = vi.fn();

    const ctrl = createLiveGrowthController({
      hudContainer: hudEl as unknown as HTMLElement,
      bubblesContainer: bubblesEl as unknown as HTMLElement,
      timelineContainer: timelineEl as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedPreview: () => mountedPreview,
      getActiveTurnToken: () => "turn-1",
      isProjectSwitching: () => false,
      setPreviewMuted,
      onMountLiveCandidate,
      onCaptureThumbnail,
      onChromeUpdated,
      captureThumbnailDelayMs: 0,
    });

    ctrl.beginTurn("turn-1", "sess-1");

    // 1. Calm building event keeps stage calm with zero mount error
    const handledBuild = ctrl.handleStudioEvent({
      seq: 1,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-1",
      timestamp: "2026-12-08T02:01:00.000Z",
      event: {
        type: "live_preview_building",
        probeState: "editing_in_progress",
        message: "正在编写多文件改动...",
        keepingLastGood: true,
        timestamp: "2026-12-08T02:01:00.000Z",
      },
    });
    expect(handledBuild).toBe(true);
    expect(hudEl.classList.contains("hidden")).toBe(false);
    expect(hudEl.textContent).toContain("正在编写多文件改动...");
    expect(hudEl.textContent).toContain("当前画面保持运行");
    expect(onMountLiveCandidate).not.toHaveBeenCalled();

    // 2. Live update auto-mounts with captureFreeze + default muted=true + isLiveGrowth=true
    const handledUpdate = ctrl.handleStudioEvent({
      seq: 2,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-1",
      timestamp: "2026-12-08T02:01:05.000Z",
      event: {
        type: "live_preview_updated",
        candidateId: CAND_UUID_1,
        artifactDigestHex: "b".repeat(64),
        milestoneIndex: 1,
        stageKind: "model3d",
        badgeLabel: "✨ 新 3D 模型已生成 · 可查看",
        milestoneLabel: "换上3D角色",
        changedFiles: ["assets/hero.glb"],
        buildDurationMs: 160,
        muteByDefault: true,
        timestamp: "2026-12-08T02:01:05.000Z",
      },
    });
    expect(handledUpdate).toBe(true);
    expect(onMountLiveCandidate).toHaveBeenCalledWith(CAND_UUID_1, expect.objectContaining({
      captureFreeze: true,
      muted: true,
      isLiveGrowth: true,
    }));
    await flushMicrotasks();

    expect(hudEl.textContent).toContain("✨ 新 3D 模型已生成 · 可查看");
    expect(onCaptureThumbnail).toHaveBeenCalledTimes(1);
    expect(onChromeUpdated).toHaveBeenCalled();

    // Verify captured thumbnail populated into the expanded milestone timeline
    timelineEl.find((node) => node.dataset.action === "toggle-timeline")!.click();
    const thumbImg = timelineEl.find((node) => node.tagName === "IMG" && node.classList.contains("pm-lg-milestone-img"));
    expect(thumbImg?.src).toBe(TINY_PNG_DATA_URL);

    // 3. Click Mute/Unmute button toggles live without reloading
    const muteBtn = hudEl.find((node) => node.dataset.action === "toggle-mute");
    expect(muteBtn).toBeDefined();
    expect(muteBtn?.textContent).toContain("已静音 · 点此开启声音");
    muteBtn!.click();
    expect(setPreviewMuted).toHaveBeenCalledWith(false);
    expect(ctrl.isAutoMuted()).toBe(false);

    const muteBtnAfter = hudEl.find((node) => node.dataset.action === "toggle-mute");
    expect(muteBtnAfter?.textContent).toContain("静音");
    expect(muteBtnAfter?.textContent).not.toContain("已静音");

    // Awaiting gesture ack displays calm user-gesture hint
    ctrl.handleMuteAck({ muted: false, awaitingGesture: true });
    expect(hudEl.find((node) => node.dataset.action === "toggle-mute")?.textContent).toContain("点一下画面开启声音");
    ctrl.handleMuteAck({ muted: false, awaitingGesture: false });

    // 4. An occupied stage offers a manual update and retains the explicit unmute choice
    ctrl.handleStudioEvent({
      seq: 3,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-1",
      timestamp: "2026-12-08T02:01:12.000Z",
      event: {
        type: "live_preview_updated",
        candidateId: CAND_UUID_2,
        artifactDigestHex: "c".repeat(64),
        milestoneIndex: 2,
        stageKind: "vfx_audio",
        badgeLabel: "✨ 新特效已生成 · 可查看",
        milestoneLabel: "接入技能特效",
        changedFiles: ["src/vfx/slash.vfx.json"],
        buildDurationMs: 120,
        muteByDefault: true,
        timestamp: "2026-12-08T02:01:12.000Z",
      },
    });
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(1);
    expect(ctrl.applyPendingCandidate()).toBe(true);
    await flushMicrotasks();
    expect(onMountLiveCandidate).toHaveBeenLastCalledWith(CAND_UUID_2, expect.objectContaining({
      captureFreeze: true,
      muted: false,
      isLiveGrowth: true,
    }));

    // 5. Turn commits cleanly -> transitions in-turn checkpoints into committed revisions & hides active HUD pill
    snap = makeSnapshot([1], 1);
    mountedPreview = makePreview({ revision: 1 });
    ctrl.finishTurn("committed", snap, mountedPreview);
    expect(hudEl.classList.contains("hidden")).toBe(true);
    expect(ctrl.hasLivePreview()).toBe(false);
    ctrl.dispose();
  });

  it("never interrupts an actively playing user in stageFrame, queues '✨ 有新画面 · 点击切换', deduplicates candidate_preview_ready, and only inherits thumbnails on exact digest match", async () => {
    const fakeStageFrame = new SafeElement("iframe");
    let activeElement: unknown = null;
    let pointerLockElement: unknown = null;
    (globalThis as unknown as { document: Record<string, unknown> }).document = {
      createElement: (tag: string) => new SafeElement(tag),
      createElementNS: (_ns: string, tag: string) => new SafeElement(tag),
      get activeElement() {
        return activeElement;
      },
      get pointerLockElement() {
        return pointerLockElement;
      },
    };

    const digest1 = "1".repeat(64);
    const digest2 = "2".repeat(64);
    const digest3 = "3".repeat(64);
    let activeTurnToken = "turn-play";
    let snap: StudioProjectSnapshot | null = makeSnapshot([], null);
    let mountedPreview: PreviewSessionInfo | null = null;
    const getMountedPreview = (): PreviewSessionInfo | null => mountedPreview;
    const onMountLiveCandidate = vi.fn(async (candidateId: string) => {
      const digest = candidateId === CAND_UUID_1 ? digest1 : candidateId === CAND_UUID_2 ? digest2 : digest3;
      mountedPreview = makePreview({
        isDraft: true,
        candidateId,
        artifactDigestHex: digest,
        revision: null,
        turnToken: activeTurnToken,
      });
      return mountedPreview;
    });

    const ctrl = createLiveGrowthController({
      hudContainer: hudEl as unknown as HTMLElement,
      bubblesContainer: bubblesEl as unknown as HTMLElement,
      timelineContainer: timelineEl as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedPreview,
      getActiveTurnToken: () => activeTurnToken,
      getActiveTab: () => "game",
      getStageFrame: () => fakeStageFrame,
      isProjectSwitching: () => false,
      setPreviewMuted: vi.fn(),
      onMountLiveCandidate,
      onCaptureThumbnail: async () => TINY_PNG_DATA_URL_2,
      captureThumbnailDelayMs: 0,
    });

    ctrl.beginTurn("turn-play", "sess-1");

    // 1. Blank stage auto-mounts first candidate immediately (muted=true)
    ctrl.handleStudioEvent({
      seq: 1,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-play",
      timestamp: "2026-12-08T02:20:00.000Z",
      event: {
        type: "live_preview_updated",
        candidateId: CAND_UUID_1,
        artifactDigestHex: digest1,
        milestoneIndex: 1,
        stageKind: "graybox",
        badgeLabel: "✨ 新画面可查看 · 亮屏骨架",
        milestoneLabel: "亮屏骨架",
        changedFiles: ["src/main.ts"],
        buildDurationMs: 90,
        muteByDefault: true,
        thumbnailDataUrl: TINY_PNG_DATA_URL,
        timestamp: "2026-12-08T02:20:00.000Z",
      },
    });
    await flushMicrotasks();
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(1);
    expect(getMountedPreview()?.candidateId).toBe(CAND_UUID_1);

    // Duplicate candidate_preview_ready with SAME artifactDigestHex must NOT double-mount, and upgrades badge honestly!
    ctrl.handleCandidatePreviewReady(CAND_UUID_4, digest1, "turn-play", true);
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(1);
    expect(hudEl.textContent).toContain("✨ 实机试玩通过 · 可试玩");

    // 2. User focuses inside stageFrame (actively playing!) -> subsequent update MUST NOT auto-swap!
    activeElement = fakeStageFrame;
    ctrl.handleStudioEvent({
      seq: 2,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-play",
      timestamp: "2026-12-08T02:20:10.000Z",
      event: {
        type: "live_preview_updated",
        candidateId: CAND_UUID_2,
        artifactDigestHex: digest2,
        milestoneIndex: 2,
        stageKind: "model3d",
        badgeLabel: "✨ 新 3D 模型已生成 · 可查看",
        milestoneLabel: "换上3D角色",
        changedFiles: ["assets/hero.glb"],
        buildDurationMs: 110,
        muteByDefault: true,
        thumbnailDataUrl: TINY_PNG_DATA_URL_2,
        timestamp: "2026-12-08T02:20:10.000Z",
      },
    });
    await flushMicrotasks();
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(1);
    expect(getMountedPreview()?.candidateId).toBe(CAND_UUID_1);

    const swapBtn = hudEl.find((n) => n.dataset.action === "apply-pending-candidate");
    expect(swapBtn).toBeDefined();
    expect(swapBtn?.textContent).toBe("✨ 有新画面 · 点击切换");
    expect(swapBtn?.dataset.candidateId).toBe(CAND_UUID_2);

    // A third update while user is still playing coalesces cleanly to the latest pending candidate
    ctrl.handleStudioEvent({
      seq: 3,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-play",
      timestamp: "2026-12-08T02:20:20.000Z",
      event: {
        type: "live_preview_updated",
        candidateId: CAND_UUID_3,
        artifactDigestHex: digest3,
        milestoneIndex: 3,
        stageKind: "vfx_audio",
        badgeLabel: "✨ 新特效已生成 · 可查看",
        milestoneLabel: "接入技能特效",
        changedFiles: ["src/vfx/slash.vfx.json"],
        buildDurationMs: 100,
        muteByDefault: true,
        thumbnailDataUrl: TINY_PNG_DATA_URL_2,
        timestamp: "2026-12-08T02:20:20.000Z",
      },
    });
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(1);
    const latestSwapBtn = hudEl.find((n) => n.dataset.action === "apply-pending-candidate");
    expect(latestSwapBtn?.dataset.candidateId).toBe(CAND_UUID_3);

    // 3. Clicking "✨ 有新画面 · 点击切换" swaps immediately with captureFreeze: true!
    latestSwapBtn!.click();
    await flushMicrotasks();
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(2);
    expect(onMountLiveCandidate).toHaveBeenLastCalledWith(CAND_UUID_3, expect.objectContaining({
      captureFreeze: true,
      muted: true,
      isLiveGrowth: true,
    }));
    expect(hudEl.find((n) => n.dataset.action === "apply-pending-candidate")).toBeUndefined();

    // Verify pure shouldDeferLiveAutoSwap helper covers pointerLock, annotate, record, A/B, tuning, and non-game tab
    expect(shouldDeferLiveAutoSwap({ hasMountedPreview: true, pointerLockElement: {} })).toBe(true);
    expect(shouldDeferLiveAutoSwap({ hasMountedPreview: true, isAnnotating: true })).toBe(true);
    expect(shouldDeferLiveAutoSwap({ hasMountedPreview: true, isRecording: true })).toBe(true);
    expect(shouldDeferLiveAutoSwap({ hasMountedPreview: true, isAbComparing: true })).toBe(true);
    expect(shouldDeferLiveAutoSwap({ hasMountedPreview: true, isTuningActive: true })).toBe(true);
    expect(shouldDeferLiveAutoSwap({ hasMountedPreview: true, activeTab: "code" })).toBe(true);
    expect(shouldDeferLiveAutoSwap({ hasMountedPreview: true, activeTab: "game" })).toBe(true);

    // 4. Safe thumbnail provenance: mismatching committed artifactDigestHex MUST NOT inherit live thumbnail!
    const mismatchSnap = makeSnapshot([1], 1);
    (mismatchSnap.revisions[0] as unknown as { artifactDigestHex: string }).artifactDigestHex = "f".repeat(64);
    ctrl.finishTurn("committed", mismatchSnap, makePreview({ revision: 1, artifactDigestHex: "f".repeat(64) }));
    expect(ctrl.getCommittedThumbnail(1, "f".repeat(64))).toBeUndefined();

    // 5. Exact matching committed artifactDigestHex DOES inherit the live thumbnail!
    activeTurnToken = "turn-match";
    ctrl.beginTurn("turn-match", "sess-1");
    ctrl.handleStudioEvent({
      seq: 10,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-match",
      timestamp: "2026-12-08T02:25:00.000Z",
      event: {
        type: "live_preview_updated",
        candidateId: CAND_UUID_2,
        artifactDigestHex: "2".repeat(64),
        milestoneIndex: 1,
        stageKind: "polish",
        badgeLabel: "✨ 实机试玩通过 · 可试玩",
        milestoneLabel: "成品打磨",
        changedFiles: ["src/main.ts"],
        buildDurationMs: 80,
        muteByDefault: true,
        timestamp: "2026-12-08T02:25:00.000Z",
      },
    });
    expect(ctrl.applyPendingCandidate()).toBe(true);
    await flushMicrotasks();
    const matchSnap = makeSnapshot([1, 2], 2);
    ctrl.finishTurn("committed", matchSnap, makePreview({ revision: 2, artifactDigestHex: digest2 }));
    expect(ctrl.getCommittedThumbnail(2, digest2)).toBe(TINY_PNG_DATA_URL_2);
    expect(ctrl.getCommittedThumbnail(2, digest1)).toBeUndefined();
    expect(ctrl.getCommittedThumbnail(2, undefined)).toBeUndefined();
    expect(ctrl.getCommittedThumbnail(2, "")).toBeUndefined();
    expect(ctrl.getCommittedThumbnail(99, undefined)).toBeUndefined();

    pointerLockElement = null;
    activeElement = null;
    ctrl.dispose();
  });

  it("renders all live bubble kinds safely, trims to latest 5, and manages inline audio audition cleanly", async () => {
    const snap = makeSnapshot([1], 1);
    const createdAudios: FakeAudio[] = [];
    const readWorkspaceMediaAsset = vi.fn(async () => ({ dataUrl: TINY_WAV_DATA_URL_2 }));

    const ctrl = createLiveGrowthController({
      hudContainer: hudEl as unknown as HTMLElement,
      bubblesContainer: bubblesEl as unknown as HTMLElement,
      timelineContainer: timelineEl as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedPreview: () => makePreview(),
      getActiveTurnToken: () => "turn-2",
      isProjectSwitching: () => false,
      setPreviewMuted: vi.fn(),
      onMountLiveCandidate: vi.fn(async () => null),
      readWorkspaceMediaAsset,
      createAudio: (src) => {
        const audio = new FakeAudio(src);
        createdAudios.push(audio);
        return audio;
      },
    });

    ctrl.beginTurn("turn-2", "sess-1");
    const mediaRef = { attemptId: "attempt-2", assetId: CAND_UUID_1, sha256Hex: "a".repeat(64) };

    const emitBubble = (seq: number, bubble: Record<string, unknown>) => {
      ctrl.handleStudioEvent({
        seq,
        projectId: "proj-1",
        projectSessionId: "sess-1",
        turnToken: "turn-2",
        timestamp: "2026-12-08T02:05:00.000Z",
        event: { type: "live_growth_bubble", bubble },
      });
    };

    // Emit 6 bubbles to verify auto-trimming to MAX_VISIBLE_BUBBLES (5)
    emitBubble(1, {
      bubbleId: "b-0-evicted",
      kind: "image",
      title: "旧贴图",
      thumbnailDataUrl: TINY_PNG_DATA_URL,
      timestamp: "2026-12-08T02:05:00.000Z",
    });
    emitBubble(2, {
      bubbleId: "b-1-img",
      kind: "playtest_screenshot",
      title: "<script>alert(1)</script> 实机截图",
      subtitle: "桌面视口首帧",
      thumbnailDataUrl: TINY_PNG_DATA_URL,
      timestamp: "2026-12-08T02:05:01.000Z",
    });
    emitBubble(3, {
      bubbleId: "b-2-glb",
      kind: "model3d",
      title: "3D 主角模型已上线",
      model3dSummary: { triangles: 12400, meshes: 3, animations: 2, bytes: 420 * 1024 },
      timestamp: "2026-12-08T02:05:02.000Z",
    });
    emitBubble(4, {
      bubbleId: "b-3-vfx",
      kind: "vfx",
      title: "新特效已生成",
      vfxSummary: {
        recipeId: "frost-nova",
        layerCount: 5,
        palette: ["#38BDF8", "#E0F2FE", "bad-color", "#0EA5E9"],
      },
      timestamp: "2026-12-08T02:05:03.000Z",
    });
    emitBubble(5, {
      bubbleId: "b-4-sfx",
      kind: "audio_sfx",
      title: "斩击音效已接入",
      durationSec: 1.8,
      audioDataUrl: TINY_WAV_DATA_URL,
      timestamp: "2026-12-08T02:05:04.000Z",
    });
    emitBubble(6, {
      bubbleId: "b-5-bgm",
      kind: "audio_music",
      title: "主题背景音乐已就绪",
      relPath: "assets/audio/theme_bgm.wav",
      mediaRef,
      durationSec: 42,
      timestamp: "2026-12-08T02:05:05.000Z",
    });

    expect(bubblesEl.find((n) => n.classList.contains("pm-lg-bubble-card"))).toBeUndefined();
    bubblesEl.find((n) => n.classList.contains("pm-lg-bubbles-toggle"))!.click();
    const cards = bubblesEl.findAll((node) => node.classList.contains("pm-lg-bubble-card"));
    expect(cards).toHaveLength(MAX_VISIBLE_BUBBLES);
    expect(cards.some((c) => c.dataset.bubbleId === "b-0-evicted")).toBe(false);

    // Safe textContent rendering (no script tag created!)
    expect(bubblesEl.find((n) => n.tagName === "SCRIPT")).toBeUndefined();
    expect(cards[0]!.textContent).toContain("<script>alert(1)</script> 实机截图");
    expect(cards[0]!.find((n) => n.tagName === "IMG")?.src).toBe(TINY_PNG_DATA_URL);

    // Model3D metrics
    expect(cards[1]!.textContent).toContain("12.4k 面 · 3 网格 · 2 动画");

    // VFX swatches strictly filtered to valid hex colors
    const swatches = cards[2]!.findAll((n) => n.classList.contains("pm-lg-vfx-swatch"));
    expect(swatches).toHaveLength(3);
    expect(swatches.map((s) => s.style.backgroundColor)).toEqual(["#38BDF8", "#E0F2FE", "#0EA5E9"]);
    expect(cards[2]!.textContent).toContain("5 层特效");

    // Inline SFX audio play
    const sfxPlayBtn = cards[3]!.find((n) => n.dataset.action === "play-audio");
    sfxPlayBtn!.click();
    await flushMicrotasks();
    expect(createdAudios).toHaveLength(1);
    expect(createdAudios[0]!.src).toBe(TINY_WAV_DATA_URL);
    expect(createdAudios[0]!.playCalls).toBe(1);
    expect(createdAudios[0]!.playing).toBe(true);

    // Lazy BGM audio play pauses SFX first and fetches via readWorkspaceMediaAsset(turnToken)
    const bgmPlayBtn = bubblesEl
      .find((n) => n.dataset.bubbleId === "b-5-bgm")
      ?.find((n) => n.dataset.action === "play-audio");
    bgmPlayBtn!.click();
    await flushMicrotasks();

    expect(createdAudios[0]!.pauseCalls).toBeGreaterThanOrEqual(1);
    expect(createdAudios[0]!.playing).toBe(false);
    expect(readWorkspaceMediaAsset).toHaveBeenCalledWith({
      projectId: "proj-1",
      projectSessionId: "sess-1",
      relPath: "assets/audio/theme_bgm.wav",
      mediaRef,
      turnToken: "turn-2",
    });
    expect(createdAudios).toHaveLength(2);
    expect(createdAudios[1]!.src).toBe(TINY_WAV_DATA_URL_2);
    expect(createdAudios[1]!.playCalls).toBe(1);

    // Project switch immediately stops active audio & clears bubbles
    ctrl.resetForProjectSwitch("sess-2");
    expect(createdAudios[1]!.pauseCalls).toBeGreaterThanOrEqual(1);
    expect(createdAudios[1]!.playing).toBe(false);
    expect(bubblesEl.classList.contains("hidden")).toBe(true);
    ctrl.dispose();
  });

  it("shows only valid in-turn milestones and ignores late events after the turn closes", async () => {
    const snap = makeSnapshot([1, 2], 2);
    const onMountLiveCandidate = vi.fn(async () => null);
    const ctrl = createLiveGrowthController({
      hudContainer: hudEl as unknown as HTMLElement,
      bubblesContainer: bubblesEl as unknown as HTMLElement,
      timelineContainer: timelineEl as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedPreview: () => makePreview({ revision: 2 }),
      getActiveTurnToken: () => "turn-3",
      isProjectSwitching: () => false,
      setPreviewMuted: vi.fn(),
      onMountLiveCandidate,
    });

    ctrl.syncProjectSnapshot(snap, makePreview({ revision: 2 }));
    expect(timelineEl.classList.contains("hidden")).toBe(true);
    ctrl.beginTurn("turn-3", "sess-1");
    const event = {
      seq: 10,
      projectId: "proj-1",
      projectSessionId: "sess-1",
      turnToken: "turn-3",
      timestamp: "2026-12-08T02:10:00.000Z",
      event: {
        type: "live_preview_updated",
        candidateId: CAND_UUID_1,
        artifactDigestHex: "d".repeat(64),
        milestoneIndex: 1,
        stageKind: "graybox",
        badgeLabel: "✨ 新画面可查看 · 亮屏骨架",
        milestoneLabel: "亮屏骨架",
        changedFiles: ["src/main.ts"],
        buildDurationMs: 95,
        muteByDefault: true,
        thumbnailDataUrl: TINY_PNG_DATA_URL,
        timestamp: "2026-12-08T02:10:00.000Z",
      },
    } as const;
    ctrl.handleStudioEvent({ ...event, event: { ...event.event, changedFiles: [...event.event.changedFiles] } });
    expect(timelineEl.textContent).toContain("本轮试玩");
    expect(timelineEl.classList.contains("is-collapsed")).toBe(true);
    timelineEl.find((n) => n.dataset.action === "toggle-timeline")!.click();
    const item = timelineEl.find((n) => n.dataset.candidateId === CAND_UUID_1)!;
    item.dispatch("mouseenter");
    expect(timelineEl.find((n) => n.classList.contains("pm-lg-milestone-popover"))?.textContent).toContain("亮屏骨架");
    item.find((n) => n.dataset.action === "mount-live-candidate")!.click();
    expect(onMountLiveCandidate).toHaveBeenCalledWith(CAND_UUID_1, expect.objectContaining({
      captureFreeze: true, muted: true, isLiveGrowth: true,
    }));
    await flushMicrotasks();

    ctrl.handleCandidateEvicted(CAND_UUID_1, "turn-3");
    expect(timelineEl.classList.contains("hidden")).toBe(true);
    ctrl.finishTurn("failed", snap);
    ctrl.handleStudioEvent({ ...event, event: { ...event.event, changedFiles: [...event.event.changedFiles] } });
    expect(timelineEl.classList.contains("hidden")).toBe(true);
    expect(hudEl.classList.contains("hidden")).toBe(true);
    expect(onMountLiveCandidate).toHaveBeenCalledTimes(1);
    ctrl.dispose();
  });

  it("clamps anchored milestone preview popover cleanly within viewport boundaries", () => {
    const leftEdge = computeMilestonePopoverPosition(
      { left: 4, top: 520, right: 116, bottom: 604, width: 112, height: 84 },
      1024,
      720,
    );
    expect(leftEdge.left).toBe(12);
    expect(leftEdge.placement).toBe("above");

    const rightEdge = computeMilestonePopoverPosition(
      { left: 940, top: 520, right: 1052, bottom: 604, width: 112, height: 84 },
      1024,
      720,
    );
    expect(rightEdge.left).toBe(1024 - 264 - 12);
    expect(rightEdge.placement).toBe("above");

    const topEdge = computeMilestonePopoverPosition(
      { left: 300, top: 20, right: 412, bottom: 104, width: 112, height: 84 },
      1024,
      720,
    );
    expect(topEdge.placement).toBe("below");
    expect(topEdge.top).toBe(112);
  });
});

describe("live-growth.css Apple HIG & macOS Craft hygiene", () => {
  it("uses frosted glass, dark+light theme parity, tabular-nums, and zero neon purple glows", async () => {
    const css = await readFile(new URL("./live-growth.css", import.meta.url), "utf8");
    expect(css).toContain("backdrop-filter: blur(24px) saturate(180%)");
    expect(css).toContain('[data-theme="light"]');
    expect(css).toContain("font-variant-numeric: tabular-nums");
    expect(css).toContain("aspect-ratio: 16 / 9");
    expect(css).toContain('.stage-pane[data-has-project="false"] .pm-lg-timeline');
    expect(css).toContain(".window.stage-fullscreen .pm-lg-timeline");
    expect(css).not.toMatch(/#(?:a855f7|c026d3|d946ef|9333ea)|magenta/i);
  });
});
