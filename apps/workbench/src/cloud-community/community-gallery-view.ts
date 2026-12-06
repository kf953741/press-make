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
  type CloudFeedTimeRange,
  type CloudOriginConfigInput,
  type CloudSupportedEngineId,
  type PressMakeCloudDesktopBridge,
} from "@pressmake/cloud-contract";
import type { I18nKey, I18nParams } from "../i18n.js";
import {
  createEyeIcon,
  createHeartIcon,
  createSvgIcon,
  formatCompactCount,
  getAuthorAvatarColor,
  getAuthorInitial,
  isSafeDesktopCoverImageSrc,
  isUnauthorizedCloudError,
  lockCommunityLike,
  type CloudCommunityEngagementPatch,
} from "./community-player-modal.js";

export interface CloudCommunityGalleryViewOptions {
  readonly container: HTMLElement | null;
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

function errorToMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string") return err;
  return String(err ?? "");
}

export class CloudCommunityGalleryView {
  private opened = false;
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

  // Auth & portal origin state
  private authStatus: CloudDesktopAuthStatus | null = null;
  private authLoading = false;
  private authBusy = false;
  private authDrawerOpen = false;
  private authError = "";
  private pendingLogin: PendingBrowserLogin | null = null;
  private manualCodeOpen = false;
  private manualCodeDraft = "";
  private originInfo: CloudDesktopPortalOriginInfo | null = null;

  // Optimistic like tracking
  private readonly likeInFlight = new Set<string>();

  // Debounce timer
  private searchTimer: ReturnType<typeof setTimeout> | null = null;

  // Persistent DOM slots inside container (keeps search input & IME focus intact)
  private titleEl: HTMLElement | null = null;
  private subtitleEl: HTMLElement | null = null;
  private headerActionsEl: HTMLElement | null = null;
  private toolbarLeftEl: HTMLElement | null = null;
  private searchInputEl: HTMLInputElement | null = null;
  private searchClearBtnEl: HTMLButtonElement | null = null;
  private authBannerHostEl: HTMLElement | null = null;
  private contentHostEl: HTMLElement | null = null;

  constructor(private readonly opts: CloudCommunityGalleryViewOptions) {}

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

  open(): void {
    const container = this.opts.container;
    if (!container) return;
    this.opened = true;
    container.classList.remove("hidden");
    container.setAttribute("aria-hidden", "false");
    this.ensureShellDom();
    this.render();
    void this.refreshPortalOrigin();
    void this.openAndSync();
  }

  close(): void {
    this.clearSearchTimer();
    this.feedSeq += 1;
    this.loading = false;
    this.loadingMore = false;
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
    if (wasOpen) {
      this.opts.onClose?.();
    }
  }

  setSort(nextSort: CloudFeedPrimarySort): void {
    if (this.sort === nextSort) return;
    this.sort = nextSort;
    this.renderToolbar();
    void this.fetchFeed({ reset: true });
  }

  setRange(nextRange: CloudFeedTimeRange): void {
    if (this.range === nextRange) return;
    this.range = nextRange;
    this.renderToolbar();
    void this.fetchFeed({ reset: true });
  }

  setEngine(nextEngine: CloudSupportedEngineId | null): void {
    if (this.engineId === nextEngine) return;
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
    if (this.mine === nextMine) return;
    this.mine = nextMine;
    this.items = [];
    this.nextCursor = null;
    this.loadError = "";
    this.renderHeaderActions();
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
    this.authDrawerOpen = true;
    this.authError = "";
    this.renderAuthBanner();
  }

  async refresh(): Promise<void> {
    await this.refreshAuthStatus();
    if (!this.opened) return;
    if (this.mine && !this.isSignedIn()) {
      this.items = [];
      this.nextCursor = null;
      this.loading = false;
      this.renderContent();
      return;
    }
    await this.fetchFeed({ reset: true });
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
    if (changed && this.opened) {
      this.renderContent();
    }
  }

  render(): void {
    if (!this.opts.container) return;
    this.ensureShellDom();
    const t = this.opts.t;
    if (this.titleEl) this.titleEl.textContent = t("pmCommunity.title");
    if (this.subtitleEl) this.subtitleEl.textContent = t("pmCommunity.subtitle");
    if (this.searchInputEl) {
      this.searchInputEl.placeholder = t("pmCommunity.search.placeholder");
      this.searchInputEl.setAttribute("aria-label", t("pmCommunity.search.aria"));
      if (this.searchInputEl.value !== this.searchDraft) {
        this.searchInputEl.value = this.searchDraft;
      }
    }
    this.syncSearchClearButton();
    this.renderHeaderActions();
    this.renderToolbar();
    this.renderAuthBanner();
    this.renderContent();
  }

  dispose(): void {
    this.clearSearchTimer();
    this.feedSeq += 1;
    this.authSeq += 1;
    this.originSeq += 1;
    this.opened = false;
    this.shellMounted = false;
    this.opts.container?.replaceChildren();
  }

  // ============================================================================
  // Async Data & Auth Orchestration (Generation-Fenced)
  // ============================================================================

  private async openAndSync(): Promise<void> {
    if (typeof this.opts.bridge.cloudGetAuthStatus === "function") {
      await this.refreshAuthStatus();
      if (!this.opened) return;
    }
    if (this.mine && !this.isSignedIn()) {
      this.items = [];
      this.nextCursor = null;
      this.loading = false;
      this.renderContent();
      return;
    }
    await this.fetchFeed({ reset: true });
  }

  private async refreshPortalOrigin(): Promise<void> {
    if (typeof this.opts.bridge.cloudGetPortalOrigin !== "function") return;
    const seq = ++this.originSeq;
    try {
      const info = await this.opts.bridge.cloudGetPortalOrigin();
      if (seq !== this.originSeq || !info) return;
      this.originInfo = info;
      this.opts.onPortalOriginResolved?.(info);
      if (this.opened && this.items.length > 0) {
        this.renderContent();
      }
    } catch {
      // Keep default origin policy fallback
    }
  }

  async refreshAuthStatus(): Promise<CloudDesktopAuthStatus | null> {
    if (this.authBusy) return this.authStatus;
    if (typeof this.opts.bridge.cloudGetAuthStatus !== "function") {
      return null;
    }
    const seq = ++this.authSeq;
    this.authLoading = true;
    this.authError = "";
    if (this.opened) {
      this.renderHeaderActions();
      this.renderAuthBanner();
    }
    try {
      const status = await this.opts.bridge.cloudGetAuthStatus();
      if (seq !== this.authSeq) return null;
      if (this.mine && status.user?.id !== this.authStatus?.user?.id) {
        this.feedSeq += 1;
        this.items = [];
        this.nextCursor = null;
        this.loading = false;
        this.loadingMore = false;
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
      if (seq !== this.authSeq) return null;
      this.authError = this.opts.t("pmCloud.auth.error", { error: errorToMessage(err) });
      return null;
    } finally {
      if (seq === this.authSeq) {
        this.authLoading = false;
        if (this.opened) {
          this.renderHeaderActions();
          this.renderAuthBanner();
          if (this.mine) this.renderContent();
        }
      }
    }
  }

  async startBrowserLogin(provider: CloudAuthProvider): Promise<CloudBeginBrowserLoginResult | null> {
    if (this.authBusy || typeof this.opts.bridge.cloudBeginBrowserLogin !== "function") return null;
    const seq = ++this.authSeq;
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
        this.renderHeaderActions();
        this.renderAuthBanner();
        if (this.mine && !this.isSignedIn()) this.renderContent();
      }
    }
  }

  async fetchFeed(options: { readonly reset: boolean }): Promise<void> {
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
      this.loading = true;
      this.loadingMore = false;
      this.loadError = "";
    } else {
      this.loadingMore = true;
    }
    this.renderContent();

    try {
      const res = await this.opts.bridge.cloudFetchFeed(req);
      if (seq !== this.feedSeq || !this.opened) return;
      this.hasLoadedOnce = true;
      if (options.reset) {
        this.items = [...res.items];
      } else {
        const seen = new Set(this.items.map((it) => it.releaseId));
        const appended = res.items.filter((it) => !seen.has(it.releaseId));
        this.items = [...this.items, ...appended];
      }
      this.nextCursor = res.nextCursor;
      this.loadError = "";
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
        this.renderHeaderActions();
      } else {
        this.loadError = this.opts.t("pmCommunity.error.loadFailed", {
          error: errorToMessage(err),
        });
      }
    } finally {
      if (seq === this.feedSeq && this.opened) {
        this.loading = false;
        this.loadingMore = false;
        this.renderContent();
      }
    }
  }

  private async handleCardLike(card: CloudCommunityReleaseCard): Promise<void> {
    const t = this.opts.t;
    if (typeof this.opts.bridge.cloudToggleLike !== "function") {
      this.opts.showToast?.(t("pmCommunity.bridgeUnavailable"), 2800);
      return;
    }

    // If we know the viewer is signed out, guide them to sign in without mutating state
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

    // Optimistic update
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
      // Rollback optimistic update on failure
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

    // 1. Top Header
    const header = document.createElement("header");
    header.className = "pm-community-header";

    const brandBlock = document.createElement("div");
    brandBlock.className = "pm-community-brand-block";

    const brandIcon = document.createElement("div");
    brandIcon.className = "pm-community-brand-icon";
    brandIcon.appendChild(
      createSvgIcon({
        size: 19,
        paths: [
          { tag: "circle", attrs: { cx: "12", cy: "12", r: "9.2" } },
          { tag: "polygon", attrs: { points: "15.8 8.2 13.7 13.7 8.2 15.8 10.3 10.3 15.8 8.2" } },
        ],
      }),
    );

    const headingWrap = document.createElement("div");
    headingWrap.className = "pm-community-heading-wrap";

    const title = document.createElement("h2");
    title.className = "pm-community-title";
    title.textContent = t("pmCommunity.title");
    this.titleEl = title;

    const subtitle = document.createElement("p");
    subtitle.className = "pm-community-subtitle";
    subtitle.textContent = t("pmCommunity.subtitle");
    this.subtitleEl = subtitle;

    headingWrap.append(title, subtitle);
    brandBlock.append(brandIcon, headingWrap);

    const headerActions = document.createElement("div");
    headerActions.className = "pm-community-header-actions";
    this.headerActionsEl = headerActions;

    header.append(brandBlock, headerActions);
    shell.appendChild(header);

    // 2. Filter Toolbar
    const toolbar = document.createElement("div");
    toolbar.className = "pm-community-toolbar";

    const toolbarLeft = document.createElement("div");
    toolbarLeft.className = "pm-community-toolbar-left";
    this.toolbarLeftEl = toolbarLeft;

    const toolbarRight = document.createElement("div");
    toolbarRight.className = "pm-community-toolbar-right";

    const searchWrap = document.createElement("div");
    searchWrap.className = "pm-community-search-wrap";

    const searchIcon = document.createElement("span");
    searchIcon.className = "pm-community-search-icon";
    searchIcon.appendChild(
      createSvgIcon({
        size: 14,
        paths: [
          { tag: "circle", attrs: { cx: "11", cy: "11", r: "7" } },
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

    const searchClear = document.createElement("button");
    searchClear.type = "button";
    searchClear.className = "pm-community-search-clear hidden";
    searchClear.dataset.communityAction = "clear-search";
    searchClear.textContent = "×";
    searchClear.setAttribute("aria-label", t("pmCommunity.search.clear"));
    searchClear.addEventListener("click", () => {
      this.setSearchQuery("", true);
      this.searchInputEl?.focus?.();
    });
    this.searchClearBtnEl = searchClear;

    searchWrap.append(searchIcon, searchInput, searchClear);
    toolbarRight.appendChild(searchWrap);
    toolbar.append(toolbarLeft, toolbarRight);
    shell.appendChild(toolbar);

    // 3. Collapsible Inline Auth Drawer
    const authBannerHost = document.createElement("div");
    authBannerHost.dataset.communityAuthHost = "true";
    this.authBannerHostEl = authBannerHost;
    shell.appendChild(authBannerHost);

    // 4. Main Gallery / State Host
    const contentHost = document.createElement("div");
    contentHost.dataset.communityContent = "true";
    this.contentHostEl = contentHost;
    shell.appendChild(contentHost);

    container.replaceChildren(shell);
    this.shellMounted = true;
  }

  private syncSearchClearButton(): void {
    if (!this.searchClearBtnEl) return;
    this.searchClearBtnEl.classList.toggle("hidden", this.searchDraft.length === 0);
  }

  private renderHeaderActions(): void {
    const host = this.headerActionsEl;
    if (!host) return;
    const t = this.opts.t;
    const nodes: HTMLElement[] = [];

    // "My Games" toggle button
    const mineBtn = document.createElement("button");
    mineBtn.type = "button";
    mineBtn.className = `pm-community-btn${this.mine ? " is-active" : ""}`;
    mineBtn.dataset.communityFilter = "mine";
    mineBtn.setAttribute("aria-pressed", this.mine ? "true" : "false");
    mineBtn.appendChild(
      createSvgIcon({
        size: 13,
        paths: [
          { tag: "rect", attrs: { x: "3", y: "4", width: "18", height: "16", rx: "3" } },
          { tag: "path", attrs: { d: "M8 10h2m-1-1v2M14.5 11.5h.01M16.5 9.5h.01" } },
        ],
      }),
    );
    const mineLabel = document.createElement("span");
    mineLabel.textContent = t("pmCommunity.filter.mine");
    mineBtn.appendChild(mineLabel);
    mineBtn.addEventListener("click", () => this.setMine(!this.mine));
    nodes.push(mineBtn);

    // Auth chip or Sign-in button
    if (this.authStatus?.signedIn && this.authStatus.user) {
      const chip = document.createElement("div");
      chip.className = "pm-community-account-chip";
      chip.dataset.communityAuthStatus = "signed-in";

      const badge = document.createElement("span");
      badge.className = "pm-community-avatar-fallback";
      badge.style.background = getAuthorAvatarColor(
        this.authStatus.user.id || this.authStatus.user.handle,
      );
      badge.textContent = getAuthorInitial(this.authStatus.user);

      const name = document.createElement("span");
      name.className = "pm-community-account-name";
      name.textContent = this.authStatus.user.displayName || this.authStatus.user.handle;
      name.title = `@${this.authStatus.user.handle}`;

      chip.append(badge, name);
      nodes.push(chip);
    } else if (typeof this.opts.bridge.cloudBeginBrowserLogin === "function") {
      const signInBtn = document.createElement("button");
      signInBtn.type = "button";
      signInBtn.className = `pm-community-btn${this.authDrawerOpen ? " is-active" : ""}`;
      signInBtn.dataset.communityAction = "toggle-auth";
      signInBtn.disabled = this.authLoading;
      signInBtn.textContent = this.authLoading
        ? t("pmCloud.auth.loading")
        : t("pmCommunity.auth.signInBtn");
      signInBtn.addEventListener("click", () => {
        this.authDrawerOpen = !this.authDrawerOpen;
        this.authError = "";
        this.renderHeaderActions();
        this.renderAuthBanner();
      });
      nodes.push(signInBtn);
    }

    // Refresh button
    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "pm-community-btn is-icon-only";
    refreshBtn.dataset.communityAction = "refresh";
    refreshBtn.title = t("pmCommunity.action.refresh");
    refreshBtn.setAttribute("aria-label", t("pmCommunity.action.refresh"));
    refreshBtn.disabled = this.loading;
    refreshBtn.appendChild(
      createSvgIcon({
        size: 14,
        paths: [
          { tag: "polyline", attrs: { points: "23 4 23 10 17 10" } },
          { tag: "path", attrs: { d: "M20.49 15a9 9 0 1 1-2.12-9.36L23 10" } },
        ],
      }),
    );
    refreshBtn.addEventListener("click", () => void this.refresh());
    nodes.push(refreshBtn);

    // Return / Close button
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "pm-community-btn is-ghost";
    closeBtn.dataset.communityAction = "close";
    closeBtn.textContent = t("pmCommunity.action.back");
    closeBtn.addEventListener("click", () => this.close());
    nodes.push(closeBtn);

    host.replaceChildren(...nodes);
  }

  private renderToolbar(): void {
    const left = this.toolbarLeftEl;
    if (!left) return;
    const t = this.opts.t;
    const nodes: HTMLElement[] = [];

    // 1. Sort Segmented Tabs (最新发布 / 最多浏览 / 最多点赞)
    const sortGroup = document.createElement("div");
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

    // 2. Time Range Dropdown (不限时间 / 本周 / 本月)
    const rangeSelect = document.createElement("select");
    rangeSelect.className = "pm-community-select";
    rangeSelect.dataset.communityRange = "true";
    rangeSelect.setAttribute("aria-label", t("pmCommunity.range.aria"));

    const rangeDefs: ReadonlyArray<{ readonly id: CloudFeedTimeRange; readonly labelKey: I18nKey }> = [
      { id: "all", labelKey: "pmCommunity.range.all" },
      { id: "week", labelKey: "pmCommunity.range.week" },
      { id: "month", labelKey: "pmCommunity.range.month" },
    ];
    for (const def of rangeDefs) {
      const opt = document.createElement("option");
      opt.value = def.id;
      opt.textContent = t(def.labelKey);
      if (this.range === def.id) {
        opt.selected = true;
      }
      rangeSelect.appendChild(opt);
    }
    rangeSelect.value = this.range;
    rangeSelect.addEventListener("change", () => {
      const val = rangeSelect.value;
      if (val === "all" || val === "week" || val === "month") {
        this.setRange(val);
      }
    });
    nodes.push(rangeSelect);

    // 3. Engine filter pills (全部 / 2D / 3D)
    const engineGroup = document.createElement("div");
    engineGroup.className = "pm-community-engine-pills";
    const engineDefs: ReadonlyArray<{
      readonly id: CloudSupportedEngineId | null;
      readonly attr: string;
      readonly labelKey: I18nKey;
    }> = [
      { id: null, attr: "all", labelKey: "pmCommunity.engine.all" },
      { id: "phaser-2d", attr: "phaser-2d", labelKey: "pmCommunity.engine.2d" },
      { id: "three-3d", attr: "three-3d", labelKey: "pmCommunity.engine.3d" },
    ];
    for (const def of engineDefs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `pm-community-pill-btn${this.engineId === def.id ? " is-active" : ""}`;
      btn.dataset.communityEngine = def.attr;
      btn.setAttribute("aria-pressed", this.engineId === def.id ? "true" : "false");
      btn.textContent = t(def.labelKey);
      btn.addEventListener("click", () => this.setEngine(def.id));
      engineGroup.appendChild(btn);
    }
    nodes.push(engineGroup);

    // 4. Active tag pill (if filtering by a tag)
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

  private renderAuthBanner(): void {
    const host = this.authBannerHostEl;
    if (!host) return;
    // Hide top drawer when signed in, closed, or already showing the dedicated Mine signed-out card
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
      const iconWrap = document.createElement("div");
      iconWrap.className = "pm-community-state-icon";
      iconWrap.appendChild(
        createSvgIcon({
          size: 20,
          paths: [
            { tag: "path", attrs: { d: "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" } },
            { tag: "circle", attrs: { cx: "12", cy: "7", r: "4" } },
          ],
        }),
      );
      const heading = document.createElement("h3");
      heading.className = "pm-community-state-title";
      heading.textContent = t("pmCommunity.mine.signedOutTitle");
      const desc = document.createElement("p");
      desc.className = "pm-community-state-desc";
      desc.textContent = t("pmCommunity.mine.signedOutDesc");
      panel.append(iconWrap, heading, desc);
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
        this.renderHeaderActions();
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

    // 3. Initial loading skeleton
    if (this.loading && this.items.length === 0) {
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
            actionLabel: t("pmCommunity.action.refresh"),
            actionName: "retry",
            onAction: () => void this.refresh(),
          }),
        );
      }
      return;
    }

    // 6. Responsive 4-column 16:9 Card Grid
    const wrapper = document.createElement("div");
    wrapper.style.display = "flex";
    wrapper.style.flexDirection = "column";
    wrapper.style.gap = "16px";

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

    const originConfig: CloudOriginConfigInput = this.originInfo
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

    // 1. 16:9 Cover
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

    const engineBadge = document.createElement("span");
    engineBadge.className = "pm-community-engine-badge";
    engineBadge.textContent = card.engineId === "three-3d" ? "3D" : "2D";
    coverBox.appendChild(engineBadge);

    const playPill = document.createElement("span");
    playPill.className = "pm-community-play-pill";
    playPill.textContent = t("pmCommunity.card.playBadge");
    coverBox.appendChild(playPill);

    article.appendChild(coverBox);

    // 2. Card Meta & Footer (title, author avatar/initial + name, views, clickable like)
    const meta = document.createElement("div");
    meta.className = "pm-community-card-meta";

    const titleEl = document.createElement("h3");
    titleEl.className = "pm-community-card-title";
    titleEl.textContent = card.title;
    titleEl.title = card.title;
    meta.appendChild(titleEl);

    const foot = document.createElement("div");
    foot.className = "pm-community-card-foot";

    // Author
    const authorBox = document.createElement("div");
    authorBox.className = "pm-community-card-author";

    const authorFallback = document.createElement("span");
    authorFallback.className = "pm-community-avatar-fallback";
    authorFallback.style.background = getAuthorAvatarColor(card.author.id || card.author.handle);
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

    // Engagement stats (views + direct like button)
    const stats = document.createElement("div");
    stats.className = "pm-community-card-stats";

    const rawViews = Math.max(0, Math.floor(card.viewCount ?? 0));
    const viewsEl = document.createElement("span");
    viewsEl.className = "pm-community-stat-views";
    viewsEl.dataset.communityCardViews = card.releaseId;
    viewsEl.title = t("pmCommunity.metrics.viewsTitle", { count: rawViews });
    viewsEl.appendChild(createEyeIcon(13));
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
    likeBtn.appendChild(createHeartIcon(liked, 13));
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

    foot.append(authorBox, stats);
    meta.appendChild(foot);
    article.appendChild(meta);

    // 3. Hover Description Floating Tooltip Bubble (unclipped, pure textContent)
    const trimmedDesc = (card.description ?? "").trim();
    if (trimmedDesc.length > 0 || card.tags.length > 0) {
      const tooltip = document.createElement("div");
      tooltip.className = "pm-community-card-tooltip";
      tooltip.dataset.communityCardTooltip = card.releaseId;
      tooltip.setAttribute("role", "tooltip");

      if (trimmedDesc.length > 0) {
        const descP = document.createElement("p");
        descP.className = "pm-community-card-tooltip-text";
        descP.textContent = trimmedDesc;
        tooltip.appendChild(descP);
      }

      if (card.tags.length > 0) {
        const tagsRow = document.createElement("div");
        tagsRow.className = "pm-community-card-tooltip-tags";
        for (const tag of card.tags.slice(0, CLOUD_LIMITS.maxTagsPerRelease)) {
          const chip = document.createElement("span");
          chip.className = "pm-community-tag-chip";
          chip.textContent = `#${tag}`;
          tagsRow.appendChild(chip);
        }
        tooltip.appendChild(tagsRow);
      }

      article.appendChild(tooltip);
    }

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
