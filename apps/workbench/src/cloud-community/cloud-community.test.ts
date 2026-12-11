import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CloudBeginBrowserLoginResult,
  CloudCommunityReleaseCard,
  CloudDesktopAuthStatus,
  CloudDesktopImportRemixProjectResult,
  CloudDesktopPortalOriginInfo,
  CloudFeedResponse,
  CloudRecordViewResponse,
  CloudRemixBundleManifest,
  CloudRemixImportProgressEvent,
  CloudToggleLikeResponse,
  PressMakeCloudDesktopBridge,
} from "@pressmake/cloud-contract";
import { createWorkbenchI18n, I18N_DICTIONARIES, type I18nKey } from "../i18n.js";
import { getPreferredCommunityShareUrl } from "./community-player-modal.js";
import {
  COMMUNITY_FEED_CACHE_KEY,
  buildCommunityReportUrl,
  createCloudCommunityGalleryView,
  createCloudCommunityPlayerModal,
  encodeQrMatrix,
  formatCompactCount,
  getAuthorAvatarColor,
  isSafeCommunityExternalUrl,
  readCachedCommunityPublicFeed,
  renderPlayUrlQrSvg,
  writeCachedCommunityPublicFeed,
  type CommunityFeedCacheStorage,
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

  function makeMemoryStorage(): CommunityFeedCacheStorage & { readonly map: Map<string, string> } {
    const map = new Map<string, string>();
    return {
      map,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
    };
  }

  function setupHarness(options?: {
    bridge?: Partial<PressMakeCloudDesktopBridge>;
    locale?: "zh-CN" | "en-US";
    searchDebounceMs?: number;
    storage?: CommunityFeedCacheStorage | null;
    publicFeedRevalidateMs?: number;
    onRemixImported?: (
      result: CloudDesktopImportRemixProjectResult,
      card: CloudCommunityReleaseCard,
    ) => Promise<void> | void;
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
    const onRemixImported = vi.fn(options?.onRemixImported ?? (async () => {}));
    const remixProgressListeners = new Set<(ev: CloudRemixImportProgressEvent) => void>();
    let remixOpSeq = 0;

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
      onCloudRemixProgress: vi.fn((cb) => {
        remixProgressListeners.add(cb);
        return () => remixProgressListeners.delete(cb);
      }),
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
      onRemixImported,
      createRemixOpId: () => `remix-op-${++remixOpSeq}`,
    });

    const gallery = createCloudCommunityGalleryView({
      container: overlay as unknown as HTMLElement,
      accountSlot: accountSlot as unknown as HTMLElement,
      bridge,
      t: i18n.t,
      searchDebounceMs: options?.searchDebounceMs ?? 0,
      ...(options?.storage !== undefined ? { storage: options.storage } : {}),
      ...(options?.publicFeedRevalidateMs !== undefined
        ? { publicFeedRevalidateMs: options.publicFeedRevalidateMs }
        : {}),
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
      onRemixImported,
      emitRemixProgress: (ev: CloudRemixImportProgressEvent) => {
        for (const fn of [...remixProgressListeners]) fn(ev);
      },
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
    const placeholders = (s: string) => [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!).sort();
    const forbiddenJargon = /\b(?:PKCE|R2|D1|staging|manifest|SHA-256|CAS|RPC|Worker)\b/i;
    for (const key of communityKeys) {
      const zhVal = I18N_DICTIONARIES["zh-CN"][key];
      const enVal = I18N_DICTIONARIES["en-US"][key];
      expect(zhVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(placeholders(enVal), `placeholder mismatch for ${key}`).toEqual(placeholders(zhVal));
      expect(zhVal, `jargon in zh-CN ${key}`).not.toMatch(forbiddenJargon);
      expect(enVal, `jargon in en-US ${key}`).not.toMatch(forbiddenJargon);
    }
  });

  // ============================================================================
  // Phase 2 Tests: Quiet Gallery Lineage Cues, Stable Link Priority & Opt-In Remix
  // ============================================================================

  it("renders quiet Remixable & attribution cues strictly below the 16:9 cover with zero artwork stickers", async () => {
    const remixableCard = makeCard({
      releaseId: "relremixcard001",
      title: "Lantern Harbor Remix",
      allowRemix: true,
      remixedFromReleaseId: "relorig00000001",
      remixedFromTitle: '<script>alert("xss")</script>',
      remixedFromAuthorHandle: "harbor_dev",
    });
    const plainCard = makeCard({
      releaseId: "relplaincard002",
      title: "Quiet Island",
      allowRemix: false,
    });

    const h = setupHarness({
      bridge: {
        cloudFetchFeed: vi.fn(async () => makeFeedResponse([remixableCard, plainCard])),
      },
    });
    h.gallery.open();
    await flushMicrotasks();

    const remixEl = h.overlay.querySelector('[data-release-id="relremixcard001"]')!;
    const remixCover = remixEl.querySelector(".pm-community-card-cover")!;
    const remixMeta = remixEl.querySelector(".pm-community-card-meta")!;

    // Zero plastic stickers on the 16:9 artwork cover
    expect(remixCover.querySelector("[data-community-card-remix]")).toBeNull();
    expect(remixCover.querySelector("[data-community-card-remixed-from]")).toBeNull();

    // Quiet secondary cues live cleanly inside metadata below the cover
    const remixCue = remixMeta.querySelector('[data-community-card-remix="true"]')!;
    const originCue = remixMeta.querySelector('[data-community-card-remixed-from="harbor_dev"]')!;
    expect(remixCue).not.toBeNull();
    expect(remixCue.textContent).toContain("可改编");
    expect(originCue).not.toBeNull();
    expect(originCue.textContent).toContain("@harbor_dev");
    expect(remixEl.querySelectorAll("script")).toHaveLength(0);

    // Non-remixable original card omits row 3 completely
    const plainEl = h.overlay.querySelector('[data-release-id="relplaincard002"]')!;
    expect(plainEl.querySelector(".pm-community-meta-row-3")).toBeNull();
  });

  it("prefers validated stable projectUrl (/p/<slug>) for Copy, QR, and Open in Browser, falling back to playUrl safely", async () => {
    const stableCard = makeCard({
      releaseId: "relstable000001",
      projectSlug: "sunlit-cove",
      projectUrl: "https://play.bigsmart.cc/p/sunlit-cove",
      playUrl: "https://play.bigsmart.cc/g/relstable000001",
      remixedFromReleaseId: "relorigin000001",
      remixedFromAuthorHandle: "ocean_dev",
      remixedFromTitle: "Ocean Prototype",
      allowRemix: false,
    });

    expect(getPreferredCommunityShareUrl(stableCard)).toEqual({
      url: "https://play.bigsmart.cc/p/sunlit-cove",
      isStableProjectUrl: true,
    });
    expect(
      getPreferredCommunityShareUrl({
        ...stableCard,
        projectUrl: "https://evil.example/p/sunlit-cove",
      }),
    ).toEqual({
      url: "https://play.bigsmart.cc/g/relstable000001",
      isStableProjectUrl: false,
    });

    const h = setupHarness();
    h.playerModal.open(stableCard);
    await flushMicrotasks();

    // Lineage pill displays attribution; Remix button is hidden because allowRemix is false
    const lineage = h.modalBackdrop.querySelector('[data-community-player-lineage="true"]')!;
    expect(lineage).not.toBeNull();
    expect(lineage.textContent).toContain("@ocean_dev");
    expect(lineage.textContent).toContain("Ocean Prototype");
    expect(h.modalBackdrop.querySelector('[data-community-player-action="remix"]')).toBeNull();

    // Copy Link & Open in Browser prefer /p/<slug>
    h.modalBackdrop.querySelector('[data-community-player-action="copy-link"]')!.click();
    expect(h.copyText).toHaveBeenCalledWith(
      "https://play.bigsmart.cc/p/sunlit-cove",
      expect.any(String),
    );

    h.modalBackdrop.querySelector('[data-community-player-action="open-browser"]')!.click();
    expect(h.openExternalUrl).toHaveBeenCalledWith("https://play.bigsmart.cc/p/sunlit-cove");

    // QR popover encodes/shows stable /p/<slug> URL
    expect(h.modalBackdrop.querySelector(".pm-community-qr-url")!.textContent).toBe(
      "https://play.bigsmart.cc/p/sunlit-cove",
    );

    // Report still targets the specific immutable release /g/<releaseId>#report
    h.modalBackdrop.querySelector('[data-community-player-action="report"]')!.click();
    expect(h.openExternalUrl).toHaveBeenCalledWith(
      "https://play.bigsmart.cc/g/relstable000001#report",
    );

    // Untrusted projectUrl safely falls back to playUrl
    h.playerModal.open(
      makeCard({
        releaseId: "relfallback0002",
        projectSlug: "phish-slug",
        projectUrl: "https://evil.example/p/phish-slug",
        playUrl: "https://play.bigsmart.cc/g/relfallback0002",
      }),
    );
    await flushMicrotasks();
    h.modalBackdrop.querySelector('[data-community-player-action="copy-link"]')!.click();
    expect(h.copyText).toHaveBeenLastCalledWith(
      "https://play.bigsmart.cc/g/relfallback0002",
      expect.any(String),
    );
  });

  it("refreshes the Workbench project list after Remix without opening the imported workspace", () => {
    const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
    const callback = main.match(/onRemixImported: async \(result\) => \{([\s\S]*?)\n\s*\},/)?.[1];
    expect(callback).toContain("refreshManagedProjects()");
    expect(callback).not.toMatch(/openProjectByPath|openProject|preview/);
  });

  it("handles opt-in Remix end-to-end: blocks tampered manifest, streams progress without reloading iframe, and triggers onRemixImported", async () => {
    const releaseId = "relremixflow001";
    const card = makeCard({
      releaseId,
      title: "Lantern Harbor",
      allowRemix: true,
    });

    const validManifest: CloudRemixBundleManifest = {
      schemaVersion: 1,
      sourceReleaseId: releaseId,
      sourceTitle: "Lantern Harbor",
      sourceDescription: "Cozy sailing game",
      sourceTags: ["cozy"],
      sourceEngineId: "phaser-2d",
      sourceServingProfile: "standard-static",
      sourceAuthor: {
        id: "usr_orig",
        handle: "harbor_dev",
        displayName: "Harbor Dev",
      },
      sourcePlayUrl: `https://play.bigsmart.cc/g/${releaseId}`,
      sourcePublishedAt: "2026-12-06T10:00:00.000Z",
      entry: "index.html",
      artifactDigestHex: "c".repeat(64),
      fileCount: 2,
      totalBytes: 12_288,
      files: [
        {
          path: "index.html",
          bytes: 2048,
          sha256Hex: "d".repeat(64),
          contentType: "text/html; charset=utf-8",
          downloadUrl: `/api/v1/releases/${releaseId}/remix-bundle/files/index.html`,
        },
        {
          path: "game.js",
          bytes: 10_240,
          sha256Hex: "e".repeat(64),
          contentType: "text/javascript; charset=utf-8",
          downloadUrl: `/api/v1/releases/${releaseId}/remix-bundle/files/game.js`,
        },
      ],
      omittedPaths: ["debug.wasm"],
    };

    const tamperedManifest = {
      ...validManifest,
      files: [
        ...validManifest.files,
        {
          path: "../escape.sh",
          bytes: 128,
          sha256Hex: "f".repeat(64),
          contentType: "text/plain",
          downloadUrl: "https://evil.example/payload.sh",
        },
      ],
      fileCount: 3,
      totalBytes: 12_416,
    } as unknown as CloudRemixBundleManifest;

    const importDeferred = deferred<CloudDesktopImportRemixProjectResult>();
    const cloudFetchRemixBundle = vi
      .fn<NonNullable<PressMakeCloudDesktopBridge["cloudFetchRemixBundle"]>>()
      .mockResolvedValueOnce(tamperedManifest)
      .mockResolvedValueOnce(validManifest);
    const cloudImportRemixProject = vi.fn(() => importDeferred.promise);

    const h = setupHarness({
      bridge: {
        cloudFetchRemixBundle,
        cloudImportRemixProject,
      },
    });

    h.playerModal.open(card);
    await flushMicrotasks();

    const iframeBefore = h.playerModal.getActiveIframe();
    expect(iframeBefore).not.toBeNull();

    // 1. Click Remix -> tampered manifest is rejected safely
    const remixBtn = h.modalBackdrop.querySelector('[data-community-player-action="remix"]')!;
    expect(remixBtn).not.toBeNull();
    remixBtn.click();
    await flushMicrotasks();

    expect(cloudFetchRemixBundle).toHaveBeenCalledWith({ releaseId });
    const errEl = h.modalBackdrop.querySelector('[data-community-remix-error="true"]')!;
    expect(errEl).not.toBeNull();
    expect(errEl.textContent).toContain("未通过安全校验");
    expect(cloudImportRemixProject).not.toHaveBeenCalled();

    // 2. Retry fetches valid manifest and renders confirmation summary + omitted notice
    h.modalBackdrop.querySelector('[data-community-remix-action="retry"]')!.click();
    await flushMicrotasks();

    expect(h.modalBackdrop.querySelector('[data-community-remix-author="true"]')!.textContent).toContain(
      "@harbor_dev",
    );
    expect(h.modalBackdrop.querySelector('[data-community-remix-summary="true"]')!.textContent).toContain(
      "2",
    );
    expect(h.modalBackdrop.querySelector('[data-community-remix-omitted="true"]')!.textContent).toContain(
      "1",
    );

    const nameInput = h.modalBackdrop.querySelector('[data-community-remix-input="project-name"]')!;
    expect(nameInput.value).toBe("Lantern Harbor (Remix)");
    nameInput.value = "My Harbor Remix";
    nameInput.dispatchEvent("input");

    // 3. Confirm import -> streams live progress without reloading active game iframe
    h.modalBackdrop.querySelector('[data-community-remix-action="confirm-import"]')!.click();
    expect(cloudImportRemixProject).toHaveBeenCalledWith({
      remixOpId: "remix-op-1",
      releaseId,
      projectName: "My Harbor Remix",
    });

    // Foreign remixOpId event is ignored
    h.emitRemixProgress({
      remixOpId: "other-op-999",
      sourceReleaseId: releaseId,
      stage: "writing_project",
      completedFiles: 2,
      totalFiles: 2,
      downloadedBytes: 12_288,
      totalBytes: 12_288,
    });
    expect(h.modalBackdrop.querySelector('[data-community-remix-stage="writing_project"]')).toBeNull();

    // Matching remixOpId event updates progress bar and current file path in place
    h.emitRemixProgress({
      remixOpId: "remix-op-1",
      sourceReleaseId: releaseId,
      stage: "downloading_files",
      completedFiles: 1,
      totalFiles: 2,
      downloadedBytes: 6_144,
      totalBytes: 12_288,
      currentFilePath: "game.js",
    });

    const bar = h.modalBackdrop.querySelector('[data-community-remix-progress="bar"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("50");
    expect(h.modalBackdrop.querySelector('[data-community-remix-current-file="true"]')!.textContent).toBe(
      "game.js",
    );
    // Game iframe was NEVER disrupted or recreated during Remix download!
    expect(h.playerModal.getActiveIframe()).toBe(iframeBefore);

    // 4. Resolve import -> toast, closes modal (unloading iframe), invokes onRemixImported
    const importResult: CloudDesktopImportRemixProjectResult = {
      ok: true,
      projectId: "proj-remix-99",
      projectName: "My Harbor Remix",
      workspaceDir: "/tmp/projects/my-harbor-remix",
      engineId: "phaser-2d",
      importedFiles: 2,
      importedBytes: 12_288,
      skippedPaths: ["debug.wasm"],
      attribution: {
        schemaVersion: 1,
        remixedFromReleaseId: releaseId,
        remixedFromTitle: "Lantern Harbor",
        remixedFromAuthorHandle: "harbor_dev",
        remixedFromAuthorDisplayName: "Harbor Dev",
        remixedFromPlayUrl: `https://play.bigsmart.cc/g/${releaseId}`,
        sourceEngineId: "phaser-2d",
        sourceArtifactDigestHex: "c".repeat(64),
        importedAt: "2026-12-07T02:00:00.000Z",
        importedFileCount: 2,
        importedTotalBytes: 12_288,
      },
    };
    importDeferred.resolve(importResult);
    await flushMicrotasks();

    expect(h.playerModal.isOpen()).toBe(false);
    expect(h.playerModal.getActiveIframe()).toBeNull();
    expect(h.showToast).toHaveBeenCalled();
    expect(h.onRemixImported).toHaveBeenCalledWith(importResult, expect.objectContaining({ releaseId }));
  });

  // ============================================================================
  // Item 145 Tests: Instant Community Open, Zero Empty Flash, Parallel Auth & SWR
  // ============================================================================

  it("shows 8 borderless skeleton cards on cold first frame without ever flashing empty state", async () => {
    const storage = makeMemoryStorage();
    const feedDeferred = deferred<CloudFeedResponse>();
    const authDeferred = deferred<CloudDesktopAuthStatus>();

    const h = setupHarness({
      locale: "en-US",
      storage,
      bridge: {
        cloudGetAuthStatus: vi.fn(() => authDeferred.promise),
        cloudFetchFeed: vi.fn(() => feedDeferred.promise),
      },
    });

    // Synchronously right after open() — BEFORE any promise settles:
    h.gallery.open();
    expect(h.overlay.querySelector('[data-community-loading="true"]')).not.toBeNull();
    expect(h.overlay.querySelectorAll(".pm-community-skeleton-card")).toHaveLength(8);
    expect(h.overlay.querySelector('[data-community-state="empty"]')).toBeNull();
    expect(h.overlay.textContent).not.toContain("No community games yet");

    // Only after the network legitimately returns 0 items should Empty state render
    feedDeferred.resolve(makeFeedResponse([]));
    await flushMicrotasks();
    expect(h.overlay.querySelector('[data-community-loading="true"]')).toBeNull();
    expect(h.overlay.querySelector('[data-community-state="empty"]')).not.toBeNull();
    expect(h.overlay.textContent).toContain("No community games yet");

    authDeferred.resolve(makeSignedOutStatus());
    await flushMicrotasks();
  });

  it("fetches and renders public community cards immediately even when cloudGetAuthStatus hangs", async () => {
    const storage = makeMemoryStorage();
    const hangingAuth = deferred<CloudDesktopAuthStatus>();
    const fetchMock = vi.fn<NonNullable<PressMakeCloudDesktopBridge["cloudFetchFeed"]>>(async () =>
      makeFeedResponse([
        makeCard({ releaseId: "relfast000000001", title: "Parallel Skyway" }),
        makeCard({ releaseId: "relfast000000002", title: "Instant Harbor", engineId: "three-3d" }),
      ]),
    );

    const h = setupHarness({
      locale: "en-US",
      storage,
      bridge: {
        cloudGetAuthStatus: vi.fn(() => hangingAuth.promise),
        cloudFetchFeed: fetchMock,
      },
    });

    h.gallery.open();
    // cloudFetchFeed MUST be kicked off synchronously/immediately without awaiting hangingAuth!
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await flushMicrotasks();
    // Cards are already rendered while auth status is STILL pending!
    const cards = h.overlay.querySelectorAll(".pm-community-card");
    expect(cards).toHaveLength(2);
    expect(h.overlay.textContent).toContain("Parallel Skyway");
    expect(h.overlay.querySelector('[data-community-state="empty"]')).toBeNull();

    // When auth eventually resolves, account slot smoothly shows avatar without disrupting cards
    hangingAuth.resolve(makeSignedInStatus());
    await flushMicrotasks();
    expect(h.accountSlot.querySelector('[data-community-auth-status="signed-in"]')).not.toBeNull();
    expect(h.overlay.querySelectorAll(".pm-community-card")).toHaveLength(2);
  });

  it("hydrates localStorage SWR cache at 0ms, revalidates silently in background, and overwrites stale cache on empty response", async () => {
    const storage = makeMemoryStorage();
    const cachedCard = makeCard({
      releaseId: "relcache00000001",
      title: "Cached Sunset",
      likeCount: 10,
      viewerHasLiked: true, // MUST be stripped before persisting to public cache!
    });
    writeCachedCommunityPublicFeed([cachedCard], undefined, storage);

    // Verify viewerHasLiked was NEVER written to localStorage
    const persistedRaw = storage.getItem(COMMUNITY_FEED_CACHE_KEY)!;
    expect(persistedRaw).toBeTruthy();
    expect(persistedRaw).not.toContain("viewerHasLiked");

    const liveFeedDeferred = deferred<CloudFeedResponse>();
    const h = setupHarness({
      locale: "en-US",
      storage,
      bridge: {
        cloudFetchFeed: vi.fn(() => liveFeedDeferred.promise),
      },
    });

    // 0ms synchronous check: cached card renders immediately with NO skeleton & NO empty state!
    h.gallery.open();
    expect(h.overlay.querySelector('[data-community-loading="true"]')).toBeNull();
    expect(h.overlay.querySelector('[data-community-state="empty"]')).toBeNull();
    expect(h.overlay.querySelectorAll(".pm-community-card")).toHaveLength(1);
    expect(h.overlay.querySelector(".pm-community-card-title")?.textContent).toBe("Cached Sunset");
    // Private per-viewer like marker is NOT hydrated from public cache
    expect(h.overlay.querySelector('[data-community-action="card-like"]')?.getAttribute("aria-pressed")).toBe("false");

    // Background SWR response arrives -> seamlessly updates cards & persists newest version
    const freshCard = makeCard({
      releaseId: "relfresh00000002",
      title: "Fresh Morning Drift",
      likeCount: 42,
      viewerHasLiked: true,
    });
    liveFeedDeferred.resolve(makeFeedResponse([freshCard]));
    await flushMicrotasks();

    expect(h.overlay.querySelectorAll(".pm-community-card")).toHaveLength(1);
    expect(h.overlay.querySelector(".pm-community-card-title")?.textContent).toBe("Fresh Morning Drift");
    const refreshedCache = readCachedCommunityPublicFeed(undefined, storage);
    expect(refreshedCache.hit).toBe(true);
    if (refreshedCache.hit) {
      expect(refreshedCache.items.map((c) => c.releaseId)).toEqual(["relfresh00000002"]);
      expect(refreshedCache.items[0]?.viewerHasLiked).toBeUndefined();
    }

    // Confirmed empty live response MUST update cache to empty so deleted games never resurrect
    const h2 = setupHarness({
      locale: "en-US",
      storage,
      bridge: {
        cloudFetchFeed: vi.fn(async () => makeFeedResponse([])),
      },
    });
    h2.gallery.open();
    expect(h2.overlay.querySelector(".pm-community-card-title")?.textContent).toBe("Fresh Morning Drift");
    await flushMicrotasks();
    expect(h2.overlay.querySelector('[data-community-state="empty"]')).not.toBeNull();
    const emptiedCache = readCachedCommunityPublicFeed(undefined, storage);
    expect(emptiedCache.hit).toBe(true);
    if (emptiedCache.hit) {
      expect(emptiedCache.items).toEqual([]);
    }
  });

  it("pre-warms feed & auth via prefetch() without opening overlay or flashing Checking sign-in status, and attaches/throttles cleanly", async () => {
    const storage = makeMemoryStorage();
    const fetchMock = vi
      .fn<NonNullable<PressMakeCloudDesktopBridge["cloudFetchFeed"]>>()
      .mockResolvedValueOnce(
        makeFeedResponse([makeCard({ releaseId: "relpre0000000001", title: "Prefetched Odyssey" })]),
      )
      .mockResolvedValueOnce(
        makeFeedResponse([makeCard({ releaseId: "relpre0000000002", title: "Revalidated Odyssey" })]),
      );
    const authMock = vi.fn(async () => makeSignedInStatus());

    const h = setupHarness({
      locale: "en-US",
      storage,
      publicFeedRevalidateMs: 30_000,
      bridge: {
        cloudFetchFeed: fetchMock,
        cloudGetAuthStatus: authMock,
      },
    });

    // 1. prefetch() warms feed + auth silently while overlay stays hidden & closed
    h.gallery.prefetch();
    h.gallery.prefetch(); // idempotent while in-flight
    expect(h.gallery.isOpen()).toBe(false);
    expect(h.overlay.classList.contains("hidden")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(authMock).toHaveBeenCalledTimes(1);
    await flushMicrotasks();

    // 2. open() renders prefetched cards & signed-in avatar at 0ms WITHOUT flashing Checking sign-in status or skeleton
    h.gallery.open();
    expect(h.overlay.querySelector('[data-community-loading="true"]')).toBeNull();
    expect(h.overlay.querySelector('[data-community-state="empty"]')).toBeNull();
    expect(h.overlay.querySelector(".pm-community-card-title")?.textContent).toBe("Prefetched Odyssey");
    expect(h.accountSlot.querySelector('[data-community-auth-status="signed-in"]')).not.toBeNull();
    expect(h.accountSlot.textContent).not.toContain("Checking sign-in status");

    // Within 30s throttle window: no redundant cloudFetchFeed call!
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. Re-opening when signed out (cached memory authStatus) also NEVER flashes Checking sign-in status
    const signedOutAuthDeferred = deferred<CloudDesktopAuthStatus>();
    const signedOutAuthMock = vi
      .fn<NonNullable<PressMakeCloudDesktopBridge["cloudGetAuthStatus"]>>()
      .mockResolvedValueOnce(makeSignedOutStatus())
      .mockReturnValueOnce(signedOutAuthDeferred.promise);
    const hSignedOut = setupHarness({
      locale: "en-US",
      storage,
      publicFeedRevalidateMs: 0, // force SWR revalidation on open()
      bridge: {
        cloudGetAuthStatus: signedOutAuthMock,
        cloudFetchFeed: vi
          .fn<NonNullable<PressMakeCloudDesktopBridge["cloudFetchFeed"]>>()
          .mockResolvedValueOnce(
            makeFeedResponse([makeCard({ releaseId: "relpre0000000001", title: "Prefetched Odyssey" })]),
          )
          .mockResolvedValueOnce(
            makeFeedResponse([makeCard({ releaseId: "relpre0000000002", title: "Updated After Reopen" })]),
          ),
      },
    });
    hSignedOut.gallery.prefetch();
    await flushMicrotasks();
    hSignedOut.gallery.open();
    const signInBtn = hSignedOut.accountSlot.querySelector('[data-community-action="toggle-auth"]')!;
    expect(signInBtn).not.toBeNull();
    expect(signInBtn.disabled).toBe(false);
    expect(signInBtn.textContent).toBe("Sign In");
    expect(signInBtn.textContent).not.toContain("Checking sign-in status");
    expect(hSignedOut.overlay.querySelector(".pm-community-card-title")?.textContent).toBe("Prefetched Odyssey");
    await flushMicrotasks();
    expect(hSignedOut.overlay.querySelector(".pm-community-card-title")?.textContent).toBe("Updated After Reopen");
    signedOutAuthDeferred.resolve(makeSignedOutStatus());

    // 4. In-flight prefetch attaches cleanly when open() is called before prefetch resolves (no duplicate feed call!)
    const inFlightFeed = deferred<CloudFeedResponse>();
    const attachFetchMock = vi.fn(() => inFlightFeed.promise);
    const hAttach = setupHarness({
      locale: "en-US",
      storage: makeMemoryStorage(),
      bridge: {
        cloudFetchFeed: attachFetchMock,
      },
    });
    hAttach.gallery.prefetch();
    expect(attachFetchMock).toHaveBeenCalledTimes(1);
    hAttach.gallery.open();
    expect(hAttach.overlay.querySelector('[data-community-loading="true"]')).not.toBeNull();
    expect(attachFetchMock).toHaveBeenCalledTimes(1); // Attached to in-flight prefetch, NOT duplicated!
    inFlightFeed.resolve(
      makeFeedResponse([makeCard({ releaseId: "relattach0000001", title: "Attached Flight" })]),
    );
    await flushMicrotasks();
    expect(hAttach.overlay.querySelector(".pm-community-card-title")?.textContent).toBe("Attached Flight");
  });

  it("enforces privacy & security red lines: mine=true never touches public cache, isolates portalOrigin buckets, and purges corrupt/unsafe cache", async () => {
    const storage = makeMemoryStorage();
    const publicCard = makeCard({ releaseId: "relpubcache00001", title: "Public Square Card" });
    const privateCard = makeCard({ releaseId: "relprivmine00001", title: "Secret Unlisted Prototype" });

    const fetchMock = vi.fn<NonNullable<PressMakeCloudDesktopBridge["cloudFetchFeed"]>>(async (req) => {
      if (req?.mine) return makeFeedResponse([privateCard]);
      if (req?.sort === "views") {
        return makeFeedResponse([makeCard({ releaseId: "relviews00000001", title: "Views Only Card" })]);
      }
      return makeFeedResponse([publicCard]);
    });

    const h = setupHarness({ storage, bridge: { cloudFetchFeed: fetchMock } });
    h.gallery.open();
    await flushMicrotasks();

    // Switch to mine=true -> privateCard MUST NOT be written to public cache
    h.gallery.setMine(true);
    await flushMicrotasks();
    expect(h.gallery.getItems()[0]?.title).toBe("Secret Unlisted Prototype");
    const rawAfterMine = storage.getItem(COMMUNITY_FEED_CACHE_KEY)!;
    expect(rawAfterMine).toContain("relpubcache00001");
    expect(rawAfterMine).not.toContain("relprivmine00001");
    expect(rawAfterMine).not.toContain("Secret Unlisted Prototype");

    // Switch back to public & filtered sort="views" -> filtered result MUST NOT overwrite default public cache
    h.gallery.setMine(false);
    await flushMicrotasks();
    h.gallery.setSort("views");
    await flushMicrotasks();
    const rawAfterViews = storage.getItem(COMMUNITY_FEED_CACHE_KEY)!;
    expect(rawAfterViews).toContain("relpubcache00001");
    expect(rawAfterViews).not.toContain("relviews00000001");

    // Closing while mine=true and re-opening MUST NOT hydrate public cache into mine view
    h.gallery.setMine(true);
    await flushMicrotasks();
    h.gallery.close();
    const pendingMine = deferred<CloudFeedResponse>();
    fetchMock.mockReturnValueOnce(pendingMine.promise);
    h.gallery.open();
    expect(h.overlay.textContent).not.toContain("Public Square Card");
    expect(h.overlay.querySelector('[data-community-loading="true"]')).not.toBeNull();
    pendingMine.resolve(makeFeedResponse([privateCard]));
    await flushMicrotasks();

    // Portal origin bucketing isolates prod vs localhost
    const localOrigin = {
      portalOrigin: "http://localhost:8787",
      allowLocalhostHttp: true,
    };
    const localCard = makeCard({
      releaseId: "rellocal00000001",
      title: "Local Dev Build",
      playUrl: "http://localhost:8787/g/rellocal00000001",
      coverUrl: "http://localhost:8787/cdn/covers/rellocal00000001.webp",
    });
    writeCachedCommunityPublicFeed([localCard], localOrigin, storage);
    const prodRead = readCachedCommunityPublicFeed(undefined, storage);
    const localRead = readCachedCommunityPublicFeed(localOrigin, storage);
    expect(prodRead.hit && prodRead.items.map((c) => c.releaseId)).toEqual(["relpubcache00001"]);
    expect(localRead.hit && localRead.items.map((c) => c.releaseId)).toEqual(["rellocal00000001"]);

    // Corrupt / unsafe coverUrl in localStorage is rejected AND purged immediately
    storage.setItem(
      COMMUNITY_FEED_CACHE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        buckets: {
          "https://play.bigsmart.cc": {
            savedAt: Date.now(),
            items: [
              {
                ...publicCard,
                coverUrl: "https://evil.example/tracker.png",
              },
            ],
          },
        },
      }),
    );
    expect(readCachedCommunityPublicFeed(undefined, storage)).toEqual({ hit: false });
    expect(storage.getItem(COMMUNITY_FEED_CACHE_KEY)).toBeNull();

    // Malformed JSON is also ignored and removed cleanly
    storage.setItem(COMMUNITY_FEED_CACHE_KEY, "{not-valid-json");
    expect(readCachedCommunityPublicFeed(undefined, storage)).toEqual({ hit: false });
    expect(storage.getItem(COMMUNITY_FEED_CACHE_KEY)).toBeNull();
  });

  it("schedules idle communityGallery.prefetch() in main.ts only after init finishes and cleans up on beforeunload", () => {
    const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
    expect(main).toContain("scheduleCommunityIdlePrefetch()");
    expect(main).toContain("cancelScheduledCommunityPrefetch()");
    expect(main).toContain("communityGallery.prefetch()");
    expect(main).toMatch(/requestIdleCallback/);
    // Ensure prefetch is scheduled strictly AFTER resolveInitReady() (never on critical cold-boot path)
    const initReadyIdx = main.indexOf("resolveInitReady();");
    const scheduleCallIdx = main.indexOf("scheduleCommunityIdlePrefetch();", initReadyIdx);
    expect(initReadyIdx).toBeGreaterThan(-1);
    expect(scheduleCallIdx).toBeGreaterThan(initReadyIdx);
  });
});
