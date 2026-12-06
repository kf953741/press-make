import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_TEMPLATE_CATALOG } from "@pressmake/protocol";
import {
  KNOWN_TEMPLATE_COVER_FILES,
  KNOWN_TEMPLATE_COVER_IMAGES,
  buildRailMonogramTile,
  computeHoverCardPosition,
  createBlankStartCard,
  createRailHoverCardController,
  engineShortDimensionLabel,
  formatRailEngineBadge,
  formatRailMonogram,
  formatRailUpdatedTime,
  resolveProjectCoverUrl,
  resolveTemplateCoverImage,
  resolveTitaniumTone,
} from "./index.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKBENCH_SRC_DIR = path.resolve(THIS_DIR, "..");

class FakeEl {
  readonly tagName: string;
  id = "";
  className = "";
  textContent: string | null = "";
  type = "";
  disabled = false;
  isConnected = true;
  parentNode: FakeEl | null = null;
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string | undefined> = {};
  readonly attrs = new Map<string, string>();
  readonly children: FakeEl[] = [];
  private readonly listeners = new Map<string, Array<(ev?: unknown) => void>>();
  rect = { top: 100, bottom: 136, right: 45, left: 9, width: 36, height: 36 };

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get classList() {
    const has = (c: string) => this.className.split(/\s+/).filter(Boolean).includes(c);
    return {
      add: (...cls: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const c of cls) set.add(c);
        this.className = [...set].join(" ");
      },
      remove: (...cls: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const c of cls) set.delete(c);
        this.className = [...set].join(" ");
      },
      toggle: (c: string, force?: boolean) => {
        const next = force ?? !has(c);
        if (next) this.classList.add(c);
        else this.classList.remove(c);
        return next;
      },
      contains: has,
    };
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  append(...nodes: FakeEl[]): void {
    for (const n of nodes) this.appendChild(n);
  }

  appendChild(node: FakeEl): FakeEl {
    node.parentNode = this;
    node.isConnected = true;
    this.children.push(node);
    return node;
  }

  removeChild(node: FakeEl): FakeEl {
    const idx = this.children.indexOf(node);
    if (idx >= 0) this.children.splice(idx, 1);
    node.parentNode = null;
    node.isConnected = false;
    return node;
  }

  replaceChildren(...nodes: FakeEl[]): void {
    this.children.length = 0;
    this.append(...nodes);
  }

  getBoundingClientRect() {
    return this.rect;
  }

  addEventListener(type: string, fn: (ev?: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatch(type: string, ev?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  findAll(predicate: (n: FakeEl) => boolean): FakeEl[] {
    const out: FakeEl[] = [];
    const visit = (node: FakeEl) => {
      if (predicate(node)) out.push(node);
      for (const child of node.children) visit(child);
    };
    visit(this);
    return out;
  }
}

describe("Wave 1A: rail-templates-craft unit contracts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("maps every canonical template to an existing bundled cover image file", () => {
    expect(CANONICAL_TEMPLATE_CATALOG.length).toBeGreaterThanOrEqual(10);
    for (const tpl of CANONICAL_TEMPLATE_CATALOG) {
      const filename = KNOWN_TEMPLATE_COVER_FILES[tpl.skeletonId];
      expect(filename, `Missing cover mapping for ${tpl.skeletonId}`).toMatch(/^tpl-[a-z0-9-]+\.(png|webp)$/);
      expect(KNOWN_TEMPLATE_COVER_IMAGES[tpl.skeletonId]).toBe(`./media/${filename}`);
      expect(resolveTemplateCoverImage(tpl)).toBe(`./media/${filename}`);

      const inLegacyMedia = existsSync(path.join(WORKBENCH_SRC_DIR, "media", filename!));
      const inCraftCovers = existsSync(path.join(THIS_DIR, "covers", filename!));
      expect(inLegacyMedia || inCraftCovers, `Cover asset file missing on disk: ${filename}`).toBe(true);
    }
    expect(resolveTemplateCoverImage({ skeletonId: "blank" })).toBeNull();
    expect(resolveTemplateCoverImage({ skeletonId: "custom-unmapped" })).toBeNull();
    expect(resolveTemplateCoverImage({ skeletonId: "constructor" })).toBeNull();
  });

  it("resolves project covers with explicit cover priority and template fallback while keeping blank projects clean", () => {
    expect(
      resolveProjectCoverUrl({
        coverDataUrl: "data:image/png;base64,AAA",
        skeletonId: "sunlit-cove",
      }),
    ).toBe("data:image/png;base64,AAA");
    expect(
      resolveProjectCoverUrl({
        coverDataUrl: null,
        skeletonId: "toy-warehouse-night-race",
      }),
    ).toBe("./media/tpl-toy-warehouse-night-race.webp");
    expect(
      resolveProjectCoverUrl({
        coverDataUrl: null,
        skeletonId: "blank",
      }),
    ).toBeNull();
    expect(resolveProjectCoverUrl({
      coverDataUrl: "data:image/svg+xml;base64,PHN2Zy8+",
      previewImage: "./media/../other.png",
      skeletonId: "sunlit-cove",
    })).toBe("./media/tpl-sunlit-cove.png");
    expect(resolveTemplateCoverImage({
      skeletonId: "sunlit-cove",
      coverImage: "https://images.example.test/art.png",
    })).toBe("./media/tpl-sunlit-cove.png");
    expect(engineShortDimensionLabel("three-3d")).toBe("3D");
    expect(engineShortDimensionLabel("phaser-2d")).toBe("2D");
    expect(engineShortDimensionLabel("godot-4")).toBe("Godot");
  });

  it("produces deterministic titanium monograms with zero SVG icon clutter or innerHTML", () => {
    vi.stubGlobal("document", { createElement: (tag: string) => new FakeEl(tag) });

    expect(formatRailMonogram("深夜修表铺")).toBe("深");
    expect(formatRailMonogram("Toy Warehouse")).toBe("TW");
    expect(formatRailMonogram("Asteroids")).toBe("AS");
    expect(formatRailMonogram("   ")).toBe("PM");

    const t1 = resolveTitaniumTone("Midnight Watchmaker", "phaser-2d");
    const t2 = resolveTitaniumTone("Midnight Watchmaker", "phaser-2d");
    expect(t1).toEqual(t2);

    const tile = buildRailMonogramTile("深夜修表铺", "three-3d") as unknown as FakeEl;
    expect(tile.className).toContain("pm-rail-titanium");
    expect(tile.dataset.titaniumTone).toBeTruthy();
    expect(tile.findAll((n) => n.tagName === "SVG")).toHaveLength(0);
    expect(tile.children).toHaveLength(1);
    expect(tile.children[0]?.textContent).toBe("深");
  });

  it("clamps macOS hover card position cleanly inside viewport bounds", () => {
    const mid = computeHoverCardPosition(
      { top: 200, bottom: 236, right: 45, height: 36 },
      { width: 200, height: 56 },
      { width: 1440, height: 900 },
    );
    expect(mid).toEqual({ left: 57, top: 190 });

    const nearTop = computeHoverCardPosition(
      { top: 4, bottom: 40, right: 45, height: 36 },
      { width: 200, height: 60 },
      { width: 1440, height: 900 },
    );
    expect(nearTop.top).toBe(8);

    const nearBottom = computeHoverCardPosition(
      { top: 870, bottom: 906, right: 45, height: 36 },
      { width: 200, height: 60 },
      { width: 1440, height: 900 },
    );
    expect(nearBottom.top).toBe(832);
  });

  it("shows and hides the macOS hover card on hover, focus, click, and Escape with bilingual formatting", () => {
    const host = new FakeEl("div");
    const winListeners = new Map<string, Array<(ev?: unknown) => void>>();
    vi.stubGlobal("document", {
      createElement: (tag: string) => new FakeEl(tag),
      getElementById: () => null,
      body: host,
    });
    vi.stubGlobal("window", {
      innerWidth: 1440,
      innerHeight: 900,
      addEventListener: (type: string, fn: (ev?: unknown) => void) => {
        const list = winListeners.get(type) ?? [];
        list.push(fn);
        winListeners.set(type, list);
      },
      removeEventListener: vi.fn(),
    });

    let locale: "zh-CN" | "en-US" = "zh-CN";
    const controller = createRailHoverCardController({
      host: host as unknown as HTMLElement,
      getLocale: () => locale,
    });

    const btn = new FakeEl("button");
    btn.rect = { top: 120, bottom: 156, right: 45, left: 9, width: 36, height: 36 };
    const nowIso = new Date(Date.now() - 5 * 60_000).toISOString();

    controller.attach(btn as unknown as HTMLButtonElement, {
      projectId: "p1",
      name: "Toy Warehouse Night Race",
      engineId: "three-3d",
      updatedAt: nowIso,
      isActive: true,
    });

    btn.dispatch("mouseenter");
    const card = host.findAll((n) => n.id === "pm-rail-hover-card")[0];
    expect(card).toBeDefined();
    expect(card!.classList.contains("is-visible")).toBe(true);
    expect(card!.getAttribute("aria-hidden")).toBe("false");
    expect(card!.findAll((n) => n.className.includes("pm-rail-hover-title"))[0]?.textContent).toBe(
      "Toy Warehouse Night Race",
    );
    expect(card!.findAll((n) => n.className.includes("pm-rail-hover-active"))[0]?.textContent).toBe("当前");
    expect(card!.findAll((n) => n.className.includes("pm-rail-hover-engine"))[0]?.textContent).toBe(
      "3D · Three.js",
    );
    expect(card!.findAll((n) => n.className.includes("pm-rail-hover-time"))[0]?.textContent).toBe("5 分钟前");

    // Escape dismisses cleanly
    for (const fn of winListeners.get("keydown") ?? []) fn({ key: "Escape" });
    expect(card!.classList.contains("is-visible")).toBe(false);
    expect(card!.getAttribute("aria-hidden")).toBe("true");

    // English locale check on keyboard focus
    locale = "en-US";
    btn.dispatch("focus");
    expect(card!.classList.contains("is-visible")).toBe(true);
    expect(card!.findAll((n) => n.className.includes("pm-rail-hover-active"))[0]?.textContent).toBe("Active");
    expect(card!.findAll((n) => n.className.includes("pm-rail-hover-time"))[0]?.textContent).toBe("5m ago");

    btn.dispatch("click");
    expect(card!.classList.contains("is-visible")).toBe(false);
    controller.destroy();
  });

  it("formats bilingual timestamps and builds a blank-start card without .template-card collision", () => {
    vi.stubGlobal("document", { createElement: (tag: string) => new FakeEl(tag) });

    const now = Date.parse("2026-12-07T02:00:00Z");
    expect(formatRailUpdatedTime("2026-12-07T01:59:30Z", "zh-CN", now)).toBe("刚刚编辑");
    expect(formatRailUpdatedTime("2026-12-07T01:59:30Z", "en-US", now)).toBe("Just now");
    expect(formatRailUpdatedTime("2026-12-06T01:00:00Z", "zh-CN", now)).toBe("昨天");
    expect(formatRailUpdatedTime("2026-12-06T01:00:00Z", "en-US", now)).toBe("Yesterday");
    expect(formatRailEngineBadge("phaser-2d", "zh-CN")).toBe("2D · Phaser");
    expect(formatRailEngineBadge("godot-4", "en-US")).toBe("Godot 4");

    let clicked = 0;
    const blankCard = createBlankStartCard({
      locale: "zh-CN",
      onClick: () => {
        clicked += 1;
      },
    }) as unknown as FakeEl;
    expect(blankCard.className).toBe("pm-arcade-blank-card");
    expect(blankCard.className).not.toContain("template-card");
    expect(blankCard.dataset.skeletonId).toBeUndefined();
    blankCard.dispatch("click");
    expect(clicked).toBe(1);
  });

  it("contains zero innerHTML usage in rail-templates-craft TS modules and includes light-theme CSS", async () => {
    const files = ["arcade-cards.ts", "rail-hover-card.ts", "template-covers.ts", "index.ts"];
    for (const file of files) {
      const src = await readFile(path.join(THIS_DIR, file), "utf8");
      expect(src).not.toMatch(/\.innerHTML\b/);
    }
    const css = await readFile(path.join(THIS_DIR, "rail-templates-craft.css"), "utf8");
    expect(css).toContain('[data-theme="light"] .pm-rail-hover-card');
    expect(css).toContain("backdrop-filter: blur(20px)");
    expect(css).toContain("scale(1.018)");
    expect(css).toContain("prefers-reduced-motion: reduce");
  });
});
