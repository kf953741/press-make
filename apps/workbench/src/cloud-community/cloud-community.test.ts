import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CloudBeginBrowserLoginResult,
  CloudCommunityReleaseCard,
  CloudDesktopAuthStatus,
  CloudDesktopPortalOriginInfo,
  CloudFeedResponse,
  CloudRecordViewResponse,
  CloudToggleLikeResponse,
  PressMakeCloudDesktopBridge,
} from "@pressmake/cloud-contract";
import { createWorkbenchI18n, I18N_DICTIONARIES, type I18nKey } from "../i18n.js";
import {
  buildCommunityReportUrl,
  createCloudCommunityGalleryView,
  createCloudCommunityPlayerModal,
  encodeQrMatrix,
  formatCompactCount,
  getAuthorAvatarColor,
  isSafeCommunityExternalUrl,
  renderPlayUrlQrSvg,
} from "./index.js";

// ============================================================================
// Lightweight Safe DOM Harness (throws on ANY innerHTML read or write)
// ============================================================================

class FakeClassList {
  private readonly set = new Set<string>();
  constructor(private readonly onSync?: (value: string) => void) {}

  add(...tokens: string[]): void {
    for (const token of tokens) if (token) this.set.add(token);
    this.flush();
  }

  remove(...tokens: string[]): void {
    for (const token of tokens) this.set.delete(token);
    this.flush();
  }

  toggle(token: string, force?: boolean): boolean {
    const next = force !== undefined ? force : !this.set.has(token);
    if (next) this.set.add(token);
    else this.set.delete(token);
    this.flush();
    return next;
  }

  contains(token: string): boolean {
    return this.set.has(token);
  }

  setFromString(raw: string): void {
    this.set.clear();
    for (const token of raw.split(/\s+/)) if (token) this.set.add(token);
  }

  toString(): string {
    return [...this.set].join(" ");
  }

  private flush(): void {
    this.onSync?.(this.toString());
  }
}

function camelToKebab(prop: string): string {
  return prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

class FakeElement {
  readonly tagName: string;
  id = "";
  private _className = "";
  readonly classList: FakeClassList;
  private _textContent = "";
  type = "";
  value = "";
  placeholder = "";
  src = "";
  alt = "";
  title = "";
  maxLength = 0;
  disabled = false;
  selected = false;
  open = false;
  parent: FakeElement | null = null;
  readonly style: Record<string, string> = {};
  readonly attrs = new Map<string, string>();
  readonly dataset: Record<string, string | undefined>;
  readonly children: FakeElement[] = [];
  private readonly listeners = new Map<string, Array<(ev?: unknown) => void>>();

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    this.classList = new FakeClassList((cls) => {
      this._className = cls;
    });
    const datasetBacking: Record<string, string | undefined> = {};
    this.dataset = new Proxy(datasetBacking, {
      set: (target, prop: string, val: unknown) => {
        const str = val === undefined ? undefined : String(val);
        target[prop] = str;
        const attrName = `data-${camelToKebab(prop)}`;
        if (str === undefined) this.attrs.delete(attrName);
        else this.attrs.set(attrName, str);
        return true;
      },
      get: (target, prop: string) => target[prop],
    });
  }

  get innerHTML(): string {
    throw new Error("Unsafe innerHTML read is forbidden in CloudCommunity UI");
  }

  set innerHTML(_value: string) {
    throw new Error("Unsafe innerHTML write is forbidden in CloudCommunity UI");
  }

  get className(): string {
    return this._className;
  }

  set className(val: string) {
    this._className = val;
    this.classList.setFromString(val);
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join("");
  }

  set textContent(val: string | null) {
    this._textContent = val ?? "";
    for (const c of this.children) c.parent = null;
    this.children.length = 0;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === "id") this.id = value;
    if (name === "class") this.className = value;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  appendChild(child: FakeElement): FakeElement {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  append(...nodes: Array<FakeElement | string>): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        this._textContent += node;
      } else {
        node.parent = this;
        this.children.push(node);
      }
    }
  }

  replaceChildren(...nodes: Array<FakeElement | string>): void {
    for (const c of this.children) c.parent = null;
    this.children.length = 0;
    this._textContent = "";
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parent) return;
    const idx = this.parent.children.indexOf(this);
    if (idx >= 0) this.parent.children.splice(idx, 1);
    this.parent = null;
  }

  replaceWith(replacement: FakeElement): void {
    if (!this.parent) return;
    const idx = this.parent.children.indexOf(this);
    if (idx >= 0) {
      replacement.parent = this.parent;
      this.parent.children[idx] = replacement;
      this.parent = null;
    }
  }

  addEventListener(type: string, listener: (ev?: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, listener: (ev?: unknown) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(listener);
    if (idx >= 0) arr.splice(idx, 1);
  }

  dispatchEvent(type: string, ev: Record<string, unknown> = {}, bubble = false): void {
    let stopped = false;
    const originTarget = ev.target ?? this;
    const eventObj = {
      preventDefault: () => {},
      stopPropagation: () => {
        stopped = true;
      },
      ...ev,
      target: originTarget,
      currentTarget: this,
    };
    const arr = this.listeners.get(type) ?? [];
    for (const fn of [...arr]) {
      fn(eventObj);
    }
    if (bubble && !stopped && this.parent) {
      this.parent.dispatchEvent(type, { ...ev, target: originTarget }, true);
    }
  }

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent("click", {}, true);
  }

  focus(): void {
    // noop
  }

  matchesSelector(selector: string): boolean {
    const trimmed = selector.trim();
    const attrMatch = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/.exec(trimmed);
    if (attrMatch) {
      const attrVal = this.attrs.get(attrMatch[1]!);
      if (attrMatch[2] === undefined) return attrVal !== undefined;
      return attrVal === attrMatch[2];
    }
    if (trimmed.startsWith(".")) {
      return this.classList.contains(trimmed.slice(1));
    }
    if (trimmed.startsWith("#")) {
      return this.id === trimmed.slice(1);
    }
    return this.tagName === trimmed.toUpperCase();
  }

  querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (child.matchesSelector(selector)) results.push(child);
        visit(child);
      }
    };
    visit(this);
    return results;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSignedOutStatus(): CloudDesktopAuthStatus {
  return {
    signedIn: false,
    portalOrigin: "https://play.bigsmart.cc",
    user: null,
    quotas: null,
    expiresAt: null,
  };
}

function makeSignedInStatus(): CloudDesktopAuthStatus {
  return {
    signedIn: true,
    portalOrigin: "https://play.bigsmart.cc",
    user: {
      id: "usr_creator_1",
      handle: "sunlit_maker",
      displayName: "Sunlit Maker",
      avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
      providers: ["github", "email"],
      isAdmin: false,
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    quotas: {
      dailyPublishesUsed: 1,
      dailyPublishesLimit: 10,
      activeReleasesUsed: 3,
      activeReleasesLimit: 50,
      dailyUploadBytesUsed: 2_000_000,
      dailyUploadBytesLimit: 150_000_000,
      totalStorageBytesUsed: 6_000_000,
      totalStorageBytesLimit: 500_000_000,
    },
    expiresAt: "2027-01-01T00:00:00.000Z",
  };
}

function makeCard(overrides?: Partial<CloudCommunityReleaseCard>): CloudCommunityReleaseCard {
  const releaseId = overrides?.releaseId ?? "rel0123456789ab";
  return {
    releaseId,
    title: "Sunlit Cove",
    description: "Sail through bright turquoise coves and collect drifting lanterns.",
    tags: ["arcade", "cozy"],
    engineId: "phaser-2d",
    playUrl: `https://play.bigsmart.cc/g/${releaseId}`,
    coverUrl: `https://play.bigsmart.cc/cdn/covers/${releaseId}.webp`,
    totalBytes: 1_240_000,
    author: {
      id: "usr_creator_1",
      handle: "sunlit_maker",
      displayName: "Sunlit Maker",
      avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
    },
    authorAvatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
    viewCount: 128,
    likeCount: 14,
    viewerHasLiked: false,
    publishedAt: "2026-12-06T10:00:00.000Z",
    ...overrides,
  };
}

function makeFeedResponse(
  items: readonly CloudCommunityReleaseCard[],
  nextCursor: string | null = null,
): CloudFeedResponse {
  return {
    items,
    nextCursor,
    generatedAt: "2026-12-06T12:00:00.000Z",
    source: "d1",
  };
}

describe("PressMake Cloud Phase 1.5 — Community Gallery & Sandboxed Player UI", () => {
  beforeEach(() => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => new FakeElement(tag),
      createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setupHarness(options?: {
    bridge?: Partial<PressMakeCloudDesktopBridge>;
    locale?: "zh-CN" | "en-US";
    searchDebounceMs?: number;
  }) {
    const i18n = createWorkbenchI18n({ initialLocale: options?.locale ?? "zh-CN", storage: null });
    const overlay = new FakeElement("section");
    overlay.classList.add("hidden");
    const accountSlot = new FakeElement("div");
    const modalBackdrop = new FakeElement("div");

    const copyText = vi.fn();
    const openExternalUrl = vi.fn();
    const showToast = vi.fn();
    const onSelectCard = vi.fn();

    const bridge: Partial<PressMakeCloudDesktopBridge> = {
      cloudGetAuthStatus: vi.fn(async () => makeSignedInStatus()),
      cloudBeginBrowserLogin: vi.fn(async (): Promise<CloudBeginBrowserLoginResult> => ({
        state: "state-token-0123456789abcdef",
        authorizeUrl: "https://play.bigsmart.cc/auth/desktop?state=state-token-0123456789abcdef",
        loopbackListening: false,
        expiresAt: "2026-12-06T12:30:00.000Z",
      })),
      cloudCompleteDesktopLogin: vi.fn(async () => makeSignedInStatus()),
      cloudLogout: vi.fn(async () => ({ ok: true as const })),
      cloudGetPortalOrigin: vi.fn(async (): Promise<CloudDesktopPortalOriginInfo> => ({
        portalOrigin: "https://play.bigsmart.cc",
        sandboxHostPattern: "g-{releaseId}.bigsmart.cc",
        allowLocalhostHttp: false,
      })),
      cloudFetchFeed: vi.fn(async () =>
        makeFeedResponse([
          makeCard({ releaseId: "rel000000000001", title: "Sunlit Cove", viewCount: 128, likeCount: 14 }),
          makeCard({
            releaseId: "rel000000000002",
            title: "Voxel Arena",
            engineId: "three-3d",
            viewCount: 1420,
            likeCount: 89,
            viewerHasLiked: true,
          }),
        ]),
      ),
      cloudToggleLike: vi.fn(async (req): Promise<CloudToggleLikeResponse> => ({
        releaseId: req.releaseId,
        liked: req.liked,
        viewerHasLiked: req.liked,
        likeCount: req.liked ? 15 : 13,
        changed: true,
      })),
      cloudRecordView: vi.fn(async (req): Promise<CloudRecordViewResponse> => ({
        releaseId: req.releaseId,
        counted: true,
        viewCount: 129,
        dedupeWindowSeconds: 1800,
      })),
      ...options?.bridge,
    };

    const playerModal = createCloudCommunityPlayerModal({
      backdrop: modalBackdrop as unknown as HTMLElement,
      bridge,
      t: i18n.t,
      copyText,
      openExternalUrl,
      showToast,
      getSignedIn: () => gallery.isSignedIn(),
      onRequestAuth: () => {
        playerModal.close();
        gallery.openAuthPrompt();
      },
      onEngagementUpdated: (releaseId, patch) => {
        gallery.applyEngagementPatch(releaseId, patch);
      },
    });

    const gallery = createCloudCommunityGalleryView({
      container: overlay as unknown as HTMLElement,
      accountSlot: accountSlot as unknown as HTMLElement,
      bridge,
      t: i18n.t,
      searchDebounceMs: options?.searchDebounceMs ?? 0,
      onSelectCard: (card) => {
        onSelectCard(card);
        playerModal.open(card);
      },
      onPortalOriginResolved: (info) => {
        playerModal.setCachedOriginInfo(info);
      },
      onCardEngagementUpdated: (releaseId, patch) => {
        playerModal.syncCardEngagement(releaseId, patch);
      },
      showToast,
      openExternalUrl,
    });

    return {
      gallery,
      playerModal,
      overlay,
      accountSlot,
      modalBackdrop,
      bridge,
      copyText,
      openExternalUrl,
      showToast,
      onSelectCard,
    };
  }

  it("renders 4-column card grid safely with zero innerHTML, XSS text escaping, hover tooltip, and cover allowlist", async () => {
    const xssTitle = `<img src=x onerror="alert(1)">Neon <script>evil()</script>`;
    const xssDesc = `Avoid <b>HTML</b> & <svg onload=alert(2)> traps`;
    const xssAuthor = `<script>alert('a')</script>Maker`;

    const h = setupHarness({
      bridge: {
        cloudFetchFeed: vi.fn(async () =>
          makeFeedResponse([
            makeCard({
              releaseId: "rel111111111111",
              title: xssTitle,
              description: xssDesc,
              tags: ["<script>t</script>", "pixel"],
              coverUrl: "https://play.bigsmart.cc/cdn/covers/rel111111111111.webp",
              author: {
                id: "usr_xss",
                handle: "xss_handle",
                displayName: xssAuthor,
              },
              viewCount: 1500,
              likeCount: 42,
            }),
            makeCard({
              releaseId: "rel222222222222",
              title: "Unsafe Cover Game",
              coverUrl: "https://evil.example/steal.png",
              description: "Should fall back safely without loading third-party image",
            }),
          ]),
        ),
      },
    });

    h.gallery.open();
    await flushMicrotasks();

    const cards = h.overlay.querySelectorAll(".pm-community-card");
    expect(cards).toHaveLength(2);

    // Card 1: valid portal CDN cover + strict textContent escaping (no injected script/img)
    const card1 = cards[0]!;
    expect(card1.querySelector("script")).toBeNull();
    expect(card1.querySelector(".pm-community-engine-badge")).toBeNull();
    expect(h.overlay.querySelector(".pm-community-header")).toBeNull();
    expect(card1.querySelector(".pm-community-card-title")?.textContent).toBe(xssTitle);
    expect(card1.querySelector(".pm-community-card-dim")?.textContent).toBe("2D");
    expect(card1.querySelector(".pm-community-author-name")?.textContent).toBe(xssAuthor);
    expect(card1.querySelector(".pm-community-hover-desc")?.textContent).toBe(xssDesc);
    expect(card1.querySelector(".pm-community-hover-tags")?.textContent).toContain("#<script>t</script>");
    expect(getAuthorAvatarColor("usr_creator_1")).not.toBe("#7c3aed");

    const coverImg1 = card1.querySelector(".pm-community-card-cover-img");
    expect(coverImg1).not.toBeNull();
    expect(coverImg1!.src).toBe("https://play.bigsmart.cc/cdn/covers/rel111111111111.webp");

    // Views formatted cleanly (1500 -> 1.5k) and likes shown (42)
    expect(card1.querySelector('[data-community-card-views="rel111111111111"]')?.textContent).toBe("1.5k");
    expect(card1.querySelector('[data-community-card-likes="rel111111111111"]')?.textContent).toBe("42");

    // External GitHub avatar is NOT loaded as <img> in Desktop CSP; uses deterministic initial circle badge
    expect(card1.querySelector(".pm-community-avatar")).toBeNull();
    expect(card1.querySelector(".pm-community-avatar-fallback")).not.toBeNull();

    // Card 2: third-party coverUrl blocked by Desktop allowlist -> renders fallback instead of <img>
    const card2 = cards[1]!;
    expect(card2.querySelector(".pm-community-card-cover-img")).toBeNull();
    expect(card2.querySelector(".pm-community-cover-fallback")).not.toBeNull();
  });

  it("supports sort (latest/views/likes), time range (all/week/month), keyword search, and cursor pagination", async () => {
    const fetchMock = vi
      .fn<NonNullable<PressMakeCloudDesktopBridge["cloudFetchFeed"]>>()
      .mockResolvedValueOnce(
        makeFeedResponse([makeCard({ releaseId: "rel000000000001", title: "Page 1" })], "cursor-page-2"),
      )
      .mockResolvedValueOnce(
        makeFeedResponse([makeCard({ releaseId: "rel000000000002", title: "Page 2" })], null),
      )
      .mockResolvedValue(makeFeedResponse([makeCard({ releaseId: "rel000000000003", title: "Filtered" })], null));

    const h = setupHarness({ bridge: { cloudFetchFeed: fetchMock }, searchDebounceMs: 0 });
    h.gallery.open();
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ sort: "latest", range: "all" }),
    );

    // Load more appends page 2 using cursor
    const loadMoreBtn = h.overlay.querySelector('[data-community-action="load-more"]');
    expect(loadMoreBtn).not.toBeNull();
    loadMoreBtn!.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: "cursor-page-2" }),
    );
    expect(h.gallery.getItems().map((x) => x.releaseId)).toEqual([
      "rel000000000001",
      "rel000000000002",
    ]);

    // Switch sort to Most Viewed ("views")
    h.overlay.querySelector('[data-community-sort="views"]')!.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenLastCalledWith(expect.objectContaining({ sort: "views" }));

    // Switch sort to Most Liked ("likes")
    h.overlay.querySelector('[data-community-sort="likes"]')!.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenLastCalledWith(expect.objectContaining({ sort: "likes" }));

    // Switch time range to "week" and then "month" via frameless ghost filter menu
    h.overlay.querySelector('[data-community-filter-trigger="range"]')!.click();
    expect(
      h.overlay.querySelector('[data-community-filter-menu="range"]')?.classList.contains("hidden"),
    ).toBe(false);
    h.overlay.querySelector('[data-community-range-option="week"]')!.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenLastCalledWith(expect.objectContaining({ sort: "likes", range: "week" }));

    h.overlay.querySelector('[data-community-filter-trigger="range"]')!.click();
    h.overlay.querySelector('[data-community-range-option="month"]')!.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenLastCalledWith(expect.objectContaining({ sort: "likes", range: "month" }));

    // Switch engine type via frameless ghost filter menu
    h.overlay.querySelector('[data-community-filter-trigger="engine"]')!.click();
    h.overlay.querySelector('[data-community-engine-option="three-3d"]')!.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ sort: "likes", range: "month", engineId: "three-3d" }),
    );

    // Search query ("sunlit")
    const searchInput = h.overlay.querySelector('[data-community-search="true"]')!;
    searchInput.value = "sunlit";
    searchInput.dispatchEvent("input");
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ sort: "likes", range: "month", engineId: "three-3d", q: "sunlit" }),
    );
  });

  it("enforces generation fencing so stale async feed responses never overwrite newer filter results", async () => {
    const reqViews = deferred<CloudFeedResponse>();
    const reqLikes = deferred<CloudFeedResponse>();
    let callCount = 0;

    const fetchMock = vi.fn<NonNullable<PressMakeCloudDesktopBridge["cloudFetchFeed"]>>((req) => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve(makeFeedResponse([makeCard({ releaseId: "rel000000000001", title: "Initial" })]));
      }
      if (req?.sort === "views") return reqViews.promise;
      return reqLikes.promise;
    });

    const h = setupHarness({ bridge: { cloudFetchFeed: fetchMock } });
    h.gallery.open();
    await flushMicrotasks();

    // Start slow "views" query, then immediately switch to fast "likes" query
    h.gallery.setSort("views");
    h.gallery.setSort("likes");

    // Resolve newer "likes" query first
    reqLikes.resolve(makeFeedResponse([makeCard({ releaseId: "rel999999999999", title: "Most Liked Winner" })]));
    await flushMicrotasks();
    expect(h.gallery.getItems().map((x) => x.title)).toEqual(["Most Liked Winner"]);

    // Now resolve stale "views" query -> MUST be discarded by generation fence!
    reqViews.resolve(makeFeedResponse([makeCard({ releaseId: "rel888888888888", title: "Stale Views Response" })]));
    await flushMicrotasks();
    expect(h.gallery.getItems().map((x) => x.title)).toEqual(["Most Liked Winner"]);
  });

  it("renders friendly sign-in guide for My Games when signed out and loads mine=true after sign-in", async () => {
    const fetchMock = vi.fn<NonNullable<PressMakeCloudDesktopBridge["cloudFetchFeed"]>>(async (req) => {
      if (req?.mine) {
        return makeFeedResponse([makeCard({ releaseId: "relmine00000001", title: "My Unlisted Gem" })]);
      }
      return makeFeedResponse([makeCard({ releaseId: "relpub000000001", title: "Public Square Game" })]);
    });

    const h = setupHarness({
      bridge: {
        cloudGetAuthStatus: vi.fn(async () => makeSignedOutStatus()),
        cloudFetchFeed: fetchMock,
      },
    });

    h.gallery.open();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Toggle "My Releases" while signed out -> shows friendly sign-in card, does NOT call feed with mine:true
    expect(h.accountSlot.querySelector('[data-community-action="toggle-auth"]')).not.toBeNull();
    h.gallery.setMine(true);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const signedOutGuide = h.overlay.querySelector('[data-community-state="mine-signed-out"]');
    expect(signedOutGuide).not.toBeNull();
    expect(signedOutGuide!.textContent).toContain("登录 PressMake Cloud");

    // Start email sign-in & complete with one-time code -> auto-fetches mine: true
    h.overlay.querySelector('[data-community-action="login-email"]')!.click();
    await flushMicrotasks();
    const codeInput = h.overlay.querySelector('[data-community-input="auth-code"]')!;
    codeInput.value = "otc-community-123456";
    codeInput.dispatchEvent("input");
    h.overlay.querySelector('[data-community-action="complete-login"]')!.click();
    await flushMicrotasks();

    expect(h.bridge.cloudCompleteDesktopLogin).toHaveBeenCalledWith({
      code: "otc-community-123456",
      state: "state-token-0123456789abcdef",
    });
    expect(fetchMock).toHaveBeenLastCalledWith(expect.objectContaining({ mine: true }));
    expect(h.gallery.getItems()[0]?.title).toBe("My Unlisted Gem");
    expect(h.overlay.querySelector('[data-community-action="clear-mine"]')).not.toBeNull();
  });

  it("exposes frosted account popover in titlebar slot for My Releases, All Community, and Sign Out", async () => {
    const fetchMock = vi.fn<NonNullable<PressMakeCloudDesktopBridge["cloudFetchFeed"]>>(async (req) => {
      if (req?.mine) {
        return makeFeedResponse([makeCard({ releaseId: "relmine00000002", title: "My Published Craft" })]);
      }
      return makeFeedResponse([makeCard({ releaseId: "relpub000000002", title: "Featured Arcade" })]);
    });

    const h = setupHarness({ bridge: { cloudFetchFeed: fetchMock } });
    h.gallery.open();
    await flushMicrotasks();

    // Titanium circular avatar trigger opens frosted popover
    const avatarBtn = h.accountSlot.querySelector('[data-community-action="toggle-account-menu"]')!;
    expect(avatarBtn).not.toBeNull();
    expect(avatarBtn.textContent).toBe("SM");
    expect(
      h.accountSlot.querySelector('[data-community-account-popover="true"]')?.classList.contains("hidden"),
    ).toBe(true);

    avatarBtn.click();
    expect(
      h.accountSlot.querySelector('[data-community-account-popover="true"]')?.classList.contains("hidden"),
    ).toBe(false);

    // Click "我的发布" -> fetches mine: true and displays dismissible filter chip
    h.accountSlot.querySelector('[data-community-filter="mine"]')!.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenLastCalledWith(expect.objectContaining({ mine: true }));
    expect(h.gallery.getItems()[0]?.title).toBe("My Published Craft");
    const clearMineChip = h.overlay.querySelector('[data-community-action="clear-mine"]')!;
    expect(clearMineChip).not.toBeNull();
    expect(clearMineChip.textContent).toContain("仅看我的发布");

    // Dismiss chip -> returns to all community games
    clearMineChip.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenLastCalledWith(expect.not.objectContaining({ mine: true }));
    expect(h.overlay.querySelector('[data-community-action="clear-mine"]')).toBeNull();

    // Open popover again and click "退出登录" -> calls cloudLogout & switches slot to Sign In button
    h.accountSlot.querySelector('[data-community-action="toggle-account-menu"]')!.click();
    h.accountSlot.querySelector('[data-community-action="logout"]')!.click();
    await flushMicrotasks();
    expect(h.bridge.cloudLogout).toHaveBeenCalledTimes(1);
    expect(h.gallery.isSignedIn()).toBe(false);
    expect(h.accountSlot.querySelector('[data-community-action="toggle-auth"]')).not.toBeNull();
  });

  it("supports direct card optimistic like (stopping card click propagation) and rolls back cleanly on error", async () => {
    const likeDeferred = deferred<CloudToggleLikeResponse>();
    const toggleMock = vi
      .fn<NonNullable<PressMakeCloudDesktopBridge["cloudToggleLike"]>>()
      .mockImplementationOnce(() => likeDeferred.promise)
      .mockRejectedValueOnce(new Error("500 Temporary Error"));

    const h = setupHarness({
      bridge: {
        cloudToggleLike: toggleMock,
      },
    });

    h.gallery.open();
    await flushMicrotasks();

    const likeBtn = h.overlay.querySelector('[data-community-action="card-like"]')!;
    expect(likeBtn.getAttribute("aria-pressed")).toBe("false");
    expect(likeBtn.textContent).toBe("14");

    // Click card heart -> stops propagation (does NOT open player modal) + optimistic increment 14 -> 15
    likeBtn.click();
    expect(h.onSelectCard).not.toHaveBeenCalled();
    expect(h.playerModal.isOpen()).toBe(false);
    expect(h.overlay.querySelector('[data-community-card-likes="rel000000000001"]')?.textContent).toBe("15");

    // Authoritative server response reconciles count (e.g. 16 from concurrent like)
    likeDeferred.resolve({
      releaseId: "rel000000000001",
      liked: true,
      viewerHasLiked: true,
      likeCount: 16,
      changed: true,
    });
    await flushMicrotasks();
    expect(h.overlay.querySelector('[data-community-card-likes="rel000000000001"]')?.textContent).toBe("16");
    expect(
      h.overlay.querySelector('[data-community-action="card-like"]')?.getAttribute("aria-pressed"),
    ).toBe("true");

    // Second click (unlike) fails -> rolls back cleanly to liked=true, likeCount=16 + shows toast
    h.overlay.querySelector('[data-community-action="card-like"]')!.click();
    await flushMicrotasks();
    expect(h.overlay.querySelector('[data-community-card-likes="rel000000000001"]')?.textContent).toBe("16");
    expect(
      h.overlay.querySelector('[data-community-action="card-like"]')?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(h.showToast).toHaveBeenCalledWith(expect.stringContaining("点赞操作失败"), expect.any(Number));
  });

  it("mounts sandboxed player modal iframe with ?embed=1, syncs views & likes without reloading iframe, handles QR/copy/open/report, and tears down iframe on close", async () => {
    const h = setupHarness({
      bridge: {
        cloudGetPortalOrigin: vi.fn(async () => ({
          portalOrigin: "https://play.bigsmart.cc",
          sandboxHostPattern: "g-{releaseId}.bigsmart.cc",
          allowLocalhostHttp: false,
        })),
        cloudRecordView: vi.fn(async (req) => ({
          releaseId: req.releaseId,
          counted: true,
          viewCount: 129,
          dedupeWindowSeconds: 1800,
        })),
        cloudToggleLike: vi.fn(async (req) => ({
          releaseId: req.releaseId,
          liked: req.liked,
          viewerHasLiked: req.liked,
          likeCount: 15,
          changed: true,
        })),
      },
    });

    h.gallery.open();
    await flushMicrotasks();

    // Click first card to open player modal
    const cardEl = h.overlay.querySelector('[data-release-id="rel000000000001"]')!;
    cardEl.click();
    await flushMicrotasks();

    expect(h.playerModal.isOpen()).toBe(true);
    expect(h.modalBackdrop.classList.contains("open")).toBe(true);
    expect(h.modalBackdrop.getAttribute("aria-hidden")).toBe("false");

    // Verify strict Stage 1 sandbox iframe attributes
    const iframe = h.modalBackdrop.querySelector("iframe")!;
    expect(iframe).not.toBeNull();
    expect(iframe.src).toBe("https://play.bigsmart.cc/g/rel000000000001?embed=1");
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
    expect(iframe.getAttribute("allow")).toBe("fullscreen; autoplay; gamepad");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");

    // Verify silent view recording synced to both player modal and gallery card
    expect(h.bridge.cloudRecordView).toHaveBeenCalledWith(
      expect.objectContaining({
        releaseId: "rel000000000001",
        source: "desktop_embed",
      }),
    );
    expect(h.modalBackdrop.querySelector('[data-community-player-views-count="true"]')?.textContent).toBe("129");
    expect(h.overlay.querySelector('[data-community-card-views="rel000000000001"]')?.textContent).toBe("129");

    // Like inside modal updates both modal and gallery card WITHOUT recreating the iframe
    const modalLikeBtn = h.modalBackdrop.querySelector('[data-community-player-action="like"]')!;
    modalLikeBtn.click();
    await flushMicrotasks();
    expect(h.modalBackdrop.querySelector("iframe")).toBe(iframe);
    expect(modalLikeBtn.getAttribute("aria-pressed")).toBe("true");
    expect(h.overlay.querySelector('[data-community-card-likes="rel000000000001"]')?.textContent).toBe("15");

    // Copy link, QR popover toggle, Open in Browser, and Report (#report)
    h.modalBackdrop.querySelector('[data-community-player-action="copy-link"]')!.click();
    expect(h.copyText).toHaveBeenCalledWith(
      "https://play.bigsmart.cc/g/rel000000000001",
      expect.any(String),
    );

    const qrPopover = h.modalBackdrop.querySelector('[data-community-player-qr="popover"]')!;
    expect(qrPopover.classList.contains("hidden")).toBe(true);
    h.modalBackdrop.querySelector('[data-community-player-action="toggle-qr"]')!.click();
    expect(qrPopover.classList.contains("hidden")).toBe(false);
    const qrImg = qrPopover.querySelector(".pm-community-qr-img")!;
    expect(qrImg.src).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);

    h.modalBackdrop.querySelector('[data-community-player-action="open-browser"]')!.click();
    expect(h.openExternalUrl).toHaveBeenCalledWith("https://play.bigsmart.cc/g/rel000000000001");

    h.modalBackdrop.querySelector('[data-community-player-action="report"]')!.click();
    expect(h.openExternalUrl).toHaveBeenCalledWith("https://play.bigsmart.cc/g/rel000000000001#report");

    // Close modal -> immediately sets iframe.src = "about:blank" and removes iframe from DOM
    h.modalBackdrop.querySelector('[data-community-player-action="close"]')!.click();
    expect(h.playerModal.isOpen()).toBe(false);
    expect(h.modalBackdrop.classList.contains("open")).toBe(false);
    expect(h.modalBackdrop.getAttribute("aria-hidden")).toBe("true");
    expect(iframe.src).toBe("about:blank");
    expect(h.modalBackdrop.querySelector("iframe")).toBeNull();
    expect(h.playerModal.getActiveIframe()).toBeNull();
  });

  it("supports custom localhost portal origin override and closes cleanly when clicking modal backdrop", async () => {
    const h = setupHarness({
      bridge: {
        cloudGetPortalOrigin: vi.fn(async () => ({
          portalOrigin: "http://localhost:8787",
          sandboxHostPattern: "g-{releaseId}.localhost:8787",
          allowLocalhostHttp: true,
        })),
      },
    });

    h.playerModal.open(
      makeCard({
        releaseId: "rellocal000001",
        playUrl: "http://localhost:8787/g/rellocal000001",
      }),
    );
    await flushMicrotasks();

    const iframe = h.modalBackdrop.querySelector("iframe")!;
    expect(iframe).not.toBeNull();
    expect(iframe.src).toBe("http://localhost:8787/g/rellocal000001?embed=1");

    // Clicking directly on backdrop closes modal and unloads iframe
    h.modalBackdrop.dispatchEvent("click", { target: h.modalBackdrop }, false);
    expect(h.playerModal.isOpen()).toBe(false);
    expect(iframe.src).toBe("about:blank");
    expect(h.modalBackdrop.querySelector("iframe")).toBeNull();
  });

  it("refuses to mount an iframe for an invalid releaseId and guards unsafe external URLs", () => {
    const h = setupHarness();
    h.playerModal.open(
      makeCard({
        releaseId: "../bad-id",
        playUrl: "javascript:alert(1)",
      }),
    );

    expect(h.modalBackdrop.querySelector("iframe")).toBeNull();
    expect(h.modalBackdrop.querySelector(".pm-community-player-error")).not.toBeNull();

    expect(isSafeCommunityExternalUrl("https://play.bigsmart.cc/g/rel0123456789ab")).toBe(true);
    expect(isSafeCommunityExternalUrl("http://localhost:8787/g/rel0123456789ab")).toBe(false);
    expect(isSafeCommunityExternalUrl("https://evil.example/g/rel0123456789ab")).toBe(false);
    expect(isSafeCommunityExternalUrl("https://play.bigsmart.cc/auth/desktop")).toBe(false);
    expect(isSafeCommunityExternalUrl("https://play.bigsmart.cc/g/rel0123456789ab", undefined, "rel000000000001")).toBe(false);
    expect(isSafeCommunityExternalUrl("http://evil.example/g/rel0123456789ab")).toBe(false);
    expect(isSafeCommunityExternalUrl("javascript:alert(1)")).toBe(false);
    expect(buildCommunityReportUrl("https://play.bigsmart.cc/g/rel0123456789ab")).toBe(
      "https://play.bigsmart.cc/g/rel0123456789ab#report",
    );
    expect(buildCommunityReportUrl("javascript:alert(1)")).toBeNull();
    expect(formatCompactCount(0)).toBe("0");
    expect(formatCompactCount(999)).toBe("999");
    expect(formatCompactCount(1250)).toBe("1.3k");
  });

  it("drops private cards immediately and leaves them hidden if the public feed fails", async () => {
    const publicFeed = deferred<CloudFeedResponse>();
    const secret = makeCard({ title: "Unlisted seed" });
    const cloudFetchFeed = vi.fn<NonNullable<PressMakeCloudDesktopBridge["cloudFetchFeed"]>>()
      .mockResolvedValueOnce(makeFeedResponse([]))
      .mockResolvedValueOnce(makeFeedResponse([secret]))
      .mockReturnValueOnce(publicFeed.promise);
    const h = setupHarness({ bridge: { cloudFetchFeed } });
    h.gallery.open();
    await flushMicrotasks();
    h.gallery.setMine(true);
    await flushMicrotasks();
    expect(h.overlay.textContent).toContain(secret.title);
    h.gallery.setMine(false);
    expect(h.overlay.textContent).not.toContain(secret.title);
    publicFeed.reject(new Error("Offline"));
    await flushMicrotasks();
    expect(h.gallery.getItems()).toEqual([]);
  });

  it("shares the pending like lock across the player and gallery and ignores a closed iframe's load", async () => {
    const pending = deferred<CloudToggleLikeResponse>();
    const cloudToggleLike = vi.fn(() => pending.promise);
    const h = setupHarness({ bridge: { cloudToggleLike } });
    h.gallery.open();
    await flushMicrotasks();
    const first = h.gallery.getItems()[0]!;
    const second = h.gallery.getItems()[1]!;
    h.playerModal.open(first);
    const oldFrame = h.modalBackdrop.querySelector("iframe")!;
    h.modalBackdrop.querySelector('[data-community-player-action="like"]')!.click();
    h.overlay.querySelector('[data-community-action="card-like"]')!.click();
    expect(cloudToggleLike).toHaveBeenCalledTimes(1);
    h.playerModal.open(second);
    const loading = h.modalBackdrop.querySelector(".pm-community-player-loading")!;
    oldFrame.dispatchEvent("load");
    expect(loading.classList.contains("is-hidden")).toBe(false);
    pending.reject(new Error("UNAUTHORIZED"));
    await flushMicrotasks();
    expect(h.playerModal.getCurrentCard()?.releaseId).toBe(second.releaseId);
    expect(h.showToast).not.toHaveBeenCalled();
  });

  it("generates standards-compliant QR SVG with finder patterns and maintains complete zh-CN / en-US community i18n keys", () => {
    const url = "https://play.bigsmart.cc/g/rel0123456789ab";
    const { size, modules } = encodeQrMatrix(url);
    expect(size).toBeGreaterThanOrEqual(25);
    // Top-left 7x7 finder outer border corners & center 3x3
    expect(modules[0]).toBe(1);
    expect(modules[6]).toBe(1);
    expect(modules[3 * size + 3]).toBe(1);
    expect(modules[1 * size + 1]).toBe(0);
    // Fixed dark module at (size - 8, 8)
    expect(modules[(size - 8) * size + 8]).toBe(1);

    const svg = renderPlayUrlQrSvg(url);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg).toContain("<path d=");

    const communityKeys = (Object.keys(I18N_DICTIONARIES["zh-CN"]) as I18nKey[]).filter(
      (k) => k.startsWith("pmCommunity.") || k.startsWith("titlebar.workspaceMode") || k.startsWith("titlebar.mode"),
    );
    expect(communityKeys.length).toBeGreaterThanOrEqual(50);
    for (const key of communityKeys) {
      expect(I18N_DICTIONARIES["zh-CN"][key].trim().length).toBeGreaterThan(0);
      expect(I18N_DICTIONARIES["en-US"][key].trim().length).toBeGreaterThan(0);
    }
  });
});
