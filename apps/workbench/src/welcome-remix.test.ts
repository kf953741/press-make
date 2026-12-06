import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildWelcomeRemixCards,
  getWelcomeRemixFilterOptions,
  renderWelcomeRemixFilters,
  renderWelcomeRemixGallery,
  resolveTemplateCoverImage,
  type WelcomeRemixCardSpec,
} from "./welcome-remix.js";

class FakeNode {
  readonly tagName: string;
  className = "";
  textContent: string | null = "";
  title = "";
  type = "";
  src = "";
  alt = "";
  loading = "";
  disabled = false;
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string | undefined> = {};
  readonly attrs = new Map<string, string>();
  readonly children: FakeNode[] = [];
  private readonly listeners = new Map<string, Array<() => void>>();

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes);
  }

  appendChild(node: FakeNode): FakeNode {
    this.children.push(node);
    return node;
  }

  prepend(node: FakeNode): void {
    this.children.unshift(node);
  }

  replaceChildren(...nodes: FakeNode[]): void {
    this.children.length = 0;
    this.children.push(...nodes);
  }

  remove(): void {
    // no-op for standalone unit mock
  }

  addEventListener(type: string, fn: () => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatch(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }

  click(): void {
    if (this.disabled) return;
    this.dispatch("click");
  }

  findAll(predicate: (node: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = [];
    const visit = (node: FakeNode) => {
      if (predicate(node)) out.push(node);
      for (const child of node.children) visit(child);
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): FakeNode | null {
    if (selector.startsWith(".")) {
      const cls = selector.slice(1);
      return this.findAll((n) => n.className.split(/\s+/).includes(cls))[0] ?? null;
    }
    return null;
  }
}

describe("Welcome Remix-First Playable Gallery", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("filters out godot-4 templates by default and includes them only when godot plugin is enabled", () => {
    const defaultAll = buildWelcomeRemixCards({ godotEnabled: false, filter: "all", maxFeaturedAll: 20 });
    expect(defaultAll.length).toBeGreaterThanOrEqual(6);
    expect(defaultAll.every((c) => c.engineId !== "godot-4")).toBe(true);
    expect(getWelcomeRemixFilterOptions(false).map((o) => o.id)).toEqual(["all", "three-3d", "phaser-2d"]);

    const withGodot = buildWelcomeRemixCards({ godotEnabled: true, filter: "godot-4" });
    expect(withGodot.length).toBeGreaterThan(0);
    expect(withGodot.every((c) => c.engineId === "godot-4")).toBe(true);
    expect(getWelcomeRemixFilterOptions(true).map((o) => o.id)).toEqual([
      "all",
      "three-3d",
      "phaser-2d",
      "godot-4",
    ]);
  });

  it("pairs ALL built-in Web 2D/3D and Godot templates with real 16:9 cover thumbnails and curated remix prompts", () => {
    const allCards = buildWelcomeRemixCards({ godotEnabled: true, filter: "all", maxFeaturedAll: 20 });
    expect(allCards.length).toBeGreaterThanOrEqual(10);
    expect(allCards.some((c) => c.engineId === "three-3d")).toBe(true);
    expect(allCards.some((c) => c.engineId === "phaser-2d")).toBe(true);
    for (const card of allCards) {
      expect(card.coverImage).toMatch(/^\.\/media\/tpl-.*\.(webp|png)$/);
      expect(card.remixPrompt.length).toBeGreaterThan(8);
      expect(card.badgeText).toMatch(/(3D|2D|Godot 4) · (16:9|9:16)/);
    }
    // Unknown or blank skeletons cleanly resolve null so gradient fallback renders
    expect(resolveTemplateCoverImage({ skeletonId: "blank" })).toBeNull();
    expect(resolveTemplateCoverImage({ skeletonId: "unknown-custom-skeleton" })).toBeNull();
  });

  it("renders borderless Apple Arcade cards with Play Now, Remix, gradient fallback, zero corner badges, and blank-start entry", () => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => new FakeNode(tag),
    });

    const container = new FakeNode("div");
    const filterBar = new FakeNode("div");
    const played: WelcomeRemixCardSpec[] = [];
    const remixed: WelcomeRemixCardSpec[] = [];
    const selectedFilters: string[] = [];
    let blankClicks = 0;

    renderWelcomeRemixFilters(filterBar as unknown as HTMLElement, "all", false, (f) => selectedFilters.push(f));
    const filterBtns = filterBar.findAll((n) => n.tagName === "BUTTON");
    expect(filterBtns.map((b) => b.dataset.remixFilter)).toEqual(["all", "three-3d", "phaser-2d"]);
    filterBtns[1]!.click();
    expect(selectedFilters).toEqual(["three-3d"]);

    const baseCards = buildWelcomeRemixCards({ godotEnabled: false, filter: "all", maxFeaturedAll: 3 });
    const cards: WelcomeRemixCardSpec[] = [
      { ...baseCards[0]!, nameZh: "<em>落日港</em>", tagline: "<b>小船沿海岸出发</b>" },
      baseCards[1]!,
      { ...baseCards[2]!, coverImage: null },
    ];
    renderWelcomeRemixGallery(container as unknown as HTMLElement, cards, {
      onPlay: (c) => played.push(c),
      onRemix: (c) => remixed.push(c),
      onBlankStart: () => {
        blankClicks += 1;
      },
    });

    const articles = container.findAll((n) => n.tagName === "ARTICLE");
    expect(articles).toHaveLength(3);
    expect(articles[0]!.querySelector(".welcome-remix-title")?.textContent).toBe("<em>落日港</em>");
    expect(articles[0]!.querySelector(".welcome-remix-desc")?.textContent).toBe("<b>小船沿海岸出发</b>");
    // Zero plastic corner badges obstructing artwork
    expect(container.querySelector(".welcome-remix-badge")).toBeNull();
    // Real image on first card, palette fallback on card with null coverImage
    expect(articles[0]!.findAll((n) => n.tagName === "IMG")).toHaveLength(1);
    expect(articles[2]!.querySelector(".welcome-remix-fallback-cover")).not.toBeNull();

    const playBtns = container.findAll((n) => n.dataset.remixAction === "play");
    const remixBtns = container.findAll((n) => n.dataset.remixAction === "remix");
    expect(playBtns).toHaveLength(3);
    expect(remixBtns).toHaveLength(3);
    expect(playBtns[0]!.textContent).toBe("▶ 立刻开玩");
    expect(remixBtns[0]!.textContent).toBe("一键 Remix");

    playBtns[0]!.click();
    remixBtns[1]!.click();
    expect(played).toHaveLength(1);
    expect(played[0]!.skeletonId).toBe(cards[0]!.skeletonId);
    expect(remixed).toHaveLength(1);
    expect(remixed[0]!.skeletonId).toBe(cards[1]!.skeletonId);
    expect(remixed[0]!.remixPrompt).toBe(cards[1]!.remixPrompt);

    const blankBtn = container.findAll((n) => n.dataset.action === "start-blank")[0];
    expect(blankBtn).toBeDefined();
    blankBtn!.click();
    expect(blankClicks).toBe(1);
  });
});
