import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildWelcomeRemixCards,
  countSelectableTemplates,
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

  it("orders Plan A curated 4-card gallery with Reedlight Post first, keeps Home filters to 推荐/3D/2D, excludes Harbor Post, and counts selectable templates accurately", () => {
    const featured4 = buildWelcomeRemixCards({ godotEnabled: false, filter: "all" });
    expect(featured4.map((c) => c.skeletonId)).toEqual([
      "reedlight-post",
      "unbound-nightline",
      "toy-warehouse-night-race",
      "alpine-drift",
    ]);
    expect(featured4[0]!.coverImage).toBe("./media/tpl-reedlight-post.webp");

    const defaultAll = buildWelcomeRemixCards({ godotEnabled: false, filter: "all", maxFeaturedAll: 20 });
    expect(defaultAll.length).toBe(6);
    expect(defaultAll.map((c) => c.skeletonId)).toEqual([
      "reedlight-post",
      "unbound-nightline",
      "toy-warehouse-night-race",
      "alpine-drift",
      "pixel-dash",
      "gate-rush",
    ]);
    expect(defaultAll.some((c) => c.skeletonId === "harbor-post-pilot")).toBe(false);
    expect(defaultAll.every((c) => c.engineId !== "godot-4")).toBe(true);
    expect(countSelectableTemplates(undefined, false)).toBe(6);
    expect(countSelectableTemplates(undefined, true)).toBe(9);
    expect(
      buildWelcomeRemixCards({
        catalog: [
          {
            engineId: "three-3d",
            displayName: "Three.js 3D",
            tagline: "",
            defaultSkeletonId: "reedlight-post",
            defaultProjectName: "Reedlight Post",
            blankSkeletonId: "blank",
            blankProjectName: "My 3D Game",
            blankTagline: "",
            requiresLocalRuntime: false,
            templates: [
              {
                skeletonId: "harbor-post-pilot",
                engineId: "three-3d",
                name: "Harbor Post",
                nameZh: "港湾送信",
                genre: "轻艇航行",
                aspect: "16:9",
                tagline: "",
                defaultSceneId: "main",
                palette: ["#1E4E6E", "#2E86AB", "#F59E0B"],
                highlights: ["3D"],
                starterPromptRecipes: ["test"],
              },
              {
                skeletonId: "reedlight-post",
                engineId: "three-3d",
                name: "Reedlight Post",
                nameZh: "苇灯邮航",
                genre: "水上邮航",
                aspect: "16:9",
                tagline: "",
                defaultSceneId: "main",
                palette: ["#1E4E6E", "#2E86AB", "#F59E0B"],
                highlights: ["3D"],
                starterPromptRecipes: ["test"],
              },
            ],
          },
        ],
      }).map((c) => c.skeletonId),
    ).toEqual(["reedlight-post"]);
    expect(getWelcomeRemixFilterOptions(false).map((o) => o.id)).toEqual(["all", "three-3d", "phaser-2d"]);
    // Home filter strip stays strictly Featured / 3D / 2D even when Godot plugin is enabled (Godot stays in full modal catalog).
    expect(getWelcomeRemixFilterOptions(true).map((o) => o.id)).toEqual(["all", "three-3d", "phaser-2d"]);

    const withGodot = buildWelcomeRemixCards({ godotEnabled: true, filter: "godot-4" });
    expect(withGodot.length).toBeGreaterThan(0);
    expect(withGodot.every((c) => c.engineId === "godot-4")).toBe(true);
  });

  it("pairs ALL built-in Web 2D/3D and Godot templates with real 16:9 cover thumbnails and curated remix prompts", () => {
    const allCards = buildWelcomeRemixCards({ godotEnabled: true, filter: "all", maxFeaturedAll: 20 });
    expect(allCards.length).toBe(9);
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

  it("renders borderless Plan A 4-card gallery with frosted Play/Remix actions, zero corner badges, and no blank-start card", () => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => new FakeNode(tag),
    });

    const container = new FakeNode("div");
    const filterBar = new FakeNode("div");
    const played: WelcomeRemixCardSpec[] = [];
    const remixed: WelcomeRemixCardSpec[] = [];
    const selectedFilters: string[] = [];

    renderWelcomeRemixFilters(filterBar as unknown as HTMLElement, "all", false, (f) => selectedFilters.push(f));
    const filterBtns = filterBar.findAll((n) => n.tagName === "BUTTON");
    expect(filterBtns.map((b) => b.dataset.remixFilter)).toEqual(["all", "three-3d", "phaser-2d"]);
    filterBtns[1]!.click();
    expect(selectedFilters).toEqual(["three-3d"]);

    const baseCards = buildWelcomeRemixCards({ godotEnabled: false, filter: "all", maxFeaturedAll: 4 });
    const cards: WelcomeRemixCardSpec[] = [
      { ...baseCards[0]!, nameZh: "<em>落日港</em>" },
      baseCards[1]!,
      { ...baseCards[2]!, coverImage: null },
      baseCards[3]!,
    ];
    renderWelcomeRemixGallery(container as unknown as HTMLElement, cards, {
      onPlay: (c) => played.push(c),
      onRemix: (c) => remixed.push(c),
    });

    const articles = container.findAll((n) => n.tagName === "ARTICLE");
    expect(articles).toHaveLength(4);
    expect(articles[0]!.querySelector(".welcome-remix-title")?.textContent).toBe("<em>落日港</em>");
    // Zero plastic corner badges obstructing artwork and zero blank-start card on Home
    expect(container.querySelector(".welcome-remix-badge")).toBeNull();
    expect(container.findAll((n) => n.dataset.action === "start-blank")).toHaveLength(0);
    // Real image on first card, palette fallback on card with null coverImage
    expect(articles[0]!.findAll((n) => n.tagName === "IMG")).toHaveLength(1);
    expect(articles[2]!.querySelector(".welcome-remix-fallback-cover")).not.toBeNull();

    const playBtns = container.findAll((n) => n.dataset.remixAction === "play");
    const remixBtns = container.findAll((n) => n.dataset.remixAction === "remix");
    expect(playBtns).toHaveLength(4);
    expect(remixBtns).toHaveLength(4);
    expect(playBtns[0]!.textContent).toBe("立即试玩");
    expect(remixBtns[0]!.textContent).toBe("改编");

    playBtns[0]!.click();
    remixBtns[1]!.click();
    expect(played).toHaveLength(1);
    expect(played[0]!.skeletonId).toBe(cards[0]!.skeletonId);
    expect(remixed).toHaveLength(1);
    expect(remixed[0]!.skeletonId).toBe(cards[1]!.skeletonId);
    expect(remixed[0]!.remixPrompt).toBe(cards[1]!.remixPrompt);
  });

  it("renders 100% pure English titles and subtitles for all 6 flagship templates in en-US and keeps Chinese in zh-CN", () => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => new FakeNode(tag),
    });

    const cards = buildWelcomeRemixCards({ godotEnabled: false, filter: "all", maxFeaturedAll: 10 });
    expect(cards).toHaveLength(6);

    const enContainer = new FakeNode("div");
    renderWelcomeRemixGallery(enContainer as unknown as HTMLElement, cards, {
      locale: "en-US",
      onPlay: () => {},
      onRemix: () => {},
    });
    const enArticles = enContainer.findAll((n) => n.tagName === "ARTICLE");
    expect(enArticles).toHaveLength(6);
    const enSubtitles = enArticles.map((article) => article.querySelector(".welcome-remix-tag")?.textContent ?? "");
    const enTitles = enArticles.map((article) => article.querySelector(".welcome-remix-title")?.textContent ?? "");
    for (const text of [...enTitles, ...enSubtitles]) {
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toMatch(/[\u4e00-\u9fff]/);
    }
    expect(enSubtitles).toEqual([
      "3D · Cozy River Ferry",
      "3D · Street Racing · Closed Circuit",
      "3D · Kart Drift Racing",
      "3D · Alpine Ski Action",
      "2D · Side-Scrolling Platformer",
      "2D · 9:16 Vertical Runner",
    ]);

    const zhContainer = new FakeNode("div");
    renderWelcomeRemixGallery(zhContainer as unknown as HTMLElement, cards, {
      locale: "zh-CN",
      onPlay: () => {},
      onRemix: () => {},
    });
    const zhSubtitles = zhContainer
      .findAll((n) => n.tagName === "ARTICLE")
      .map((article) => article.querySelector(".welcome-remix-tag")?.textContent ?? "");
    expect(zhSubtitles).toEqual([
      "3D · 休闲摆渡",
      "3D · 街头竞速 · 闭合赛道",
      "3D · 卡丁车漂移竞速",
      "3D · 雪山滑雪动作",
      "2D · 横版跳跃",
      "2D · 9:16 竖屏试玩",
    ]);
  });
});
