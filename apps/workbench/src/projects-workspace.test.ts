import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtRecipeFamilyId } from "@pressmake/protocol";
import { createProjectsWorkspace } from "./projects-workspace.js";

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
  const streamNotes: Array<{ role: string; text: string; actionLabel?: string; onAction?: () => void }> = [];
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
      addNote: vi.fn((role: string, text: string, extra?: { actionLabel?: string; onAction?: () => void }) => {
        streamNotes.push({
          role,
          text,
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

    // Connected: negative prompt falls through verbatim to enhancePrompt with original text
    const connected = createWelcomeHarness({ aiReady: true });
    connected.dom.inpWelcomeHeroIdea.value = "做个旋转齿轮打开机关盒的游戏，还要三关和联机";
    await connected.submitWelcome();
    expect(connected.planCalls).toHaveLength(1);
    expect(connected.enhanceCalls).toHaveLength(1);
    expect(connected.enhanceCalls[0]).toMatchObject({
      prompt: "做个旋转齿轮打开机关盒的游戏，还要三关和联机",
      scope: "prepare-original",
    });
    expect(connected.createdRequests[0]!.skeletonId).toBe("blank");
  });

  it("keeps explicit template adaptation intact and falls through safely on missing bridge or overlong prompt", async () => {
    // 1. Explicit template adaptation skips local planning completely
    const remix = createWelcomeHarness({ aiReady: false });
    remix.dom.inpWelcomeHeroIdea.value = "改编 voxel-arena 模板，旋转齿轮打开机关盒";
    await remix.submitWelcome();
    expect(remix.planCalls).toHaveLength(0);
    expect(remix.createdRequests[0]!.skeletonId).toBe("voxel-arena");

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

    h.dom.btnWelcomeResume.dispatchEvent({ type: "click" });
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
