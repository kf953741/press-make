import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectsWorkspace } from "./projects-workspace.js";
import { createWorkbenchState } from "./state.js";
import type { ManagedProjectSummary, StudioProjectSnapshot } from "./types.js";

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
