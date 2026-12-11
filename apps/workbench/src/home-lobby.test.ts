import { afterEach, describe, expect, it, vi } from "vitest";
import { createHomeRecentsController, isValidHomeCoverDataUrl } from "./home-lobby.js";
import type { ListManagedProjectsOptions, ManagedProjectSummary, WorkbenchSurface } from "./types.js";

class FakeClassList {
  private readonly tokens = new Set<string>();
  add(...names: string[]): void {
    for (const name of names) if (name) this.tokens.add(name);
  }
  remove(...names: string[]): void {
    for (const name of names) this.tokens.delete(name);
  }
  toggle(name: string, force?: boolean): boolean {
    const next = force ?? !this.tokens.has(name);
    if (next) this.tokens.add(name);
    else this.tokens.delete(name);
    return next;
  }
  contains(name: string): boolean {
    return this.tokens.has(name);
  }
}

class FakeElement {
  readonly tagName: string;
  className = "";
  classList = new FakeClassList();
  textContent: string | null = "";
  title = "";
  type = "";
  alt = "";
  src = "";
  loading = "";
  decoding = "";
  complete = false;
  naturalWidth = 0;
  dataset: Record<string, string | undefined> = {};
  attrs = new Map<string, string>();
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  private readonly listeners = new Map<string, Array<(ev?: unknown) => void>>();

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) this.appendChild(node);
  }

  insertBefore(child: FakeElement, ref: FakeElement | null): FakeElement {
    if (!ref) return this.appendChild(child);
    if (child.parentElement) child.remove();
    const idx = this.children.indexOf(ref);
    child.parentElement = this;
    if (idx < 0) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }

  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  addEventListener(type: string, fn: (ev?: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatch(type: string, ev?: unknown): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (el: FakeElement) => {
      if (predicate(el)) out.push(el);
      for (const child of el.children) visit(child);
    };
    visit(this);
    return out;
  }
}

function makeProject(overrides: Partial<ManagedProjectSummary>): ManagedProjectSummary {
  return {
    projectId: "proj-1",
    name: "Toy Warehouse Night Race",
    engineId: "three-3d",
    skeletonId: "toy-warehouse-night-race",
    workspaceDir: "/tmp/pm/toy-warehouse",
    updatedAt: "2026-12-11T10:00:00.000Z",
    previewRev: null,
    revisionCount: 0,
    isExternal: false,
    missing: false,
    coverDataUrl: null,
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("home-lobby recents cover validation and cache refresh", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("validates raster data URLs and safe bundled ./media/ template cover URLs while rejecting unsafe sources", () => {
    expect(isValidHomeCoverDataUrl("data:image/webp;base64,UklGRh4AAABXRUJQ")).toBe(true);
    expect(isValidHomeCoverDataUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    expect(isValidHomeCoverDataUrl("data:image/jpeg;base64,/9j/4AAQSkZJRg==")).toBe(true);
    expect(isValidHomeCoverDataUrl("./media/tpl-harbor-post-pilot.webp")).toBe(true);
    expect(isValidHomeCoverDataUrl("./media/tpl-sunlit-cove.png")).toBe(true);
    expect(isValidHomeCoverDataUrl("  ./media/tpl-gate-rush.webp  ")).toBe(true);

    expect(isValidHomeCoverDataUrl(null)).toBe(false);
    expect(isValidHomeCoverDataUrl("")).toBe(false);
    expect(isValidHomeCoverDataUrl("data:image/png;base64,")).toBe(false);
    expect(isValidHomeCoverDataUrl("data:image/svg+xml;base64,PHN2Zy8+")).toBe(false);
    expect(isValidHomeCoverDataUrl("./media/../secret.png")).toBe(false);
    expect(isValidHomeCoverDataUrl("https://example.test/cover.webp")).toBe(false);
    expect(isValidHomeCoverDataUrl("javascript:alert(1)")).toBe(false);
  });

  it("renders webp data URLs and bundled ./media/ covers on recent cards while keeping blank projects on procedural art", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("document", { createElement: (tag: string) => new FakeElement(tag) });
    vi.stubGlobal("window", {});

    const sectionEl = new FakeElement("section");
    const listEl = new FakeElement("div");
    const projects: ManagedProjectSummary[] = [
      makeProject({ projectId: "p-toy", name: "Toy Warehouse", skeletonId: "toy-warehouse-night-race", workspaceDir: "/tmp/toy" }),
      makeProject({ projectId: "p-harbor", name: "Harbor Post", skeletonId: "harbor-post-pilot", workspaceDir: "/tmp/harbor" }),
      makeProject({ projectId: "p-blank", name: "Blank Game", engineId: "phaser-2d", skeletonId: "blank", workspaceDir: "/tmp/blank" }),
    ];

    const webpDataUrl = "data:image/webp;base64,UklGRh4AAABXRUJQ";
    const bundledUrl = "./media/tpl-harbor-post-pilot.webp";
    const listHomeCovers = vi.fn(async (_opts: ListManagedProjectsOptions) => [
      { ...projects[0]!, coverDataUrl: webpDataUrl },
      { ...projects[1]!, coverDataUrl: bundledUrl },
      { ...projects[2]!, coverDataUrl: null },
    ]);

    const controller = createHomeRecentsController({
      sectionEl: sectionEl as unknown as HTMLElement,
      listEl: listEl as unknown as HTMLElement,
      getSurface: () => "home",
      getLocale: () => "en-US",
      getManagedProjects: () => projects,
      canLoadCovers: () => true,
      listHomeCovers,
      onOpenProject: vi.fn(),
    });

    controller.render();
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();

    expect(listHomeCovers).toHaveBeenCalledTimes(1);
    const cards = listEl.children;
    expect(cards).toHaveLength(3);

    const toyImg = cards[0]!.findAll((el) => el.tagName === "IMG")[0];
    const toyProc = cards[0]!.findAll((el) => el.className === "pm-recent-procedural")[0]!;
    expect(toyImg?.src).toBe(webpDataUrl);
    toyImg?.dispatch("load");
    expect(toyProc.classList.contains("hidden")).toBe(true);

    const harborImg = cards[1]!.findAll((el) => el.tagName === "IMG")[0];
    const harborProc = cards[1]!.findAll((el) => el.className === "pm-recent-procedural")[0]!;
    expect(harborImg?.src).toBe(bundledUrl);
    harborImg?.dispatch("load");
    expect(harborProc.classList.contains("hidden")).toBe(true);

    const blankImgs = cards[2]!.findAll((el) => el.tagName === "IMG");
    const blankProc = cards[2]!.findAll((el) => el.className === "pm-recent-procedural")[0]!;
    expect(blankImgs).toHaveLength(0);
    expect(blankProc.classList.contains("hidden")).toBe(false);

    controller.dispose();
  });

  it("evicts cached null covers when returning to Home or receiving a non-null ordinary refresh instead of staying stuck on null", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("document", { createElement: (tag: string) => new FakeElement(tag) });
    vi.stubGlobal("window", {});

    const sectionEl = new FakeElement("section");
    const listEl = new FakeElement("div");
    let surface: WorkbenchSurface = "home";
    let projects: ManagedProjectSummary[] = [
      makeProject({ projectId: "p-draft", name: "Gate Rush", skeletonId: "gate-rush", workspaceDir: "/tmp/gate" }),
    ];

    const resolvedCover = "data:image/webp;base64,UklGRh4AAABXRUJQ";
    let callCount = 0;
    const listHomeCovers = vi.fn(async (_opts: ListManagedProjectsOptions) => {
      callCount += 1;
      return [{ ...projects[0]!, coverDataUrl: callCount === 1 ? null : resolvedCover }];
    });

    const controller = createHomeRecentsController({
      sectionEl: sectionEl as unknown as HTMLElement,
      listEl: listEl as unknown as HTMLElement,
      getSurface: () => surface,
      getLocale: () => "en-US",
      getManagedProjects: () => projects,
      canLoadCovers: () => true,
      listHomeCovers,
      onOpenProject: vi.fn(),
    });

    // 1. Initial backfill returns null -> rendered with procedural art and cached as null while staying on Home.
    controller.render();
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();
    expect(listHomeCovers).toHaveBeenCalledTimes(1);
    expect(listEl.children[0]!.findAll((el) => el.tagName === "IMG")).toHaveLength(0);

    // 2. Navigating away and returning to Home evicts the null cache entry and refreshes the cover.
    surface = "workspace";
    controller.onSurfaceChange("workspace");
    surface = "home";
    controller.onSurfaceChange("home");
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();
    expect(listHomeCovers).toHaveBeenCalledTimes(2);
    expect(listEl.children[0]!.findAll((el) => el.tagName === "IMG")[0]?.src).toBe(resolvedCover);

    // 3. Returning to Home again when a valid cover is already cached does NOT trigger redundant IPC.
    surface = "workspace";
    controller.onSurfaceChange("workspace");
    surface = "home";
    controller.onSurfaceChange("home");
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();
    expect(listHomeCovers).toHaveBeenCalledTimes(2);

    controller.dispose();
  });
});
