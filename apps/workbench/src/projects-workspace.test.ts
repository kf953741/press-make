import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LOCAL_HARBOR_POST_SKELETON_ID,
  LOCAL_PLAYABLE_PILOTS,
  type ArtRecipeFamilyId,
} from "@pressmake/protocol";
import { createProjectsWorkspace } from "./projects-workspace.js";
import { AI_SETTINGS_UPDATED_EVENT, enqueueAiSettingsWrite } from "./settings/ai-settings-sync.js";
import {
  INSTANT_ORIGINAL_DRAFTS_STORAGE_KEY,
  MAX_INSTANT_ORIGINAL_DRAFTS,
  WELCOME_ORIGINAL_DRAFT_STORAGE_KEY,
  WELCOME_ORIGINAL_DRAFT_TTL_MS,
  computeAiConnectionFingerprint,
  computeExpectedManagedWorkspaceDir,
  readInstantOriginalDrafts,
  readWelcomeOriginalDraft,
  resolveInterruptedTurnOriginalAttachments,
  upsertInstantOriginalDraft,
  writeWelcomeOriginalDraft,
  type InstantOriginalDraftRecord,
  type WelcomeOriginalDraftRecord,
} from "./welcome-original.js";
import { readCachedRailProjects } from "./rail-projects-cache.js";

type RealFastPlannerFn = (req: {
  prompt: string;
  preferredArtRecipeFamily?: ArtRecipeFamilyId;
}) => FastFirstPlayablePlanResponse;

let cachedRealPlanner: RealFastPlannerFn | null = null;
async function ensureRealFastPlannerLoaded(): Promise<RealFastPlannerFn> {
  if (!cachedRealPlanner) {
    const modUrl = new URL(
      "../../../packages/studio-host/dist/director/fast-first-playable-director.js",
      import.meta.url,
    ).href;
    const mod = (await import(modUrl)) as { planFastFirstPlayable: RealFastPlannerFn };
    cachedRealPlanner = mod.planFastFirstPlayable;
  }
  return cachedRealPlanner;
}
async function runRealFastPlanner(req: {
  prompt: string;
  preferredArtRecipeFamily?: ArtRecipeFamilyId;
}): Promise<FastFirstPlayablePlanResponse> {
  const planner = await ensureRealFastPlannerLoaded();
  return planner(req);
}
import { createWorkbenchState } from "./state.js";
import type {
  FastFirstPlayablePlanResponse,
  ManagedProjectSummary,
  PreviewSessionInfo,
  StudioProjectSnapshot,
  TurnExecutionResult,
} from "./types.js";

class FakeClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.set.add(t);
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t);
  }
  toggle(token: string, force?: boolean) {
    const next = force ?? !this.set.has(token);
    if (next) this.set.add(token);
    else this.set.delete(token);
    return next;
  }
  contains(token: string) {
    return this.set.has(token);
  }
}

class FakeNode {
  tagName: string;
  id: string;
  className = "";
  classList = new FakeClassList();
  textContent = "";
  value = "";
  placeholder = "";
  title = "";
  src = "";
  alt = "";
  disabled = false;
  type = "";
  maxLength = 0;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  children: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(tagName = "div", id = "") {
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }

  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }

  appendChild(child: FakeNode) {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  append(...nodes: FakeNode[]) {
    for (const n of nodes) this.appendChild(n);
  }

  insertBefore(child: FakeNode, ref: FakeNode | null) {
    if (!ref) return this.appendChild(child);
    if (child.parentElement) child.remove();
    const idx = this.children.indexOf(ref);
    child.parentElement = this;
    if (idx < 0) {
      this.children.push(child);
    } else {
      this.children.splice(idx, 0, child);
    }
    return child;
  }

  removeChild(child: FakeNode) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentElement = null;
    }
    return child;
  }

  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  replaceWith(next: FakeNode) {
    if (!this.parentElement) return;
    const parent = this.parentElement;
    const idx = parent.children.indexOf(this);
    if (next.parentElement) next.remove();
    next.parentElement = parent;
    if (idx >= 0) parent.children[idx] = next;
    this.parentElement = null;
  }

  addEventListener(type: string, fn: (ev: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchEvent(ev: { type: string; [key: string]: unknown }) {
    const list = this.listeners.get(ev.type) ?? [];
    for (const fn of [...list]) fn(ev);
    return true;
  }

  focus() {}

  setSelectionRange(_start: number, _end: number) {}

  querySelector(_sel: string): FakeNode | null {
    return null;
  }

  querySelectorAll(_sel: string): FakeNode[] {
    return [];
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSnapshot(opts: {
  projectId: string;
  projectSessionId: string;
  name: string;
  workspaceDir: string;
  previewRev?: number;
}): StudioProjectSnapshot {
  return {
    projectSessionId: opts.projectSessionId,
    workspaceDir: opts.workspaceDir,
    project: {
      projectId: opts.projectId,
      name: opts.name,
      engineId: "three-3d",
      skeletonId: "voxel-arena",
      createdAt: "2026-12-08T00:00:00.000Z",
    },
    pointers: {
      previewRev: opts.previewRev ?? 2,
      casVersion: 3,
      publishedRev: null,
    },
    syncState: {
      syncedCasVersion: 3,
      pendingSyncSourceRev: null,
    },
    bootstrapState: "ready",
    busyByOtherProcess: false,
    needsRepair: false,
    activeTurn: null,
    revisions: [],
    config: { specs: [], values: {} },
    constraints: {},
    assetsManifest: { slots: [] },
    preview: null,
  } as unknown as StudioProjectSnapshot;
}

function makeDom() {
  return {
    railProjects: new FakeNode("div", "rail-projects"),
    welcomeRecents: new FakeNode("section"),
    welcomeRecentsList: new FakeNode("div"),
    welcomeOverlay: new FakeNode("div"),
    projectsHubModal: new FakeNode("div"),
    hubProjectGrid: new FakeNode("div"),
    hubModalSub: new FakeNode("div"),
    hubFilterPills: new FakeNode("div"),
    newProjectModal: new FakeNode("div"),
    exportPopover: new FakeNode("div"),
    stageFrame: new FakeNode("iframe"),
    composerInput: new FakeNode("textarea"),
    godotStageBanner: new FakeNode("div"),
    blankStageBanner: new FakeNode("div"),
    bridgeCasSection: new FakeNode("section"),
    bridgeCasSize: new FakeNode("span"),
    bridgeCasDetail: new FakeNode("span"),
    btnBridgePruneCache: new FakeNode("button"),
    inpNewProjPrompt: new FakeNode("textarea"),
    btnNewProjEnhance: new FakeNode("button"),
    btnNewProjEnhanceUndo: new FakeNode("button"),
    newProjEnhanceStatus: new FakeNode("div"),
    newProjEnhanceChars: new FakeNode("span"),
    chkNewProjAutoEnhance: new FakeNode("input"),
  };
}

describe("projects-workspace — Cut #1 First-Frame Parallelism & Cut #2 Progressive Keyed Projects Hub", () => {
  beforeEach(() => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (text: string) => {
        const n = new FakeNode("#text");
        n.textContent = text;
        return n;
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("Red-Team #3 & Cut #1: mounts stage preview before slow refreshChatHistory finishes and discards stale Project A chat resolution after A -> B -> A switches", async () => {
    const snapA1 = makeSnapshot({
      projectId: "proj-a",
      projectSessionId: "sess-a-1",
      name: "Project A",
      workspaceDir: "/tmp/proj-a",
    });
    const snapB = makeSnapshot({
      projectId: "proj-b",
      projectSessionId: "sess-b-1",
      name: "Project B",
      workspaceDir: "/tmp/proj-b",
    });
    const snapA2 = makeSnapshot({
      projectId: "proj-a",
      projectSessionId: "sess-a-2",
      name: "Project A",
      workspaceDir: "/tmp/proj-a",
    });

    const openCalls: string[] = [];
    const openQueue = [snapA1, snapB, snapA2];
    const eventsOrder: string[] = [];
    const chatA1Deferred = deferred<void>();
    const chatBDeferred = deferred<void>();
    const chatA2Deferred = deferred<void>();

    const renderStreamCalls: Array<string | undefined> = [];
    const clearHistoryCalls: Array<unknown> = [];
    const state = createWorkbenchState();
    const dom = makeDom();

    const workspace = createProjectsWorkspace({
      dom: dom as never,
      state,
      desktop: {
        openProject: vi.fn(async ({ projectDir }: { projectDir: string }) => {
          openCalls.push(projectDir);
          return openQueue.shift()!;
        }),
        listManagedProjects: vi.fn(async () => []),
        getProjectStorageStats: vi.fn(async () => ({
          totalBytes: 1024,
          sourceSnapshotCount: 1,
          artifactCount: 1,
          reclaimableBytes: 0,
        })),
      } as never,
      stage: {
        setAbState: vi.fn(),
        unmount: vi.fn(async () => {}),
        getCurrentPreview: () => null,
        getAbState: () => null,
      } as never,
      shell: {
        isAnyWriteRunning: () => false,
        showToast: vi.fn(),
        updateStatusChrome: vi.fn(),
        isCurrentWorkspaceRevision: () => true,
        setActiveTab: vi.fn(),
        isSyncPendingSnapshot: () => false,
      } as never,
      settings: {
        t: (key: string) => key,
        isGodotSurfaceVisible: () => false,
        syncGodotPluginVisibility: vi.fn(),
        refreshStudioForProject: vi.fn(),
        renderGodotUi: vi.fn(),
        refreshGodotStatus: vi.fn(async () => null),
      } as never,
      assets: {
        syncArtBibleSnapshot: vi.fn(),
        resetWorkspaceAssets: vi.fn(),
        renderAssetsPanel: vi.fn(),
        renderArtBibleCard: vi.fn(),
        refreshWorkspaceMediaSection: vi.fn(async () => {}),
      } as never,
      exporter: {
        invalidateProjectOperations: vi.fn(),
        closeExportFactoryModal: vi.fn(),
        closeCloudPublishModal: vi.fn(),
      } as never,
      preview: {
        cancelStageRecording: vi.fn(),
        discardDeferredMount: vi.fn(),
        clearSelectionUi: vi.fn(),
        resetWave3Tools: vi.fn(),
        setStageMoreOpen: vi.fn(),
        resetLanPreview: vi.fn(),
        applyStageAspectForSkeleton: vi.fn(),
        mountPreviewRevision: vi.fn(async (opts: { projectSessionId?: string }) => {
          eventsOrder.push(`mount:${opts.projectSessionId}`);
        }),
      } as never,
      revisions: {
        closeVersionPopover: vi.fn(),
        resetWorkspaceCode: vi.fn(),
        resetDiffFilmstrip: vi.fn(),
        renderCodeFileTree: vi.fn(),
        updateCodeEditorChrome: vi.fn(),
        clearRevisionDiffs: vi.fn(),
        resetRevisionEvidence: vi.fn(),
        renderVersionPopover: vi.fn(),
        refreshCodeExplorer: vi.fn(async () => {}),
      } as never,
      skills: {
        resetProjectSkillContext: vi.fn(),
        clearProjectSkillDrafts: vi.fn(),
        refreshProjectSkills: vi.fn(async () => {}),
      } as never,
      stream: {
        clearStaleFailureAttempts: vi.fn(),
        clearHistory: vi.fn((opts?: unknown) => {
          clearHistoryCalls.push(opts);
        }),
        clearNotes: vi.fn(),
        showWorkspaceRecoveryBackup: vi.fn(),
        renderStream: vi.fn(() => {
          renderStreamCalls.push(state.project.snapshot?.projectSessionId);
        }),
        refreshChatHistory: vi.fn(async (snap: StudioProjectSnapshot) => {
          eventsOrder.push(`chat-start:${snap.projectSessionId}`);
          if (snap.projectSessionId === "sess-a-1") await chatA1Deferred.promise;
          if (snap.projectSessionId === "sess-b-1") await chatBDeferred.promise;
          if (snap.projectSessionId === "sess-a-2") await chatA2Deferred.promise;
          eventsOrder.push(`chat-done:${snap.projectSessionId}`);
        }),
      } as never,
      tuning: {
        syncDraftFromSnapshot: vi.fn(),
        renderTuningPanel: vi.fn(),
        renderGuardrailsSection: vi.fn(),
      } as never,
      turns: {
        clearPromptQueueAndRetry: vi.fn(),
        setComposerPromptText: vi.fn(),
        resetComposerAttachments: vi.fn(),
        drainPromptQueueIfIdle: vi.fn(),
      } as never,
    });

    // 1. Open Project A: MUST mount preview and resolve openProjectByPath WITHOUT waiting on slow chatA1Deferred!
    await workspace.openProjectByPath("/tmp/proj-a");
    expect(state.project.snapshot?.projectSessionId).toBe("sess-a-1");
    expect(eventsOrder[0]).toBe("mount:sess-a-1");
    expect(eventsOrder).not.toContain("chat-done:sess-a-1");
    // clearHistory MUST NOT pass invalidateLoad: false
    expect(clearHistoryCalls[0]).toBeUndefined();

    // 2. Rapidly switch to Project B while chatA1 is STILL in flight!
    const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    await workspace.openProjectByPath("/tmp/proj-b");
    expect(state.project.snapshot?.projectSessionId).toBe("sess-b-1");
    chatBDeferred.resolve();
    await flush();

    const streamCallsBeforeStaleA1 = renderStreamCalls.length;
    expect(renderStreamCalls).toEqual(["sess-a-1", "sess-b-1"]);

    // 3. Slow refreshChatHistory from Project A finally resolves AFTER switching to Project B -> MUST be discarded!
    chatA1Deferred.resolve();
    await flush();

    expect(renderStreamCalls.length).toBe(streamCallsBeforeStaleA1);
    expect(state.project.snapshot?.projectSessionId).toBe("sess-b-1");

    // 4. Switch B -> A again (fresh session sess-a-2): active session is sess-a-2 cleanly
    await workspace.openProjectByPath("/tmp/proj-a");
    expect(state.project.snapshot?.projectSessionId).toBe("sess-a-2");
    chatA2Deferred.resolve();
    await flush();
    expect(openCalls).toEqual(["/tmp/proj-a", "/tmp/proj-b", "/tmp/proj-a"]);
  });

  it("Cut #2B: opens Projects Hub instantly, keeps background rail refreshes lightweight, and updates cards incrementally without rebuilding the grid DOM", async () => {
    const proj1Initial: ManagedProjectSummary = {
      projectId: "p1",
      name: "Nebula Runner",
      engineId: "three-3d",
      skeletonId: "voxel-arena",
      workspaceDir: "/tmp/p1",
      updatedAt: "2026-12-08T02:00:00.000Z",
      previewRev: 3,
      revisionCount: 3,
      isExternal: false,
      missing: false,
      coverDataUrl: null,
    };
    const proj2Initial: ManagedProjectSummary = {
      projectId: "p2",
      name: "Sunlit Cove",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      workspaceDir: "/tmp/p2",
      updatedAt: "2026-12-08T01:00:00.000Z",
      previewRev: 1,
      revisionCount: 1,
      isExternal: false,
      missing: false,
      coverDataUrl: null,
    };

    const coverBackfillDeferred = deferred<ManagedProjectSummary[]>();
    const diskBytesBackfillDeferred = deferred<ManagedProjectSummary[]>();
    const listCalls: Array<Record<string, unknown>> = [];

    const listManagedProjects = vi.fn((opts: Record<string, unknown>) => {
      listCalls.push(opts);
      if (opts.mode === "full" && opts.includeDiskBytes === false) {
        return coverBackfillDeferred.promise;
      }
      if (opts.mode === "full" && opts.includeDiskBytes === true) {
        return diskBytesBackfillDeferred.promise;
      }
      // Background rail refresh returns light payload without diskBytes
      return Promise.resolve([
        { ...proj1Initial, coverDataUrl: "data:image/png;base64,COVER1" },
        { ...proj2Initial, coverDataUrl: "data:image/png;base64,COVER2" },
      ]);
    });

    const state = createWorkbenchState();
    state.project.managedProjects = [proj1Initial, proj2Initial];
    const dom = makeDom();

    const workspace = createProjectsWorkspace({
      dom: dom as never,
      state,
      desktop: { listManagedProjects } as never,
      stage: { getCurrentPreview: () => null, getAbState: () => null } as never,
      shell: {
        isAnyWriteRunning: () => false,
        showToast: vi.fn(),
        updateStatusChrome: vi.fn(),
        isCurrentWorkspaceRevision: () => true,
        setActiveTab: vi.fn(),
        isSyncPendingSnapshot: () => false,
      } as never,
      settings: {
        t: (key: string) => key,
        isGodotSurfaceVisible: () => false,
      } as never,
      assets: {} as never,
      exporter: {} as never,
      preview: {} as never,
      revisions: {} as never,
      skills: {} as never,
      stream: {} as never,
      tuning: {} as never,
      turns: {} as never,
    });

    // 1. Open Hub -> renders immediately from hydrated projects before any IPC resolves!
    workspace.openProjectsHub();
    expect(dom.projectsHubModal.classList.contains("open")).toBe(true);
    expect(dom.hubProjectGrid.children).toHaveLength(2);
    const card1Ref = dom.hubProjectGrid.children[0]!;
    const card2Ref = dom.hubProjectGrid.children[1]!;

    // Stage 1 progressive backfill asks for covers WITHOUT diskBytes first
    expect(listCalls[0]).toEqual({ mode: "full", includeDiskBytes: false });

    // Resolve Stage 1 (covers backfilled)
    const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    coverBackfillDeferred.resolve([
      { ...proj1Initial, coverDataUrl: "data:image/png;base64,COVER1" },
      { ...proj2Initial, coverDataUrl: "data:image/png;base64,COVER2" },
    ]);
    await flush();

    // Keyed incremental update MUST preserve exact same card DOM instances!
    expect(dom.hubProjectGrid.children[0]).toBe(card1Ref);
    expect(dom.hubProjectGrid.children[1]).toBe(card2Ref);

    // Rail stays lightweight even while the detail request is pending.
    expect(listCalls[1]).toEqual({ mode: "full", includeDiskBytes: true });
    await workspace.refreshManagedProjects({ mode: "rail" });
    expect(listCalls[2]).toEqual({ mode: "rail", includeDiskBytes: false, coverLimit: 8 });
    diskBytesBackfillDeferred.resolve([
      { ...proj1Initial, coverDataUrl: "data:image/png;base64,COVER1", diskBytes: 4_096_000 },
      { ...proj2Initial, coverDataUrl: "data:image/png;base64,COVER2", diskBytes: 1_024_000 },
    ]);
    await flush();

    // Exact same DOM card nodes STILL reused after diskBytes backfill!
    expect(dom.hubProjectGrid.children[0]).toBe(card1Ref);
    expect(dom.hubProjectGrid.children[1]).toBe(card2Ref);
    expect(dom.hubModalSub.textContent).not.toContain("统计中");

    // 2. While Hub is STILL open, a background rail refresh MUST stay mode:"rail" & preserve diskBytes!
    await workspace.refreshManagedProjects({ mode: "rail" });
    expect(listCalls[3]).toEqual({ mode: "rail", includeDiskBytes: false, coverLimit: 8 });
    expect(state.project.managedProjects[0]?.diskBytes).toBe(4_096_000);
    expect(state.project.managedProjects[1]?.diskBytes).toBe(1_024_000);
    expect(dom.hubProjectGrid.children[0]).toBe(card1Ref);
  });
});

function makeWelcomeDom() {
  const dom = {
    ...makeDom(),
    appWindow: new FakeNode("div", "app-window"),
    btnWelcomeStart: new FakeNode("button"),
    btnWelcomeNew: new FakeNode("button"),
    btnWelcomeHub: new FakeNode("button"),
    btnWelcomeSeeAll: new FakeNode("button"),
    btnWelcomeOpen: new FakeNode("button"),
    btnWelcomeResume: new FakeNode("button"),
    btnWelcomeHeroCreate: new FakeNode("button"),
    inpWelcomeHeroIdea: new FakeNode("textarea"),
    welcomeHeroForm: new FakeNode("form"),
    welcomeQuickTemplates: new FakeNode("div"),
    blankIdeaChips: new FakeNode("div"),
    btnRailHome: new FakeNode("button"),
    btnHubHome: new FakeNode("button"),
    btnRailHub: new FakeNode("button"),
    btnRailNew: new FakeNode("button"),
    btnRailOpen: new FakeNode("button"),
    btnOpenProjectTop: new FakeNode("button"),
    btnCloseHubModal: new FakeNode("button"),
    btnHubOpenFolder: new FakeNode("button"),
    btnHubNewProject: new FakeNode("button"),
    hubSearchInput: new FakeNode("input"),
    hubSortSelect: new FakeNode("select"),
    btnCloseNewProjModal: new FakeNode("button"),
    btnCancelNewProj: new FakeNode("button"),
    inpNewProjName: new FakeNode("input"),
    newProjStarterGrid: new FakeNode("div"),
    btnBlankStartAi: new FakeNode("button"),
    btnBlankStartPlan: new FakeNode("button"),
    btnBlankOpenCode: new FakeNode("button"),
    radLocManaged: new FakeNode("input"),
    radLocCustom: new FakeNode("input"),
    btnPickNewProjDir: new FakeNode("button"),
    btnConfirmNewProj: new FakeNode("button"),
    blankStageTitle: new FakeNode("div"),
    blankStageBadge: new FakeNode("span"),
    blankStageDesc: new FakeNode("p"),
    welcomeRemixFilters: new FakeNode("div"),
    welcomeRemixGrid: new FakeNode("div"),
  };
  dom.btnWelcomeHeroCreate.textContent = "开始制作";
  const sortWrap = new FakeNode("div");
  sortWrap.appendChild(dom.hubSortSelect);
  return dom;
}

const PILOT_ARTIFACT_DIGEST = "a".repeat(64);

function makePilotSnapshot(opts: {
  projectId: string;
  projectSessionId: string;
  name: string;
  workspaceDir: string;
  skeletonId?: string;
  engineId?: "phaser-2d" | "three-3d" | "godot-4";
  previewRev?: number | null;
  creatorRequest?: string;
}): StudioProjectSnapshot {
  return {
    projectSessionId: opts.projectSessionId,
    workspaceDir: opts.workspaceDir,
    project: {
      projectId: opts.projectId,
      name: opts.name,
      engineId: opts.engineId ?? "three-3d",
      skeletonId: opts.skeletonId ?? "clockwork-puzzle-pilot",
      createdAt: "2026-12-09T00:00:00.000Z",
    },
    pointers: {
      previewRev: opts.previewRev === undefined ? null : opts.previewRev,
      casVersion: opts.previewRev ? 2 : 1,
      publishedRev: null,
    },
    syncState: {
      syncedCasVersion: opts.previewRev ? 2 : 1,
      pendingSyncSourceRev: null,
    },
    bootstrapState: opts.previewRev ? "ready" : "needs_v1",
    busyByOtherProcess: false,
    needsRepair: false,
    activeTurn: null,
    revisions: opts.previewRev ? [{ revision: opts.previewRev, artifactDigestHex: PILOT_ARTIFACT_DIGEST }] : [],
    config: { specs: [], values: {} },
    constraints: opts.creatorRequest ? { creatorRequest: opts.creatorRequest } : {},
    assetsManifest: { slots: [] },
    preview: null,
  } as unknown as StudioProjectSnapshot;
}

function createWelcomeHarness(opts?: {
  aiReady?: boolean;
  initialStyle?: ArtRecipeFamilyId | null;
  omitPlanBridge?: boolean;
  planImpl?: (req: { prompt: string; preferredArtRecipeFamily?: ArtRecipeFamilyId }) => Promise<FastFirstPlayablePlanResponse>;
  ensureV1Impl?: (req: { projectId: string; projectSessionId: string; turnToken?: string }) => Promise<TurnExecutionResult | null>;
  initialProject?: StudioProjectSnapshot | null;
  createGate?: Promise<void>;
  mountGate?: Promise<void>;
}) {
  const state = createWorkbenchState();
  const dom = makeWelcomeDom();
  let welcomeStyle: ArtRecipeFamilyId | null = opts?.initialStyle ?? null;
  let composerStyle: ArtRecipeFamilyId | null = null;
  let currentPreview: PreviewSessionInfo | null = null;
  let bridgeMode = "connected";
  let activeSnapshot: StudioProjectSnapshot | null = opts?.initialProject ?? null;
  state.project.snapshot = activeSnapshot;
  const projectsByPath = new Map<string, StudioProjectSnapshot>();
  if (activeSnapshot) projectsByPath.set(activeSnapshot.workspaceDir, activeSnapshot);

  let projectCounter = 0;
  const createdRequests: Array<Record<string, unknown>> = [];
  const enhanceCalls: Array<Record<string, unknown>> = [];
  const planCalls: Array<Record<string, unknown>> = [];
  const ensureV1Calls: Array<Record<string, unknown>> = [];
  const mountCalls: Array<Record<string, unknown>> = [];
  const streamNotes: Array<{ role: string; text: string; subtext?: string; actionLabel?: string; onAction?: () => void }> = [];
  let mountedDigestHex = PILOT_ARTIFACT_DIGEST;
  const toasts: string[] = [];
  const composerSubmitSpy = vi.fn(async () => {});
  const openAiSettingsSpy = vi.fn(async () => {});
  const setComposerPromptTextSpy = vi.fn();
  const unmountSpy = vi.fn(async () => {
    currentPreview = null;
  });

  const desktop: Record<string, unknown> = {
    listManagedProjects: vi.fn(async () => []),
    getProjectStorageStats: vi.fn(async () => ({
      totalBytes: 2048,
      sourceSnapshotCount: 1,
      artifactCount: 1,
      reclaimableBytes: 0,
    })),
    createManagedProject: vi.fn(async (req: Record<string, unknown>) => {
      createdRequests.push(req);
      await opts?.createGate;
      projectCounter += 1;
      const snap = makePilotSnapshot({
        projectId: `proj-${projectCounter}`,
        projectSessionId: `sess-${projectCounter}`,
        name: String(req.name ?? "Untitled"),
        workspaceDir: `/tmp/proj-${projectCounter}`,
        engineId: (req.engineId as "phaser-2d" | "three-3d" | "godot-4") ?? "three-3d",
        skeletonId: String(req.skeletonId ?? "blank"),
        previewRev: null,
        ...(typeof req.initialPrompt === "string" ? { creatorRequest: req.initialPrompt } : {}),
      });
      activeSnapshot = snap;
      projectsByPath.set(snap.workspaceDir, snap);
      return snap;
    }),
    openProject: vi.fn(async ({ projectDir }: { projectDir: string }) => {
      const project = projectsByPath.get(projectDir);
      if (!project) throw new Error(`Unknown dir ${projectDir}`);
      activeSnapshot = { ...project, projectSessionId: `${project.projectSessionId}-reopen` };
      projectsByPath.set(projectDir, activeSnapshot);
      return activeSnapshot;
    }),
    closeProject: vi.fn(async () => {
      activeSnapshot = null;
      return { ok: true };
    }),
    getProjectState: vi.fn(async () => activeSnapshot),
    ensureV1Bootstrapped: vi.fn(async (req: { projectId: string; projectSessionId: string; turnToken?: string }) => {
      ensureV1Calls.push(req);
      const res = opts?.ensureV1Impl ? await opts.ensureV1Impl(req) : {
        committed: true,
        revision: { revision: 1, artifactDigestHex: PILOT_ARTIFACT_DIGEST },
      } as TurnExecutionResult;
      if (res?.committed && res.revision && activeSnapshot) {
        activeSnapshot = {
          ...activeSnapshot,
          pointers: { ...activeSnapshot.pointers, previewRev: res.revision.revision, casVersion: 2 },
          syncState: { ...activeSnapshot.syncState, syncedCasVersion: 2 },
          revisions: [res.revision],
        };
        projectsByPath.set(activeSnapshot.workspaceDir, activeSnapshot);
      }
      return res;
    }),
    enhancePrompt: vi.fn(async (req: Record<string, unknown>) => {
      enhanceCalls.push(req);
      return {
        preparationId: "11111111-1111-4111-8111-111111111111",
        engineId: "three-3d",
        direction: { title: "AI Prepared Game" },
      };
    }),
    cancelEnhancePrompt: vi.fn(async () => ({ ok: true })),
  };

  if (!opts?.omitPlanBridge) {
    desktop.planFastFirstPlayable = vi.fn(
      async (req: { prompt: string; preferredArtRecipeFamily?: ArtRecipeFamilyId }) => {
        planCalls.push(req);
        if (opts?.planImpl) return await opts.planImpl(req);
        return await runRealFastPlanner(req);
      },
    );
  }

  const workspace = createProjectsWorkspace({
    dom: dom as never,
    state,
    desktop: desktop as never,
    stage: {
      setAbState: vi.fn(),
      unmount: unmountSpy,
      getCurrentPreview: () => currentPreview,
      getBridgeMode: () => bridgeMode,
      getAbState: () => null,
      getLastProjection: () => null,
    } as never,
    shell: {
      isAnyWriteRunning: () => state.turn.isBootstrapping || state.turn.isMutatingTurn,
      showToast: vi.fn((msg: string) => toasts.push(msg)),
      updateStatusChrome: vi.fn(),
      isCurrentWorkspaceRevision: () => true,
      setActiveTab: vi.fn(() => {
        if (state.project.snapshot) dom.welcomeOverlay.classList.add("hidden");
      }),
      isSyncPendingSnapshot: () => false,
      getWelcomePromptStyle: () => welcomeStyle,
      clearWelcomePromptStyle: () => {
        welcomeStyle = null;
      },
      setComposerPromptStyle: (next: ArtRecipeFamilyId | null) => {
        composerStyle = next;
      },
    } as never,
    settings: {
      t: (key: string) => key,
      isAiReady: () => Boolean(opts?.aiReady),
      isGodotSurfaceVisible: () => false,
      syncGodotPluginVisibility: vi.fn(),
      refreshStudioForProject: vi.fn(),
      renderGodotUi: vi.fn(),
      refreshGodotStatus: vi.fn(async () => null),
      refreshOnboardingCapabilities: vi.fn(async () => {}),
      openAiSettingsModal: openAiSettingsSpy,
    } as never,
    assets: {
      syncArtBibleSnapshot: vi.fn(),
      invalidateImageCandidates: vi.fn(),
      resetWorkspaceAssets: vi.fn(),
      resetWorkspaceMedia: vi.fn(),
      renderAssetsPanel: vi.fn(),
      renderArtBibleCard: vi.fn(),
      refreshWorkspaceMediaSection: vi.fn(async () => {}),
    } as never,
    exporter: {
      invalidateProjectOperations: vi.fn(),
      closeExportFactoryModal: vi.fn(),
      closeCloudPublishModal: vi.fn(),
    } as never,
    preview: {
      closeClipStudioModal: vi.fn(),
      cancelStageRecording: vi.fn(),
      discardDeferredMount: vi.fn(),
      clearSelectionUi: vi.fn(),
      resetWave3Tools: vi.fn(),
      setStageMoreOpen: vi.fn(),
      resetLanPreview: vi.fn(),
      applyStageAspectForSkeleton: vi.fn(),
      mountPreviewRevision: vi.fn(async (mountOpts: {
        projectSessionId?: string;
        revision?: number;
        signal?: AbortSignal;
        settleCandidate?: (accept: boolean) => Promise<boolean>;
      }) => {
        mountCalls.push(mountOpts);
        await opts?.mountGate;
        if (mountOpts.signal?.aborted || (mountOpts.settleCandidate && !await mountOpts.settleCandidate(true))) {
          return null;
        }
        currentPreview = {
          projectSessionId: mountOpts.projectSessionId ?? state.project.snapshot?.projectSessionId ?? "",
          revision: mountOpts.revision ?? state.project.snapshot?.pointers.previewRev ?? null,
          isPrebuiltSample: false,
          baseUrl: "http://127.0.0.1:41234",
          origin: "http://127.0.0.1:41234",
          artifactDigestHex: mountedDigestHex,
          artifactDigestLabel: mountedDigestHex.slice(0, 8),
          bridgeNonce: "nonce",
          frameAncestorsOrigin: "pressmake://workbench",
          seed: 42,
          sceneId: "main",
        };
        return currentPreview;
      }),
    } as never,
    revisions: {
      closeVersionPopover: vi.fn(),
      resetWorkspaceCode: vi.fn(),
      resetDiffFilmstrip: vi.fn(),
      renderCodeFileTree: vi.fn(),
      updateCodeEditorChrome: vi.fn(),
      clearRevisionDiffs: vi.fn(),
      resetRevisionEvidence: vi.fn(),
      renderVersionPopover: vi.fn(),
      refreshCodeExplorer: vi.fn(async () => {}),
    } as never,
    skills: {
      resetProjectSkillContext: vi.fn(),
      clearProjectSkillDrafts: vi.fn(),
      refreshProjectSkills: vi.fn(async () => {}),
    } as never,
    stream: {
      clearStaleFailureAttempts: vi.fn(),
      clearHistory: vi.fn(),
      clearNotes: vi.fn(),
      showWorkspaceRecoveryBackup: vi.fn(),
      renderStream: vi.fn(),
      refreshChatHistory: vi.fn(async () => {}),
      addNote: vi.fn((role: string, text: string, extra?: { subtext?: string; actionLabel?: string; onAction?: () => void }) => {
        streamNotes.push({
          role,
          text,
          ...(extra?.subtext ? { subtext: extra.subtext } : {}),
          ...(extra?.actionLabel ? { actionLabel: extra.actionLabel } : {}),
          ...(extra?.onAction ? { onAction: extra.onAction } : {}),
        });
      }),
    } as never,
    tuning: {
      syncDraftFromSnapshot: vi.fn(),
      renderTuningPanel: vi.fn(),
      renderGuardrailsSection: vi.fn(),
    } as never,
    turns: {
      clearPromptQueueAndRetry: vi.fn(),
      setComposerPromptText: setComposerPromptTextSpy,
      resetComposerAttachments: vi.fn(),
      drainPromptQueueIfIdle: vi.fn(),
      handleComposerSubmit: composerSubmitSpy,
      submitWelcomeOriginalFirstTurn: composerSubmitSpy,
    } as never,
  });

  workspace.bindEvents();

  const submitWelcome = async () => {
    dom.welcomeHeroForm.dispatchEvent({ type: "submit", preventDefault: () => {} });
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  };

  return {
    workspace,
    state,
    dom,
    desktop,
    createdRequests,
    enhanceCalls,
    planCalls,
    ensureV1Calls,
    mountCalls,
    streamNotes,
    toasts,
    composerSubmitSpy,
    openAiSettingsSpy,
    setComposerPromptTextSpy,
    unmountSpy,
    submitWelcome,
    setWelcomeStyle: (next: ArtRecipeFamilyId | null) => {
      dom.welcomeOverlay.dispatchEvent({
        type: "click",
        target: { closest: () => ({ dataset: { briefRecipe: next ?? "auto" } }) },
      });
      welcomeStyle = next;
    },
    setBridgeMode: (next: string) => { bridgeMode = next; },
    setMountedDigestHex: (next: string) => { mountedDigestHex = next; },
    getComposerStyle: () => composerStyle,
    setActiveSnapshot: (snap: StudioProjectSnapshot | null) => {
      activeSnapshot = snap;
      if (snap) projectsByPath.set(snap.workspaceDir, snap);
    },
  };
}

describe("Welcome-Page Offline Fast-First-Playable Channel (Clockwork Rule-Puzzle Pilot)", () => {
  beforeAll(async () => {
    await ensureRealFastPlannerLoaded();
  });

  beforeEach(() => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (text: string) => {
        const n = new FakeNode("#text");
        n.textContent = text;
        return n;
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("routes BOTH positive presets offline before isAiReady/enhancePrompt, seals v1 before mounting Stage, and produces distinct preset projects", async () => {
    const positivePrompts = [
      { prompt: "做个旋转齿轮打开机关盒的游戏", expectedTitle: "黄铜机关盒" },
      { prompt: "做个转动齿轮修好黄铜座钟的游戏", expectedTitle: "黄铜座钟" },
    ];

    const createdTitles: string[] = [];
    for (const tc of positivePrompts) {
      const h = createWelcomeHarness({ aiReady: false });
      h.dom.inpWelcomeHeroIdea.value = tc.prompt;
      await h.submitWelcome();

      expect(h.planCalls).toHaveLength(1);
      expect(h.enhanceCalls).toHaveLength(0);
      expect(h.createdRequests).toHaveLength(1);
      expect(h.createdRequests[0]).toEqual({
        name: tc.expectedTitle,
        engineId: "three-3d",
        skeletonId: "clockwork-puzzle-pilot",
        initialPrompt: tc.prompt,
        autoBootstrapV1: false,
      });
      expect(h.unmountSpy).toHaveBeenCalledTimes(1);
      expect(h.ensureV1Calls).toHaveLength(1);
      expect(h.mountCalls).toHaveLength(1);
      expect(h.mountCalls[0]).toMatchObject({ revision: 1 });
      expect(h.dom.welcomeOverlay.classList.contains("hidden")).toBe(true);
      expect(h.state.turn.isBootstrapping).toBe(false);
      createdTitles.push(String(h.createdRequests[0]!.name));
    }

    expect(new Set(createdTitles).size).toBe(2);

    // Connected user with positive prompt + supported clockwork style ALSO uses zero-key local pilot BEFORE enhancePrompt
    const connectedPositive = createWelcomeHarness({
      aiReady: true,
      initialStyle: "tactile-clockwork-diorama",
    });
    connectedPositive.dom.inpWelcomeHeroIdea.value = "做个旋转齿轮打开机关盒的游戏";
    await connectedPositive.submitWelcome();
    expect(connectedPositive.planCalls).toHaveLength(1);
    expect(connectedPositive.enhanceCalls).toHaveLength(0);
    expect(connectedPositive.createdRequests).toHaveLength(1);
    expect(connectedPositive.createdRequests[0]!.skeletonId).toBe("clockwork-puzzle-pilot");
  });

  it("rejects >=12 negative prompts without creating clockwork-puzzle-pilot, preserving disconnected prompt/style and connected enhancePrompt flow", async () => {
    const negativePrompts = [
      "做个不要齿轮的机关盒游戏",
      "不要齿轮，做个旋转齿轮打开机关盒的游戏",
      "墙上有机关盒海报，我想做卡牌",
      "做个旋转齿轮打开机关盒的游戏，还要三关和联机",
      "Godot 4 齿轮机关盒",
      "用 Phaser 做个旋转齿轮打开机关盒的游戏",
      "做个 2D 旋转齿轮打开机关盒的游戏",
      "做个像素风旋转齿轮打开机关盒的游戏",
      "做个旋转齿轮打开机关盒并加入弹幕射击的游戏",
      "桌上有黄铜座钟当背景，我想做推理游戏",
      "make a game without gears to open a puzzle box",
      "make a game where you rotate gears to open a puzzle box with 3 levels",
      "做个转动齿轮修好黄铜座钟的游戏；画风：温暖粘土。",
    ];

    // Disconnected: keeps prompt + style in composer and never creates clockwork-puzzle-pilot
    for (const prompt of negativePrompts) {
      const h = createWelcomeHarness({ aiReady: false, initialStyle: "sunlit-craft-ceramic" });
      h.dom.inpWelcomeHeroIdea.value = prompt;
      await h.submitWelcome();

      expect(h.createdRequests).toHaveLength(1);
      expect(h.createdRequests[0]!.skeletonId).not.toBe("clockwork-puzzle-pilot");
      expect(h.ensureV1Calls).toHaveLength(0);
      expect(h.dom.composerInput.value).toBe(prompt);
      expect(h.getComposerStyle()).toBe("sunlit-craft-ceramic");
      h.dom.btnBlankStartAi.dispatchEvent({ type: "click" });
      expect(h.openAiSettingsSpy).toHaveBeenCalledWith("agent");
    }

    // Connected: negative prompt falls through to Item 95 instant blank original (0 enhancePrompt, 1 create)
    const connected = createWelcomeHarness({ aiReady: true });
    connected.dom.inpWelcomeHeroIdea.value = "做个旋转齿轮打开机关盒的游戏，还要三关和联机";
    await connected.submitWelcome();
    expect(connected.planCalls).toHaveLength(1);
    expect(connected.enhanceCalls).toHaveLength(0);
    expect(connected.createdRequests[0]!.skeletonId).toBe("blank");
    expect((connected.createdRequests[0] as { instantOriginal?: { creationId?: string } }).instantOriginal?.creationId).toMatch(
      /^[0-9a-f-]{36}$/i,
    );
  });

  it("keeps explicit template adaptation intact and falls through safely on missing bridge or overlong prompt", async () => {
    // 1. Explicit template adaptation skips local planning completely
    const remix = createWelcomeHarness({ aiReady: false });
    remix.dom.inpWelcomeHeroIdea.value = "改编 reedlight-post 模板，旋转齿轮打开机关盒";
    await remix.submitWelcome();
    expect(remix.planCalls).toHaveLength(0);
    expect(remix.createdRequests[0]!.skeletonId).toBe("reedlight-post");

    // 2. Missing planFastFirstPlayable bridge degrades gracefully to normal flow
    const noBridge = createWelcomeHarness({ aiReady: false, omitPlanBridge: true });
    noBridge.dom.inpWelcomeHeroIdea.value = "做个旋转齿轮打开机关盒的游戏";
    await noBridge.submitWelcome();
    expect(noBridge.createdRequests).toHaveLength(1);
    expect(noBridge.createdRequests[0]!.skeletonId).toBe("blank");

    // 3. Overlong prompt (>4000 chars) skips RPC planning and falls through cleanly
    const overlong = createWelcomeHarness({ aiReady: false });
    overlong.dom.inpWelcomeHeroIdea.value = `做个旋转齿轮打开机关盒的游戏，${"补充设定".repeat(1200)}`;
    await overlong.submitWelcome();
    expect(overlong.planCalls).toHaveLength(0);
    expect(overlong.createdRequests).toHaveLength(1);
    expect(overlong.createdRequests[0]!.skeletonId).toBe("blank");
  });

  it("guards against late planning responses (input rewrite, style switch, leaving welcome) and deduplicates double-click / IME submits", async () => {
    // 1. Late response after rewriting input -> MUST be discarded
    const latePlan1 = deferred<FastFirstPlayablePlanResponse>();
    const h1 = createWelcomeHarness({
      aiReady: false,
      planImpl: () => latePlan1.promise,
    });
    h1.dom.inpWelcomeHeroIdea.value = "做个旋转齿轮打开机关盒的游戏";
    h1.dom.welcomeHeroForm.dispatchEvent({ type: "submit", preventDefault: () => {} });
    // User rewrites input while planning RPC is still in flight
    h1.dom.inpWelcomeHeroIdea.value = "做一个完全不同的游戏";
    h1.dom.inpWelcomeHeroIdea.dispatchEvent({ type: "input" });
    latePlan1.resolve(await runRealFastPlanner({ prompt: "做个旋转齿轮打开机关盒的游戏" }));
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
    expect(h1.createdRequests).toHaveLength(0);

    // 2. Late response after leaving welcome page -> MUST be discarded
    const latePlan2 = deferred<FastFirstPlayablePlanResponse>();
    const h2 = createWelcomeHarness({
      aiReady: false,
      planImpl: () => latePlan2.promise,
    });
    h2.dom.inpWelcomeHeroIdea.value = "做个旋转齿轮打开机关盒的游戏";
    h2.dom.welcomeHeroForm.dispatchEvent({ type: "submit", preventDefault: () => {} });
    h2.dom.welcomeOverlay.classList.add("hidden");
    latePlan2.resolve(await runRealFastPlanner({ prompt: "做个旋转齿轮打开机关盒的游戏" }));
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
    expect(h2.createdRequests).toHaveLength(0);

    // 2b. Late response after switching welcome style -> MUST be discarded
    const latePlanStyle = deferred<FastFirstPlayablePlanResponse>();
    const hStyle = createWelcomeHarness({
      aiReady: false,
      initialStyle: "tactile-clockwork-diorama",
      planImpl: () => latePlanStyle.promise,
    });
    hStyle.dom.inpWelcomeHeroIdea.value = "做个旋转齿轮打开机关盒的游戏";
    hStyle.dom.welcomeHeroForm.dispatchEvent({ type: "submit", preventDefault: () => {} });
    hStyle.setWelcomeStyle("sunlit-craft-ceramic");
    hStyle.setWelcomeStyle("tactile-clockwork-diorama");
    latePlanStyle.resolve(await runRealFastPlanner({ prompt: "做个旋转齿轮打开机关盒的游戏" }));
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
    expect(hStyle.createdRequests).toHaveLength(0);

    // 3. Double-click & IME composing duplicate submits -> strictly 1 project & 1 v1!
    const delayedPlan = deferred<FastFirstPlayablePlanResponse>();
    const h3 = createWelcomeHarness({
      aiReady: false,
      planImpl: () => delayedPlan.promise,
    });
    h3.dom.inpWelcomeHeroIdea.value = "做个转动齿轮修好黄铜座钟的游戏";
    // While IME composing -> ignored
    h3.dom.inpWelcomeHeroIdea.dispatchEvent({ type: "compositionstart" });
    h3.dom.inpWelcomeHeroIdea.dispatchEvent({ type: "keydown", key: "Enter", isComposing: true });
    h3.dom.welcomeHeroForm.dispatchEvent({ type: "submit", preventDefault: () => {} });
    expect(h3.planCalls).toHaveLength(0);
    h3.dom.inpWelcomeHeroIdea.dispatchEvent({ type: "compositionend" });
    h3.dom.welcomeHeroForm.dispatchEvent({ type: "submit", preventDefault: () => {} });
    expect(h3.planCalls).toHaveLength(0);
    h3.dom.inpWelcomeHeroIdea.dispatchEvent({ type: "keyup", key: "Enter" });
    // Rapid double submit -> only 1 planning call, 1 project, 1 v1!
    h3.dom.welcomeHeroForm.dispatchEvent({ type: "submit", preventDefault: () => {} });
    h3.dom.welcomeHeroForm.dispatchEvent({ type: "submit", preventDefault: () => {} });
    expect(h3.planCalls).toHaveLength(1);
    delayedPlan.resolve(await runRealFastPlanner({ prompt: "做个转动齿轮修好黄铜座钟的游戏" }));
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(h3.createdRequests).toHaveLength(1);
    expect(h3.ensureV1Calls).toHaveLength(1);
    expect(h3.mountCalls).toHaveLength(1);
  });

  it("preserves rewritten text and resets the host selection when create completes after the Welcome request was cancelled", async () => {
    const createGate = deferred<void>();
    const h = createWelcomeHarness({ createGate: createGate.promise, initialStyle: "tactile-clockwork-diorama" });
    h.dom.inpWelcomeHeroIdea.value = "做个旋转齿轮打开机关盒的游戏";
    await h.submitWelcome();
    expect(h.createdRequests).toHaveLength(1);
    h.dom.inpWelcomeHeroIdea.value = "做个卡牌游戏";
    h.dom.inpWelcomeHeroIdea.dispatchEvent({ type: "input" });
    h.setWelcomeStyle("sunlit-craft-ceramic");
    await h.submitWelcome();
    expect(h.createdRequests).toHaveLength(1);

    createGate.resolve();
    await vi.waitFor(() => expect(h.state.project.projectSwitching).toBe(false));
    expect(h.desktop.closeProject).toHaveBeenCalledOnce();
    expect(h.state.project.snapshot).toBeNull();
    expect(h.dom.inpWelcomeHeroIdea.value).toBe("做个卡牌游戏");
    expect(h.dom.welcomeOverlay.classList.contains("hidden")).toBe(false);
    expect(h.ensureV1Calls).toHaveLength(0);
    expect(h.mountCalls).toHaveLength(0);
  });

  it("restores the previous project when create completes after navigation and mounts it on return", async () => {
    const createGate = deferred<void>();
    const previous = makePilotSnapshot({
      projectId: "previous",
      projectSessionId: "previous-session",
      name: "Previous project",
      workspaceDir: "/tmp/previous",
      previewRev: 1,
    });
    const h = createWelcomeHarness({ createGate: createGate.promise, initialProject: previous });
    h.dom.inpWelcomeHeroIdea.value = "做个转动齿轮修好黄铜座钟的游戏";
    await h.submitWelcome();
    expect(h.createdRequests).toHaveLength(1);
    h.workspace.cancelWelcomePreparation();
    h.dom.appWindow.classList.add("mode-community");
    createGate.resolve();
    await vi.waitFor(() => expect(h.state.project.projectSwitching).toBe(false));
    expect(h.desktop.openProject).toHaveBeenCalledWith({ projectDir: previous.workspaceDir, autoBootstrapV1: false });
    expect(h.state.project.snapshot?.project.projectId).toBe(previous.project.projectId);
    expect(h.dom.appWindow.classList.contains("mode-community")).toBe(true);
    expect(h.ensureV1Calls).toHaveLength(0);
    expect(h.mountCalls).toHaveLength(0);

    h.dom.appWindow.classList.remove("mode-community");
    h.workspace.closeWelcome();
    h.workspace.resumeWorkspaceStage();
    await vi.waitFor(() => expect(h.mountCalls).toHaveLength(1));
    expect(h.mountCalls[0]).toMatchObject({ projectSessionId: "previous-session-reopen", revision: 1 });
  });

  it("awaits an authenticated Stage mount and retries the sealed revision if the Stage bridge is unavailable", async () => {
    const mountGate = deferred<void>();
    const h = createWelcomeHarness({ mountGate: mountGate.promise });
    h.dom.inpWelcomeHeroIdea.value = "做个旋转齿轮打开机关盒的游戏";
    await h.submitWelcome();
    expect(h.state.project.snapshot?.pointers.previewRev).toBe(1);
    expect(h.state.turn.isBootstrapping).toBe(true);
    expect(h.streamNotes.some((note) => note.text.includes("舞台已就绪"))).toBe(false);
    expect(h.mountCalls[0]).toMatchObject({ revision: 1, settleCandidate: expect.any(Function) });

    h.setBridgeMode("legacy");
    mountGate.resolve();
    await vi.waitFor(() => expect(h.state.turn.isBootstrapping).toBe(false));
    expect(h.streamNotes.some((note) => note.text.includes("舞台已就绪"))).toBe(false);
    const retry = h.streamNotes.find((note) => note.actionLabel === "重新挂载舞台");
    expect(retry?.onAction).toBeTypeOf("function");

    h.setBridgeMode("connected");
    retry?.onAction?.();
    await vi.waitFor(() => expect(h.streamNotes.some((note) => note.text.includes("舞台已就绪"))).toBe(true));
    expect(h.createdRequests).toHaveLength(1);
    expect(h.ensureV1Calls).toHaveLength(1);
    expect(h.mountCalls).toHaveLength(2);
  });

  it("waits for the ledger record before mounting a pilot when the bootstrap response reports a commit", async () => {
    const h = createWelcomeHarness();
    vi.mocked(h.desktop.getProjectState as () => Promise<StudioProjectSnapshot>).mockRejectedValueOnce(
      new Error("snapshot read interrupted"),
    );
    h.dom.inpWelcomeHeroIdea.value = "做个旋转齿轮打开机关盒的游戏";
    await h.submitWelcome();
    expect(h.createdRequests).toHaveLength(1);
    expect(h.ensureV1Calls).toHaveLength(1);
    expect(h.mountCalls).toHaveLength(0);

    const reopen = h.streamNotes.find((note) => note.actionLabel === "重新打开项目");
    expect(reopen?.onAction).toBeTypeOf("function");
    reopen?.onAction?.();
    await vi.waitFor(() => expect(h.mountCalls).toHaveLength(1));
    expect(h.mountCalls[0]).toMatchObject({ revision: 1 });
    expect(h.ensureV1Calls).toHaveLength(1);
  });

  it("resumes the same sealed revision after a Stage load is interrupted by navigation to Welcome", async () => {
    const mountGate = deferred<void>();
    const h = createWelcomeHarness({ mountGate: mountGate.promise });
    h.dom.inpWelcomeHeroIdea.value = "做个转动齿轮修好黄铜座钟的游戏";
    await h.submitWelcome();
    expect(h.mountCalls).toHaveLength(1);
    h.dom.btnRailHome.dispatchEvent({ type: "click" });
    expect(h.mountCalls[0]!.signal).toMatchObject({ aborted: true });
    mountGate.resolve();
    await vi.waitFor(() => expect(h.state.turn.isBootstrapping).toBe(false));
    expect(h.dom.welcomeOverlay.classList.contains("hidden")).toBe(false);
    expect(h.streamNotes.some((note) => note.text.includes("舞台已就绪"))).toBe(false);

    h.dom.welcomeOverlay.classList.add("hidden");
    h.workspace.resumeWorkspaceStage();
    await vi.waitFor(() => expect(h.streamNotes.some((note) => note.text.includes("舞台已就绪"))).toBe(true));
    expect(h.createdRequests).toHaveLength(1);
    expect(h.ensureV1Calls).toHaveLength(1);
    expect(h.mountCalls[1]).toMatchObject({ revision: 1, projectSessionId: "sess-1" });
  });

  it("retries failed v1 bootstrap in the SAME project and shares pilot open/cold-start recovery without prebuilt fallback", async () => {
    let attempt = 0;
    const h = createWelcomeHarness({
      aiReady: false,
      ensureV1Impl: async () => {
        attempt += 1;
        if (attempt === 1) {
          return { committed: false, errorMessage: "simulated build failure" } as unknown as TurnExecutionResult;
        }
        return { committed: true, revision: { revision: 1, artifactDigestHex: PILOT_ARTIFACT_DIGEST } } as TurnExecutionResult;
      },
    });
    h.dom.inpWelcomeHeroIdea.value = "做个旋转齿轮打开机关盒的游戏";
    await h.submitWelcome();

    // Attempt 1 failed: project exists, ZERO stage mount (never lies bare dir is playable!), retry button offered
    expect(h.createdRequests).toHaveLength(1);
    expect(h.ensureV1Calls).toHaveLength(1);
    expect(h.mountCalls).toHaveLength(0);
    const retryNote = h.streamNotes.find((n) => n.actionLabel === "重试构建 v1");
    expect(retryNote?.onAction).toBeTypeOf("function");

    // Retry stays in the exact same project (still 1 createManagedProject!) and seals v1 + mounts Stage
    retryNote!.onAction!();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(h.createdRequests).toHaveLength(1);
    expect(h.ensureV1Calls).toHaveLength(2);
    expect(h.mountCalls).toHaveLength(1);
    expect(h.mountCalls[0]).toMatchObject({ revision: 1 });

    // Zero-key cold reopen of already-sealed v1 mounts revision 1 directly WITHOUT re-running ensureV1Bootstrapped!
    await h.workspace.openProjectByPath("/tmp/proj-1");
    expect(h.ensureV1Calls).toHaveLength(2);
    expect(h.mountCalls).toHaveLength(2);
    expect(h.mountCalls[1]).toMatchObject({ revision: 1 });

    // Cold-start recovery on an UNSEALED pilot (previewRev: null) runs ensureV1Bootstrapped and skips prebuilt sample!
    const coldUnsealed = createWelcomeHarness({ aiReady: false });
    const unsealedSnap = makePilotSnapshot({
      projectId: "proj-cold",
      projectSessionId: "sess-cold",
      name: "黄铜座钟",
      workspaceDir: "/tmp/proj-cold",
      previewRev: null,
    });
    coldUnsealed.state.project.snapshot = unsealedSnap;
    coldUnsealed.setActiveSnapshot(unsealedSnap);
    coldUnsealed.workspace.closeWelcome();
    await coldUnsealed.workspace.ensureLocalPilotReady(unsealedSnap);
    expect(coldUnsealed.ensureV1Calls).toHaveLength(1);
    expect(coldUnsealed.mountCalls).toHaveLength(1);
    expect(coldUnsealed.mountCalls[0]).toMatchObject({ revision: 1 });
  });
});

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function findNodeById(root: FakeNode, id: string): FakeNode | null {
  if (root.id === id) return root;
  for (const child of root.children) {
    const found = findNodeById(child, id);
    if (found) return found;
  }
  return null;
}

function findNodeByAttr(root: FakeNode, key: string, value: string): FakeNode | null {
  if (root.dataset[key] === value || root.getAttribute(key) === value) return root;
  for (const child of root.children) {
    const found = findNodeByAttr(child, key, value);
    if (found) return found;
  }
  return null;
}

function makeR5AHarness(opts?: {
  aiReady?: boolean;
  locale?: "zh-CN" | "en-US";
  initialStyle?: ArtRecipeFamilyId | null;
  hostInstanceId?: string;
  managedProjects?: ManagedProjectSummary[];
  initialProject?: StudioProjectSnapshot | null;
  storage?: Storage;
  enhanceImpl?: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
  createImpl?: (req: Record<string, unknown>) => Promise<StudioProjectSnapshot>;
  openImpl?: (req: { projectDir: string }) => Promise<StudioProjectSnapshot>;
  chatHistoryImpl?: (req: { projectId: string; projectSessionId: string }) => Promise<Record<string, unknown>>;
  unmountImpl?: () => Promise<void>;
}) {
  const storage = opts?.storage ?? createMemoryStorage();
  vi.stubGlobal("localStorage", storage);
  const windowListeners = new Map<string, Array<(ev: unknown) => void>>();
  vi.stubGlobal("window", {
    localStorage: storage,
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      const list = windowListeners.get(type);
      if (list) windowListeners.set(type, list.filter((item) => item !== fn));
    },
    dispatchEvent: (ev: { type: string }) => {
      for (const fn of [...(windowListeners.get(ev.type) ?? [])]) fn(ev);
      return true;
    },
  });

  const dom = makeWelcomeDom();
  const heroCopy = new FakeNode("div", "welcome-hero-copy");
  heroCopy.appendChild(dom.welcomeHeroForm);
  dom.welcomeOverlay.appendChild(heroCopy);

  const byId = new Map<string, FakeNode>();
  const registerNode = (node: FakeNode) => {
    if (node.id) byId.set(node.id, node);
  };
  const statusEl = new FakeNode("div", "welcome-original-status");
  statusEl.classList.add("hidden");
  statusEl.setAttribute("role", "status");
  statusEl.setAttribute("aria-live", "polite");
  const statusTextEl = new FakeNode("span", "welcome-original-status-text");
  const statusElapsedEl = new FakeNode("span", "welcome-original-status-elapsed");
  const cancelBtn = new FakeNode("button", "btn-welcome-original-cancel");
  cancelBtn.classList.add("hidden");
  statusEl.append(statusTextEl, statusElapsedEl, cancelBtn);
  const recoveryEl = new FakeNode("div", "welcome-original-recovery");
  recoveryEl.classList.add("hidden");
  heroCopy.append(statusEl, recoveryEl);
  for (const n of [statusEl, statusTextEl, statusElapsedEl, cancelBtn, recoveryEl]) registerNode(n);

  vi.stubGlobal("document", {
    documentElement: { lang: opts?.locale ?? "zh-CN" },
    getElementById: (id: string) => byId.get(id) ?? findNodeById(heroCopy, id),
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (text: string) => {
      const n = new FakeNode("#text");
      n.textContent = text;
      return n;
    },
  });

  const state = createWorkbenchState();
  state.shell.desktopInfo = {
    appVersion: "0.1.0",
    electronVersion: "35.0.0",
    chromiumVersion: "136.0.0",
    nodeVersion: "22.0.0",
    platform: "darwin",
    arch: "arm64",
    isPackaged: false,
    workbenchOrigin: "pressmake://workbench",
    managedProjectsRoot: "/tmp/pressmake-managed",
    encryptionAvailable: true,
  };
  state.project.managedProjects = opts?.managedProjects ? [...opts.managedProjects] : [];
  let activeSnapshot: StudioProjectSnapshot | null = opts?.initialProject ?? null;
  state.project.snapshot = activeSnapshot;

  let aiReady = opts?.aiReady ?? true;
  let locale: "zh-CN" | "en-US" = opts?.locale ?? "zh-CN";
  let welcomeStyle: ArtRecipeFamilyId | null = opts?.initialStyle ?? null;
  let hostInstanceId = opts?.hostInstanceId ?? "host-instance-1";
  let projectCounter = 0;

  const enhanceCalls: Array<Record<string, unknown>> = [];
  const cancelEnhanceCalls: Array<Record<string, unknown>> = [];
  const createCalls: Array<Record<string, unknown>> = [];
  const openCalls: Array<Record<string, unknown>> = [];
  const planCalls: Array<Record<string, unknown>> = [];
  const ensureV1Calls: Array<Record<string, unknown>> = [];
  const mountCalls: Array<Record<string, unknown>> = [];
  const composerSubmitSpy = vi.fn(async () => {});
  const toasts: string[] = [];

  const projectsByPath = new Map<string, StudioProjectSnapshot>();
  if (activeSnapshot) projectsByPath.set(activeSnapshot.workspaceDir, activeSnapshot);

  const desktop: Record<string, unknown> = {
    getHostStatus: vi.fn(async () => ({ hostInstanceId })),
    listManagedProjects: vi.fn(async () => state.project.managedProjects),
    getProjectStorageStats: vi.fn(async () => ({
      totalBytes: 2048,
      sourceSnapshotCount: 1,
      artifactCount: 1,
      reclaimableBytes: 0,
    })),
    planFastFirstPlayable: vi.fn(async (req: { prompt: string; preferredArtRecipeFamily?: ArtRecipeFamilyId }) => {
      planCalls.push(req);
      return await runRealFastPlanner(req);
    }),
    enhancePrompt: vi.fn(async (req: Record<string, unknown>) => {
      enhanceCalls.push(req);
      if (opts?.enhanceImpl) return await opts.enhanceImpl(req);
      return {
        originalPrompt: String(req.prompt),
        enhancedPrompt: `Expanded: ${String(req.prompt)}`,
        preparationId: "11111111-1111-4111-8111-111111111111",
        engineId: /2d|像素|横版/i.test(String(req.prompt)) ? "phaser-2d" : "three-3d",
        direction: { title: /2d|像素|横版/i.test(String(req.prompt)) ? "Neon Rooftop 2D" : "Aurora Mech 3D" },
      };
    }),
    cancelEnhancePrompt: vi.fn(async (req: Record<string, unknown>) => {
      cancelEnhanceCalls.push(req);
      return { cancelled: 1 };
    }),
    createManagedProject: vi.fn(async (req: Record<string, unknown>) => {
      createCalls.push(req);
      if (opts?.createImpl) {
        const snap = await opts.createImpl(req);
        activeSnapshot = snap;
        projectsByPath.set(snap.workspaceDir, snap);
        return snap;
      }
      const recovery = req.originalRecovery as { creationId?: string; projectId?: string; verifyOnly?: boolean } | undefined;
      const slug = String(req.name ?? "Original Game").toLowerCase()
        .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "sunlit-cove";
      const workspaceDir = `/tmp/pressmake-managed/${slug}-${recovery?.creationId ?? req.preparationId ?? (projectCounter + 1)}`;
      const existing = projectsByPath.get(workspaceDir);
      if (existing && req.preparationId) {
        if (!existing.project.preparedOriginal || existing.project.engineId !== req.engineId ||
            existing.constraints?.creatorRequest !== req.initialPrompt ||
            (recovery?.projectId && existing.project.projectId !== recovery.projectId)) {
          throw Object.assign(new Error("目标项目不匹配"), { code: "PREPARED_PROJECT_MISMATCH" });
        }
        activeSnapshot = { ...existing, projectSessionId: `${existing.projectSessionId}-verified` };
        return activeSnapshot;
      }
      if (recovery?.verifyOnly) {
        throw Object.assign(new Error("游戏方案需要重新准备"), {
          code: recovery.projectId ? "PREPARED_PROJECT_MISSING" : "PREPARATION_EXPIRED",
        });
      }
      projectCounter += 1;
      const snap = {
        ...makePilotSnapshot({
          projectId: `orig-${projectCounter}`,
          projectSessionId: `orig-sess-${projectCounter}`,
          name: String(req.name ?? "Original Game"),
          workspaceDir,
          engineId: (req.engineId as "phaser-2d" | "three-3d" | "godot-4") ?? "three-3d",
          skeletonId: String(req.skeletonId ?? "blank"),
          previewRev: null,
          ...(typeof req.initialPrompt === "string" ? { creatorRequest: req.initialPrompt } : {}),
        }),
        project: {
          projectId: `orig-${projectCounter}`,
          name: String(req.name ?? "Original Game"),
          engineId: (req.engineId as "phaser-2d" | "three-3d" | "godot-4") ?? "three-3d",
          skeletonId: String(req.skeletonId ?? "blank"),
          ...(req.preparationId ? { preparedOriginal: true as const } : {}),
          createdAt: "2026-12-09T00:00:00.000Z",
        },
        constraints: {
          ...(typeof req.initialPrompt === "string" ? { creatorRequest: req.initialPrompt } : {}),
          ...(req.preparationId ? { firstPlayablePrompt: `Sealed first-playable: ${String(req.initialPrompt ?? "")}` } : {}),
        },
      } as unknown as StudioProjectSnapshot;
      activeSnapshot = snap;
      projectsByPath.set(snap.workspaceDir, snap);
      return snap;
    }),
    openProject: vi.fn(async (req: { projectDir: string }) => {
      openCalls.push(req);
      if (opts?.openImpl) {
        const snap = await opts.openImpl(req);
        activeSnapshot = snap;
        projectsByPath.set(snap.workspaceDir, snap);
        return snap;
      }
      const existing = projectsByPath.get(req.projectDir);
      if (!existing) throw new Error(`Unknown project dir: ${req.projectDir}`);
      activeSnapshot = { ...existing, projectSessionId: `${existing.projectSessionId}-open` };
      return activeSnapshot;
    }),
    closeProject: vi.fn(async () => {
      activeSnapshot = null;
      return { ok: true };
    }),
    getProjectState: vi.fn(async () => activeSnapshot),
    getChatHistory: vi.fn(async (req: { projectId: string; projectSessionId: string }) => {
      if (opts?.chatHistoryImpl) return await opts.chatHistoryImpl(req);
      return { items: [], adapterKind: "mock", revision: 0 };
    }),
    ensureV1Bootstrapped: vi.fn(async (req: Record<string, unknown>) => {
      ensureV1Calls.push(req);
      const rev = { revision: 1, artifactDigestHex: PILOT_ARTIFACT_DIGEST };
      if (activeSnapshot) {
        activeSnapshot = {
          ...activeSnapshot,
          pointers: { ...activeSnapshot.pointers, previewRev: 1, casVersion: 2 },
          syncState: { ...activeSnapshot.syncState, syncedCasVersion: 2 },
          revisions: [rev as never],
        };
        projectsByPath.set(activeSnapshot.workspaceDir, activeSnapshot);
      }
      return { committed: true, revision: rev } as unknown as TurnExecutionResult;
    }),
  };

  let currentPreview: PreviewSessionInfo | null = null;
  const setComposerPromptStyleSpy = vi.fn();
  const workspace = createProjectsWorkspace({
    dom: dom as never,
    state,
    desktop: desktop as never,
    stage: {
      setAbState: vi.fn(),
      unmount: vi.fn(async () => {
        currentPreview = null;
        await opts?.unmountImpl?.();
      }),
      getCurrentPreview: () => currentPreview,
      getBridgeMode: () => "connected",
      getAbState: () => null,
      getLastProjection: () => null,
    } as never,
    shell: {
      isAnyWriteRunning: () => state.turn.isBootstrapping || state.turn.isMutatingTurn,
      showToast: vi.fn((msg: string) => toasts.push(msg)),
      updateStatusChrome: vi.fn(),
      isCurrentWorkspaceRevision: () => true,
      setActiveTab: vi.fn(() => {
        if (state.project.snapshot) dom.welcomeOverlay.classList.add("hidden");
      }),
      isSyncPendingSnapshot: () => false,
      getWelcomePromptStyle: () => welcomeStyle,
      clearWelcomePromptStyle: () => {
        welcomeStyle = null;
      },
      setComposerPromptStyle: setComposerPromptStyleSpy,
    } as never,
    settings: {
      t: (key: string) => key,
      getLocale: () => locale,
      isAiReady: () => aiReady,
      isGodotSurfaceVisible: () => false,
      syncGodotPluginVisibility: vi.fn(),
      refreshStudioForProject: vi.fn(),
      renderGodotUi: vi.fn(),
      refreshGodotStatus: vi.fn(async () => null),
      refreshOnboardingCapabilities: vi.fn(async () => {}),
      openAiSettingsModal: vi.fn(async () => {}),
    } as never,
    assets: {
      syncArtBibleSnapshot: vi.fn(),
      invalidateImageCandidates: vi.fn(),
      resetWorkspaceAssets: vi.fn(),
      resetWorkspaceMedia: vi.fn(),
      renderAssetsPanel: vi.fn(),
      renderArtBibleCard: vi.fn(),
      refreshWorkspaceMediaSection: vi.fn(async () => {}),
    } as never,
    exporter: {
      invalidateProjectOperations: vi.fn(),
      closeExportFactoryModal: vi.fn(),
      closeCloudPublishModal: vi.fn(),
    } as never,
    preview: {
      closeClipStudioModal: vi.fn(),
      cancelStageRecording: vi.fn(),
      discardDeferredMount: vi.fn(),
      clearSelectionUi: vi.fn(),
      resetWave3Tools: vi.fn(),
      setStageMoreOpen: vi.fn(),
      resetLanPreview: vi.fn(),
      applyStageAspectForSkeleton: vi.fn(),
      mountPreviewRevision: vi.fn(async (mountOpts: { projectSessionId?: string; revision?: number }) => {
        mountCalls.push(mountOpts);
        currentPreview = {
          projectSessionId: mountOpts.projectSessionId ?? state.project.snapshot?.projectSessionId ?? "",
          revision: mountOpts.revision ?? state.project.snapshot?.pointers.previewRev ?? null,
          isPrebuiltSample: false,
          baseUrl: "http://127.0.0.1:41234",
          origin: "http://127.0.0.1:41234",
          artifactDigestHex: PILOT_ARTIFACT_DIGEST,
          artifactDigestLabel: "aaaaaaaa",
          bridgeNonce: "nonce",
          frameAncestorsOrigin: "pressmake://workbench",
          seed: 42,
          sceneId: "main",
        };
        return currentPreview;
      }),
    } as never,
    revisions: {
      closeVersionPopover: vi.fn(),
      resetWorkspaceCode: vi.fn(),
      resetDiffFilmstrip: vi.fn(),
      renderCodeFileTree: vi.fn(),
      updateCodeEditorChrome: vi.fn(),
      clearRevisionDiffs: vi.fn(),
      resetRevisionEvidence: vi.fn(),
      renderVersionPopover: vi.fn(),
      refreshCodeExplorer: vi.fn(async () => {}),
    } as never,
    skills: {
      resetProjectSkillContext: vi.fn(),
      clearProjectSkillDrafts: vi.fn(),
      refreshProjectSkills: vi.fn(async () => {}),
    } as never,
    stream: {
      clearStaleFailureAttempts: vi.fn(),
      clearHistory: vi.fn(),
      clearNotes: vi.fn(),
      showWorkspaceRecoveryBackup: vi.fn(),
      renderStream: vi.fn(),
      refreshChatHistory: vi.fn(async () => {}),
      addNote: vi.fn(),
    } as never,
    tuning: {
      syncDraftFromSnapshot: vi.fn(),
      renderTuningPanel: vi.fn(),
      renderGuardrailsSection: vi.fn(),
    } as never,
    turns: {
      clearPromptQueueAndRetry: vi.fn(),
      setComposerPromptText: vi.fn((text: string) => {
        dom.composerInput.value = text;
      }),
      resetComposerAttachments: vi.fn(),
      drainPromptQueueIfIdle: vi.fn(),
      handleComposerSubmit: composerSubmitSpy,
      submitWelcomeOriginalFirstTurn: composerSubmitSpy,
    } as never,
  });

  workspace.bindEvents();

  return {
    workspace,
    state,
    dom,
    desktop,
    storage,
    statusEl,
    statusTextEl,
    statusElapsedEl,
    cancelBtn,
    recoveryEl,
    enhanceCalls,
    cancelEnhanceCalls,
    createCalls,
    openCalls,
    planCalls,
    ensureV1Calls,
    mountCalls,
    composerSubmitSpy,
    setComposerPromptStyleSpy,
    toasts,
    setAiReady: (next: boolean) => {
      aiReady = next;
    },
    setLocale: (next: "zh-CN" | "en-US") => {
      locale = next;
      workspace.refreshWelcomeOriginalRecovery();
    },
    setHostInstanceId: (next: string) => {
      hostInstanceId = next;
    },
    setWelcomeStyle: (next: ArtRecipeFamilyId | null) => {
      dom.welcomeOverlay.dispatchEvent({
        type: "click",
        target: { closest: () => ({ dataset: { briefRecipe: next ?? "auto" } }) },
      });
      welcomeStyle = next;
    },
    registerProject: (snap: StudioProjectSnapshot) => {
      projectsByPath.set(snap.workspaceDir, snap);
    },
    submitSync: () => {
      dom.welcomeHeroForm.dispatchEvent({ type: "submit", preventDefault: () => {} });
    },
    clickRecoveryAction: (action: string) => {
      const btn = findNodeByAttr(recoveryEl, "welcomeRecoveryAction", action);
      if (!btn) throw new Error(`Recovery action button "${action}" not found`);
      btn.dispatchEvent({ type: "click" });
    },
  };
}

describe("Lane R5-A: Welcome Original Immediate Feedback, True Cancel & Epoch Fencing, and Disk-Verified Stage Recovery", () => {
  beforeAll(async () => {
    await ensureRealFastPlannerLoaded();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("completes 2D & F1 instant originals with 0 enhance / 1 create / 1 turn, same-frame local status, non-blocking AI settings, and keeps legacy v1 prepare-original delta/slow-hint compatibility", async () => {
    vi.useFakeTimers();

    // 1. New Scheme 1 F1 3D instant original: 0 enhance / 1 create / 1 turn, derived display title
    const createGateF1 = deferred<StudioProjectSnapshot>();
    const hF1 = makeR5AHarness({
      aiReady: true,
      createImpl: () => createGateF1.promise,
    });

    hF1.dom.inpWelcomeHeroIdea.value = "帮我做个写实f1赛车游戏";
    hF1.submitSync();

    // Same synchronous submit frame: local role="status" feedback ("正在创建项目") & independent Cancel button!
    expect(hF1.statusEl.classList.contains("hidden")).toBe(false);
    expect(hF1.statusEl.getAttribute("role")).toBe("status");
    expect(hF1.statusEl.getAttribute("aria-live")).toBe("polite");
    expect(hF1.statusTextEl.textContent).toBe("正在创建项目");
    expect(hF1.statusTextEl.textContent).not.toContain("%");
    expect(hF1.cancelBtn.classList.contains("hidden")).toBe(false);
    expect(hF1.dom.btnWelcomeHeroCreate.disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(10);
    expect(hF1.enhanceCalls).toHaveLength(0);
    expect(hF1.createCalls).toHaveLength(1);
    expect(hF1.createCalls[0]!.name).toBe("写实 F1 赛车游戏");
    expect(hF1.createCalls[0]!.engineId).toBe("three-3d");
    expect(hF1.createCalls[0]!.skeletonId).toBe("blank");
    const f1CreationId = (hF1.createCalls[0]!.instantOriginal as { creationId: string }).creationId;
    expect(f1CreationId).toMatch(/^[0-9a-f-]{36}$/i);

    createGateF1.resolve(
      makePilotSnapshot({
        projectId: "proj-f1",
        projectSessionId: "sess-f1",
        name: "写实 F1 赛车游戏",
        workspaceDir: `/tmp/pressmake-managed/f1-${f1CreationId}`,
        engineId: "three-3d",
        skeletonId: "blank",
        previewRev: null,
        creatorRequest: "帮我做个写实f1赛车游戏",
      }),
    );
    await vi.advanceTimersByTimeAsync(20);
    expect(hF1.enhanceCalls).toHaveLength(0);
    expect(hF1.createCalls).toHaveLength(1);
    expect(hF1.composerSubmitSpy).toHaveBeenCalledTimes(1);
    expect((hF1.composerSubmitSpy.mock.calls[0] as unknown[] | undefined)?.[2]).toMatchObject({
      mode: "instant",
      rawPrompt: "帮我做个写实f1赛车游戏",
      decoratedPrompt: "帮我做个写实f1赛车游戏",
      creationId: f1CreationId,
    });
    expect(hF1.dom.welcomeOverlay.classList.contains("hidden")).toBe(true);
    hF1.workspace.disposeWelcomeOriginal();

    // 2. 2D instant original: 0 enhance / 1 create / 1 turn, phaser-2d
    const h2d = makeR5AHarness({ aiReady: true });
    h2d.dom.inpWelcomeHeroIdea.value = "做一个 2D 像素风屋顶跳跃躲避激光的游戏";
    h2d.submitSync();
    await vi.advanceTimersByTimeAsync(20);
    expect(h2d.enhanceCalls).toHaveLength(0);
    expect(h2d.createCalls).toHaveLength(1);
    expect(h2d.createCalls[0]!.engineId).toBe("phaser-2d");
    expect(h2d.createCalls[0]!.skeletonId).toBe("blank");
    expect(h2d.composerSubmitSpy).toHaveBeenCalledTimes(1);
    h2d.workspace.disposeWelcomeOriginal();

    // 3. Legacy v1 prepared recovery fixture still supports requestId delta + >10s honest slow hint
    const legacyStorage = createMemoryStorage();
    const now = Date.now();
    const oldPrepId = "11111111-1111-4111-8111-111111111111";
    writeWelcomeOriginalDraft(
      {
        schemaVersion: 1,
        rawPrompt: "做一个 2D 像素风屋顶跳跃躲避激光的游戏",
        decoratedPrompt: "做一个 2D 像素风屋顶跳跃躲避激光的游戏",
        style: null,
        stage: "prepared",
        createdAtMs: now - 60_000,
        updatedAtMs: now - 5_000,
        expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
        preparationId: oldPrepId,
        preparationExpiresAtMs: 0,
        engineId: "phaser-2d",
        projectName: "像素屋顶跑酷",
      },
      legacyStorage,
    );
    const legacyPrepGate = deferred<Record<string, unknown>>();
    const hLegacy = makeR5AHarness({
      aiReady: true,
      storage: legacyStorage,
      enhanceImpl: () => legacyPrepGate.promise,
    });
    hLegacy.clickRecoveryAction("reprepare");
    await vi.advanceTimersByTimeAsync(10);
    expect(hLegacy.enhanceCalls).toHaveLength(1);
    const reqId = String(hLegacy.enhanceCalls[0]!.requestId);
    expect(hLegacy.statusEl.dataset.stage).toBe("preparing");
    expect(hLegacy.statusTextEl.textContent).toBe("正在准备方案");
    expect(hLegacy.workspace.handleWelcomeOriginalEnhanceDelta("other-id", "hello", 5)).toBe(false);
    expect(hLegacy.workspace.handleWelcomeOriginalEnhanceDelta(reqId, "  \n ", 5)).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hLegacy.statusEl.dataset.slow).toBe("true");
    expect(hLegacy.statusTextEl.textContent).toContain("模型响应较慢");
    expect(hLegacy.statusTextEl.textContent).not.toContain("%");
    expect(hLegacy.workspace.handleWelcomeOriginalEnhanceDelta(reqId, '{"expandedPrompt":', 18)).toBe(true);
    expect(hLegacy.statusTextEl.textContent).toBe("正在准备方案 · 模型已开始返回");
    hLegacy.cancelBtn.dispatchEvent({ type: "click" });
    expect(hLegacy.cancelEnhanceCalls).toEqual([{ requestId: reqId }]);
    hLegacy.workspace.disposeWelcomeOriginal();
  });

  it("does not block Home create on pending AI settings write, deduplicates double-click & IME, and revokes takeover on Home cancel while saving v2 recovery", async () => {
    // 1. Rapid double-submit & IME composing deduplication -> strictly 1 create, 0 enhance!
    const createGate1 = deferred<StudioProjectSnapshot>();
    const h1 = makeR5AHarness({
      aiReady: true,
      createImpl: () => createGate1.promise,
    });
    h1.dom.inpWelcomeHeroIdea.value = "做一个海底潜艇探险游戏";
    h1.dom.inpWelcomeHeroIdea.dispatchEvent({ type: "compositionstart" });
    h1.submitSync();
    expect(h1.createCalls).toHaveLength(0);
    h1.dom.inpWelcomeHeroIdea.dispatchEvent({ type: "compositionend" });
    h1.submitSync();
    h1.submitSync();
    await vi.waitFor(() => expect(h1.createCalls).toHaveLength(1));
    expect(h1.enhanceCalls).toHaveLength(0);

    // 2. Pending ai-settings-sync write does NOT block Home createManagedProject or entering workspace,
    //    and first turn waits for AI settings to settle AFTER entering workspace!
    const settingsWriteGate = deferred<void>();
    const hSettings = makeR5AHarness({ aiReady: true });
    void enqueueAiSettingsWrite(hSettings.state.settings, async () => {
      await settingsWriteGate.promise;
      hSettings.state.settings.aiSettings = { ...hSettings.state.settings.aiSettings };
    });
    hSettings.dom.inpWelcomeHeroIdea.value = "做一个折纸风滑翔冒险";
    hSettings.submitSync();
    await vi.waitFor(() => expect(hSettings.createCalls).toHaveLength(1));
    // Workspace is ALREADY entered before AI settings write finishes!
    expect(hSettings.dom.welcomeOverlay.classList.contains("hidden")).toBe(true);
    expect(hSettings.state.project.snapshot?.project.name).toBe("折纸风滑翔冒险");
    expect(hSettings.composerSubmitSpy).toHaveBeenCalledTimes(0);
    settingsWriteGate.resolve();
    await vi.waitFor(() => expect(hSettings.composerSubmitSpy).toHaveBeenCalledTimes(1));
    expect(hSettings.enhanceCalls).toHaveLength(0);

    const changedSettings = makeR5AHarness({ aiReady: true });
    const changedGate = deferred<void>();
    void enqueueAiSettingsWrite(changedSettings.state.settings, async () => {
      await changedGate.promise;
      const settings = changedSettings.state.settings.aiSettings;
      changedSettings.state.settings.aiSettings = {
        ...settings,
        byok: { ...settings.byok, modelId: "different-model" },
      };
    });
    changedSettings.dom.inpWelcomeHeroIdea.value = "做一个休闲网球游戏";
    changedSettings.submitSync();
    await vi.waitFor(() => expect(changedSettings.state.project.snapshot?.project.name).toBe("休闲网球游戏"));
    changedGate.resolve();
    await vi.waitFor(() => expect(changedSettings.state.turn.isBootstrapping).toBe(false));
    expect(changedSettings.composerSubmitSpy).not.toHaveBeenCalled();
    expect(changedSettings.dom.composerInput.value).toBe("做一个休闲网球游戏");

    const failedSettings = makeR5AHarness({ aiReady: true });
    const failedGate = deferred<void>();
    void enqueueAiSettingsWrite(failedSettings.state.settings, async () => {
      await failedGate.promise;
      throw new Error("settings write failed");
    }).catch(() => {});
    failedSettings.dom.inpWelcomeHeroIdea.value = "做一个水彩画解谜游戏";
    failedSettings.submitSync();
    await vi.waitFor(() => expect(failedSettings.state.project.snapshot?.project.name).toBe("水彩画解谜游戏"));
    failedGate.resolve();
    await vi.waitFor(() => expect(failedSettings.state.turn.isBootstrapping).toBe(false));
    expect(failedSettings.composerSubmitSpy).not.toHaveBeenCalled();
    expect(failedSettings.dom.composerInput.value).toBe("做一个水彩画解谜游戏");

    // 3. Cancel DURING local instant project creation revokes auto-switch & 0 turns, restores previous selection, and preserves v2 recovery!
    const saveGate = deferred<StudioProjectSnapshot>();
    const saveStorage = createMemoryStorage();
    const hSave = makeR5AHarness({
      aiReady: true,
      storage: saveStorage,
      createImpl: () => saveGate.promise,
    });
    hSave.dom.inpWelcomeHeroIdea.value = "做一个古堡炼金合成游戏";
    hSave.submitSync();
    await vi.waitFor(() => expect(hSave.createCalls).toHaveLength(1));
    const creationId = (hSave.createCalls[0]!.instantOriginal as { creationId: string }).creationId;
    expect(hSave.statusEl.dataset.stage).toBe("creating");

    hSave.cancelBtn.dispatchEvent({ type: "click" });
    expect(hSave.dom.btnWelcomeHeroCreate.disabled).toBe(false);
    expect(hSave.statusTextEl.textContent).toContain("已停止自动切换");
    saveGate.resolve(
      makePilotSnapshot({
        projectId: "proj-alchemy",
        projectSessionId: "sess-alchemy",
        name: "古堡炼金合成游戏",
        workspaceDir: `/tmp/pressmake-managed/alchemy-${creationId}`,
        engineId: "phaser-2d",
        skeletonId: "blank",
        previewRev: null,
        creatorRequest: "做一个古堡炼金合成游戏",
      }),
    );
    await new Promise<void>((r) => setTimeout(r, 25));
    expect(hSave.composerSubmitSpy).toHaveBeenCalledTimes(0);
    expect(hSave.state.project.snapshot).toBeNull();
    expect(hSave.desktop.closeProject).toHaveBeenCalledTimes(1);
    const savedV2 = readInstantOriginalDrafts(saveStorage);
    expect(savedV2).toHaveLength(1);
    expect(savedV2[0]!.creationId).toBe(creationId);
    expect(savedV2[0]!.state).toBe("saved_pending");
    expect(savedV2[0]!.workspaceDir).toBe(`/tmp/pressmake-managed/alchemy-${creationId}`);
    expect(hSave.recoveryEl.dataset.recoveryStage).toBe("v0");
  });

  it("retains in-memory recovery after a failed write and keeps healthy drafts at the storage limit", () => {
    const storage = createMemoryStorage();
    const now = Date.now();
    const record: InstantOriginalDraftRecord = {
      schemaVersion: 2,
      creationId: "00000000-0000-4000-8000-000000000000",
      rawPrompt: "A coastal climbing game",
      decoratedPrompt: "A coastal climbing game",
      style: null,
      initialName: "Coastal Climbing",
      engineId: "three-3d",
      createdAtMs: now,
      updatedAtMs: now,
      expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
      state: "saved_pending",
      attachmentState: "none",
    };
    upsertInstantOriginalDraft(record, storage, now);
    const unavailable = vi.spyOn(storage, "setItem").mockImplementationOnce(() => { throw new Error("quota"); });
    const recovered = { ...record, projectId: "saved-after-storage-failure" };
    expect(upsertInstantOriginalDraft(recovered, storage, now).savedToStorage).toBe(false);
    expect(readInstantOriginalDrafts(storage, now)).toEqual([recovered]);
    unavailable.mockRestore();

    for (let n = 1; n < MAX_INSTANT_ORIGINAL_DRAFTS; n += 1) {
      const creationId = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      expect(upsertInstantOriginalDraft({ ...record, creationId }, storage, now).savedToStorage).toBe(true);
    }
    expect(upsertInstantOriginalDraft({
      ...record, creationId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
    }, storage, now).savedToStorage).toBe(false);
    const drafts = readInstantOriginalDrafts(storage, now);
    expect(drafts).toHaveLength(MAX_INSTANT_ORIGINAL_DRAFTS);
    expect(drafts).toContainEqual(recovered);
  });

  it("supports legacy v1 disk-verified stage recovery: reuses 15m prepared plan on same Host/AI, pauses on half-finished dir, handles v0/v1 restart recovery with zero automatic outbound requests, and expires >24h drafts", async () => {
    const sharedStorage = createMemoryStorage();
    const prepId = "88888888-8888-4888-8888-888888888888";
    const dummyState0 = createWorkbenchState();
    const now0 = Date.now();
    // Seed a legacy v1 prepared draft in `creating` state (simulating lost create reply on legacy flow)
    writeWelcomeOriginalDraft(
      {
        schemaVersion: 1,
        rawPrompt: "做一个星港货运无人机解谜游戏",
        decoratedPrompt: "做一个星港货运无人机解谜游戏",
        style: null,
        stage: "creating",
        createdAtMs: now0 - 20_000,
        updatedAtMs: now0 - 5_000,
        expiresAtMs: now0 + WELCOME_ORIGINAL_DRAFT_TTL_MS,
        aiFingerprint: computeAiConnectionFingerprint(dummyState0.settings.aiSettings, true),
        hostSignature: "host-a",
        preparationId: prepId,
        preparedAtMs: now0 - 20_000,
        preparationExpiresAtMs: now0 + 10 * 60_000,
        engineId: "three-3d",
        projectName: "星港货运无人机",
        expectedWorkspaceDir: `/tmp/pressmake-managed/sunlit-cove-${prepId}`,
      },
      sharedStorage,
    );
    let createAttempt = 0;

    const h1 = makeR5AHarness({
      aiReady: true,
      storage: sharedStorage,
      hostInstanceId: "host-a",
      createImpl: async (req) => {
        createAttempt += 1;
        if (createAttempt === 1) {
          const incompleteErr = new Error("检测到目标目录存在未完成的项目残留（半成品），已保留现场并暂停建项。");
          (incompleteErr as { code?: string }).code = "PREPARED_PROJECT_INCOMPLETE";
          throw incompleteErr;
        }
        return {
          ...makePilotSnapshot({
            projectId: "proj-drone",
            projectSessionId: "sess-drone",
            name: String(req.name),
            workspaceDir: `/tmp/pressmake-managed/sunlit-cove-${prepId}`,
            engineId: "three-3d",
            skeletonId: "blank",
            previewRev: null,
            creatorRequest: String(req.initialPrompt),
          }),
          project: {
            projectId: "proj-drone",
            name: String(req.name),
            engineId: "three-3d",
            skeletonId: "blank",
            preparedOriginal: true,
            createdAt: "2026-12-09T00:00:00.000Z",
          },
          constraints: {
            creatorRequest: String(req.initialPrompt),
            firstPlayablePrompt: "Expanded drone puzzle",
          },
        } as unknown as StudioProjectSnapshot;
      },
    });

    expect(h1.recoveryEl.classList.contains("hidden")).toBe(false);
    expect(h1.recoveryEl.dataset.recoveryStage).toBe("creating");

    // 1. Click "检查并继续" -> reuses EXACT preparationId (0 extra enhancePrompt calls!) -> hits half-finished dir -> stays in explicit disk_recovery state!
    h1.clickRecoveryAction("verify_create");
    await vi.waitFor(() => expect(h1.createCalls).toHaveLength(1));
    expect(h1.enhanceCalls).toHaveLength(0);
    expect(h1.createCalls[0]!.preparationId).toBe(prepId);
    expect(readWelcomeOriginalDraft(sharedStorage)?.stage).toBe("disk_recovery");
    expect(h1.recoveryEl.dataset.recoveryStage).toBe("disk_recovery");

    // 2. After user resolves dir, click "重新核验" -> opens existing complete project cleanly (0 enhancePrompt, deterministic preparationId!)
    h1.clickRecoveryAction("verify_create");
    await vi.waitFor(() => expect(h1.createCalls).toHaveLength(2));
    expect(h1.enhanceCalls).toHaveLength(0);
    expect(h1.createCalls[1]!.preparationId).toBe(prepId);
    expect(h1.composerSubmitSpy).toHaveBeenCalledTimes(1);

    // 3. v0 Restart Recovery: ZERO automatic outbound calls on boot; clicking "打开并继续" checks interruptedTurn & uses sealed firstPlayablePrompt
    const v0WorkspaceDir = `/tmp/pressmake-managed/sunlit-cove-${prepId}`;
    const v0Snap = {
      ...makePilotSnapshot({
        projectId: "proj-drone",
        projectSessionId: "sess-drone-restart",
        name: "星港货运无人机",
        workspaceDir: v0WorkspaceDir,
        engineId: "three-3d",
        skeletonId: "blank",
        previewRev: null,
        creatorRequest: "做一个星港货运无人机解谜游戏",
      }),
      project: {
        projectId: "proj-drone",
        name: "星港货运无人机",
        engineId: "three-3d",
        skeletonId: "blank",
        preparedOriginal: true,
        createdAt: "2026-12-09T00:00:00.000Z",
      },
      constraints: {
        creatorRequest: "做一个星港货运无人机解谜游戏",
        firstPlayablePrompt: "Expanded drone puzzle",
      },
    } as unknown as StudioProjectSnapshot;

    const hRestartV0 = makeR5AHarness({
      aiReady: true,
      storage: sharedStorage,
      hostInstanceId: "host-b",
      managedProjects: [
        {
          projectId: "proj-drone",
          name: "星港货运无人机",
          engineId: "three-3d",
          skeletonId: "blank",
          workspaceDir: v0WorkspaceDir,
          updatedAt: "2026-12-09T00:00:00.000Z",
          previewRev: null,
        },
      ],
    });
    hRestartV0.registerProject(v0Snap);

    // Boot MUST do ZERO automatic AI / create / open / turn calls!
    expect(hRestartV0.enhanceCalls).toHaveLength(0);
    expect(hRestartV0.createCalls).toHaveLength(0);
    expect(hRestartV0.openCalls).toHaveLength(0);
    expect(hRestartV0.composerSubmitSpy).toHaveBeenCalledTimes(0);
    expect(hRestartV0.recoveryEl.dataset.recoveryStage).toBe("v0");

    // Explicit recovery verifies the existing project before resuming the sealed first turn.
    hRestartV0.clickRecoveryAction("open_project");
    await vi.waitFor(() => expect(hRestartV0.composerSubmitSpy).toHaveBeenCalledTimes(1));
    expect(hRestartV0.enhanceCalls).toHaveLength(0);
    expect(hRestartV0.openCalls).toHaveLength(0);
    expect(hRestartV0.createCalls).toMatchObject([{
      originalRecovery: { creationId: prepId, verifyOnly: true, projectId: "proj-drone" },
    }]);

    // 4. v1 Restart Recovery: project now has sealed previewRev: 1 -> ZERO auto outbound on boot, clicking "打开试玩" mounts v1 directly with 0 AI calls!
    const v1Storage = createMemoryStorage();
    const now = Date.now();
    const v1Draft: WelcomeOriginalDraftRecord = {
      schemaVersion: 1,
      rawPrompt: "做一个星港货运无人机解谜游戏",
      decoratedPrompt: "做一个星港货运无人机解谜游戏",
      style: null,
      stage: "handed_off",
      createdAtMs: now - 10_000,
      updatedAtMs: now - 5_000,
      expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
      preparationId: prepId,
      engineId: "three-3d",
      projectName: "星港货运无人机",
      projectId: "proj-drone",
      workspaceDir: v0WorkspaceDir,
    };
    writeWelcomeOriginalDraft(v1Draft, v1Storage);
    const v1Snap = {
      ...v0Snap,
      pointers: { previewRev: 1, casVersion: 2, publishedRev: null },
      syncState: { syncedCasVersion: 2, pendingSyncSourceRev: null },
      revisions: [{ revision: 1, artifactDigestHex: PILOT_ARTIFACT_DIGEST }],
    } as unknown as StudioProjectSnapshot;

    const hRestartV1 = makeR5AHarness({
      aiReady: true,
      storage: v1Storage,
      hostInstanceId: "host-c",
      managedProjects: [
        {
          projectId: "proj-drone",
          name: "星港货运无人机",
          engineId: "three-3d",
          skeletonId: "blank",
          workspaceDir: v0WorkspaceDir,
          updatedAt: "2026-12-09T00:00:00.000Z",
          previewRev: 1,
        },
      ],
    });
    hRestartV1.registerProject(v1Snap);
    expect(hRestartV1.enhanceCalls).toHaveLength(0);
    expect(hRestartV1.openCalls).toHaveLength(0);
    expect(hRestartV1.recoveryEl.dataset.recoveryStage).toBe("v1");

    hRestartV1.clickRecoveryAction("open_project");
    await vi.waitFor(() => expect(hRestartV1.mountCalls).toHaveLength(1));
    expect(hRestartV1.enhanceCalls).toHaveLength(0);
    expect(hRestartV1.openCalls).toHaveLength(0);
    expect(hRestartV1.createCalls).toMatchObject([{
      originalRecovery: { creationId: prepId, verifyOnly: true, projectId: "proj-drone" },
    }]);
    expect(hRestartV1.composerSubmitSpy).toHaveBeenCalledTimes(0);
    expect(readWelcomeOriginalDraft(v1Storage)).toBeNull();

    // 5. Expired (>24h) local draft is automatically discarded on read
    const expiredStorage = createMemoryStorage();
    expiredStorage.setItem(
      WELCOME_ORIGINAL_DRAFT_STORAGE_KEY,
      JSON.stringify({
        ...v1Draft,
        expiresAtMs: Date.now() - 1000,
      }),
    );
    expect(readWelcomeOriginalDraft(expiredStorage)).toBeNull();
    expect(expiredStorage.getItem(WELCOME_ORIGINAL_DRAFT_STORAGE_KEY)).toBeNull();

    // 6. Cache expired / evicted on Host change prompts explicit re-prepare without auto AI call
    const expiredPlanStorage = createMemoryStorage();
    const dummyState = createWorkbenchState();
    writeWelcomeOriginalDraft(
      {
        schemaVersion: 1,
        rawPrompt: "做一个沙漠风筝冲浪",
        decoratedPrompt: "做一个沙漠风筝冲浪",
        style: null,
        stage: "prepared",
        createdAtMs: now - 1000,
        updatedAtMs: now - 1000,
        expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
        aiFingerprint: computeAiConnectionFingerprint(dummyState.settings.aiSettings, true),
        hostSignature: "host-old",
        preparationId: "99999999-9999-4999-8999-999999999999",
        preparedAtMs: now - 1000,
        preparationExpiresAtMs: now + 60_000,
        engineId: "three-3d",
        projectName: "沙漠风筝冲浪",
      },
      expiredPlanStorage,
    );
    const hHostChanged = makeR5AHarness({
      aiReady: true,
      storage: expiredPlanStorage,
      hostInstanceId: "host-new",
    });
    hHostChanged.clickRecoveryAction("continue_create");
    await vi.waitFor(() => expect(hHostChanged.recoveryEl.dataset.recoveryStage).toBe("prepared_expired"));
    // Never silently fires AI when cached plan is invalidated by host restart!
    expect(hHostChanged.enhanceCalls).toHaveLength(0);
    expect(hHostChanged.createCalls).toHaveLength(0);
  });

  it("keeps BOTH Clockwork positive presets at 0 outbound AI calls both when AI is connected and disconnected", async () => {
    const clockworkPrompts = [
      "做个旋转齿轮打开机关盒的游戏",
      "做个转动齿轮修好黄铜座钟的游戏",
    ];
    for (const aiReady of [false, true]) {
      for (const prompt of clockworkPrompts) {
        const h = makeR5AHarness({ aiReady });
        h.dom.inpWelcomeHeroIdea.value = prompt;
        h.submitSync();
        await vi.waitFor(() => expect(h.mountCalls).toHaveLength(1));
        expect(h.planCalls).toHaveLength(1);
        expect(h.enhanceCalls).toHaveLength(0);
        expect(h.composerSubmitSpy).toHaveBeenCalledTimes(0);
        expect(h.createCalls).toHaveLength(1);
        expect(h.createCalls[0]!.skeletonId).toBe("clockwork-puzzle-pilot");
        expect(h.ensureV1Calls).toHaveLength(1);
        h.workspace.disposeWelcomeOriginal();
      }
    }
  });

  it("checks the same disk target before a plan can be replaced and keeps its UUID, name and directory", async () => {
    const storage = createMemoryStorage();
    const rawPrompt = "做一个星港货运无人机解谜游戏";
    const oldId = "88888888-8888-4888-8888-888888888888";
    const newId = "99999999-9999-4999-8999-999999999999";
    const name = "星港货运无人机";
    const workspaceDir = `/tmp/pressmake-managed/sunlit-cove-${oldId}`;
    const now = Date.now();
    writeWelcomeOriginalDraft({
      schemaVersion: 1, rawPrompt, decoratedPrompt: rawPrompt, style: null, stage: "creating",
      createdAtMs: now - 60_000, updatedAtMs: now, expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
      preparationId: oldId, projectName: name, engineId: "three-3d", expectedWorkspaceDir: workspaceDir,
      hostSignature: "prior-host",
    }, storage);
    let outcome: "incomplete" | "absent" | "saved" = "incomplete";
    const h = makeR5AHarness({
      storage,
      enhanceImpl: async () => {
        outcome = "saved";
        return {
          originalPrompt: rawPrompt, enhancedPrompt: "A replacement plan", preparationId: newId,
          engineId: "three-3d", direction: { title: "New model title" },
        };
      },
      createImpl: async (request) => {
        if (outcome === "incomplete") throw Object.assign(new Error("项目不完整"), { code: "PREPARED_PROJECT_INCOMPLETE" });
        if (outcome === "absent") throw Object.assign(new Error("游戏方案需要重新准备"), { code: "PREPARATION_EXPIRED" });
        return {
          ...makePilotSnapshot({
            projectId: "reprepared", projectSessionId: "new-session", name: String(request.name),
            workspaceDir, skeletonId: "blank", previewRev: null, creatorRequest: rawPrompt,
          }),
          project: { projectId: "reprepared", name, engineId: "three-3d", skeletonId: "blank", preparedOriginal: true },
          constraints: { creatorRequest: rawPrompt, firstPlayablePrompt: "A replacement plan" },
        } as StudioProjectSnapshot;
      },
    });

    // Ordinary Enter on a matching pending idea cannot circumvent verification.
    h.dom.inpWelcomeHeroIdea.value = rawPrompt;
    h.submitSync();
    await vi.waitFor(() => expect(h.recoveryEl.dataset.recoveryStage).toBe("disk_recovery"));
    expect(h.enhanceCalls).toHaveLength(0);
    expect(findNodeByAttr(h.recoveryEl, "welcomeRecoveryAction", "reprepare")).toBeNull();
    expect(h.createCalls[0]).toMatchObject({
      preparationId: oldId, name, originalRecovery: { creationId: oldId, verifyOnly: true },
    });

    outcome = "absent";
    h.clickRecoveryAction("verify_create");
    await vi.waitFor(() => expect(h.recoveryEl.dataset.recoveryStage).toBe("prepared_expired"));
    expect(h.enhanceCalls).toHaveLength(0);

    // Check again on re-prepare, then reuse the original folder when saving the new plan.
    h.clickRecoveryAction("reprepare");
    await vi.waitFor(() => expect(h.composerSubmitSpy).toHaveBeenCalledTimes(1));
    expect(h.enhanceCalls).toHaveLength(1);
    expect(h.createCalls.slice(2)).toMatchObject([
      { preparationId: oldId, name, originalRecovery: { creationId: oldId, verifyOnly: true } },
      { preparationId: newId, name, originalRecovery: { creationId: oldId, verifyOnly: false } },
    ]);
    expect(readWelcomeOriginalDraft(storage)).toMatchObject({ creationId: oldId, preparationId: newId, workspaceDir });
    expect(computeExpectedManagedWorkspaceDir("D:/PressMake/Projects/", name, oldId))
      .toBe(`D:/PressMake/Projects/sunlit-cove-${oldId}`);
  });

  it("does not submit the first turn if Welcome closes while the saved project's stage is unmounting", async () => {
    const unmount = deferred<void>();
    const h = makeR5AHarness({ unmountImpl: () => unmount.promise });
    h.dom.inpWelcomeHeroIdea.value = "做一个星港货运无人机解谜游戏";
    h.submitSync();
    await vi.waitFor(() => expect(h.state.project.snapshot?.project.skeletonId).toBe("blank"));
    h.workspace.closeWelcome();
    unmount.resolve();
    await unmount.promise;
    await new Promise<void>((r) => setTimeout(r, 15));
    expect(h.createCalls).toHaveLength(1);
    expect(h.composerSubmitSpy).toHaveBeenCalledTimes(0);
    expect(readInstantOriginalDrafts(h.storage)[0]?.state).toBe("saved_pending");
  });

  it("supports Item 95 v2 instant UUID recovery (lost reply, incomplete dir, absent retry, multi-project isolation, dual interrupted-turn matching) and keyless 0-outbound workspace draft", async () => {
    const sharedStorage = createMemoryStorage();
    let createAttempt = 0;

    // 1. Lost create reply -> preserves v2 creating draft with same creationId; verify_create checks disk first
    const hLost = makeR5AHarness({
      aiReady: true,
      storage: sharedStorage,
      createImpl: async (req) => {
        createAttempt += 1;
        const instant = req.instantOriginal as { creationId: string; verifyOnly?: boolean };
        if (createAttempt === 1) {
          throw new Error("IPC connection interrupted");
        }
        if (createAttempt === 2) {
          throw Object.assign(new Error("目标目录半成品 [INSTANT_PROJECT_INCOMPLETE]"), {
            code: "INSTANT_PROJECT_INCOMPLETE",
          });
        }
        if (createAttempt === 3 && instant.verifyOnly) {
          throw Object.assign(new Error("目标目录尚未创建 [INSTANT_PROJECT_ABSENT]"), {
            code: "INSTANT_PROJECT_ABSENT",
          });
        }
        return makePilotSnapshot({
          projectId: "proj-instant-rec",
          projectSessionId: "sess-instant-rec",
          name: String(req.name),
          workspaceDir: `/tmp/pressmake-managed/rec-${instant.creationId}`,
          engineId: "three-3d",
          skeletonId: "blank",
          previewRev: null,
          creatorRequest: String(req.initialPrompt),
        });
      },
    });
    hLost.dom.inpWelcomeHeroIdea.value = "帮我做个写实f1赛车游戏";
    hLost.submitSync();
    await vi.waitFor(() => expect(hLost.createCalls).toHaveLength(1));
    const uuid1 = (hLost.createCalls[0]!.instantOriginal as { creationId: string }).creationId;
    expect(readInstantOriginalDrafts(sharedStorage)).toHaveLength(1);
    expect(hLost.recoveryEl.dataset.recoveryStage).toBe("creating");

    // Verify -> hits half-written dir -> disk_recovery (0 extra enhance)
    hLost.clickRecoveryAction("verify_create");
    await vi.waitFor(() => expect(hLost.recoveryEl.dataset.recoveryStage).toBe("disk_recovery"));
    expect(hLost.createCalls).toHaveLength(2);
    expect(hLost.createCalls[1]!.instantOriginal).toMatchObject({ creationId: uuid1, verifyOnly: true });

    // Re-verify -> absent -> explicit user retry creates under SAME UUID!
    hLost.clickRecoveryAction("verify_create");
    await vi.waitFor(() => expect(hLost.createCalls).toHaveLength(4));
    expect(hLost.createCalls[2]!.instantOriginal).toMatchObject({ creationId: uuid1, verifyOnly: true });
    expect(hLost.createCalls[3]!.instantOriginal).toMatchObject({ creationId: uuid1 });
    expect((hLost.createCalls[3]!.instantOriginal as { verifyOnly?: boolean }).verifyOnly).toBeUndefined();
    expect(hLost.enhanceCalls).toHaveLength(0);
    // Recovery open does NOT auto-dispatch AI turn!
    expect(hLost.composerSubmitSpy).toHaveBeenCalledTimes(0);

    // 2. Multi-project isolation: submitting a second project NEVER wipes an existing healthy v2 draft
    const now = Date.now();
    const secondId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    upsertInstantOriginalDraft(
      {
        schemaVersion: 2,
        creationId: secondId,
        rawPrompt: "做一个 2D 地牢卡牌游戏",
        decoratedPrompt: "做一个 2D 地牢卡牌游戏",
        style: null,
        initialName: "2D 地牢卡牌游戏",
        engineId: "phaser-2d",
        createdAtMs: now,
        updatedAtMs: now + 10,
        expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
        state: "saved_pending",
        projectId: "proj-card",
        workspaceDir: `/tmp/pressmake-managed/card-${secondId}`,
        attachmentState: "ready",
        attachmentDraftKey: "att-key-card",
        attachmentCount: 2,
        attemptId: "att-123",
      },
      sharedStorage,
      now,
    );
    expect(readInstantOriginalDrafts(sharedStorage, now)).toHaveLength(2);
    expect(sharedStorage.getItem(INSTANT_ORIGINAL_DRAFTS_STORAGE_KEY)).toContain(uuid1);
    expect(sharedStorage.getItem(INSTANT_ORIGINAL_DRAFTS_STORAGE_KEY)).toContain(secondId);

    // 3. Interrupted turn attachment resolution distinguishes exact match vs missing/ambiguous vs no_attachments
    expect(
      resolveInterruptedTurnOriginalAttachments(
        {
          projectId: "proj-card",
          previewRev: null,
          interruptedAttemptId: "att-123",
          interruptedBaseRevision: 0,
          interruptedPrompt: "做一个 2D 地牢卡牌游戏",
        },
        sharedStorage,
        now,
      ),
    ).toMatchObject({ status: "matched", attachmentDraftKey: "att-key-card", attachmentCount: 2, source: "v2" });

    expect(
      resolveInterruptedTurnOriginalAttachments(
        {
          projectId: "proj-card",
          previewRev: null,
          interruptedAttemptId: "different-attempt",
          interruptedBaseRevision: 0,
          interruptedPrompt: "做一个 2D 地牢卡牌游戏",
        },
        sharedStorage,
        now,
      ),
    ).toMatchObject({ status: "missing_or_ambiguous", reason: "ambiguous_attempt", expectedCount: 2 });

    // 4. Keyless ordinary original enters workspace immediately with 0 outbound calls and keeps prompt+style
    const hKeyless = makeR5AHarness({ aiReady: false, initialStyle: "sunlit-craft-ceramic" });
    hKeyless.dom.inpWelcomeHeroIdea.value = "帮我做个写实f1赛车游戏";
    hKeyless.submitSync();
    await vi.waitFor(() => expect(hKeyless.createCalls).toHaveLength(1));
    expect(hKeyless.enhanceCalls).toHaveLength(0);
    expect(hKeyless.composerSubmitSpy).toHaveBeenCalledTimes(0);
    expect(hKeyless.createCalls[0]!.name).toBe("写实 F1 赛车游戏");
    expect(hKeyless.dom.composerInput.value).toBe("帮我做个写实f1赛车游戏");
    expect(hKeyless.setComposerPromptStyleSpy).toHaveBeenCalledWith("sunlit-craft-ceramic");
    expect(hKeyless.dom.welcomeOverlay.classList.contains("hidden")).toBe(true);

    // 5. Returning to Home before async stage.unmount settles must NOT steal focus back to workspace composer
    let resolveUnmount!: () => void;
    const unmountPromise = new Promise<void>((resolve) => {
      resolveUnmount = resolve;
    });
    const hFocusRace = makeR5AHarness({
      aiReady: false,
      unmountImpl: () => unmountPromise,
    });
    const composerFocusSpy = vi.spyOn(hFocusRace.dom.composerInput, "focus");
    hFocusRace.dom.inpWelcomeHeroIdea.value = "做一个 2D 像素风霓虹屋顶跳跃游戏";
    hFocusRace.submitSync();
    await vi.waitFor(() => expect(hFocusRace.createCalls).toHaveLength(1));
    await vi.waitFor(() => expect(hFocusRace.dom.welcomeOverlay.classList.contains("hidden")).toBe(true));
    expect(composerFocusSpy).toHaveBeenCalledTimes(1);
    composerFocusSpy.mockClear();

    // User returns to Home while previous stage.unmount is still settling
    hFocusRace.dom.welcomeOverlay.classList.remove("hidden");
    resolveUnmount();
    await new Promise((r) => setTimeout(r, 20));
    expect(composerFocusSpy).not.toHaveBeenCalled();
  });

  it("supports titlebar & Hub active/inactive rename (including during an active turn) and suppresses stale pre-rename snapshot & list callbacks", async () => {
    const storage = createMemoryStorage();
    const activeSnap = makePilotSnapshot({
      projectId: "proj-active",
      projectSessionId: "sess-active",
      name: "写实 F1 赛车游戏",
      workspaceDir: "/tmp/pressmake-managed/f1-active",
      engineId: "three-3d",
      skeletonId: "blank",
      previewRev: null,
      creatorRequest: "帮我做个写实f1赛车游戏",
    });
    const inactiveProj: ManagedProjectSummary = {
      projectId: "proj-inactive",
      name: "旧名字项目",
      engineId: "phaser-2d",
      skeletonId: "blank",
      workspaceDir: "/tmp/pressmake-managed/inactive-proj",
      updatedAt: "2026-12-09T01:00:00.000Z",
      previewRev: 1,
      revisionCount: 1,
      diskBytes: 1024,
    };
    const activeSummary: ManagedProjectSummary = {
      projectId: "proj-active",
      name: "写实 F1 赛车游戏",
      engineId: "three-3d",
      skeletonId: "blank",
      workspaceDir: "/tmp/pressmake-managed/f1-active",
      updatedAt: "2026-12-09T02:00:00.000Z",
      previewRev: null,
      revisionCount: 0,
      diskBytes: 512,
    };

    const h = makeR5AHarness({
      aiReady: true,
      storage,
      initialProject: activeSnap,
      managedProjects: [activeSummary, inactiveProj],
    });
    // Add titlebar rename nodes to the mock DOM & re-bind
    const btnRenameTop = new FakeNode("button");
    const tbRenameEditor = new FakeNode("div");
    const inpRenameTop = new FakeNode("input");
    const btnRenameSave = new FakeNode("button");
    const btnRenameCancel = new FakeNode("button");
    const tbRenameFeedback = new FakeNode("span");
    Object.assign(h.dom, {
      btnRenameProjectTop: btnRenameTop,
      tbRenameEditor,
      inpRenameProjectTop: inpRenameTop,
      btnRenameProjectSave: btnRenameSave,
      btnRenameProjectCancel: btnRenameCancel,
      tbRenameFeedback,
    });
    h.workspace.bindEvents();
    h.dom.welcomeOverlay.classList.add("hidden");

    const staleListGate = deferred<ManagedProjectSummary[]>();
    const staleSnapGate = deferred<StudioProjectSnapshot>();
    const renameCalls: Array<Record<string, unknown>> = [];
    let currentActiveName = activeSummary.name;
    let currentInactiveName = inactiveProj.name;
    let listCallIdx = 0;
    h.desktop.listManagedProjects = vi.fn(async () => {
      listCallIdx += 1;
      if (listCallIdx === 1) return await staleListGate.promise;
      return [
        { ...activeSummary, name: currentActiveName, updatedAt: "2026-12-09T03:00:00.000Z" },
        { ...inactiveProj, name: currentInactiveName, updatedAt: "2026-12-09T03:05:00.000Z" },
      ];
    });
    h.desktop.getProjectState = vi.fn(async () => await staleSnapGate.promise);
    h.desktop.renameProject = vi.fn(async (req: Record<string, unknown>) => {
      renameCalls.push(req);
      if ("workspaceDir" in req) {
        currentInactiveName = String(req.name);
        return {
          projectId: String(req.projectId),
          workspaceDir: String(req.workspaceDir),
          name: String(req.name),
          updatedAt: "2026-12-09T03:05:00.000Z",
        };
      }
      currentActiveName = String(req.name);
      return {
        ...activeSnap,
        project: { ...activeSnap.project, name: String(req.name) },
        pointers: { ...activeSnap.pointers, updatedAt: "2026-12-09T03:00:00.000Z" },
      };
    });

    // Simulate an active Agent turn AND a stale in-flight listManagedProjects + getProjectState started BEFORE rename!
    h.state.turn.isMutatingTurn = true;
    const staleListPromise = h.workspace.refreshManagedProjects({ mode: "rail" });
    const staleSnapPromise = h.workspace.refreshSnapshot("sess-active");

    // Open titlebar inline rename -> IME Enter is ignored -> normal Enter saves with expectedName!
    btnRenameTop.dispatchEvent({ type: "click" });
    expect((tbRenameEditor as unknown as { hidden?: boolean }).hidden).toBe(false);
    inpRenameTop.value = "摩纳哥夜赛 🏎️ <img>";
    inpRenameTop.dispatchEvent({ type: "compositionstart" });
    inpRenameTop.dispatchEvent({ type: "keydown", key: "Enter", isComposing: true, keyCode: 229, preventDefault: () => {} });
    expect(renameCalls).toHaveLength(0);
    inpRenameTop.dispatchEvent({ type: "compositionend" });
    inpRenameTop.dispatchEvent({ type: "keydown", key: "Enter", isComposing: false, preventDefault: () => {} });
    await vi.waitFor(() => expect(renameCalls).toHaveLength(1));
    expect(renameCalls[0]).toEqual({
      projectId: "proj-active",
      projectSessionId: "sess-active",
      name: "摩纳哥夜赛 🏎️ <img>",
      expectedName: "写实 F1 赛车游戏",
    });
    expect(h.state.project.snapshot?.project.name).toBe("摩纳哥夜赛 🏎️ <img>");
    expect(h.state.turn.isMutatingTurn).toBe(true);
    expect(readCachedRailProjects(storage)?.find((p) => p.projectId === "proj-active")?.name).toBe("摩纳哥夜赛 🏎️ <img>");

    // Delayed pre-rename getProjectState (same CAS) & pre-rename listManagedProjects resolve late -> MUST NOT revert!
    staleSnapGate.resolve(activeSnap);
    staleListGate.resolve([activeSummary, inactiveProj]);
    await Promise.all([staleSnapPromise, staleListPromise]);
    expect(h.state.project.snapshot?.project.name).toBe("摩纳哥夜赛 🏎️ <img>");
    expect(h.state.project.managedProjects.find((p) => p.projectId === "proj-active")?.name).toBe("摩纳哥夜赛 🏎️ <img>");

    // Rename INACTIVE project in Hub -> uses workspaceDir branch, does NOT close/switch active project or stop active turn!
    h.workspace.openProjectsHub();
    const inactiveCard = h.dom.hubProjectGrid.children.find(
      (c) => c.dataset.hubProjectDir === "/tmp/pressmake-managed/inactive-proj",
    )!;
    const findButtonByText = (node: FakeNode, text: string): FakeNode | null => {
      if (node.tagName === "BUTTON" && node.textContent === text) return node;
      for (const ch of node.children) {
        const hit = findButtonByText(ch, text);
        if (hit) return hit;
      }
      return null;
    };
    const findInput = (node: FakeNode): FakeNode | null => {
      if (node.tagName === "INPUT") return node;
      for (const ch of node.children) {
        const hit = findInput(ch);
        if (hit) return hit;
      }
      return null;
    };
    findButtonByText(inactiveCard, "重命名")!.dispatchEvent({ type: "click" });
    const updatedInactiveCard = h.dom.hubProjectGrid.children.find(
      (c) => c.dataset.hubProjectDir === "/tmp/pressmake-managed/inactive-proj",
    )!;
    const hubInp = findInput(updatedInactiveCard)!;
    hubInp.value = "未打开新名";
    hubInp.dispatchEvent({ type: "keydown", key: "Enter", isComposing: false, preventDefault: () => {} });
    await vi.waitFor(() => expect(renameCalls).toHaveLength(2));
    expect(renameCalls[1]).toEqual({
      projectId: "proj-inactive",
      workspaceDir: "/tmp/pressmake-managed/inactive-proj",
      name: "未打开新名",
      expectedName: "旧名字项目",
    });
    expect(h.desktop.closeProject).not.toHaveBeenCalled();
    expect(h.state.project.snapshot?.project.projectId).toBe("proj-active");
    expect(h.state.turn.isMutatingTurn).toBe(true);
    expect(h.state.project.managedProjects.find((p) => p.projectId === "proj-inactive")?.name).toBe("未打开新名");
  });

  it("preserves Welcome prompt draft and chosen art style in Composer when opening a named template or offline blank idea even if snapshot has previewRev", async () => {
    const templateSnap = makePilotSnapshot({
      projectId: "proj-reedlight",
      projectSessionId: "sess-reedlight",
      name: "Reedlight Post",
      workspaceDir: "/tmp/pressmake-managed/reedlight-post",
      skeletonId: "reedlight-post",
      previewRev: 1,
    });
    const hTpl = makeR5AHarness({
      aiReady: true,
      createImpl: async () => templateSnap,
    });
    hTpl.dom.inpWelcomeHeroIdea.value = "reedlight-post";
    hTpl.setWelcomeStyle("tactile-clockwork-diorama");
    hTpl.submitSync();
    await vi.waitFor(() => expect(hTpl.mountCalls).toHaveLength(1));
    expect(hTpl.dom.composerInput.value).toBe("reedlight-post");
    expect(hTpl.setComposerPromptStyleSpy).toHaveBeenCalledWith("tactile-clockwork-diorama");
    expect(hTpl.composerSubmitSpy).toHaveBeenCalledTimes(0);

    const offlineSnap = makePilotSnapshot({
      projectId: "proj-offline",
      projectSessionId: "sess-offline",
      name: "Coastal Kart",
      workspaceDir: "/tmp/pressmake-managed/coastal-kart",
      skeletonId: "skyward-drift",
      previewRev: 1,
    });
    const hOffline = makeR5AHarness({
      aiReady: false,
      createImpl: async () => offlineSnap,
    });
    hOffline.dom.inpWelcomeHeroIdea.value = "做一款海边卡丁车漂移";
    hOffline.setWelcomeStyle("atmospheric-twilight-noir");
    hOffline.submitSync();
    await vi.waitFor(() => expect(hOffline.mountCalls).toHaveLength(1));
    expect(hOffline.dom.composerInput.value).toBe("做一款海边卡丁车漂移");
    expect(hOffline.setComposerPromptStyleSpy).toHaveBeenCalledWith("atmospheric-twilight-noir");
    expect(hOffline.composerSubmitSpy).toHaveBeenCalledTimes(0);
  });
});

describe("Lane R6-A: Shared Offline Playable Pilots & Harbor Post Welcome Channel", () => {
  beforeAll(async () => {
    await ensureRealFastPlannerLoaded();
  });

  beforeEach(() => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (text: string) => {
        const n = new FakeNode("#text");
        n.textContent = text;
        return n;
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("agrees with the planner and disk initializer across bilingual positives and disjoint negatives", async () => {
    const moduleUrl = new URL("../../../packages/studio-host/dist/project-lifecycle.js", import.meta.url).href;
    const { initStudioProject } = (await import(moduleUrl)) as {
      initStudioProject(params: {
        targetDir: string; name: string; engineId: string; skeletonId: string;
        initialPrompt: string; playtestSuiteVersion: string;
      }): Promise<{ project: { skeletonId: string; engineId: string } }>;
    };
    const harbor = LOCAL_PLAYABLE_PILOTS[LOCAL_HARBOR_POST_SKELETON_ID];
    const zh = "做个开小艇穿过浮标把信送到码头的游戏";
    const en = "Make a game where you steer a boat through buoys and deliver a letter to the dock";
    const positives = [
      harbor.welcomeExampleZh,
      zh,
      "做一个驾驶小艇依次穿过两座浮标门把信件送到目标码头的 3D 游戏",
      "请帮我做一款港湾送信游戏，开小艇穿过浮标把信送到码头",
      "用 Three.js 做一个驾驶邮递小艇穿过两个浮标门并将信件送达邮局码头的 3D 小游戏",
      "做一个开着送信小船通过双浮标门再将包裹寄到码头的游戏",
      harbor.welcomeExampleEn,
      en,
      "Create a 3D Three.js harbor mail delivery game where you pilot a small boat through two buoy gates to deliver the mail to the target dock.",
      "Build a coastal arcade 3D game where players drive a mail launch through the buoy gates and deliver a parcel to the post dock",
      "Steer a little boat past buoys and deliver mail to the harbor dock in 3D.",
      "Make a 3D game where you sail a coastal skiff through 2 buoy gates and deliver the letter to the dock",
    ];
    const negatives = [
      ...["多人联机", "氮气漂移", "排行榜", "第二章", "钓鱼", "黄铜齿轮机关", "海盗追逐", "岸上射击", "付费商店", "参考图", "钟表解谜", "三座浮标门"]
        .map((scope) => `${zh}，再加上${scope}`),
      ...["split-screen", "a leaderboard", "nitro", "a fishing quest", "a gear puzzle", "keyboard remapping", "a score shop", "a reference image", "custom characters", "more levels", "boss combat", "a weather system"]
        .map((scope) => `${en} and add ${scope}`),
      `不要做${zh}`,
      `用 Godot ${zh}`,
      `改编 reedlight-post 模板，${zh}`,
      `${zh}；画风：温暖粘土。`,
      "做个开小艇绕过浮标门把信送到码头的游戏",
      "Make a game where you steer a boat past two buoy gates and deliver a letter to the dock",
      "Make a 2D game where you steer a boat through buoys and deliver a letter to the dock",
      "Do not make a game where you steer a boat through buoys and deliver a letter to the dock",
      "Make a noir game where you steer a boat through buoys and deliver a letter to the dock",
    ];
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-welcome-pilots-"));
    try {
      for (const [i, prompt] of positives.entries()) {
        const style = i % 2 === 0 ? null : harbor.artRecipeFamily;
        const title = i < 6 ? harbor.defaultTitleZh : harbor.defaultTitleEn;
        for (const aiReady of [false, true]) {
          const h = createWelcomeHarness({ aiReady, initialStyle: style });
          h.dom.inpWelcomeHeroIdea.value = prompt;
          await h.submitWelcome();
          expect(h.enhanceCalls, prompt).toHaveLength(0);
          expect(h.createdRequests[0], prompt).toMatchObject({ engineId: harbor.engineId, skeletonId: harbor.skeletonId, name: title });
          expect(h.ensureV1Calls, prompt).toHaveLength(1);
          if (!aiReady) {
            const initialPrompt = h.createdRequests[0]!.initialPrompt as string;
            const plan = await runRealFastPlanner({ prompt: initialPrompt });
            expect(plan.localPlayable, prompt).toMatchObject({ skeletonId: harbor.skeletonId, title });
            const { project } = await initStudioProject({
              targetDir: path.join(root, `valid-${i}`), name: title, engineId: harbor.engineId,
              skeletonId: harbor.skeletonId, initialPrompt, playtestSuiteVersion: "test@1",
            });
            expect(project).toMatchObject({ engineId: harbor.engineId, skeletonId: harbor.skeletonId });
          }
        }
      }
      for (const [i, prompt] of negatives.entries()) {
        expect((await runRealFastPlanner({ prompt })).localPlayable, prompt).toBeUndefined();
        const h = createWelcomeHarness({ aiReady: false });
        h.dom.inpWelcomeHeroIdea.value = prompt;
        await h.submitWelcome();
        expect(h.createdRequests, prompt).toHaveLength(1);
        expect(h.ensureV1Calls, prompt).toHaveLength(0);
        expect(h.dom.composerInput.value).toBe(prompt);
        const targetDir = path.join(root, `invalid-${i}`);
        await expect(initStudioProject({
          targetDir, name: `Rejected ${i}`, engineId: harbor.engineId, skeletonId: harbor.skeletonId,
          initialPrompt: prompt, playtestSuiteVersion: "test@1",
        })).rejects.toThrow(/not eligible/);
        await expect(access(targetDir)).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("routes bilingual Harbor Post positive prompts offline (both disconnected and AI-connected) with 0 enhancePrompt calls and Harbor-specific ready hint", async () => {
    const cases = [
      {
        prompt: "做个开小艇穿过浮标把信送到码头的游戏",
        expectedInitialPrompt: "做个开小艇穿过浮标把信送到码头的游戏",
        expectedTitle: "港湾送信",
        aiReady: false,
        style: null,
      },
      {
        prompt: "make a game where you steer a boat through buoys and deliver a letter to the dock",
        expectedInitialPrompt: "make a game where you steer a boat through buoys and deliver a letter to the dock",
        expectedTitle: "Harbor Post",
        aiReady: false,
        style: null,
      },
      {
        prompt: "做个开小艇穿过浮标把信送到码头的游戏",
        expectedInitialPrompt: "做个开小艇穿过浮标把信送到码头的游戏；画风：明快卡通。",
        expectedTitle: "港湾送信",
        aiReady: true,
        style: "kinetic-arcade-coastal" as ArtRecipeFamilyId,
      },
    ];

    for (const tc of cases) {
      const h = createWelcomeHarness({ aiReady: tc.aiReady, initialStyle: tc.style });
      h.dom.inpWelcomeHeroIdea.value = tc.prompt;
      await h.submitWelcome();

      expect(h.planCalls).toHaveLength(1);
      expect(h.enhanceCalls).toHaveLength(0);
      expect(h.composerSubmitSpy).toHaveBeenCalledTimes(0);
      expect(h.createdRequests).toHaveLength(1);
      expect(h.createdRequests[0]).toEqual({
        name: tc.expectedTitle,
        engineId: "three-3d",
        skeletonId: "harbor-post-pilot",
        initialPrompt: tc.expectedInitialPrompt,
        autoBootstrapV1: false,
      });
      expect(h.ensureV1Calls).toHaveLength(1);
      expect(h.mountCalls).toHaveLength(1);
      expect(h.mountCalls[0]).toMatchObject({ revision: 1 });
      const readyNote = h.streamNotes.find((n) => n.text.includes("舞台已就绪"));
      expect(readyNote).toBeDefined();
      expect(readyNote?.subtext).toContain("小艇");
      expect(readyNote?.subtext).toContain("镜头");
    }
  });

  it("rejects Harbor negative prompts, cross-genre mashups, incompatible styles, and template remixes on Welcome", async () => {
    const negatives = [
      "做个不要浮标的开小艇把信送到码头的游戏",
      "做个开小艇穿过浮标把信送到码头的游戏，还要 5 个关卡和多人联机",
      "做个开小艇穿过浮标把信送到码头顺便旋转齿轮打开机关盒的游戏",
      "做个开小艇穿过浮标把信送到码头的游戏；画风：温暖粘土。",
      "做个 2D 开小艇穿过浮标把信送到码头的游戏",
      "make a game without buoys where you steer a boat and deliver a letter to the dock",
    ];
    for (const prompt of negatives) {
      const h = createWelcomeHarness({ aiReady: false });
      h.dom.inpWelcomeHeroIdea.value = prompt;
      await h.submitWelcome();
      expect(h.createdRequests).toHaveLength(1);
      expect(h.createdRequests[0]!.skeletonId).not.toBe("harbor-post-pilot");
      expect(h.createdRequests[0]!.skeletonId).not.toBe("clockwork-puzzle-pilot");
      expect(h.ensureV1Calls).toHaveLength(0);
      expect(h.dom.composerInput.value).toBe(prompt);
    }

    // Connected user with Harbor prompt + incompatible picker style falls through to Item 95 instant blank original (0 enhancePrompt)
    const wrongStyle = createWelcomeHarness({ aiReady: true, initialStyle: "tactile-clockwork-diorama" });
    wrongStyle.dom.inpWelcomeHeroIdea.value = "做个开小艇穿过浮标把信送到码头的游戏";
    await wrongStyle.submitWelcome();
    expect(wrongStyle.enhanceCalls).toHaveLength(0);
    expect(wrongStyle.createdRequests[0]!.skeletonId).toBe("blank");

    // F1 prompt NEVER routes to Harbor or Clockwork Pilot
    const f1 = createWelcomeHarness({ aiReady: true });
    f1.dom.inpWelcomeHeroIdea.value = "帮我做个写实f1赛车游戏";
    await f1.submitWelcome();
    expect(f1.enhanceCalls).toHaveLength(0);
    expect(f1.createdRequests[0]!.skeletonId).toBe("blank");
    expect(f1.createdRequests[0]!.engineId).toBe("three-3d");
    expect(f1.createdRequests[0]!.name).toBe("写实 F1 赛车游戏");

    // Explicit reedlight-post template remix keeps template path and skips fast planner
    const remix = createWelcomeHarness({ aiReady: false });
    remix.dom.inpWelcomeHeroIdea.value = "改编 reedlight-post 模板，开小艇穿过浮标把信送到码头";
    await remix.submitWelcome();
    expect(remix.planCalls).toHaveLength(0);
    expect(remix.createdRequests[0]!.skeletonId).toBe("reedlight-post");
  });

  it("displays bilingual Harbor example placeholder ONLY when welcome input is empty and no R5-A recovery draft exists", () => {
    // 1. Clean ZH Welcome -> Harbor ZH example placeholder
    const hZh = makeR5AHarness({ aiReady: false, locale: "zh-CN" });
    expect(hZh.dom.inpWelcomeHeroIdea.placeholder).toContain("做一个 3D 港湾送信小游戏，开小艇过浮标，把信送到码头");
    hZh.setLocale("en-US");
    expect(hZh.dom.inpWelcomeHeroIdea.placeholder).toContain("Make a 3D harbor mail delivery game");
    hZh.dom.inpWelcomeHeroIdea.value = "用户已经写好的创意";
    hZh.setLocale("zh-CN");
    expect(hZh.dom.inpWelcomeHeroIdea.value).toBe("用户已经写好的创意");
    hZh.dom.inpWelcomeHeroIdea.value = "";
    hZh.dom.inpWelcomeHeroIdea.dispatchEvent({ type: "input" });
    expect(hZh.dom.inpWelcomeHeroIdea.placeholder).toContain("港湾送信小游戏");

    // 2. When R5-A recovery draft exists on boot -> NEVER overwrite placeholder (draft takes precedence!)
    const storageWithDraft = createMemoryStorage();
    const now = Date.now();
    writeWelcomeOriginalDraft(
      {
        schemaVersion: 1,
        rawPrompt: "做一个星港货运无人机解谜游戏",
        decoratedPrompt: "做一个星港货运无人机解谜游戏",
        style: null,
        stage: "creating",
        createdAtMs: now - 10_000,
        updatedAtMs: now - 5_000,
        expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
        preparationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        engineId: "three-3d",
        projectName: "星港货运无人机",
      },
      storageWithDraft,
    );
    const hDraft = makeR5AHarness({ aiReady: true, locale: "zh-CN", storage: storageWithDraft });
    expect(hDraft.dom.inpWelcomeHeroIdea.placeholder).toBe("");
    const recoveredDraft = readWelcomeOriginalDraft(storageWithDraft)!;
    writeWelcomeOriginalDraft(recoveredDraft, hZh.storage);
    hZh.workspace.refreshWelcomeOriginalRecovery();
    expect(hZh.dom.inpWelcomeHeroIdea.placeholder).toBe("");
    // Dismissing the draft restores the Harbor example placeholder
    hDraft.clickRecoveryAction("dismiss");
    expect(hDraft.dom.inpWelcomeHeroIdea.placeholder).toContain("做一个 3D 港湾送信小游戏，开小艇过浮标，把信送到码头");
  });

  it("distinguishes Harbor unsealed v1 retry from post-seal digest mismatch mount retry without creating a second project", async () => {
    // 1. Unsealed v1 failure -> offers "重试构建 v1" and seals inside the SAME project
    let bootstrapAttempt = 0;
    const hUnsealed = createWelcomeHarness({
      aiReady: false,
      ensureV1Impl: async () => {
        bootstrapAttempt += 1;
        if (bootstrapAttempt === 1) {
          return { committed: false, errorMessage: "simulated harbor v1 failure" } as unknown as TurnExecutionResult;
        }
        return {
          committed: true,
          revision: { revision: 1, artifactDigestHex: PILOT_ARTIFACT_DIGEST },
        } as TurnExecutionResult;
      },
    });
    hUnsealed.dom.inpWelcomeHeroIdea.value = "做个开小艇穿过浮标把信送到码头的游戏";
    await hUnsealed.submitWelcome();
    expect(hUnsealed.createdRequests).toHaveLength(1);
    expect(hUnsealed.ensureV1Calls).toHaveLength(1);
    expect(hUnsealed.mountCalls).toHaveLength(0);
    const retryV1 = hUnsealed.streamNotes.find((n) => n.actionLabel === "重试构建 v1");
    expect(retryV1?.onAction).toBeTypeOf("function");

    retryV1!.onAction!();
    await vi.waitFor(() => expect(hUnsealed.mountCalls).toHaveLength(1));
    expect(hUnsealed.createdRequests).toHaveLength(1);
    expect(hUnsealed.ensureV1Calls).toHaveLength(2);
    expect(hUnsealed.streamNotes.some((n) => n.text.includes("舞台已就绪") && n.subtext?.includes("小艇"))).toBe(true);

    // 2. Sealed v1 + Stage/Ledger digest mismatch -> offers "重新挂载舞台" and NEVER rebuilds v1!
    const hDigest = createWelcomeHarness({ aiReady: false });
    hDigest.setMountedDigestHex("b".repeat(64));
    hDigest.dom.inpWelcomeHeroIdea.value = "做个开小艇穿过浮标把信送到码头的游戏";
    await hDigest.submitWelcome();
    expect(hDigest.createdRequests).toHaveLength(1);
    expect(hDigest.ensureV1Calls).toHaveLength(1);
    expect(hDigest.mountCalls).toHaveLength(1);
    expect(hDigest.streamNotes.some((n) => n.text.includes("舞台已就绪"))).toBe(false);
    const retryMount = hDigest.streamNotes.find((n) => n.actionLabel === "重新挂载舞台");
    expect(retryMount?.onAction).toBeTypeOf("function");

    // Once digest matches ledger (even uppercase vs lowercase normalization), retry mount succeeds without re-running ensureV1Bootstrapped
    hDigest.setMountedDigestHex(PILOT_ARTIFACT_DIGEST.toUpperCase());
    retryMount!.onAction!();
    await vi.waitFor(() => expect(hDigest.streamNotes.some((n) => n.text.includes("舞台已就绪"))).toBe(true));
    expect(hDigest.createdRequests).toHaveLength(1);
    expect(hDigest.ensureV1Calls).toHaveLength(1);
    expect(hDigest.mountCalls).toHaveLength(2);
  });
});
