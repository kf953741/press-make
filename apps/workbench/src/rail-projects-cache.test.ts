import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_CACHED_RAIL_PROJECTS,
  MAX_RAIL_PROJECTS_CACHE_BYTES,
  RAIL_PROJECTS_CACHE_KEY,
  clearCachedRailProjects,
  readCachedRailProjects,
  runWorkbenchStartupHydration,
  writeCachedRailProjects,
} from "./rail-projects-cache.js";
import { createProjectsWorkspace } from "./projects-workspace.js";
import { createWorkbenchI18n } from "./i18n.js";
import { createWorkbenchState } from "./state.js";
import type { ManagedProjectSummary } from "./types.js";

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();
  get length(): number {
    return this.store.size;
  }
  clear(): void {
    this.store.clear();
  }
  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.store.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
}

class FakeElement {
  readonly children: FakeElement[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  readonly classes = new Set<string>();
  textContent = "";
  title = "";
  type = "";
  className = "";
  alt = "";
  src = "";
  width = 0;
  height = 0;
  disabled = false;
  parentElement: FakeElement | null = null;

  constructor(public readonly tagName: string) {}

  readonly classList = {
    add: (...names: string[]) => {
      for (const n of names) this.classes.add(n);
    },
    remove: (...names: string[]) => {
      for (const n of names) this.classes.delete(n);
    },
    toggle: (name: string, force?: boolean) => {
      if (force === undefined) {
        if (this.classes.has(name)) {
          this.classes.delete(name);
          return false;
        }
        this.classes.add(name);
        return true;
      }
      if (force) this.classes.add(name);
      else this.classes.delete(name);
      return force;
    },
    contains: (name: string) => this.classes.has(name),
  };

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  append(...nodes: Array<FakeElement | string>): void {
    for (const n of nodes) {
      if (typeof n !== "string") this.appendChild(n);
    }
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    return child;
  }

  remove(): void {
    this.parentElement?.removeChild(this);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  click(): void {
    for (const fn of this.listeners.get("click") ?? []) {
      fn({ target: this, stopPropagation: () => {}, preventDefault: () => {} });
    }
  }

  querySelector(): null {
    return null;
  }

  querySelectorAll(): FakeElement[] {
    return [];
  }
}

function makeSummary(
  i: number,
  overrides: Partial<Omit<ManagedProjectSummary, "diskBytes">> & { diskBytes?: number | undefined } = {},
): ManagedProjectSummary {
  const { diskBytes, ...rest } = overrides;
  const hasDiskBytesOverride = Object.hasOwn(overrides, "diskBytes");
  const base: ManagedProjectSummary = {
    projectId: `proj-${i}`,
    name: `Project ${i}`,
    engineId: i % 2 === 0 ? "phaser-2d" : "three-3d",
    skeletonId: "blank",
    workspaceDir: `/Users/tester/Documents/PressMakeProjects/proj-${i}`,
    updatedAt: `2026-12-0${(i % 9) + 1}T00:00:00.000Z`,
    previewRev: i + 1,
    revisionCount: i + 1,
    isExternal: false,
    missing: false,
    coverDataUrl: `data:image/png;base64,${"A".repeat(4000)}`,
    ...rest,
  };
  if (hasDiskBytesOverride) {
    if (diskBytes !== undefined) base.diskBytes = diskBytes;
  } else {
    base.diskBytes = (i + 1) * 4096;
  }
  return base;
}

function installFakeDom(storage: Storage): () => void {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).window = { localStorage: storage };
  (globalThis as Record<string, unknown>).document = {
    createElement: (tag: string) => new FakeElement(tag),
  };
  return () => {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).document = prevDocument;
  };
}

describe("rail-projects-cache & non-blocking workbench startup hydration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("persists at most 8 metadata-only entries (<8KB, zero base64/secrets), reads cleanly, and clears on empty list", () => {
    const storage = new MemoryStorage();
    const list = Array.from({ length: 12 }, (_, i) =>
      makeSummary(i, {
        ...(i === 1 ? { missing: true } : {}),
        coverDataUrl: `data:image/png;base64,${"X".repeat(5000)}`,
      }),
    );

    writeCachedRailProjects(list, storage);
    const raw = storage.getItem(RAIL_PROJECTS_CACHE_KEY);
    expect(raw).toBeTruthy();
    expect(Buffer.byteLength(raw!, "utf8")).toBeLessThanOrEqual(MAX_RAIL_PROJECTS_CACHE_BYTES);
    expect(raw).not.toContain("data:image/");
    expect(raw).not.toContain("diskBytes");

    const parsed = JSON.parse(raw!) as { version: number; entries: Array<Record<string, unknown>> };
    expect(parsed.version).toBe(1);
    expect(parsed.entries).toHaveLength(MAX_CACHED_RAIL_PROJECTS);
    // Missing project (index 1) must be excluded.
    expect(parsed.entries.some((e) => e.projectId === "proj-1")).toBe(false);
    expect(parsed.entries[0]).toEqual({
      projectId: "proj-0",
      name: "Project 0",
      engineId: "phaser-2d",
      skeletonId: "blank",
      workspaceDir: "/Users/tester/Documents/PressMakeProjects/proj-0",
      updatedAt: "2026-12-01T00:00:00.000Z",
      previewRev: 1,
      hasCover: true,
    });

    const hydrated = readCachedRailProjects(storage);
    expect(hydrated).toHaveLength(MAX_CACHED_RAIL_PROJECTS);
    expect(hydrated[0]?.coverDataUrl).toBeNull();
    expect(hydrated[0]?.diskBytes).toBeUndefined();

    // Empty live list clears stale storage key completely.
    writeCachedRailProjects([], storage);
    expect(storage.getItem(RAIL_PROJECTS_CACHE_KEY)).toBeNull();
    expect(readCachedRailProjects(storage)).toEqual([]);

    // Corrupt / wrong-version payloads fail safely.
    storage.setItem(RAIL_PROJECTS_CACHE_KEY, "{not-json");
    expect(readCachedRailProjects(storage)).toEqual([]);
    storage.setItem(RAIL_PROJECTS_CACHE_KEY, JSON.stringify({ version: 99, entries: [] }));
    expect(readCachedRailProjects(storage)).toEqual([]);
    const good = parsed.entries[0]!;
    storage.setItem(RAIL_PROJECTS_CACHE_KEY, JSON.stringify({ version: 1, entries: [
      { ...good, workspaceDir: "../external" },
      { ...good, workspaceDir: "C:\\folder\\..\\external" },
      { ...good, workspaceDir: "//network/share" },
      { ...good, workspaceDir: "/tmp/bad-date", updatedAt: "yesterday" },
      { ...good, workspaceDir: "/tmp/bad-revision", previewRev: 1.5 },
      { ...good, workspaceDir: "C:\\Games\\Press Make", coverDataUrl: "data:image/png;base64,X" },
    ] }));
    expect(readCachedRailProjects(storage)).toMatchObject([
      { workspaceDir: "C:\\Games\\Press Make", coverDataUrl: null },
    ]);
    storage.setItem(RAIL_PROJECTS_CACHE_KEY, JSON.stringify({ version: 1, entries: [good], padding: "游戏".repeat(1400) }));
    expect(readCachedRailProjects(storage)).toEqual([]);

    // Restricted throwing storage degrades silently without throwing.
    const throwingStorage = {
      getItem: () => { throw new Error("SecurityError"); },
      setItem: () => { throw new Error("QuotaExceededError"); },
      removeItem: () => { throw new Error("SecurityError"); },
    } as unknown as Storage;
    expect(readCachedRailProjects(throwingStorage)).toEqual([]);
    expect(() => writeCachedRailProjects([makeSummary(0)], throwingStorage)).not.toThrow();
    expect(() => clearCachedRailProjects(throwingStorage)).not.toThrow();
  });

  it("opens a cached project during startup and preserves full Hub results across overlapping refreshes", async () => {
    const storage = new MemoryStorage();
    const restoreDom = installFakeDom(storage);
    try {
      const cachedSeed = [makeSummary(0), makeSummary(1)];
      writeCachedRailProjects(cachedSeed, storage);

      const railProjects = new FakeElement("div");
      const welcomeRecents = new FakeElement("div");
      welcomeRecents.classList.add("hidden");
      const welcomeRecentsList = new FakeElement("div");
      const projectsHubModal = new FakeElement("div");
      const hubModalSub = new FakeElement("div");
      const hubProjectGrid = new FakeElement("div");
      const welcomeOverlay = new FakeElement("div");
      const btnWelcomeHeroCreate = new FakeElement("button");

      let resolveLiveRail!: (items: ManagedProjectSummary[]) => void;
      const liveRailPromise = new Promise<ManagedProjectSummary[]>((resolve) => {
        resolveLiveRail = resolve;
      });
      let resolveOlderFull!: (items: ManagedProjectSummary[]) => void;
      const olderFull = new Promise<ManagedProjectSummary[]>((resolve) => { resolveOlderFull = resolve; });
      const fullProjects = [
        makeSummary(0, { name: "Live Project 0", diskBytes: 12345 }),
        ...Array.from({ length: 8 }, (_, index) => makeSummary(index + 2)),
      ];
      const listManagedProjects = vi
        .fn()
        .mockReturnValueOnce(liveRailPromise)
        // `openProjectByPath` triggers a follow-up rail refresh after opening the project:
        .mockResolvedValueOnce([
          makeSummary(0, { name: "Live Project 0", diskBytes: undefined }),
          makeSummary(2, { name: "Live Project 2", diskBytes: undefined }),
        ])
        .mockReturnValueOnce(olderFull)
        .mockResolvedValueOnce(fullProjects.map(({ diskBytes: _diskBytes, ...project }, index) => ({
          ...project,
          ...(index >= 8 ? { coverDataUrl: null } : {}),
        })))
        // Final empty live response reconciles & clears cache:
        .mockResolvedValueOnce([]);
      const openProject = vi.fn(async () => ({
        project: { projectId: "proj-0", name: "Live Project 0", engineId: "phaser-2d", skeletonId: "blank" },
        projectSessionId: "sess-1",
        workspaceDir: "/Users/tester/Documents/PressMakeProjects/proj-0",
        pointers: { previewRev: 1, casVersion: 1 },
        syncState: { syncedCasVersion: 1 },
        revisions: [],
      }));

      const makeNoopProxy = (overrides: Record<string, unknown> = {}) =>
        new Proxy(overrides, {
          get(target, prop: string) {
            if (prop in target) return target[prop];
            return vi.fn(async () => undefined);
          },
        });

      const state = createWorkbenchState();
      const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
      const baseDom: Record<string, FakeElement> = {
        appWindow: new FakeElement("div"),
        railProjects,
        welcomeRecents,
        welcomeRecentsList,
        projectsHubModal,
        hubModalSub,
        hubProjectGrid,
        hubFilterPills: new FakeElement("div"),
        welcomeOverlay,
        btnWelcomeHeroCreate,
        newProjectModal: new FakeElement("div"),
        stageFrame: new FakeElement("iframe"),
        composerInput: new FakeElement("textarea"),
        godotStageBanner: new FakeElement("div"),
        blankStageBanner: new FakeElement("div"),
      };
      const domProxy = new Proxy(baseDom, {
        get(target, prop: string) {
          if (!(prop in target)) {
            target[prop] = new FakeElement("div");
          }
          return target[prop];
        },
      });
      const workspace = createProjectsWorkspace({
        dom: domProxy as never,
        desktop: {
          listManagedProjects,
          openProject,
          getProjectStorageStats: vi.fn(async () => ({ totalBytes: 0, blobsBytes: 0, sourcesBytes: 0, artifactsBytes: 0, evidenceBytes: 0, candidatesBytes: 0, stagingBytes: 0, sourceSnapshotCount: 0, artifactCount: 0, reclaimableBytes: 0 })),
        } as never,
        stage: {
          getAbState: () => null,
          getCurrentPreview: () => null,
          setAbState: vi.fn(),
          unmount: vi.fn(async () => {}),
        } as never,
        shell: {
          isAnyWriteRunning: () => false,
          showToast: vi.fn(),
          updateStatusChrome: vi.fn(),
          isCurrentWorkspaceRevision: () => true,
          setActiveTab: vi.fn(),
          isSyncPendingSnapshot: () => false,
          copyTextWithToast: vi.fn(),
          writeClipboardText: vi.fn(),
        },
        state,
        settings: makeNoopProxy({
          t: i18n.t,
          getLocale: () => "zh-CN",
          isAiReady: () => true,
          isGodotSurfaceVisible: () => false,
          openAiSettingsModal: vi.fn(),
          refreshGodotStatus: vi.fn(async () => null),
          renderGodotUi: vi.fn(),
        }) as never,
        assets: makeNoopProxy() as never,
        exporter: makeNoopProxy() as never,
        preview: makeNoopProxy() as never,
        revisions: makeNoopProxy() as never,
        skills: makeNoopProxy() as never,
        stream: makeNoopProxy() as never,
        tuning: makeNoopProxy() as never,
        turns: makeNoopProxy() as never,
      });

      // 1. Synchronous optimistic hydration paints rail & unhides welcome recents immediately!
      expect(workspace.hydrateRailFromCache(storage)).toBe(true);
      expect(railProjects.children).toHaveLength(2);
      expect(welcomeRecents.classList.contains("hidden")).toBe(false);
      expect(welcomeRecentsList.children).toHaveLength(2);
      expect(listManagedProjects).not.toHaveBeenCalled();

      // The cached button opens immediately, even with the startup reply still pending.
      const refreshPromise = workspace.refreshManagedProjects({ mode: "rail" });
      expect(listManagedProjects).toHaveBeenCalledWith({
        mode: "rail",
        includeDiskBytes: false,
        coverLimit: 8,
      });
      const clickOpenPromise = workspace.openProjectByPath(cachedSeed[0]!.workspaceDir);
      expect(openProject).toHaveBeenCalledWith({
        projectDir: cachedSeed[0]!.workspaceDir,
        autoBootstrapV1: false,
      });
      await clickOpenPromise;
      expect(state.project.managedProjects.map((p) => p.name)).toEqual(["Live Project 0", "Live Project 2"]);
      expect(readCachedRailProjects(storage).some((project) => project.projectId === "proj-1")).toBe(false);

      // 3. Opening Projects Hub immediately renders existing metadata and fires full mode with includeDiskBytes: true.
      workspace.openProjectsHub();
      expect(projectsHubModal.classList.contains("open")).toBe(true);
      expect(listManagedProjects).toHaveBeenLastCalledWith({
        mode: "full",
        includeDiskBytes: true,
      });
      await workspace.refreshManagedProjects({ mode: "rail" });
      expect(listManagedProjects).toHaveBeenLastCalledWith({ mode: "rail", includeDiskBytes: false, coverLimit: 8 });
      expect(hubModalSub.textContent).toContain("统计中");
      resolveOlderFull(fullProjects);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(state.project.managedProjects[0]?.diskBytes).toBe(12345);
      expect(hubModalSub.textContent).not.toContain("统计中…");
      expect(state.project.managedProjects[8]?.coverDataUrl).toBe(fullProjects[8]?.coverDataUrl);

      // The original startup rail may not replace the backfilled Hub data.
      resolveLiveRail([makeSummary(1, { diskBytes: undefined })]);
      await refreshPromise;
      expect(state.project.managedProjects).toEqual(fullProjects);

      // 4. Live empty response reconciles UI and clears localStorage cache.
      projectsHubModal.classList.remove("open");
      await workspace.refreshManagedProjects({ mode: "rail" });
      expect(state.project.managedProjects).toEqual([]);
      expect(railProjects.children).toHaveLength(0);
      expect(welcomeRecents.classList.contains("hidden")).toBe(true);
      expect(welcomeRecentsList.children).toHaveLength(0);
      expect(storage.getItem(RAIL_PROJECTS_CACHE_KEY)).toBeNull();
    } finally {
      restoreDom();
    }
  });

  it("calls listManagedProjects immediately in parallel and resolves startup WITHOUT waiting on a slow/pending getOnboardingCapabilities", async () => {
    const events: string[] = [];
    const neverResolvingOnboarding = new Promise<void>(() => {});
    const refreshOnboardingCapabilities = vi.fn(() => {
      events.push("onboarding:start");
      return neverResolvingOnboarding;
    });
    const refreshManagedProjects = vi.fn(async () => {
      events.push("projects:start");
    });

    const result = await Promise.race([
      runWorkbenchStartupHydration({
        hydrateRailFromCache: () => {
          events.push("cache:hydrate");
          return true;
        },
        applyTheme: async () => {
          events.push("theme");
        },
        getDesktopInfo: async () => {
          events.push("desktopInfo");
          return { platform: "darwin" };
        },
        refreshAiConfiguration: async () => {
          events.push("aiConfig");
        },
        isAiReady: () => false,
        refreshOnboardingCapabilities,
        refreshEnginePlugins: async () => {
          events.push("plugins");
        },
        listEngineCatalog: async () => {
          events.push("catalog");
          return [{ engineId: "phaser-2d" }];
        },
        refreshManagedProjects,
      }),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1_000)),
    ]);

    expect(result).not.toBe("timeout");
    expect(events[0]).toBe("cache:hydrate");
    expect(refreshManagedProjects).toHaveBeenCalledWith({
      mode: "rail",
      includeDiskBytes: false,
      coverLimit: 8,
    });
    // Onboarding probe ran asynchronously in background because AI was not ready, without blocking startup!
    expect(refreshOnboardingCapabilities).toHaveBeenCalledTimes(1);
    expect(events.indexOf("projects:start")).toBeLessThan(events.indexOf("onboarding:start"));
  });

  it("skips startup onboarding probe completely when AI is already ready", async () => {
    const refreshOnboardingCapabilities = vi.fn(async () => {});
    const refreshManagedProjects = vi.fn(async () => {});

    await runWorkbenchStartupHydration({
      hydrateRailFromCache: () => false,
      applyTheme: async () => {},
      getDesktopInfo: async () => null,
      refreshAiConfiguration: async () => {},
      isAiReady: () => true,
      refreshOnboardingCapabilities,
      refreshEnginePlugins: async () => {},
      listEngineCatalog: async () => [],
      refreshManagedProjects,
    });

    expect(refreshManagedProjects).toHaveBeenCalledTimes(1);
    expect(refreshOnboardingCapabilities).not.toHaveBeenCalled();
  });

  it("still starts background onboarding when AI configuration or plugin discovery fails", async () => {
    const refreshOnboardingCapabilities = vi.fn().mockRejectedValue(new Error("probe failed"));
    const refreshManagedProjects = vi.fn(async () => {});
    const failure = async () => { throw new Error("bridge unavailable"); };
    await expect(runWorkbenchStartupHydration({
      hydrateRailFromCache: () => false,
      applyTheme: async () => {},
      getDesktopInfo: async () => null,
      refreshAiConfiguration: failure,
      isAiReady: () => false,
      refreshOnboardingCapabilities,
      refreshEnginePlugins: failure,
      listEngineCatalog: async () => [],
      refreshManagedProjects,
    })).resolves.toMatchObject({ engineCatalog: [] });
    expect(refreshManagedProjects).toHaveBeenCalledOnce();
    expect(refreshOnboardingCapabilities).toHaveBeenCalledOnce();
  });
});
