import {
  CLOUD_LIMITS,
  DEFAULT_PORTAL_ORIGIN,
  DEFAULT_SANDBOX_HOST_PATTERN,
  type CloudAuthProvider,
  type CloudBeginBrowserLoginResult,
  type CloudCommunityReleaseCard,
  type CloudDesktopAuthStatus,
  type CloudDesktopFetchFeedRequest,
  type CloudDesktopPortalOriginInfo,
  type CloudFeedPrimarySort,
  type CloudFeedResponse,
  type CloudFeedTimeRange,
  type CloudOriginConfigInput,
  type CloudSupportedEngineId,
  type PressMakeCloudDesktopBridge,
} from "@pressmake/cloud-contract";
import type { I18nKey, I18nParams } from "../i18n.js";
import {
  readCachedCommunityPublicFeed,
  writeCachedCommunityPublicFeed,
  type CommunityFeedCacheStorage,
} from "./community-feed-cache.js";
import {
  createEyeIcon,
  createHeartIcon,
  createRemixForkIcon,
  createSvgIcon,
  formatCompactCount,
  getAuthorInitial,
  isSafeDesktopCoverImageSrc,
  isUnauthorizedCloudError,
  lockCommunityLike,
  type CloudCommunityEngagementPatch,
} from "./community-player-modal.js";

const DEFAULT_PUBLIC_FEED_REVALIDATE_MS = 30_000;

export interface CloudCommunityGalleryViewOptions {
  readonly container: HTMLElement | null;
  readonly accountSlot?: HTMLElement | null;
  readonly bridge: Partial<PressMakeCloudDesktopBridge>;
  readonly t: (key: I18nKey, params?: I18nParams) => string;
  readonly onSelectCard?: (card: CloudCommunityReleaseCard) => void;
  readonly onClose?: () => void;
  readonly onPortalOriginResolved?: (info: CloudDesktopPortalOriginInfo) => void;
  readonly onCardEngagementUpdated?: (
    releaseId: string,
    patch: CloudCommunityEngagementPatch,
  ) => void;
  readonly showToast?: (message: string, durationMs?: number) => void;
  readonly openExternalUrl?: (url: string) => Promise<void> | void;
  readonly searchDebounceMs?: number;
  readonly storage?: CommunityFeedCacheStorage | null;
  readonly publicFeedRevalidateMs?: number;
}

export interface CloudCommunityGalleryStateSnapshot {
  readonly open: boolean;
  readonly sort: CloudFeedPrimarySort;
  readonly range: CloudFeedTimeRange;
  readonly engineId: CloudSupportedEngineId | null;
  readonly tag: string | null;
  readonly q: string;
  readonly mine: boolean;
  readonly itemCount: number;
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly signedIn: boolean;
}

interface PendingBrowserLogin {
  readonly provider: CloudAuthProvider;
  readonly result: CloudBeginBrowserLoginResult;
}

type OpenFilterMenu = "range" | "engine" | null;

function errorToMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string") return err;
  return String(err ?? "");
}

function extractPortalHost(rawOrigin: string | null | undefined): string {
  try {
    return new URL(rawOrigin || DEFAULT_PORTAL_ORIGIN).host;
  } catch {
    return "play.bigsmart.cc";
  }
}

function createChevronDownIcon(size = 12): Element {
  return createSvgIcon({
    size,
    strokeWidth: "1.7",
    paths: [{ tag: "polyline", attrs: { points: "6 9 12 15 18 9" } }],
  });
}

function createCheckIcon(size = 12): Element {
  return createSvgIcon({
    size,
    strokeWidth: "2",
    paths: [{ tag: "polyline", attrs: { points: "20 6 9 17 4 12" } }],
  });
}

export class CloudCommunityGalleryView {
  private opened = false;
  private disposed = false;
  private shellMounted = false;

  // Generation counters (strict async fencing)
  private feedSeq = 0;
  private authSeq = 0;
  private originSeq = 0;

  // Query state
  private sort: CloudFeedPrimarySort = "latest";
  private range: CloudFeedTimeRange = "all";
  private engineId: CloudSupportedEngineId | null = null;
  private tag: string | null = null;
  private searchDraft = "";
  private appliedSearch = "";
  private mine = false;

  // Feed data state
  private items: CloudCommunityReleaseCard[] = [];
  private nextCursor: string | null = null;
  private loading = false;
  private loadingMore = false;
  private loadError = "";
  private hasLoadedOnce = false;
  private lastPublicFeedFetchedAtMs = 0;
  private hydratedCachePortalOrigin: string | null = null;
  private inFlightPrefetchFeed: Promise<CloudFeedResponse> | null = null;

  // Auth, popovers & portal origin state
  private authStatus: CloudDesktopAuthStatus | null = null;
  private authLoading = false;
  private authBusy = false;
  private authDrawerOpen = false;
  private authError = "";
  private pendingLogin: PendingBrowserLogin | null = null;
  private manualCodeOpen = false;
  private manualCodeDraft = "";
  private originInfo: CloudDesktopPortalOriginInfo | null = null;
  private inFlightAuthRefresh: {
    readonly seq: number;
    readonly promise: Promise<CloudDesktopAuthStatus | null>;
  } | null = null;
  private inFlightOriginRefresh: Promise<CloudDesktopPortalOriginInfo | null> | null = null;
  private acctPopoverOpen = false;
  private openFilterMenu: OpenFilterMenu = null;

  // Optimistic like tracking
  private readonly likeInFlight = new Set<string>();

  // Debounce timer
  private searchTimer: ReturnType<typeof setTimeout> | null = null;

  // Persistent DOM slots inside container (keeps search input & IME focus intact)
  private toolbarLeftEl: HTMLElement | null = null;
  private searchInputEl: HTMLInputElement | null = null;
  private searchKbdEl: HTMLElement | null = null;
  private searchClearBtnEl: HTMLButtonElement | null = null;
  private standaloneAccountHostEl: HTMLElement | null = null;
  private authBannerHostEl: HTMLElement | null = null;
  private contentHostEl: HTMLElement | null = null;

  private readonly onDocumentClick: (ev: Event) => void;

  constructor(private readonly opts: CloudCommunityGalleryViewOptions) {
    this.onDocumentClick = (ev: Event) => {
      if (!this.opened) return;
      if (!this.acctPopoverOpen && this.openFilterMenu === null) return;
      const target = ev.target as Node | null;
      const accountHost = this.getAccountHost();
      const insideAccount = Boolean(
        target && accountHost && typeof accountHost.contains === "function" && accountHost.contains(target),
      );
      const insideToolbar = Boolean(
        target &&
          this.toolbarLeftEl &&
          typeof this.toolbarLeftEl.contains === "function" &&
          this.toolbarLeftEl.contains(target),
      );
      let changed = false;
      if (this.acctPopoverOpen && !insideAccount) {
        this.acctPopoverOpen = false;
        changed = true;
      }
      if (this.openFilterMenu !== null && !insideToolbar) {
        this.openFilterMenu = null;
        changed = true;
      }
      if (changed) {
        this.renderAccountSlot();
        this.renderToolbar();
      }
    };
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("click", this.onDocumentClick);
    }
  }

  isOpen(): boolean {
    return this.opened;
  }

  isSignedIn(): boolean {
    return Boolean(this.authStatus?.signedIn);
  }

  getItems(): readonly CloudCommunityReleaseCard[] {
    return this.items;
  }

  getState(): CloudCommunityGalleryStateSnapshot {
    return {
      open: this.opened,
      sort: this.sort,
      range: this.range,
      engineId: this.engineId,
      tag: this.tag,
      q: this.appliedSearch,
      mine: this.mine,
      itemCount: this.items.length,
      hasMore: this.nextCursor !== null,
      loading: this.loading,
      signedIn: this.isSignedIn(),
    };
  }

  /**
   * Silently pre-warms the default public community feed, portal origin policy, and memory auth status
   * during app idle without opening the overlay, touching focus/DOM, or surfacing errors/toasts.
   * Safe to call multiple times (idempotent & throttled).
   */
  prefetch(): void {
    if (this.disposed || this.opened || !this.isDefaultPublicQuery()) return;

    // 1. Synchronously hydrate public SWR cache if memory is empty
    if (this.items.length === 0) {
      this.hydrateDefaultPublicFeedFromCache();
    }

    // 2. Resolve portal origin once in background
    if (!this.originInfo) {
      void this.refreshPortalOrigin();
    }

    // 3. Silently warm auth status in memory (never flashes loading / error)
    if (
      this.authStatus === null &&
      !this.authBusy &&
      typeof this.opts.bridge.cloudGetAuthStatus === "function"
    ) {
      void this.refreshAuthStatus({ silent: true });
    }

    // 4. Silently pre-warm default public feed if not already fresh or in-flight
    if (
      typeof this.opts.bridge.cloudFetchFeed !== "function" ||
      this.inFlightPrefetchFeed !== null
    ) {
      return;
    }
    const revalidateMs = this.getPublicFeedRevalidateMs();
    if (
      this.hasLoadedOnce &&
      this.items.length > 0 &&
      this.lastPublicFeedFetchedAtMs > 0 &&
      Date.now() - this.lastPublicFeedFetchedAtMs < revalidateMs
    ) {
      return;
    }

    const req: CloudDesktopFetchFeedRequest = {
      sort: "latest",
      range: "all",
      limit: CLOUD_LIMITS.defaultFeedPageSize,
    };
    let promise: Promise<CloudFeedResponse>;
    try {
      promise = this.opts.bridge.cloudFetchFeed(req);
    } catch {
      return;
    }
    this.inFlightPrefetchFeed = promise;
    void promise.then(
      (res) => {
        if (this.inFlightPrefetchFeed === promise) {
          this.inFlightPrefetchFeed = null;
        }
        if (this.disposed) return;
        // If open() attached to this in-flight promise, attachToInFlightPrefetch owns state/render.
        if (!this.opened && this.isDefaultPublicQuery()) {
          this.hasLoadedOnce = true;
          this.items = [...res.items];
          this.nextCursor = res.nextCursor;
          this.loadError = "";
          this.lastPublicFeedFetchedAtMs = Date.now();
          this.hydratedCachePortalOrigin = null;
          this.persistDefaultPublicFeedToCache(this.items);
        }
      },
      () => {
        if (this.inFlightPrefetchFeed === promise) {
          this.inFlightPrefetchFeed = null;
        }
        // Swallow silently during background prefetch (no toast, no error banner).
      },
    );
  }

  open(): void {
    const container = this.opts.container;
    if (!container || this.disposed) return;
    this.opened = true;
    this.acctPopoverOpen = false;
    this.openFilterMenu = null;
    container.classList.remove("hidden");
    container.setAttribute("aria-hidden", "false");
    this.ensureShellDom();

    // Synchronously hydrate default public square from localStorage SWR cache (0ms cards!)
    if (this.items.length === 0 && this.isDefaultPublicQuery()) {
      this.hydrateDefaultPublicFeedFromCache();
    }

    // Enter skeleton loading state BEFORE the very first render whenever no cards are cached yet
    // and a feed request is about to run — guarantees zero "No community games yet / Retry" flash!
    const canFetchFeed = typeof this.opts.bridge.cloudFetchFeed === "function";
    const blockedBySignedOutMine = this.mine && !this.isSignedIn();
    if (canFetchFeed && !blockedBySignedOutMine && this.items.length === 0) {
      this.loading = true;
      this.loadError = "";
    } else if (this.items.length > 0) {
      this.loading = false;
      this.loadError = "";
    }

    this.render();
    void this.refreshPortalOrigin();
    void this.openAndSync();
  }

  close(): void {
    this.clearSearchTimer();
    this.feedSeq += 1;
    this.loading = false;
    this.loadingMore = false;
    this.acctPopoverOpen = false;
    this.openFilterMenu = null;
    if (this.mine) {
      this.items = [];
      this.nextCursor = null;
    }
    const wasOpen = this.opened;
    this.opened = false;
    const container = this.opts.container;
    if (container) {
      container.classList.add("hidden");
      container.setAttribute("aria-hidden", "true");
    }
    this.renderAccountSlot();
    if (wasOpen) {
      this.opts.onClose?.();
    }
  }

  /** Closes any open account or filter dropdown popover; returns true if one was dismissed. */
  closeActivePopovers(): boolean {
    let closed = false;
    if (this.acctPopoverOpen) {
      this.acctPopoverOpen = false;
      closed = true;
    }
    if (this.openFilterMenu !== null) {
      this.openFilterMenu = null;
      closed = true;
    }
    if (closed) {
      this.renderAccountSlot();
      this.renderToolbar();
    }
    return closed;
  }

  focusSearch(): void {
    this.searchInputEl?.focus?.();
    this.searchInputEl?.select?.();
  }

  focusCard(releaseId: string): boolean {
    const cards = this.contentHostEl?.querySelectorAll<HTMLElement>(".pm-community-card");
    const card = cards && Array.from(cards).find((node) => node.dataset.releaseId === releaseId);
    card?.focus();
    return Boolean(card);
  }

  setSort(nextSort: CloudFeedPrimarySort): void {
    if (this.sort === nextSort) return;
    this.sort = nextSort;
    this.openFilterMenu = null;
    this.renderToolbar();
    void this.fetchFeed({ reset: true });
  }

  setRange(nextRange: CloudFeedTimeRange): void {
    this.openFilterMenu = null;
    if (this.range === nextRange) {
      this.renderToolbar();
      return;
    }
    this.range = nextRange;
    this.renderToolbar();
    void this.fetchFeed({ reset: true });
  }

  setEngine(nextEngine: CloudSupportedEngineId | null): void {
    this.openFilterMenu = null;
    if (this.engineId === nextEngine) {
      this.renderToolbar();
      return;
    }
    this.engineId = nextEngine;
    this.renderToolbar();
    void this.fetchFeed({ reset: true });
  }

  setTag(nextTag: string | null): void {
    const normalized = nextTag?.trim() || null;
    if (this.tag === normalized) return;
    this.tag = normalized;
    this.renderToolbar();
    void this.fetchFeed({ reset: true });
  }

  setMine(nextMine: boolean): void {
    this.acctPopoverOpen = false;
    if (this.mine === nextMine) {
      this.renderAccountSlot();
      return;
    }
    this.mine = nextMine;
    this.items = [];
    this.nextCursor = null;
    this.loadError = "";
    this.renderAccountSlot();
    this.renderToolbar();
    if (this.mine && !this.isSignedIn()) {
      this.feedSeq += 1;
      this.items = [];
      this.nextCursor = null;
      this.loading = false;
      this.loadingMore = false;
      this.renderContent();
      if (this.authStatus === null && typeof this.opts.bridge.cloudGetAuthStatus === "function") {
        void this.refreshAuthStatus().then((status) => {
          if (this.opened && this.mine && status?.signedIn) {
            void this.fetchFeed({ reset: true });
          }
        });
      }
      return;
    }
    void this.fetchFeed({ reset: true });
  }

  setSearchQuery(rawQuery: string, immediate = false): void {
    const normalized = rawQuery.slice(0, CLOUD_LIMITS.maxSearchQueryLength);
    this.searchDraft = normalized;
    if (this.searchInputEl && this.searchInputEl.value !== normalized) {
      this.searchInputEl.value = normalized;
    }
    this.syncSearchClearButton();
    this.clearSearchTimer();

    if (immediate) {
      const trimmed = normalized.trim();
      if (trimmed !== this.appliedSearch || !this.hasLoadedOnce) {
        this.appliedSearch = trimmed;
        void this.fetchFeed({ reset: true });
      }
      return;
    }

    const delay = this.opts.searchDebounceMs ?? 260;
    if (delay <= 0) {
      this.appliedSearch = normalized.trim();
      void this.fetchFeed({ reset: true });
      return;
    }
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      if (!this.opened) return;
      const trimmed = this.searchDraft.trim();
      if (trimmed !== this.appliedSearch) {
        this.appliedSearch = trimmed;
        void this.fetchFeed({ reset: true });
      }
    }, delay);
  }

  openAuthPrompt(): void {
    this.acctPopoverOpen = false;
    this.openFilterMenu = null;
    this.authDrawerOpen = true;
    this.authError = "";
    this.renderAccountSlot();
    this.renderAuthBanner();
  }

  async logout(): Promise<void> {
    if (this.authBusy || typeof this.opts.bridge.cloudLogout !== "function") return;
    const seq = ++this.authSeq;
    this.inFlightAuthRefresh = null;
    this.authBusy = true;
    this.acctPopoverOpen = false;
    this.authError = "";
    this.renderAccountSlot();
    try {
      await this.opts.bridge.cloudLogout();
      if (seq !== this.authSeq) return;
      this.authStatus = {
        signedIn: false,
        portalOrigin: this.authStatus?.portalOrigin ?? this.originInfo?.portalOrigin ?? DEFAULT_PORTAL_ORIGIN,
        user: null,
        quotas: null,
        expiresAt: null,
      };
      this.lastPublicFeedFetchedAtMs = 0;
      this.pendingLogin = null;
      this.manualCodeOpen = false;
      this.manualCodeDraft = "";
      this.authDrawerOpen = false;
      if (this.mine) {
        this.mine = false;
        this.items = [];
        this.nextCursor = null;
      } else if (this.items.length > 0) {
        // Strip viewer-specific like markers immediately upon sign-out
        this.items = this.items.map((item) =>
          item.viewerHasLiked ? { ...item, viewerHasLiked: false } : item,
        );
      }
      this.opts.showToast?.(this.opts.t("pmCommunity.auth.signedOutToast"), 2400);
      if (this.opened) {
        void this.fetchFeed({ reset: true });
      }
    } catch (err) {
      if (seq !== this.authSeq) return;
      this.authError = this.opts.t("pmCloud.auth.error", { error: errorToMessage(err) });
    } finally {
      if (seq === this.authSeq) {
        this.authBusy = false;
        this.renderAccountSlot();
        this.renderToolbar();
        this.renderAuthBanner();
      }
    }
  }

  async refresh(): Promise<void> {
    if (this.mine) {
      await this.refreshAuthStatus({ silent: this.authStatus !== null });
      if (!this.opened) return;
      if (this.mine && !this.isSignedIn()) {
        this.items = [];
        this.nextCursor = null;
        this.loading = false;
        this.renderContent();
        return;
      }
      await this.fetchFeed({ reset: true });
      return;
    }
    // Public square: refresh auth and feed in parallel so Retry / Refresh is never blocked by auth.
    const authTask = this.refreshAuthStatus({ silent: this.authStatus !== null });
    const feedTask = this.fetchFeed({ reset: true });
    await Promise.all([authTask, feedTask]);
  }

  async loadMore(): Promise<void> {
    if (!this.nextCursor || this.loading || this.loadingMore) return;
    await this.fetchFeed({ reset: false });
  }

  applyEngagementPatch(releaseId: string, patch: CloudCommunityEngagementPatch): void {
    let changed = false;
    this.items = this.items.map((item) => {
      if (item.releaseId !== releaseId) return item;
      changed = true;
      return {
        ...item,
        ...(patch.viewCount !== undefined ? { viewCount: patch.viewCount } : {}),
        ...(patch.likeCount !== undefined ? { likeCount: patch.likeCount } : {}),
        ...(patch.viewerHasLiked !== undefined ? { viewerHasLiked: patch.viewerHasLiked } : {}),
      };
    });
    if (changed) {
      if (this.isDefaultPublicQuery() && this.hasLoadedOnce && this.items.length > 0) {
        this.persistDefaultPublicFeedToCache(this.items);
      }
      if (this.opened) {
        this.renderContent();
      }
    }
  }

  render(): void {
    if (!this.opts.container) return;
    this.ensureShellDom();
    const t = this.opts.t;
    if (this.searchInputEl) {
      this.searchInputEl.placeholder = t("pmCommunity.search.placeholder");
      this.searchInputEl.setAttribute("aria-label", t("pmCommunity.search.aria"));
      if (this.searchInputEl.value !== this.searchDraft) {
        this.searchInputEl.value = this.searchDraft;
      }
    }
    this.syncSearchClearButton();
    this.renderAccountSlot();
    this.renderToolbar();
    this.renderAuthBanner();
    this.renderContent();
  }

  dispose(): void {
    this.clearSearchTimer();
    this.disposed = true;
    this.feedSeq += 1;
    this.authSeq += 1;
    this.originSeq += 1;
    this.inFlightPrefetchFeed = null;
    this.inFlightAuthRefresh = null;
    this.inFlightOriginRefresh = null;
    this.opened = false;
    this.shellMounted = false;
    this.acctPopoverOpen = false;
    this.openFilterMenu = null;
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("click", this.onDocumentClick);
    }
    this.opts.accountSlot?.replaceChildren();
    this.opts.container?.replaceChildren();
  }

  // ============================================================================
  // Async Data & Auth Orchestration (Generation-Fenced)
  // ============================================================================

  private getAccountHost(): HTMLElement | null {
    return this.opts.accountSlot ?? this.standaloneAccountHostEl;
  }

  private getPublicFeedRevalidateMs(): number {
    const raw = this.opts.publicFeedRevalidateMs;
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
      return raw;
    }
    return DEFAULT_PUBLIC_FEED_REVALIDATE_MS;
  }

  private isDefaultPublicQuery(): boolean {
    return (
      !this.mine &&
      this.sort === "latest" &&
      this.range === "all" &&
      this.engineId === null &&
      this.tag === null &&
      this.appliedSearch === ""
    );
  }

  private getEffectivePortalOrigin(): string {
    return this.originInfo?.portalOrigin ?? DEFAULT_PORTAL_ORIGIN;
  }

  private getOriginConfig(): CloudOriginConfigInput {
    return this.originInfo
      ? {
          portalOrigin: this.originInfo.portalOrigin,
          sandboxHostPattern: this.originInfo.sandboxHostPattern,
          allowLocalhostHttp: this.originInfo.allowLocalhostHttp,
        }
      : {
          portalOrigin: DEFAULT_PORTAL_ORIGIN,
          sandboxHostPattern: DEFAULT_SANDBOX_HOST_PATTERN,
          allowLocalhostHttp: false,
        };
  }

  private hydrateDefaultPublicFeedFromCache(): boolean {
    if (!this.isDefaultPublicQuery() || this.items.length > 0) return false;
    const cached = readCachedCommunityPublicFeed(this.getOriginConfig(), this.opts.storage);
    if (!cached.hit || cached.items.length === 0) return false;
    this.items = [...cached.items];
    this.nextCursor = null;
    this.loadError = "";
    this.hydratedCachePortalOrigin = this.getEffectivePortalOrigin();
    return true;
  }

  private persistDefaultPublicFeedToCache(items: readonly CloudCommunityReleaseCard[]): void {
    if (!this.isDefaultPublicQuery() || this.mine) return;
    writeCachedCommunityPublicFeed(items, this.getOriginConfig(), this.opts.storage);
  }

  private areCardsVisuallyEqual(
    prev: readonly CloudCommunityReleaseCard[],
    next: readonly CloudCommunityReleaseCard[],
  ): boolean {
    if (prev.length !== next.length) return false;
    for (let i = 0; i < prev.length; i++) {
      const a = prev[i]!;
      const b = next[i]!;
      if (
        a.releaseId !== b.releaseId ||
        a.title !== b.title ||
        a.description !== b.description ||
        a.engineId !== b.engineId ||
        a.playUrl !== b.playUrl ||
        a.coverUrl !== b.coverUrl ||
        a.projectSlug !== b.projectSlug ||
        a.projectUrl !== b.projectUrl ||
        a.viewCount !== b.viewCount ||
        a.likeCount !== b.likeCount ||
        Boolean(a.viewerHasLiked) !== Boolean(b.viewerHasLiked) ||
        a.allowRemix !== b.allowRemix ||
        a.remixedFromAuthorHandle !== b.remixedFromAuthorHandle ||
        a.remixedFromTitle !== b.remixedFromTitle ||
        a.author.id !== b.author.id ||
        a.author.handle !== b.author.handle ||
        a.author.displayName !== b.author.displayName ||
        a.author.avatarUrl !== b.author.avatarUrl ||
        a.authorAvatarUrl !== b.authorAvatarUrl ||
        a.tags.length !== b.tags.length
      ) {
        return false;
      }
      for (let j = 0; j < a.tags.length; j++) {
        if (a.tags[j] !== b.tags[j]) return false;
      }
    }
    return true;
  }

  private async attachToInFlightPrefetch(promise: Promise<CloudFeedResponse>): Promise<void> {
    const seq = ++this.feedSeq;
    const hadItems = this.items.length > 0;
    const prevItems = this.items;
    const prevCursor = this.nextCursor;
    const prevError = this.loadError;
    const wasLoading = this.loading;
    if (!hadItems) {
      this.loading = true;
      this.loadingMore = false;
      this.loadError = "";
      this.renderContent();
    }
    try {
      const res = await promise;
      if (seq !== this.feedSeq || !this.opened || !this.isDefaultPublicQuery()) return;
      this.hasLoadedOnce = true;
      this.items = [...res.items];
      this.nextCursor = res.nextCursor;
      this.loadError = "";
      this.lastPublicFeedFetchedAtMs = Date.now();
      this.hydratedCachePortalOrigin = null;
      this.persistDefaultPublicFeedToCache(this.items);
      this.loading = false;
      this.loadingMore = false;
      if (
        !hadItems ||
        wasLoading ||
        prevError !== "" ||
        prevCursor !== this.nextCursor ||
        !this.areCardsVisuallyEqual(prevItems, this.items)
      ) {
        this.renderContent();
      }
    } catch (err) {
      if (seq !== this.feedSeq || !this.opened) return;
      this.loading = false;
      this.loadingMore = false;
      if (this.items.length === 0) {
        this.loadError = this.opts.t("pmCommunity.error.loadFailed", {
          error: errorToMessage(err),
        });
        this.renderContent();
      }
    }
  }

  private async openAndSync(): Promise<void> {
    const hasAuthBridge = typeof this.opts.bridge.cloudGetAuthStatus === "function";

    // "My Releases" requires confirmed sign-in before calling mine=true feed.
    if (this.mine) {
      if (!this.isSignedIn()) {
        if (hasAuthBridge) {
          await this.refreshAuthStatus({ silent: this.authStatus !== null });
          if (!this.opened || !this.mine) return;
        }
        if (!this.isSignedIn()) {
          this.items = [];
          this.nextCursor = null;
          this.loading = false;
          this.renderContent();
          return;
        }
        await this.fetchFeed({ reset: true });
        return;
      }
      if (hasAuthBridge) {
        void this.refreshAuthStatus({ silent: true });
      }
      await this.fetchFeed({ reset: true });
      return;
    }

    // Public community square (!this.mine): NEVER serialize feed behind auth check!
    // Fire auth status check (silent when cached in memory) in parallel with feed hydration/SWR.
    if (hasAuthBridge) {
      void this.refreshAuthStatus({ silent: this.authStatus !== null });
    }

    if (this.isDefaultPublicQuery() && this.inFlightPrefetchFeed !== null) {
      await this.attachToInFlightPrefetch(this.inFlightPrefetchFeed);
      return;
    }

    const revalidateMs = this.getPublicFeedRevalidateMs();
    const isFreshMemoryDefaultPublic =
      this.isDefaultPublicQuery() &&
      this.hasLoadedOnce &&
      this.items.length > 0 &&
      this.lastPublicFeedFetchedAtMs > 0 &&
      Date.now() - this.lastPublicFeedFetchedAtMs < revalidateMs;
    if (isFreshMemoryDefaultPublic) {
      if (this.loading) {
        this.loading = false;
        this.renderContent();
      }
      return;
    }

    await this.fetchFeed({ reset: true, background: this.items.length > 0 });
  }

  private async refreshPortalOrigin(): Promise<void> {
    if (this.originInfo || typeof this.opts.bridge.cloudGetPortalOrigin !== "function") return;
    if (this.inFlightOriginRefresh) {
      await this.inFlightOriginRefresh;
      return;
    }
    const seq = ++this.originSeq;
    const task = (async (): Promise<CloudDesktopPortalOriginInfo | null> => {
      try {
        const info = await this.opts.bridge.cloudGetPortalOrigin!();
        if (seq !== this.originSeq || this.disposed || !info) return null;
        const prevConfig = this.getOriginConfig();
        this.originInfo = info;
        this.opts.onPortalOriginResolved?.(info);

        const originChanged =
          prevConfig.portalOrigin !== info.portalOrigin ||
          prevConfig.sandboxHostPattern !== info.sandboxHostPattern ||
          prevConfig.allowLocalhostHttp !== info.allowLocalhostHttp;
        if (originChanged) {
          // If localStorage cache was hydrated under default origin before custom origin resolved,
          // clear cross-origin entries and re-hydrate from the resolved portal origin bucket.
          if (
            this.hydratedCachePortalOrigin !== null &&
            this.hydratedCachePortalOrigin !== info.portalOrigin &&
            !this.hasLoadedOnce &&
            this.isDefaultPublicQuery()
          ) {
            this.items = [];
            this.nextCursor = null;
            this.hydratedCachePortalOrigin = null;
            this.hydrateDefaultPublicFeedFromCache();
            if (this.opened && this.items.length === 0 && typeof this.opts.bridge.cloudFetchFeed === "function") {
              this.loading = true;
            }
          } else if (this.hasLoadedOnce && this.isDefaultPublicQuery() && !this.mine) {
            this.persistDefaultPublicFeedToCache(this.items);
          }

          if (this.opened) {
            this.renderAccountSlot();
            this.renderContent();
          }
        }
        return info;
      } catch {
        // Keep default origin policy fallback
        return null;
      }
    })();
    this.inFlightOriginRefresh = task;
    try {
      await task;
    } finally {
      if (this.inFlightOriginRefresh === task) {
        this.inFlightOriginRefresh = null;
      }
    }
  }

  async refreshAuthStatus(opts?: { readonly silent?: boolean }): Promise<CloudDesktopAuthStatus | null> {
    if (this.authBusy) return this.authStatus;
    if (typeof this.opts.bridge.cloudGetAuthStatus !== "function") {
      return null;
    }
    const silent = Boolean(opts?.silent || this.authStatus !== null);

    // Coalesce concurrent in-flight auth checks (e.g., prefetch overlapping with open())
    if (this.inFlightAuthRefresh && this.inFlightAuthRefresh.seq === this.authSeq) {
      if (!silent && !this.authLoading) {
        this.authLoading = true;
        if (this.opened) {
          this.renderAccountSlot();
          this.renderAuthBanner();
        }
      }
      return this.inFlightAuthRefresh.promise;
    }

    const seq = ++this.authSeq;
    if (!silent) {
      this.authLoading = true;
      this.authError = "";
      if (this.opened) {
        this.renderAccountSlot();
        this.renderAuthBanner();
      }
    }

    const promise = (async (): Promise<CloudDesktopAuthStatus | null> => {
      try {
        const status = await this.opts.bridge.cloudGetAuthStatus!();
        if (seq !== this.authSeq || this.disposed) return null;
        const prevUserId = this.authStatus?.user?.id;
        const nextUserId = status.user?.id;
        if (prevUserId !== nextUserId) {
          this.lastPublicFeedFetchedAtMs = 0;
          if (this.mine) {
            this.feedSeq += 1;
            this.items = [];
            this.nextCursor = null;
            this.loading = false;
            this.loadingMore = false;
          }
        }
        this.authStatus = status;
        if (status.signedIn) {
          this.pendingLogin = null;
          this.manualCodeOpen = false;
          this.manualCodeDraft = "";
          this.authDrawerOpen = false;
        }
        return status;
      } catch (err) {
        if (seq !== this.authSeq || this.disposed) return null;
        if (!silent) {
          this.authError = this.opts.t("pmCloud.auth.error", { error: errorToMessage(err) });
        }
        return null;
      } finally {
        if (this.inFlightAuthRefresh?.seq === seq) {
          this.inFlightAuthRefresh = null;
        }
        if (seq === this.authSeq && !this.disposed) {
          this.authLoading = false;
          if (this.opened) {
            this.renderAccountSlot();
            this.renderAuthBanner();
            if (this.mine) this.renderContent();
          }
        }
      }
    })();

    this.inFlightAuthRefresh = { seq, promise };
    return promise;
  }

  async startBrowserLogin(provider: CloudAuthProvider): Promise<CloudBeginBrowserLoginResult | null> {
    if (this.authBusy || typeof this.opts.bridge.cloudBeginBrowserLogin !== "function") return null;
    const seq = ++this.authSeq;
    this.inFlightAuthRefresh = null;
    this.authBusy = true;
    this.authLoading = false;
    this.authError = "";
    this.renderAuthBanner();
    if (this.mine && !this.isSignedIn()) this.renderContent();
    try {
      const result = await this.opts.bridge.cloudBeginBrowserLogin({ provider });
      if (seq !== this.authSeq) return null;
      this.pendingLogin = { provider, result };
      this.manualCodeOpen = !result.loopbackListening;
      return result;
    } catch (err) {
      if (seq !== this.authSeq) return null;
      this.authError = this.opts.t("pmCloud.auth.error", { error: errorToMessage(err) });
      return null;
    } finally {
      if (seq === this.authSeq) {
        this.authBusy = false;
        this.renderAuthBanner();
        if (this.mine && !this.isSignedIn()) this.renderContent();
      }
    }
  }

  async completeManualLogin(rawCode?: string): Promise<CloudDesktopAuthStatus | null> {
    if (this.authBusy || typeof this.opts.bridge.cloudCompleteDesktopLogin !== "function") return null;
    const code = (rawCode ?? this.manualCodeDraft).trim();
    if (!this.pendingLogin) {
      this.authError = this.opts.t("pmCloud.auth.manualNeedStart");
      this.renderAuthBanner();
      if (this.mine && !this.isSignedIn()) this.renderContent();
      return null;
    }
    if (!code) {
      this.authError = this.opts.t("pmCloud.auth.manualCodeEmpty");
      this.renderAuthBanner();
      if (this.mine && !this.isSignedIn()) this.renderContent();
      return null;
    }
    const seq = ++this.authSeq;
    this.inFlightAuthRefresh = null;
    const state = this.pendingLogin.result.state;
    this.authBusy = true;
    this.authLoading = false;
    this.authError = "";
    this.renderAuthBanner();
    if (this.mine && !this.isSignedIn()) this.renderContent();
    try {
      const status = await this.opts.bridge.cloudCompleteDesktopLogin({ code, state });
      if (seq !== this.authSeq) return null;
      this.authStatus = status;
      if (status.signedIn) {
        this.lastPublicFeedFetchedAtMs = 0;
        this.pendingLogin = null;
        this.manualCodeOpen = false;
        this.manualCodeDraft = "";
        this.authDrawerOpen = false;
        this.opts.showToast?.(this.opts.t("pmCloud.auth.signedInToast"), 2800);
        void this.fetchFeed({ reset: true });
      }
      return status;
    } catch (err) {
      if (seq !== this.authSeq) return null;
      this.authError = this.opts.t("pmCloud.auth.error", { error: errorToMessage(err) });
      return null;
    } finally {
      if (seq === this.authSeq) {
        this.authBusy = false;
        this.renderAccountSlot();
        this.renderAuthBanner();
        if (this.mine && !this.isSignedIn()) this.renderContent();
      }
    }
  }

  async fetchFeed(options: { readonly reset: boolean; readonly background?: boolean }): Promise<void> {
    if (typeof this.opts.bridge.cloudFetchFeed !== "function") {
      this.loading = false;
      this.loadingMore = false;
      this.loadError = "";
      this.renderContent();
      return;
    }
    if (this.mine && !this.isSignedIn()) {
      this.feedSeq += 1;
      this.items = [];
      this.nextCursor = null;
      this.loading = false;
      this.loadingMore = false;
      this.loadError = "";
      this.renderContent();
      return;
    }

    const seq = ++this.feedSeq;
    const isDefaultPublic = this.isDefaultPublicQuery();
    const isSilentBackground = Boolean(options.reset && options.background && this.items.length > 0);
    const prevItems = this.items;
    const prevCursor = this.nextCursor;
    const prevError = this.loadError;
    const wasLoading = this.loading;

    const req: CloudDesktopFetchFeedRequest = {
      sort: this.sort,
      range: this.range,
      ...(this.appliedSearch ? { q: this.appliedSearch } : {}),
      ...(this.mine ? { mine: true } : {}),
      ...(this.engineId ? { engineId: this.engineId } : {}),
      ...(this.tag ? { tag: this.tag } : {}),
      ...(!options.reset && this.nextCursor ? { cursor: this.nextCursor } : {}),
      limit: CLOUD_LIMITS.defaultFeedPageSize,
    };

    if (options.reset) {
      if (isSilentBackground) {
        this.loading = false;
        this.loadingMore = false;
      } else {
        this.loading = true;
        this.loadingMore = false;
        this.loadError = "";
        this.renderContent();
      }
    } else {
      this.loadingMore = true;
      this.renderContent();
    }

    let shouldRender = !isSilentBackground;

    try {
      const res = await this.opts.bridge.cloudFetchFeed(req);
      if (seq !== this.feedSeq || !this.opened) return;
      this.hasLoadedOnce = true;
      if (options.reset) {
        this.items = [...res.items];
        if (isDefaultPublic && this.isDefaultPublicQuery()) {
          this.lastPublicFeedFetchedAtMs = Date.now();
          this.hydratedCachePortalOrigin = null;
          this.persistDefaultPublicFeedToCache(this.items);
        }
      } else {
        const seen = new Set(this.items.map((it) => it.releaseId));
        const appended = res.items.filter((it) => !seen.has(it.releaseId));
        this.items = [...this.items, ...appended];
      }
      this.nextCursor = res.nextCursor;
      this.loadError = "";
      if (
        isSilentBackground &&
        (wasLoading ||
          prevError !== "" ||
          prevCursor !== this.nextCursor ||
          !this.areCardsVisuallyEqual(prevItems, this.items))
      ) {
        shouldRender = true;
      }
    } catch (err) {
      if (seq !== this.feedSeq || !this.opened) return;
      if (this.mine && isUnauthorizedCloudError(err)) {
        this.authStatus = {
          signedIn: false,
          portalOrigin: this.authStatus?.portalOrigin ?? DEFAULT_PORTAL_ORIGIN,
          user: null,
          quotas: null,
          expiresAt: null,
        };
        this.items = [];
        this.nextCursor = null;
        this.loadError = "";
        this.renderAccountSlot();
        shouldRender = true;
      } else if (isSilentBackground && this.items.length > 0) {
        // Keep cached cards intact seamlessly on background SWR network hiccup.
        shouldRender = false;
      } else {
        this.loadError = this.opts.t("pmCommunity.error.loadFailed", {
          error: errorToMessage(err),
        });
        shouldRender = true;
      }
    } finally {
      if (seq === this.feedSeq && this.opened) {
        this.loading = false;
        this.loadingMore = false;
        if (shouldRender) {
          this.renderContent();
        }
      }
    }
  }

  private async handleCardLike(card: CloudCommunityReleaseCard): Promise<void> {
    const t = this.opts.t;
    if (typeof this.opts.bridge.cloudToggleLike !== "function") {
      this.opts.showToast?.(t("pmCommunity.bridgeUnavailable"), 2800);
      return;
    }

    if (this.authStatus !== null && !this.authStatus.signedIn) {
      this.opts.showToast?.(t("pmCommunity.like.signInRequired"), 3000);
      this.openAuthPrompt();
      return;
    }

    const releaseId = card.releaseId;
    const unlock = lockCommunityLike(this.opts.bridge, releaseId);
    if (!unlock) return;

    const current = this.items.find((it) => it.releaseId === releaseId) ?? card;
    const prevLiked = Boolean(current.viewerHasLiked);
    const prevCount = Math.max(0, Math.floor(current.likeCount ?? 0));
    const nextLiked = !prevLiked;
    const optimisticCount = Math.max(0, prevCount + (nextLiked ? 1 : -1));

    const viewerId = this.authStatus?.user?.id;
    this.likeInFlight.add(releaseId);

    this.applyEngagementPatch(releaseId, {
      viewerHasLiked: nextLiked,
      likeCount: optimisticCount,
    });
    this.opts.onCardEngagementUpdated?.(releaseId, {
      viewerHasLiked: nextLiked,
      likeCount: optimisticCount,
    });

    try {
      const res = await this.opts.bridge.cloudToggleLike({ releaseId, liked: nextLiked });
      if (this.authStatus?.user?.id !== viewerId) return;
      this.applyEngagementPatch(releaseId, {
        viewerHasLiked: res.viewerHasLiked,
        likeCount: res.likeCount,
      });
      this.opts.onCardEngagementUpdated?.(releaseId, {
        viewerHasLiked: res.viewerHasLiked,
        likeCount: res.likeCount,
      });
    } catch (err) {
      if (this.authStatus?.user?.id !== viewerId) return;
      this.applyEngagementPatch(releaseId, {
        viewerHasLiked: prevLiked,
        likeCount: prevCount,
      });
      this.opts.onCardEngagementUpdated?.(releaseId, {
        viewerHasLiked: prevLiked,
        likeCount: prevCount,
      });
      if (!this.opened) return;
      if (isUnauthorizedCloudError(err)) {
        this.opts.showToast?.(t("pmCommunity.like.signInRequired"), 3000);
        this.openAuthPrompt();
      } else {
        this.opts.showToast?.(t("pmCommunity.like.failed"), 2800);
      }
    } finally {
      unlock();
      this.likeInFlight.delete(releaseId);
      if (this.opened) {
        this.renderContent();
      }
    }
  }

  // ============================================================================
  // Safe DOM Construction & Targeted Rendering (Zero innerHTML)
  // ============================================================================

  private ensureShellDom(): void {
    const container = this.opts.container;
    if (!container || this.shellMounted) return;
    const t = this.opts.t;

    const shell = document.createElement("div");
    shell.className = "pm-community-shell";

    // 1. Quiet Typographic Filter Strip (ZERO outer box border, single 1px bottom hairline)
    const toolbar = document.createElement("div");
    toolbar.className = "pm-community-toolbar";

    const toolbarLeft = document.createElement("div");
    toolbarLeft.className = "pm-community-toolbar-left";
    this.toolbarLeftEl = toolbarLeft;

    const toolbarRight = document.createElement("div");
    toolbarRight.className = "pm-community-toolbar-right";

    const searchWrap = document.createElement("label");
    searchWrap.className = "pm-community-search-wrap";

    const searchIcon = document.createElement("span");
    searchIcon.className = "pm-community-search-icon";
    searchIcon.appendChild(
      createSvgIcon({
        size: 13,
        strokeWidth: "1.6",
        paths: [
          { tag: "circle", attrs: { cx: "11", cy: "11", r: "6.8" } },
          { tag: "line", attrs: { x1: "20", y1: "20", x2: "16.2", y2: "16.2" } },
        ],
      }),
    );

    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.className = "pm-community-search-input";
    searchInput.dataset.communitySearch = "true";
    searchInput.placeholder = t("pmCommunity.search.placeholder");
    searchInput.setAttribute("aria-label", t("pmCommunity.search.aria"));
    searchInput.maxLength = CLOUD_LIMITS.maxSearchQueryLength;
    searchInput.value = this.searchDraft;
    searchInput.addEventListener("input", () => {
      this.setSearchQuery(searchInput.value, false);
    });
    searchInput.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        this.setSearchQuery(searchInput.value, true);
      } else if (ev.key === "Escape" && searchInput.value.trim().length > 0) {
        ev.preventDefault();
        ev.stopPropagation();
        this.setSearchQuery("", true);
      }
    });
    this.searchInputEl = searchInput;

    const searchKbd = document.createElement("span");
    searchKbd.className = "pm-community-search-kbd";
    searchKbd.setAttribute("aria-hidden", "true");
    searchKbd.textContent = "⌘K";
    this.searchKbdEl = searchKbd;

    const searchClear = document.createElement("button");
    searchClear.type = "button";
    searchClear.className = "pm-community-search-clear hidden";
    searchClear.dataset.communityAction = "clear-search";
    searchClear.textContent = "×";
    searchClear.setAttribute("aria-label", t("pmCommunity.search.clear"));
    searchClear.addEventListener("click", (ev) => {
      ev.preventDefault();
      this.setSearchQuery("", true);
      this.searchInputEl?.focus?.();
    });
    this.searchClearBtnEl = searchClear;

    searchWrap.append(searchIcon, searchInput, searchKbd, searchClear);
    toolbarRight.appendChild(searchWrap);

    if (!this.opts.accountSlot) {
      const standaloneAcct = document.createElement("div");
      standaloneAcct.className = "pm-community-standalone-acct";
      this.standaloneAccountHostEl = standaloneAcct;
      toolbarRight.appendChild(standaloneAcct);
    }

    toolbar.append(toolbarLeft, toolbarRight);
    shell.appendChild(toolbar);

    // 2. Collapsible Inline Auth Drawer
    const authBannerHost = document.createElement("div");
    authBannerHost.dataset.communityAuthHost = "true";
    this.authBannerHostEl = authBannerHost;
    shell.appendChild(authBannerHost);

    // 3. Main Gallery / State Host
    const contentHost = document.createElement("div");
    contentHost.dataset.communityContent = "true";
    this.contentHostEl = contentHost;
    shell.appendChild(contentHost);

    container.replaceChildren(shell);
    this.shellMounted = true;
  }

  private syncSearchClearButton(): void {
    const hasQuery = this.searchDraft.length > 0;
    this.searchClearBtnEl?.classList.toggle("hidden", !hasQuery);
    this.searchKbdEl?.classList.toggle("hidden", hasQuery);
  }

  private renderAccountSlot(): void {
    const host = this.getAccountHost();
    if (!host) return;
    if (!this.opened) {
      host.replaceChildren();
      return;
    }

    const restoreTriggerFocus = host.contains?.(document.activeElement);
    const t = this.opts.t;
    const originConfig = this.getOriginConfig();

    if (this.authStatus?.signedIn && this.authStatus.user) {
      const user = this.authStatus.user;
      const wrap = document.createElement("div");
      wrap.className = "pm-community-acct-wrap";

      // Restrained 28px titanium-gray circular avatar button (NO neon purple!)
      const avatarBtn = document.createElement("button");
      avatarBtn.type = "button";
      avatarBtn.className = `pm-community-acct-btn${this.acctPopoverOpen ? " is-open" : ""}`;
      avatarBtn.dataset.communityAction = "toggle-account-menu";
      avatarBtn.dataset.communityAuthStatus = "signed-in";
      avatarBtn.setAttribute("aria-haspopup", "menu");
      avatarBtn.setAttribute("aria-expanded", this.acctPopoverOpen ? "true" : "false");
      avatarBtn.setAttribute("aria-label", t("pmCommunity.auth.accountAria"));
      avatarBtn.title = `${user.displayName || user.handle} · ${t("pmCommunity.auth.accountAria")}`;

      const initialsText = getAuthorInitial(user);
      if (isSafeDesktopCoverImageSrc(user.avatarUrl, originConfig)) {
        const img = document.createElement("img");
        img.className = "pm-community-acct-avatar-img";
        img.alt = user.displayName || user.handle;
        img.src = user.avatarUrl!.trim();
        img.addEventListener("error", () => {
          avatarBtn.replaceChildren();
          avatarBtn.textContent = initialsText;
        });
        avatarBtn.appendChild(img);
      } else {
        avatarBtn.textContent = initialsText;
      }

      avatarBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.openFilterMenu = null;
        this.acctPopoverOpen = !this.acctPopoverOpen;
        this.renderToolbar();
        this.renderAccountSlot();
      });
      wrap.appendChild(avatarBtn);

      // macOS Frosted Glass Account Popover
      const popover = document.createElement("div");
      popover.className = `pm-community-acct-popover${this.acctPopoverOpen ? "" : " hidden"}`;
      popover.dataset.communityAccountPopover = "true";
      popover.setAttribute("role", "menu");

      const head = document.createElement("div");
      head.className = "pm-community-acct-head";

      const nameEl = document.createElement("div");
      nameEl.className = "pm-community-acct-name";
      nameEl.textContent = user.displayName || user.handle;

      const subEl = document.createElement("div");
      subEl.className = "pm-community-acct-sub";
      const portalHost = extractPortalHost(this.originInfo?.portalOrigin ?? this.authStatus.portalOrigin);
      subEl.textContent = t("pmCommunity.auth.connectedSub", { host: portalHost });

      head.append(nameEl, subEl);
      popover.appendChild(head);

      // Item 1: My Releases
      const mineItem = document.createElement("button");
      mineItem.type = "button";
      mineItem.className = `pm-community-acct-item${this.mine ? " is-active" : ""}`;
      mineItem.dataset.communityFilter = "mine";
      mineItem.setAttribute("role", "menuitemradio");
      mineItem.setAttribute("aria-checked", this.mine ? "true" : "false");
      const mineText = document.createElement("span");
      mineText.textContent = t("pmCommunity.filter.mine");
      mineItem.appendChild(mineText);
      if (typeof this.authStatus.quotas?.activeReleasesUsed === "number") {
        const countEl = document.createElement("span");
        countEl.className = "pm-community-acct-count";
        countEl.textContent = String(this.authStatus.quotas.activeReleasesUsed);
        mineItem.appendChild(countEl);
      }
      mineItem.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.setMine(true);
      });
      popover.appendChild(mineItem);

      // Item 2: All Community Games
      const allItem = document.createElement("button");
      allItem.type = "button";
      allItem.className = `pm-community-acct-item${!this.mine ? " is-active" : ""}`;
      allItem.dataset.communityFilter = "all";
      allItem.setAttribute("role", "menuitemradio");
      allItem.setAttribute("aria-checked", !this.mine ? "true" : "false");
      const allText = document.createElement("span");
      allText.textContent = t("pmCommunity.filter.allGames");
      allItem.appendChild(allText);
      allItem.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.setMine(false);
      });
      popover.appendChild(allItem);

      // Item 3: Sign Out
      if (typeof this.opts.bridge.cloudLogout === "function") {
        const sep = document.createElement("div");
        sep.className = "pm-community-acct-sep";
        sep.setAttribute("aria-hidden", "true");
        popover.appendChild(sep);

        const logoutItem = document.createElement("button");
        logoutItem.type = "button";
        logoutItem.className = "pm-community-acct-item is-muted";
        logoutItem.dataset.communityAction = "logout";
        logoutItem.setAttribute("role", "menuitem");
        logoutItem.disabled = this.authBusy;
        const logoutText = document.createElement("span");
        logoutText.textContent = t("pmCommunity.auth.signOut");
        logoutItem.appendChild(logoutText);
        logoutItem.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void this.logout();
        });
        popover.appendChild(logoutItem);
      }

      wrap.appendChild(popover);
      host.replaceChildren(wrap);
      if (restoreTriggerFocus) avatarBtn.focus();
      return;
    }

    if (typeof this.opts.bridge.cloudBeginBrowserLogin === "function") {
      const signInBtn = document.createElement("button");
      signInBtn.type = "button";
      signInBtn.className = `pm-community-signin-btn${this.authDrawerOpen ? " is-active" : ""}`;
      signInBtn.dataset.communityAction = "toggle-auth";
      const showAuthChecking = this.authLoading && this.authStatus === null;
      signInBtn.disabled = showAuthChecking;
      signInBtn.textContent = showAuthChecking
        ? t("pmCloud.auth.loading")
        : t("pmCommunity.auth.signInBtn");
      signInBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.authDrawerOpen = !this.authDrawerOpen;
        this.authError = "";
        this.renderAccountSlot();
        this.renderAuthBanner();
      });
      host.replaceChildren(signInBtn);
      if (restoreTriggerFocus && !signInBtn.disabled) signInBtn.focus();
      return;
    }

    host.replaceChildren();
  }

  private renderToolbar(): void {
    const left = this.toolbarLeftEl;
    if (!left) return;
    const t = this.opts.t;
    const nodes: HTMLElement[] = [];

    // 1. Pure Typographic Sort Nav (最新 · 最多浏览 · 最多点赞)
    const sortGroup = document.createElement("nav");
    sortGroup.className = "pm-community-sort-group";
    sortGroup.setAttribute("role", "tablist");
    sortGroup.setAttribute("aria-label", t("pmCommunity.sort.aria"));

    const sortDefs: ReadonlyArray<{ readonly id: CloudFeedPrimarySort; readonly labelKey: I18nKey }> = [
      { id: "latest", labelKey: "pmCommunity.sort.latest" },
      { id: "views", labelKey: "pmCommunity.sort.views" },
      { id: "likes", labelKey: "pmCommunity.sort.likes" },
    ];
    for (const def of sortDefs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `pm-community-sort-tab${this.sort === def.id ? " is-active" : ""}`;
      btn.dataset.communitySort = def.id;
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", this.sort === def.id ? "true" : "false");
      btn.textContent = t(def.labelKey);
      btn.addEventListener("click", () => this.setSort(def.id));
      sortGroup.appendChild(btn);
    }
    nodes.push(sortGroup);

    // Subtle hairline vertical divider
    const vdiv = document.createElement("span");
    vdiv.className = "pm-community-vdiv";
    vdiv.setAttribute("aria-hidden", "true");
    nodes.push(vdiv);

    // 2. Frameless Ghost Filter: Time Range (全部时间 ⌄)
    const rangeDefs: ReadonlyArray<{ readonly id: CloudFeedTimeRange; readonly labelKey: I18nKey }> = [
      { id: "all", labelKey: "pmCommunity.range.all" },
      { id: "week", labelKey: "pmCommunity.range.week" },
      { id: "month", labelKey: "pmCommunity.range.month" },
    ];
    const activeRangeDef = rangeDefs.find((d) => d.id === this.range) ?? rangeDefs[0]!;
    nodes.push(
      this.buildGhostFilterDropdown({
        menuKey: "range",
        ariaLabel: t("pmCommunity.range.aria"),
        label: t(activeRangeDef.labelKey),
        filtered: this.range !== "all",
        options: rangeDefs.map((def) => ({
          value: def.id,
          label: t(def.labelKey),
          selected: this.range === def.id,
          dataAttrName: "communityRangeOption",
          onSelect: () => this.setRange(def.id),
        })),
      }),
    );

    // 3. Frameless Ghost Filter: Engine Type (全部类型 ⌄)
    const engineDefs: ReadonlyArray<{
      readonly id: CloudSupportedEngineId | null;
      readonly attr: string;
      readonly labelKey: I18nKey;
    }> = [
      { id: null, attr: "all", labelKey: "pmCommunity.engine.all" },
      { id: "three-3d", attr: "three-3d", labelKey: "pmCommunity.engine.3d" },
      { id: "phaser-2d", attr: "phaser-2d", labelKey: "pmCommunity.engine.2d" },
    ];
    const activeEngineDef = engineDefs.find((d) => d.id === this.engineId) ?? engineDefs[0]!;
    nodes.push(
      this.buildGhostFilterDropdown({
        menuKey: "engine",
        ariaLabel: t("pmCommunity.engine.aria"),
        label: t(activeEngineDef.labelKey),
        filtered: this.engineId !== null,
        options: engineDefs.map((def) => ({
          value: def.attr,
          label: t(def.labelKey),
          selected: this.engineId === def.id,
          dataAttrName: "communityEngineOption",
          onSelect: () => this.setEngine(def.id),
        })),
      }),
    );

    // 4. Dismissible "My Releases ×" chip (ONLY when filtering mine: true)
    if (this.mine) {
      const mineChip = document.createElement("button");
      mineChip.type = "button";
      mineChip.className = "pm-community-mine-chip";
      mineChip.dataset.communityAction = "clear-mine";
      mineChip.textContent = `${t("pmCommunity.filter.mineChip")} ×`;
      mineChip.addEventListener("click", () => this.setMine(false));
      nodes.push(mineChip);
    }

    // 5. Active tag chip (if filtering by a tag)
    if (this.tag) {
      const tagChip = document.createElement("span");
      tagChip.className = "pm-community-active-tag";
      tagChip.dataset.communityActiveTag = this.tag;
      const tagText = document.createElement("span");
      tagText.textContent = `#${this.tag}`;
      const clearTagBtn = document.createElement("button");
      clearTagBtn.type = "button";
      clearTagBtn.className = "pm-community-active-tag-clear";
      clearTagBtn.dataset.communityAction = "clear-tag";
      clearTagBtn.textContent = "×";
      clearTagBtn.setAttribute("aria-label", t("pmCommunity.filter.clearTag"));
      clearTagBtn.addEventListener("click", () => this.setTag(null));
      tagChip.append(tagText, clearTagBtn);
      nodes.push(tagChip);
    }

    left.replaceChildren(...nodes);
  }

  private buildGhostFilterDropdown(params: {
    readonly menuKey: "range" | "engine";
    readonly ariaLabel: string;
    readonly label: string;
    readonly filtered: boolean;
    readonly options: ReadonlyArray<{
      readonly value: string;
      readonly label: string;
      readonly selected: boolean;
      readonly dataAttrName: "communityRangeOption" | "communityEngineOption";
      readonly onSelect: () => void;
    }>;
  }): HTMLElement {
    const isOpen = this.openFilterMenu === params.menuKey;
    const wrap = document.createElement("div");
    wrap.className = "pm-community-filter-wrap";

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = `pm-community-ghost-btn${params.filtered ? " is-filtered" : ""}${isOpen ? " is-open" : ""}`;
    trigger.dataset.communityFilterTrigger = params.menuKey;
    trigger.setAttribute("aria-label", params.ariaLabel);
    trigger.setAttribute("aria-haspopup", "menu");
    trigger.setAttribute("aria-expanded", isOpen ? "true" : "false");

    const labelSpan = document.createElement("span");
    labelSpan.textContent = params.label;
    trigger.append(labelSpan, createChevronDownIcon(12));
    trigger.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.acctPopoverOpen = false;
      this.openFilterMenu = this.openFilterMenu === params.menuKey ? null : params.menuKey;
      this.renderAccountSlot();
      this.renderToolbar();
    });
    wrap.appendChild(trigger);

    const menu = document.createElement("div");
    menu.className = `pm-community-filter-menu${isOpen ? "" : " hidden"}`;
    menu.dataset.communityFilterMenu = params.menuKey;
    menu.setAttribute("role", "menu");

    for (const opt of params.options) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = `pm-community-filter-option${opt.selected ? " is-selected" : ""}`;
      item.dataset[opt.dataAttrName] = opt.value;
      item.setAttribute("role", "menuitemradio");
      item.setAttribute("aria-checked", opt.selected ? "true" : "false");

      const optText = document.createElement("span");
      optText.textContent = opt.label;
      item.appendChild(optText);

      if (opt.selected) {
        const checkWrap = document.createElement("span");
        checkWrap.className = "pm-community-filter-check";
        checkWrap.appendChild(createCheckIcon(12));
        item.appendChild(checkWrap);
      }

      item.addEventListener("click", (ev) => {
        ev.stopPropagation();
        opt.onSelect();
      });
      menu.appendChild(item);
    }

    wrap.appendChild(menu);
    return wrap;
  }

  private renderAuthBanner(): void {
    const host = this.authBannerHostEl;
    if (!host) return;
    if (!this.authDrawerOpen || this.isSignedIn() || (this.mine && !this.isSignedIn())) {
      host.replaceChildren();
      return;
    }
    host.replaceChildren(this.buildAuthCard({ embeddedInMine: false }));
  }

  private buildAuthCard(params: { readonly embeddedInMine: boolean }): HTMLElement {
    const t = this.opts.t;
    const panel = document.createElement("section");
    panel.className = params.embeddedInMine
      ? "pm-community-state-card"
      : "pm-community-auth-panel";
    panel.dataset.communityAuthPanel = params.embeddedInMine ? "mine" : "drawer";
    if (params.embeddedInMine) {
      panel.dataset.communityState = "mine-signed-out";
    }

    if (params.embeddedInMine) {
      const heading = document.createElement("h3");
      heading.className = "pm-community-state-title";
      heading.textContent = t("pmCommunity.mine.signedOutTitle");
      const desc = document.createElement("p");
      desc.className = "pm-community-state-desc";
      desc.textContent = t("pmCommunity.mine.signedOutDesc");
      panel.append(heading, desc);
    } else {
      const head = document.createElement("div");
      head.className = "pm-community-auth-panel-head";
      const title = document.createElement("span");
      title.className = "pm-community-auth-panel-title";
      title.textContent = t("pmCloud.auth.signedOutTitle");
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "pm-community-btn is-ghost";
      closeBtn.style.height = "26px";
      closeBtn.style.padding = "0 8px";
      closeBtn.textContent = t("pmCloud.auth.cancelLogin");
      closeBtn.addEventListener("click", () => {
        this.authDrawerOpen = false;
        this.renderAccountSlot();
        this.renderAuthBanner();
      });
      head.append(title, closeBtn);
      const desc = document.createElement("p");
      desc.className = "pm-community-auth-panel-desc";
      desc.textContent = t("pmCommunity.auth.bannerDesc");
      panel.append(head, desc);
    }

    if (this.authError) {
      const errBox = document.createElement("div");
      errBox.className = "pm-community-auth-error";
      errBox.dataset.communityAlert = "auth-error";
      errBox.textContent = this.authError;
      panel.appendChild(errBox);
    }

    const actions = document.createElement("div");
    actions.className = params.embeddedInMine
      ? "pm-community-state-actions"
      : "pm-community-auth-actions";

    const canLogin = typeof this.opts.bridge.cloudBeginBrowserLogin === "function";

    const ghBtn = document.createElement("button");
    ghBtn.type = "button";
    ghBtn.className = "pm-community-btn is-primary";
    ghBtn.dataset.communityAction = "login-github";
    ghBtn.disabled = this.authBusy || !canLogin;
    ghBtn.textContent = this.authBusy
      ? t("pmCloud.auth.startingLogin")
      : t("pmCloud.auth.loginGithub");
    ghBtn.addEventListener("click", () => void this.startBrowserLogin("github"));
    actions.appendChild(ghBtn);

    const emailBtn = document.createElement("button");
    emailBtn.type = "button";
    emailBtn.className = "pm-community-btn";
    emailBtn.dataset.communityAction = "login-email";
    emailBtn.disabled = this.authBusy || !canLogin;
    emailBtn.textContent = t("pmCloud.auth.loginEmail");
    emailBtn.addEventListener("click", () => void this.startBrowserLogin("email"));
    actions.appendChild(emailBtn);

    if (this.pendingLogin) {
      const checkBtn = document.createElement("button");
      checkBtn.type = "button";
      checkBtn.className = "pm-community-btn";
      checkBtn.dataset.communityAction = "check-auth";
      checkBtn.disabled = this.authBusy || this.authLoading;
      checkBtn.textContent = t("pmCloud.auth.checkStatus");
      checkBtn.addEventListener("click", () => void this.refresh());
      actions.appendChild(checkBtn);
    }

    if (params.embeddedInMine) {
      const backSquareBtn = document.createElement("button");
      backSquareBtn.type = "button";
      backSquareBtn.className = "pm-community-btn is-ghost";
      backSquareBtn.dataset.communityAction = "browse-public";
      backSquareBtn.textContent = t("pmCommunity.mine.browsePublic");
      backSquareBtn.addEventListener("click", () => this.setMine(false));
      actions.appendChild(backSquareBtn);
    }

    panel.appendChild(actions);

    if (this.pendingLogin) {
      const pendingHint = document.createElement("p");
      pendingHint.className = "pm-community-auth-panel-desc";
      pendingHint.dataset.communityPendingLogin = "true";
      pendingHint.textContent = this.pendingLogin.result.loopbackListening
        ? `${t("pmCloud.auth.pendingTitle")} ${t("pmCloud.auth.pendingLoopback")}`
        : `${t("pmCloud.auth.pendingTitle")} ${t("pmCloud.auth.pendingManualOnly")}`;
      panel.appendChild(pendingHint);

      const details = document.createElement("details");
      details.className = "pm-community-manual-details";
      details.style.width = "100%";
      details.style.textAlign = "left";
      details.open = this.manualCodeOpen;
      details.addEventListener("toggle", () => {
        this.manualCodeOpen = details.open;
      });

      const summary = document.createElement("summary");
      summary.textContent = t("pmCloud.auth.manualSummary");
      details.appendChild(summary);

      const row = document.createElement("div");
      row.className = "pm-community-manual-row";

      const codeInput = document.createElement("input");
      codeInput.type = "text";
      codeInput.className = "pm-community-manual-input";
      codeInput.dataset.communityInput = "auth-code";
      codeInput.placeholder = t("pmCloud.auth.manualPlaceholder");
      codeInput.value = this.manualCodeDraft;
      codeInput.addEventListener("input", () => {
        this.manualCodeDraft = codeInput.value;
      });

      const submitBtn = document.createElement("button");
      submitBtn.type = "button";
      submitBtn.className = "pm-community-btn is-primary";
      submitBtn.dataset.communityAction = "complete-login";
      submitBtn.disabled = this.authBusy;
      submitBtn.textContent = t("pmCloud.auth.manualSubmit");
      submitBtn.addEventListener("click", () => void this.completeManualLogin(codeInput.value));

      row.append(codeInput, submitBtn);
      details.appendChild(row);
      panel.appendChild(details);
    }

    return panel;
  }

  private renderContent(): void {
    const host = this.contentHostEl;
    if (!host) return;
    const t = this.opts.t;

    // 1. Bridge unavailable
    if (typeof this.opts.bridge.cloudFetchFeed !== "function") {
      host.replaceChildren(
        this.buildStateCard({
          stateAttr: "bridge-unavailable",
          title: t("pmCommunity.title"),
          desc: t("pmCommunity.bridgeUnavailable"),
        }),
      );
      return;
    }

    // 2. Mine mode while signed out -> friendly guided sign-in card
    if (this.mine && !this.isSignedIn()) {
      this.renderAuthBanner();
      host.replaceChildren(this.buildAuthCard({ embeddedInMine: true }));
      return;
    }

    // 3. Initial loading skeleton (borderless 16:9 poster placeholders)
    // Never fall through to Empty state while loading or before the first response returns.
    if ((this.loading || (!this.hasLoadedOnce && !this.loadError)) && this.items.length === 0) {
      const grid = document.createElement("div");
      grid.className = "pm-community-grid";
      grid.dataset.communityLoading = "true";
      for (let i = 0; i < 8; i++) {
        const skel = document.createElement("div");
        skel.className = "pm-community-skeleton-card";
        const cover = document.createElement("div");
        cover.className = "pm-community-skeleton-cover";
        const line1 = document.createElement("div");
        line1.className = "pm-community-skeleton-line";
        const line2 = document.createElement("div");
        line2.className = "pm-community-skeleton-line is-short";
        skel.append(cover, line1, line2);
        grid.appendChild(skel);
      }
      host.replaceChildren(grid);
      return;
    }

    // 4. Load error (no cached items)
    if (this.loadError && this.items.length === 0) {
      host.replaceChildren(
        this.buildStateCard({
          stateAttr: "error",
          title: t("pmCommunity.error.title"),
          desc: this.loadError,
          actionLabel: t("pmCommunity.action.retry"),
          actionName: "retry",
          onAction: () => void this.fetchFeed({ reset: true }),
        }),
      );
      return;
    }

    // 5. Empty state
    if (this.items.length === 0) {
      const hasActiveFilters = Boolean(
        this.appliedSearch || this.engineId || this.tag || this.range !== "all",
      );
      if (this.mine) {
        host.replaceChildren(
          this.buildStateCard({
            stateAttr: "empty-mine",
            title: t("pmCommunity.empty.mineTitle"),
            desc: t("pmCommunity.empty.mineDesc"),
            actionLabel: t("pmCommunity.mine.browsePublic"),
            actionName: "browse-public",
            onAction: () => this.setMine(false),
          }),
        );
      } else if (hasActiveFilters) {
        host.replaceChildren(
          this.buildStateCard({
            stateAttr: "empty-filtered",
            title: t("pmCommunity.empty.filteredTitle"),
            desc: t("pmCommunity.empty.filteredDesc"),
            actionLabel: t("pmCommunity.action.clearFilters"),
            actionName: "clear-filters",
            onAction: () => {
              this.clearSearchTimer();
              this.range = "all";
              this.engineId = null;
              this.tag = null;
              this.searchDraft = "";
              this.appliedSearch = "";
              if (this.searchInputEl) this.searchInputEl.value = "";
              this.syncSearchClearButton();
              this.renderToolbar();
              void this.fetchFeed({ reset: true });
            },
          }),
        );
      } else {
        host.replaceChildren(
          this.buildStateCard({
            stateAttr: "empty",
            title: t("pmCommunity.empty.title"),
            desc: t("pmCommunity.empty.desc"),
            actionLabel: t("pmCommunity.action.retry"),
            actionName: "retry",
            onAction: () => void this.refresh(),
          }),
        );
      }
      return;
    }

    // 6. Apple TV+ / Arcade 4-Column Borderless 16:9 Poster Wall
    const wrapper = document.createElement("div");
    wrapper.className = "pm-community-grid-wrap";

    if (this.loadError) {
      const errBanner = document.createElement("div");
      errBanner.className = "pm-community-auth-error";
      errBanner.dataset.communityAlert = "feed-error";
      errBanner.textContent = this.loadError;
      wrapper.appendChild(errBanner);
    }

    const grid = document.createElement("div");
    grid.className = "pm-community-grid";
    grid.dataset.communityGrid = "true";

    const originConfig = this.getOriginConfig();
    for (const card of this.items) {
      grid.appendChild(this.buildReleaseCard(card, originConfig));
    }
    wrapper.appendChild(grid);

    if (this.nextCursor) {
      const loadMoreWrap = document.createElement("div");
      loadMoreWrap.className = "pm-community-load-more-wrap";
      const loadMoreBtn = document.createElement("button");
      loadMoreBtn.type = "button";
      loadMoreBtn.className = "pm-community-btn";
      loadMoreBtn.dataset.communityAction = "load-more";
      loadMoreBtn.disabled = this.loadingMore;
      loadMoreBtn.textContent = this.loadingMore
        ? t("pmCommunity.action.loadingMore")
        : t("pmCommunity.action.loadMore");
      loadMoreBtn.addEventListener("click", () => void this.loadMore());
      loadMoreWrap.appendChild(loadMoreBtn);
      wrapper.appendChild(loadMoreWrap);
    }

    host.replaceChildren(wrapper);
  }

  private buildReleaseCard(
    card: CloudCommunityReleaseCard,
    originConfig: CloudOriginConfigInput,
  ): HTMLElement {
    const t = this.opts.t;
    const engineShort = card.engineId === "three-3d" ? "3D" : "2D";

    const article = document.createElement("article");
    article.className = "pm-community-card";
    article.dataset.releaseId = card.releaseId;
    article.setAttribute("tabindex", "0");
    article.setAttribute("role", "button");
    article.setAttribute("aria-label", card.title);

    const openCard = () => {
      this.opts.onSelectCard?.(card);
    };
    article.addEventListener("click", () => openCard());
    article.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        openCard();
      }
    });

    // 1. Full-Bleed Borderless 16:9 Artwork Frame (NO outer card shell, NO corner 3D sticker!)
    const coverBox = document.createElement("div");
    coverBox.className = "pm-community-card-cover";

    const buildFallbackCover = (): HTMLElement => {
      const fb = document.createElement("div");
      fb.className = "pm-community-cover-fallback";
      const glyph = document.createElement("span");
      glyph.className = "pm-community-cover-fallback-glyph";
      glyph.textContent = getAuthorInitial({ displayName: card.title });
      const label = document.createElement("span");
      label.className = "pm-community-cover-fallback-label";
      label.textContent = card.engineId === "three-3d" ? "Three.js 3D" : "Phaser 2D";
      fb.append(glyph, label);
      return fb;
    };

    if (isSafeDesktopCoverImageSrc(card.coverUrl, originConfig)) {
      const img = document.createElement("img");
      img.className = "pm-community-card-cover-img";
      img.alt = card.title;
      img.setAttribute("loading", "lazy");
      img.src = card.coverUrl!.trim();
      img.addEventListener("error", () => {
        img.replaceWith?.(buildFallbackCover());
      });
      coverBox.appendChild(img);
    } else {
      coverBox.appendChild(buildFallbackCover());
    }

    // Apple-style bottom hover scrim + description + frosted white Play pill
    const hoverScrim = document.createElement("div");
    hoverScrim.className = "pm-community-art-hover";
    hoverScrim.dataset.communityCardHover = card.releaseId;

    const trimmedDesc = (card.description ?? "").trim();
    if (trimmedDesc.length > 0) {
      const descEl = document.createElement("div");
      descEl.className = "pm-community-hover-desc";
      descEl.textContent = trimmedDesc;
      hoverScrim.appendChild(descEl);
    }

    if (card.tags.length > 0) {
      const tagsEl = document.createElement("div");
      tagsEl.className = "pm-community-hover-tags";
      tagsEl.textContent = card.tags
        .slice(0, CLOUD_LIMITS.maxTagsPerRelease)
        .map((tg) => `#${tg}`)
        .join("  ");
      hoverScrim.appendChild(tagsEl);
    }

    const hoverFoot = document.createElement("div");
    hoverFoot.className = "pm-community-hover-foot";

    const playPill = document.createElement("span");
    playPill.className = "pm-community-play-pill";
    playPill.textContent = t("pmCommunity.card.playBadge");

    const hoverEngine = document.createElement("span");
    hoverEngine.className = "pm-community-hover-engine";
    hoverEngine.textContent = engineShort;

    hoverFoot.append(playPill, hoverEngine);
    hoverScrim.appendChild(hoverFoot);
    coverBox.appendChild(hoverScrim);
    article.appendChild(coverBox);

    // 2. Quiet 2-Line Typography Directly on #0B0C0F Canvas
    const meta = document.createElement("div");
    meta.className = "pm-community-card-meta";

    // Row 1: Title + muted frameless 3D / 2D indicator
    const row1 = document.createElement("div");
    row1.className = "pm-community-meta-row-1";

    const titleEl = document.createElement("h3");
    titleEl.className = "pm-community-card-title";
    titleEl.textContent = card.title;
    titleEl.title = card.title;

    const dimEl = document.createElement("span");
    dimEl.className = "pm-community-card-dim";
    dimEl.textContent = engineShort;

    row1.append(titleEl, dimEl);
    meta.appendChild(row1);

    // Row 2: Neutral 16px micro-avatar + creator name | tabular views + clickable Apple Red heart
    const row2 = document.createElement("div");
    row2.className = "pm-community-meta-row-2";

    const authorBox = document.createElement("div");
    authorBox.className = "pm-community-card-author";

    const authorFallback = document.createElement("span");
    authorFallback.className = "pm-community-avatar-fallback";
    authorFallback.textContent = getAuthorInitial(card.author);

    const avatarUrl = card.authorAvatarUrl ?? card.author.avatarUrl;
    if (isSafeDesktopCoverImageSrc(avatarUrl, originConfig)) {
      const avatarImg = document.createElement("img");
      avatarImg.className = "pm-community-avatar";
      avatarImg.alt = card.author.displayName || card.author.handle;
      avatarImg.setAttribute("loading", "lazy");
      avatarImg.src = avatarUrl!.trim();
      avatarImg.addEventListener("error", () => {
        avatarImg.replaceWith?.(authorFallback);
      });
      authorBox.appendChild(avatarImg);
    } else {
      authorBox.appendChild(authorFallback);
    }

    const authorName = document.createElement("span");
    authorName.className = "pm-community-author-name";
    authorName.textContent = card.author.displayName || card.author.handle;
    authorName.title = `@${card.author.handle}`;
    authorBox.appendChild(authorName);

    const stats = document.createElement("div");
    stats.className = "pm-community-card-stats";

    const rawViews = Math.max(0, Math.floor(card.viewCount ?? 0));
    const viewsEl = document.createElement("span");
    viewsEl.className = "pm-community-stat-views";
    viewsEl.dataset.communityCardViews = card.releaseId;
    viewsEl.title = t("pmCommunity.metrics.viewsTitle", { count: rawViews });
    viewsEl.appendChild(createEyeIcon(12));
    const viewsNum = document.createElement("span");
    viewsNum.textContent = formatCompactCount(rawViews);
    viewsEl.appendChild(viewsNum);
    stats.appendChild(viewsEl);

    const liked = Boolean(card.viewerHasLiked);
    const rawLikes = Math.max(0, Math.floor(card.likeCount ?? 0));
    const likeBtn = document.createElement("button");
    likeBtn.type = "button";
    likeBtn.className = `pm-community-like-btn${liked ? " is-liked" : ""}`;
    likeBtn.dataset.communityAction = "card-like";
    likeBtn.dataset.releaseId = card.releaseId;
    likeBtn.disabled = this.likeInFlight.has(card.releaseId);
    likeBtn.setAttribute("aria-pressed", liked ? "true" : "false");
    likeBtn.setAttribute(
      "aria-label",
      liked ? t("pmCommunity.like.unlikeTitle") : t("pmCommunity.like.likeTitle"),
    );
    likeBtn.title = liked ? t("pmCommunity.like.unlikeTitle") : t("pmCommunity.like.likeTitle");
    likeBtn.appendChild(createHeartIcon(liked, 12));
    const likesNum = document.createElement("span");
    likesNum.dataset.communityCardLikes = card.releaseId;
    likesNum.textContent = formatCompactCount(rawLikes);
    likeBtn.appendChild(likesNum);
    likeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void this.handleCardLike(card);
    });
    likeBtn.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.stopPropagation();
      }
    });
    stats.appendChild(likeBtn);

    row2.append(authorBox, stats);
    meta.appendChild(row2);

    // Row 3 (optional): Quiet borderless Remixable / Attribution micro-cues below cover (ZERO artwork stickers)
    const allowRemix = card.allowRemix === true;
    const remixedFromHandle =
      typeof card.remixedFromAuthorHandle === "string"
        ? card.remixedFromAuthorHandle.trim().replace(/^@+/, "")
        : "";
    if (allowRemix || remixedFromHandle) {
      const row3 = document.createElement("div");
      row3.className = "pm-community-meta-row-3";
      row3.dataset.communityCardLineage = card.releaseId;

      if (allowRemix) {
        const remixCue = document.createElement("span");
        remixCue.className = "pm-community-card-remix-cue";
        remixCue.dataset.communityCardRemix = "true";
        remixCue.appendChild(createRemixForkIcon(10));
        const remixText = document.createElement("span");
        remixText.textContent = t("pmCommunity.card.remixable");
        remixCue.appendChild(remixText);
        row3.appendChild(remixCue);
      }

      if (remixedFromHandle) {
        const originCue = document.createElement("span");
        originCue.className = "pm-community-card-origin-cue";
        originCue.dataset.communityCardRemixedFrom = remixedFromHandle;
        const label = t("pmCommunity.card.remixedFrom", { handle: remixedFromHandle });
        originCue.textContent = label;
        const trimmedSourceTitle = (card.remixedFromTitle ?? "").trim();
        originCue.title = trimmedSourceTitle
          ? t("pmCommunity.player.remixedFrom", {
              handle: remixedFromHandle,
              title: trimmedSourceTitle,
            })
          : label;
        row3.appendChild(originCue);
      }

      meta.appendChild(row3);
    }

    article.appendChild(meta);

    return article;
  }

  private buildStateCard(params: {
    readonly stateAttr: string;
    readonly title: string;
    readonly desc: string;
    readonly actionLabel?: string;
    readonly actionName?: string;
    readonly onAction?: () => void;
  }): HTMLElement {
    const card = document.createElement("div");
    card.className = "pm-community-state-card";
    card.dataset.communityState = params.stateAttr;

    const title = document.createElement("h3");
    title.className = "pm-community-state-title";
    title.textContent = params.title;

    const desc = document.createElement("p");
    desc.className = "pm-community-state-desc";
    desc.textContent = params.desc;

    card.append(title, desc);

    if (params.actionLabel && params.onAction) {
      const actions = document.createElement("div");
      actions.className = "pm-community-state-actions";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pm-community-btn is-primary";
      if (params.actionName) btn.dataset.communityAction = params.actionName;
      btn.textContent = params.actionLabel;
      btn.addEventListener("click", params.onAction);
      actions.appendChild(btn);
      card.appendChild(actions);
    }

    return card;
  }

  private clearSearchTimer(): void {
    if (this.searchTimer !== null) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
  }
}

export function createCloudCommunityGalleryView(
  opts: CloudCommunityGalleryViewOptions,
): CloudCommunityGalleryView {
  return new CloudCommunityGalleryView(opts);
}
