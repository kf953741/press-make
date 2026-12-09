import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLOUD_CLEAN_COVER_BRIDGE_EVENTS,
  type CloudBeginBrowserLoginResult,
  type CloudDesktopAuthStatus,
  type CloudDesktopPublishRequest,
  type CloudDesktopPublishResult,
  type CloudDesktopSaveCoverResult,
  type CloudLocalReleaseReceipt,
  type CloudPublishedRelease,
  type CloudRemixAttributionRecord,
  type CloudUploadProgressEvent,
  type PressMakeCloudDesktopBridge,
} from "@pressmake/cloud-contract";
import { createWorkbenchI18n, I18N_DICTIONARIES, type I18nKey } from "../i18n.js";
import {
  captureCleanCloudCover,
  computeCentered16x9CropPlan,
  resolveLockedLocalPreviewOrigin,
  type CleanCoverCanvasContextLike,
  type CleanCoverCanvasLike,
  type CleanCoverMessageEventLike,
  type CleanCoverMessageTargetLike,
} from "./clean-cover-capture.js";
import {
  type CloudPublishPanelOptions,
  type CloudShipCheckState,
  type CloudStageGuardEvaluation,
} from "./cloud-publish-panel.js";
import {
  createCloudPublishPanel,
  formatCloudUploadPercent,
  isCloudEngineSupported,
  isSafeExternalHttpUrl,
  type CloudPublishTargetInfo,
} from "./index.js";
import { renderLocalCloudQrSvg } from "./local-qr-svg.js";

// ============================================================================
// Lightweight Safe DOM Harness (throws on any unsafe innerHTML assignment)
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
  autocomplete = "";
  maxLength = 0;
  rows = 0;
  disabled = false;
  checked = false;
  open = false;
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
    throw new Error("Unsafe innerHTML read is forbidden in CloudPublishPanel");
  }

  set innerHTML(_value: string) {
    throw new Error("Unsafe innerHTML write is forbidden in CloudPublishPanel");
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
    this.children.length = 0;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === "id") this.id = value;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }

  append(...nodes: Array<FakeElement | string>): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        this._textContent += node;
      } else {
        this.children.push(node);
      }
    }
  }

  replaceChildren(...nodes: Array<FakeElement | string>): void {
    this.children.length = 0;
    this._textContent = "";
    this.append(...nodes);
  }

  addEventListener(type: string, listener: (ev?: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  dispatchEvent(type: string, ev: Record<string, unknown> = {}): void {
    const arr = this.listeners.get(type) ?? [];
    for (const fn of [...arr]) {
      fn({ preventDefault: () => {}, stopPropagation: () => {}, target: this, ...ev });
    }
  }

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent("click");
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

function makeSignedInStatus(overrides?: Partial<CloudDesktopAuthStatus>): CloudDesktopAuthStatus {
  return {
    signedIn: true,
    portalOrigin: "https://play.bigsmart.cc",
    user: {
      id: "usr_01",
      handle: "sunlit_maker",
      displayName: "Sunlit Maker",
      avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
      providers: ["github", "email"],
      isAdmin: false,
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    quotas: {
      dailyPublishesUsed: 2,
      dailyPublishesLimit: 10,
      activeReleasesUsed: 4,
      activeReleasesLimit: 50,
      dailyUploadBytesUsed: 4 * 1024 * 1024,
      dailyUploadBytesLimit: 150 * 1024 * 1024,
      totalStorageBytesUsed: 12 * 1024 * 1024,
      totalStorageBytesLimit: 500 * 1024 * 1024,
    },
    expiresAt: "2027-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeRelease(overrides?: Partial<CloudPublishedRelease>): CloudPublishedRelease {
  return {
    releaseId: "rel0123456789ab",
    title: "Sunlit Cove",
    description: "Relaxing boat adventure",
    tags: ["arcade", "ocean"],
    engineId: "phaser-2d",
    servingProfile: "standard-static",
    visibility: "unlisted",
    status: "active",
    entry: "index.html",
    totalBytes: 1_240_000,
    fileCount: 14,
    artifactDigestHex: "a".repeat(64),
    requiresWasmEval: false,
    playUrl: "https://play.bigsmart.cc/g/rel0123456789ab",
    sandboxOrigin: "https://g-rel0123456789ab.bigsmart.cc",
    projectKey: "proj-a",
    revisionNumber: 3,
    author: {
      id: "usr_01",
      handle: "sunlit_maker",
      displayName: "Sunlit Maker",
    },
    publishedAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T10:00:00.000Z",
    ...overrides,
  };
}

function makeReceipt(overrides?: Partial<CloudLocalReleaseReceipt>): CloudLocalReleaseReceipt {
  return {
    schemaVersion: 1,
    releaseId: "rel0123456789ab",
    portalOrigin: "https://play.bigsmart.cc",
    playUrl: "https://play.bigsmart.cc/g/rel0123456789ab",
    sandboxOrigin: "https://g-rel0123456789ab.bigsmart.cc",
    visibility: "unlisted",
    status: "active",
    title: "Sunlit Cove",
    description: "Relaxing boat adventure",
    tags: ["arcade", "ocean"],
    revision: 3,
    artifactDigestHex: "a".repeat(64),
    fileCount: 14,
    totalBytes: 1_240_000,
    publishedAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T10:00:00.000Z",
    qrSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
    ...overrides,
  };
}

function makePublishResult(overrides?: Partial<CloudDesktopPublishResult>): CloudDesktopPublishResult {
  const release = makeRelease();
  const receipt = makeReceipt();
  return {
    ok: true,
    release,
    receipt,
    ...(receipt.qrSvg ? { qrSvg: receipt.qrSvg } : {}),
    warnings: [],
    ...overrides,
  };
}

function makeBoundPublishResult(req: CloudDesktopPublishRequest): CloudDesktopPublishResult {
  const projectSlug = req.projectSlug ?? "sunlit-cove";
  const projectUrl = `https://play.bigsmart.cc/p/${projectSlug}`;
  const metadata = {
    projectSlug,
    projectUrl,
    artifactDigestHex: req.expectedArtifactDigestHex!,
    visibility: req.visibility,
    allowRemix: Boolean(req.allowRemix),
  };
  return makePublishResult({
    projectUrl,
    release: makeRelease({
      ...metadata,
      projectKey: req.projectId,
      author: { ...makeRelease().author, id: req.expectedCloudAuthorId! },
    }),
    receipt: makeReceipt({ ...metadata, revision: req.revision }),
  });
}

function makeTarget(overrides?: Partial<CloudPublishTargetInfo>): CloudPublishTargetInfo {
  return {
    projectId: "proj-a",
    projectSessionId: "sess-a",
    projectName: "Sunlit Cove",
    revision: 3,
    engineId: "phaser-2d",
    servingProfile: "standard-static",
    hasCover: true,
    coverDataUrl: "data:image/png;base64,AAAA",
    ...overrides,
  };
}

describe("CloudPublishPanel (PressMake Cloud Phase 1 Workbench UI)", () => {
  beforeEach(() => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => new FakeElement(tag),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setupHarness(options?: {
    target?: CloudPublishTargetInfo | null;
    bridge?: Partial<PressMakeCloudDesktopBridge>;
    locale?: "zh-CN" | "en-US";
    useExternalModeBar?: boolean;
    onCaptureCleanCover?: CloudPublishPanelOptions["onCaptureCleanCover"];
    onRunFullShipCheck?: CloudPublishPanelOptions["onRunFullShipCheck"];
    getShipCheckState?: CloudPublishPanelOptions["getShipCheckState"];
    onEnsureShipCheckReadiness?: CloudPublishPanelOptions["onEnsureShipCheckReadiness"];
    getStageGuard?: CloudPublishPanelOptions["getStageGuard"];
    onPrepareBeforePublish?: CloudPublishPanelOptions["onPrepareBeforePublish"];
    onStageGuardAction?: CloudPublishPanelOptions["onStageGuardAction"];
    isModalOpen?: CloudPublishPanelOptions["isModalOpen"];
    renderQrSvg?: CloudPublishPanelOptions["renderQrSvg"];
  }) {
    let currentTarget: CloudPublishTargetInfo | null =
      options && "target" in options ? (options.target ?? null) : makeTarget();
    const i18n = createWorkbenchI18n({ initialLocale: options?.locale ?? "zh-CN", storage: null });
    const container = new FakeElement("section");
    const modeBar = options?.useExternalModeBar ? new FakeElement("div") : null;
    const legacyHost = new FakeElement("div");
    const legacyRunBtn = new FakeElement("button");
    const legacyStatus = new FakeElement("span");
    const progressListeners = new Set<(ev: CloudUploadProgressEvent) => void>();

    const copyText = vi.fn();
    const openExternalUrl = vi.fn();
    const showToast = vi.fn();
    const onOpenLanShare = vi.fn();
    const onOpenExportFallback = vi.fn();
    const onCaptureCover = vi.fn();
    const onPublished = vi.fn();

    const bridge: PressMakeCloudDesktopBridge = {
      cloudGetAuthStatus: vi.fn(async () => makeSignedInStatus()),
      cloudBeginBrowserLogin: vi.fn(async (): Promise<CloudBeginBrowserLoginResult> => ({
        state: "state-token-0123456789abcdef",
        authorizeUrl: "https://play.bigsmart.cc/auth/desktop?state=state-token-0123456789abcdef",
        loopbackListening: true,
        expiresAt: "2026-12-06T12:00:00.000Z",
      })),
      cloudCompleteDesktopLogin: vi.fn(async () => makeSignedInStatus()),
      cloudLogout: vi.fn(async () => ({ ok: true as const })),
      cloudPublishRevision: vi.fn(async (req) => req.expectedArtifactDigestHex
        ? makeBoundPublishResult(req)
        : makePublishResult()),
      cloudCancelPublish: vi.fn(async () => ({ canceled: true })),
      cloudListMyReleases: vi.fn(async () => ({ items: [], nextCursor: null })),
      cloudListLocalReceipts: vi.fn(async () => []),
      cloudUpdateRelease: vi.fn(async (req) =>
        makeRelease({
          releaseId: req.releaseId,
          ...(req.patch.visibility ? { visibility: req.patch.visibility } : {}),
          ...(req.patch.title ? { title: req.patch.title } : {}),
          ...(req.patch.description !== undefined ? { description: req.patch.description } : {}),
        }),
      ),
      cloudUnpublishRelease: vi.fn(async (req) => ({
        ok: true as const,
        releaseId: req.releaseId,
        cachePurged: true,
      })),
      onCloudPublishProgress: vi.fn((cb) => {
        progressListeners.add(cb);
        return () => progressListeners.delete(cb);
      }),
      ...options?.bridge,
    };

    let opSeq = 0;
    const panel = createCloudPublishPanel({
      container: container as unknown as HTMLElement,
      modeBar: modeBar as unknown as HTMLElement | null,
      legacyHost: legacyHost as unknown as HTMLElement,
      legacyFooterElements: [
        legacyRunBtn as unknown as HTMLElement,
        legacyStatus as unknown as HTMLElement,
      ],
      bridge,
      getTarget: () => currentTarget,
      t: i18n.t,
      copyText,
      openExternalUrl,
      showToast,
      onOpenLanShare,
      onOpenExportFallback,
      onCaptureCover,
      ...(options?.onCaptureCleanCover ? { onCaptureCleanCover: options.onCaptureCleanCover } : {}),
      ...(options?.onRunFullShipCheck ? { onRunFullShipCheck: options.onRunFullShipCheck } : {}),
      ...(options?.getShipCheckState ? { getShipCheckState: options.getShipCheckState } : {}),
      ...(options?.onEnsureShipCheckReadiness
        ? { onEnsureShipCheckReadiness: options.onEnsureShipCheckReadiness }
        : {}),
      ...(options?.getStageGuard ? { getStageGuard: options.getStageGuard } : {}),
      ...(options?.onPrepareBeforePublish ? { onPrepareBeforePublish: options.onPrepareBeforePublish } : {}),
      ...(options?.onStageGuardAction ? { onStageGuardAction: options.onStageGuardAction } : {}),
      ...(options?.isModalOpen ? { isModalOpen: options.isModalOpen } : {}),
      ...(options?.renderQrSvg ? { renderQrSvg: options.renderQrSvg } : {}),
      onPublished,
      createPublishOpId: () => `op-${++opSeq}`,
    });

    const emitProgress = (event: CloudUploadProgressEvent) => {
      for (const listener of [...progressListeners]) listener(event);
    };

    const setTarget = (next: CloudPublishTargetInfo | null) => {
      currentTarget = next;
    };

    return {
      panel,
      container,
      modeBar,
      legacyHost,
      legacyRunBtn,
      legacyStatus,
      bridge,
      copyText,
      openExternalUrl,
      showToast,
      onOpenLanShare,
      onOpenExportFallback,
      onCaptureCover,
      onPublished,
      emitProgress,
      setTarget,
    };
  }

  it("switches cleanly between PressMake Cloud (default), LAN QR quick jump, and Self-Host legacy mode", async () => {
    const h = setupHarness({ useExternalModeBar: true });
    expect(h.panel.getMode()).toBe("pressmake-cloud");
    expect(h.legacyHost.classList.contains("hidden")).toBe(true);
    expect(h.legacyRunBtn.classList.contains("hidden")).toBe(true);
    expect(h.legacyStatus.classList.contains("hidden")).toBe(true);

    // Switch to LAN QR mode and invoke quick jump
    const lanTab = h.modeBar!.querySelector('[data-cloud-mode="lan-qr"]');
    expect(lanTab).not.toBeNull();
    lanTab!.click();
    expect(h.panel.getMode()).toBe("lan-qr");
    expect(h.legacyHost.classList.contains("hidden")).toBe(true);
    const openLanBtn = h.container.querySelector('[data-cloud-action="open-lan-share"]');
    expect(openLanBtn).not.toBeNull();
    openLanBtn!.click();
    expect(h.onOpenLanShare).toHaveBeenCalledTimes(1);

    // Switch to Self-Host mode -> reveals legacy host and footer buttons
    const selfHostTab = h.modeBar!.querySelector('[data-cloud-mode="self-host"]');
    selfHostTab!.click();
    expect(h.panel.getMode()).toBe("self-host");
    expect(h.legacyHost.classList.contains("hidden")).toBe(false);
    expect(h.legacyRunBtn.classList.contains("hidden")).toBe(false);
    expect(h.legacyStatus.classList.contains("hidden")).toBe(false);

    // Switch back to PressMake Cloud -> hides legacy controls again
    h.modeBar!.querySelector('[data-cloud-mode="pressmake-cloud"]')!.click();
    await flushMicrotasks();
    expect(h.panel.getMode()).toBe("pressmake-cloud");
    expect(h.legacyHost.classList.contains("hidden")).toBe(true);
    expect(h.legacyRunBtn.classList.contains("hidden")).toBe(true);
  });

  it("handles signed-out GitHub/Email login, manual one-time code fallback, quota display, and logout", async () => {
    const beginMock = vi
      .fn<PressMakeCloudDesktopBridge["cloudBeginBrowserLogin"]>()
      .mockResolvedValueOnce({
        state: "github-state-1234567890abcdef",
        authorizeUrl: "https://play.bigsmart.cc/auth/desktop?provider=github",
        loopbackListening: true,
        expiresAt: "2026-12-06T12:00:00.000Z",
      })
      .mockResolvedValueOnce({
        state: "email-state-1234567890abcdef",
        authorizeUrl: "https://play.bigsmart.cc/auth/desktop?provider=email",
        loopbackListening: false,
        expiresAt: "2026-12-06T12:00:00.000Z",
      });

    const h = setupHarness({
      bridge: {
        cloudGetAuthStatus: vi.fn(async () => makeSignedOutStatus()),
        cloudBeginBrowserLogin: beginMock,
      },
    });
    await h.panel.refreshAll();

    // Publish button disabled while signed out
    const publishBtn = h.container.querySelector('[data-cloud-action="publish"]');
    expect(publishBtn?.disabled).toBe(true);

    // Manual code submission before starting login shows guidance error
    h.container.querySelector('[data-cloud-action="complete-login"]')!.click();
    await flushMicrotasks();
    expect(h.bridge.cloudCompleteDesktopLogin).not.toHaveBeenCalled();
    expect(h.container.querySelector('[data-cloud-alert="auth-error"]')?.textContent).toContain("GitHub");

    // Start GitHub login (loopback active -> manual details collapsed)
    h.container.querySelector('[data-cloud-action="login-github"]')!.click();
    await flushMicrotasks();
    expect(beginMock).toHaveBeenCalledWith({ provider: "github" });
    expect(h.container.querySelector('[data-cloud-pending-login="true"]')).not.toBeNull();
    expect(h.container.querySelector('[data-cloud-manual-fallback="true"]')?.open).toBe(false);

    // Start Email login (no loopback -> manual details auto-opened)
    h.container.querySelector('[data-cloud-action="login-email"]')!.click();
    await flushMicrotasks();
    expect(beginMock).toHaveBeenCalledWith({ provider: "email" });
    expect(h.container.querySelector('[data-cloud-manual-fallback="true"]')?.open).toBe(true);

    // Paste one-time code and complete login
    const codeInput = h.container.querySelector('[data-cloud-input="auth-code"]')!;
    codeInput.value = "  otc-valid-code-9876543210  ";
    codeInput.dispatchEvent("input");
    h.container.querySelector('[data-cloud-action="complete-login"]')!.click();
    await flushMicrotasks();

    expect(h.bridge.cloudCompleteDesktopLogin).toHaveBeenCalledWith({
      code: "otc-valid-code-9876543210",
      state: "email-state-1234567890abcdef",
    });
    expect(h.panel.getAuthStatus()?.signedIn).toBe(true);
    expect(h.container.querySelector('[data-cloud-quota="true"]')?.textContent).toContain("2/10");
    expect(h.container.querySelector('[data-cloud-quota="true"]')?.textContent).toContain("4/50");
    expect(h.container.querySelector('[data-cloud-action="publish"]')?.disabled).toBe(false);

    // Logout resets to signed out
    h.container.querySelector('[data-cloud-action="logout"]')!.click();
    await flushMicrotasks();
    expect(h.bridge.cloudLogout).toHaveBeenCalledTimes(1);
    expect(h.panel.getAuthStatus()?.signedIn).toBe(false);
    expect(h.container.querySelector('[data-cloud-action="login-github"]')).not.toBeNull();
  });

  it("blocks Godot 4 and unsupported serving profiles with export fallback guidance", async () => {
    const h = setupHarness({
      target: makeTarget({ engineId: "godot-4", projectName: "Godot Quest" }),
    });
    await h.panel.refreshAll();

    const alert = h.container.querySelector('[data-cloud-alert="unsupported-engine"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain("Godot 4");

    const publishBtn = h.container.querySelector('[data-cloud-action="publish"]');
    expect(publishBtn?.disabled).toBe(true);

    // Programmatic publish must also refuse
    expect(await h.panel.publish()).toBeNull();
    expect(h.bridge.cloudPublishRevision).not.toHaveBeenCalled();

    // Clicking export fallback triggers callback
    h.container.querySelector('[data-cloud-action="open-export-fallback"]')!.click();
    expect(h.onOpenExportFallback).toHaveBeenCalledTimes(1);

    // Serving profile cross-origin-isolated is also blocked
    expect(isCloudEngineSupported({ engineId: "phaser-2d", servingProfile: "cross-origin-isolated" }).supported).toBe(false);
    expect(isCloudEngineSupported({ engineId: "three-3d", servingProfile: "standard-static" }).supported).toBe(true);
  });

  it("validates visibility, title, description, tags (max 6 / dedupe / chars), and cover toggle", async () => {
    const h = setupHarness();
    await h.panel.refreshAll();

    // Default visibility is unlisted -> switch to public
    const visPublic = h.container.querySelector('[data-cloud-visibility="public"]')!;
    const visUnlisted = h.container.querySelector('[data-cloud-visibility="unlisted"]')!;
    expect(visUnlisted.getAttribute("aria-checked")).toBe("true");
    visPublic.click();
    expect(h.container.querySelector('[data-cloud-visibility="public"]')?.getAttribute("aria-checked")).toBe("true");

    // Empty title rejected
    const titleInput = h.container.querySelector('[data-cloud-input="title"]')!;
    titleInput.value = "   ";
    titleInput.dispatchEvent("input");
    await h.panel.publish();
    expect(h.bridge.cloudPublishRevision).not.toHaveBeenCalled();
    expect(h.container.querySelector('[data-cloud-alert="form-error"]')).not.toBeNull();

    // Restore valid title, test >500 description rejection
    const titleInput2 = h.container.querySelector('[data-cloud-input="title"]')!;
    titleInput2.value = "Sunlit Cove Deluxe";
    titleInput2.dispatchEvent("input");
    const descInput = h.container.querySelector('[data-cloud-input="description"]')!;
    descInput.value = "x".repeat(501);
    descInput.dispatchEvent("input");
    expect(h.container.querySelector('[data-cloud-counter="description"]')?.classList.contains("is-over")).toBe(true);
    await h.panel.publish();
    expect(h.bridge.cloudPublishRevision).not.toHaveBeenCalled();

    // Valid description
    const descInput2 = h.container.querySelector('[data-cloud-input="description"]')!;
    descInput2.value = "Sailing through warm islands";
    descInput2.dispatchEvent("input");

    // Tags validation: invalid chars, duplicate, max 6, and removal
    expect(h.panel.addTag("bad@tag!")).toBe(false);
    expect(h.container.querySelector('[data-cloud-alert="tag-error"]')).not.toBeNull();

    for (const tag of ["action", "cozy", "boat", "pixel", "island", "chill"]) {
      expect(h.panel.addTag(tag)).toBe(true);
    }
    expect(h.panel.addTag("seventh")).toBe(false); // max 6 enforced
    h.panel.removeTag("chill");
    expect(h.panel.addTag("ACTION")).toBe(false); // case-insensitive dedupe
    expect(h.panel.addTag("indie")).toBe(true);

    // Uncheck cover toggle
    const coverCheck = h.container.querySelector('[data-cloud-input="include-cover"]')!;
    coverCheck.checked = false;
    coverCheck.dispatchEvent("change");

    const res = await h.panel.publish();
    expect(res).not.toBeNull();
    expect(h.bridge.cloudPublishRevision).toHaveBeenCalledWith({
      publishOpId: "op-1",
      projectId: "proj-a",
      projectSessionId: "sess-a",
      expectedCloudAuthorId: "usr_01",
      revision: 3,
      title: "Sunlit Cove Deluxe",
      description: "Sailing through warm islands",
      tags: ["action", "cozy", "boat", "pixel", "island", "indie"],
      visibility: "public",
      includeCover: false,
    });
  });

  it("streams real-time upload progress and supports canceling an in-flight publish", async () => {
    const publishDeferred = deferred<CloudDesktopPublishResult>();
    const h = setupHarness({
      bridge: {
        cloudPublishRevision: vi.fn(() => publishDeferred.promise),
      },
    });
    await h.panel.refreshAll();

    const publishPromise = h.panel.publish();
    expect(h.panel.isPublishBusy()).toBe(true);
    expect(h.container.querySelector('[data-cloud-section="progress"]')).not.toBeNull();
    await flushMicrotasks();
    expect(h.bridge.cloudPublishRevision).toHaveBeenCalledTimes(1);

    // Emit staged progress for active op
    h.emitProgress({
      publishOpId: "op-1",
      projectId: "proj-a",
      revision: 3,
      stage: "uploading_files",
      completedFiles: 4,
      totalFiles: 8,
      uploadedBytes: 512_000,
      totalBytes: 1_024_000,
      currentFilePath: "assets/boat.png",
    });

    const progressSection = h.container.querySelector('[data-cloud-section="progress"]')!;
    expect(progressSection.textContent).toContain("50%");
    expect(progressSection.textContent).toContain("4 / 8");
    expect(progressSection.textContent).toContain("assets/boat.png");

    // Progress event from unrelated opId must be ignored
    h.emitProgress({
      publishOpId: "op-other",
      projectId: "proj-a",
      revision: 3,
      stage: "committing",
      completedFiles: 8,
      totalFiles: 8,
      uploadedBytes: 1_024_000,
      totalBytes: 1_024_000,
    });
    expect(h.container.querySelector('[data-cloud-section="progress"]')?.textContent).toContain("50%");

    // Click cancel
    h.container.querySelector('[data-cloud-action="cancel-publish"]')!.click();
    await flushMicrotasks();
    expect(h.bridge.cloudCancelPublish).toHaveBeenCalledWith({ publishOpId: "op-1" });

    // Reject underlying publish as AbortError -> clean cancel without error alert
    const abortErr = Object.assign(new Error("Publish canceled"), { name: "AbortError" });
    publishDeferred.reject(abortErr);
    expect(await publishPromise).toBeNull();
    expect(h.panel.isPublishBusy()).toBe(false);
    expect(h.container.querySelector('[data-cloud-alert="form-error"]')).toBeNull();
    expect(h.showToast).toHaveBeenCalledWith(expect.stringContaining("已取消"), expect.any(Number));

    // Verify percent helper directly
    expect(
      formatCloudUploadPercent({
        publishOpId: "op-1",
        projectId: "proj-a",
        revision: 3,
        stage: "done",
        completedFiles: 8,
        totalFiles: 8,
        uploadedBytes: 100,
        totalBytes: 100,
      }),
    ).toBe(100);
  });

  it("renders publish result card with QR image, badges, copy link, copy share text, and external play", async () => {
    const h = setupHarness();
    await h.panel.refreshAll();

    await h.panel.publish();

    const resultCard = h.container.querySelector('[data-cloud-section="result"]');
    expect(resultCard).not.toBeNull();
    expect(resultCard!.querySelector('[data-cloud-result-visibility="unlisted"]')).not.toBeNull();
    expect(resultCard!.querySelector('[data-cloud-result-version="3"]')?.textContent).toContain("v3");
    expect(resultCard!.textContent).toContain("rel0123456789ab");

    const qrImg = resultCard!.querySelector(".pm-cloud-result-qr");
    expect(qrImg).not.toBeNull();
    expect(qrImg!.src).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);

    resultCard!.querySelector('[data-cloud-action="result-copy-link"]')!.click();
    expect(h.copyText).toHaveBeenCalledWith(
      "https://play.bigsmart.cc/g/rel0123456789ab",
      expect.any(String),
    );

    resultCard!.querySelector('[data-cloud-action="result-copy-share"]')!.click();
    expect(h.copyText).toHaveBeenCalledWith(
      expect.stringContaining("https://play.bigsmart.cc/g/rel0123456789ab"),
      expect.any(String),
    );

    resultCard!.querySelector('[data-cloud-action="result-open-play"]')!.click();
    expect(h.openExternalUrl).toHaveBeenCalledWith("https://play.bigsmart.cc/g/rel0123456789ab");
    expect(h.onPublished).toHaveBeenCalledTimes(1);
  });

  it("manages published releases: merges cloud & local receipts, toggles visibility, edits metadata, and confirms unpublish", async () => {
    const cloudRel = makeRelease({
      releaseId: "relcloud0000001",
      title: "Cloud Title",
      visibility: "unlisted",
      publishedAt: "2026-12-06T11:00:00.000Z",
    });
    const localOnlyReceipt = makeReceipt({
      releaseId: "rellocal0000002",
      title: "Local Draft Receipt",
      publishedAt: "2026-12-05T09:00:00.000Z",
    });

    const h = setupHarness({
      bridge: {
        cloudListMyReleases: vi.fn(async () => ({ items: [cloudRel], nextCursor: null })),
        cloudListLocalReceipts: vi.fn(async () => [localOnlyReceipt]),
      },
    });
    await h.panel.refreshAll();

    const items = h.panel.getManagedReleases();
    expect(items.map((x) => x.releaseId)).toEqual(["relcloud0000001", "rellocal0000002"]);

    const cloudCard = h.container.querySelector('[data-release-id="relcloud0000001"]')!;
    expect(cloudCard).not.toBeNull();

    // Copy link
    cloudCard.querySelector('[data-cloud-release-action="copy"]')!.click();
    expect(h.copyText).toHaveBeenCalledWith(cloudRel.playUrl, expect.any(String));

    // Toggle Unlisted -> Public
    cloudCard.querySelector('[data-cloud-release-action="toggle-visibility"]')!.click();
    await flushMicrotasks();
    expect(h.bridge.cloudUpdateRelease).toHaveBeenCalledWith({
      releaseId: "relcloud0000001",
      patch: { visibility: "public" },
      projectId: "proj-a",
      projectSessionId: "sess-a",
    });
    expect(
      h.container.querySelector('[data-release-id="relcloud0000001"]')?.dataset.releaseVisibility,
    ).toBe("public");

    // Inline Edit title & description
    h.container
      .querySelector('[data-release-id="relcloud0000001"]')!
      .querySelector('[data-cloud-release-action="edit"]')!
      .click();
    const editor = h.container.querySelector('[data-cloud-release-editor="relcloud0000001"]')!;
    expect(editor).not.toBeNull();
    const editTitle = editor.querySelector('[data-cloud-edit-input="title"]')!;
    const editDesc = editor.querySelector('[data-cloud-edit-input="description"]')!;
    editTitle.value = "Updated Title";
    editTitle.dispatchEvent("input");
    editDesc.value = "Updated description text";
    editDesc.dispatchEvent("input");
    editor.querySelector('[data-cloud-release-action="save-edit"]')!.click();
    await flushMicrotasks();
    expect(h.bridge.cloudUpdateRelease).toHaveBeenLastCalledWith({
      releaseId: "relcloud0000001",
      patch: { title: "Updated Title", description: "Updated description text" },
      projectId: "proj-a",
      projectSessionId: "sess-a",
    });
    expect(
      h.container.querySelector('[data-release-id="relcloud0000001"]')?.textContent,
    ).toContain("Updated Title");

    // Two-step unpublish confirmation
    h.container
      .querySelector('[data-release-id="relcloud0000001"]')!
      .querySelector('[data-cloud-release-action="unpublish"]')!
      .click();
    expect(h.bridge.cloudUnpublishRelease).not.toHaveBeenCalled();

    const confirmBox = h.container.querySelector('[data-cloud-unpublish-confirm="relcloud0000001"]')!;
    expect(confirmBox).not.toBeNull();
    confirmBox.querySelector('[data-cloud-release-action="confirm-unpublish"]')!.click();
    await flushMicrotasks();

    expect(h.bridge.cloudUnpublishRelease).toHaveBeenCalledWith({
      releaseId: "relcloud0000001",
      projectId: "proj-a",
      projectSessionId: "sess-a",
    });
    expect(
      h.container.querySelector('[data-release-id="relcloud0000001"]')?.dataset.releaseStatus,
    ).toBe("unpublished_by_author");
  });

  it("enforces generation fencing on project switch so stale async responses never cross-contaminate", async () => {
    const stalePublish = deferred<CloudDesktopPublishResult>();
    const staleReleases = deferred<{ items: CloudPublishedRelease[]; nextCursor: null }>();
    const h = setupHarness({
      bridge: {
        cloudPublishRevision: vi.fn(() => stalePublish.promise),
        cloudListMyReleases: vi
          .fn<PressMakeCloudDesktopBridge["cloudListMyReleases"]>()
          .mockReturnValueOnce(staleReleases.promise)
          .mockResolvedValue({ items: [], nextCursor: null }),
      },
    });

    await h.panel.refreshAuthStatus();
    const releasesPromise = h.panel.refreshReleases();
    const publishPromise = h.panel.publish();
    expect(h.panel.isPublishBusy()).toBe(true);
    await flushMicrotasks();
    expect(h.bridge.cloudPublishRevision).toHaveBeenCalledTimes(1);

    // Switch to Project B and reset panel
    h.setTarget(
      makeTarget({
        projectId: "proj-b",
        projectSessionId: "sess-b",
        projectName: "Rune Vault 3D",
        engineId: "three-3d",
        revision: 1,
      }),
    );
    h.panel.resetForProjectSwitch();

    expect(h.bridge.cloudCancelPublish).toHaveBeenCalledWith({ publishOpId: "op-1" });
    expect(h.panel.isPublishBusy()).toBe(false);
    expect(h.container.querySelector('[data-cloud-input="title"]')?.value).toBe("Rune Vault 3D");

    // Emit stale progress & resolve stale Project A calls
    h.emitProgress({
      publishOpId: "op-1",
      projectId: "proj-a",
      revision: 3,
      stage: "uploading_files",
      completedFiles: 5,
      totalFiles: 5,
      uploadedBytes: 1000,
      totalBytes: 1000,
    });
    staleReleases.resolve({
      items: [makeRelease({ releaseId: "relstaleproj001", title: "Stale Project A Release" })],
      nextCursor: null,
    });
    stalePublish.resolve(makePublishResult());

    await Promise.all([releasesPromise, publishPromise]);
    await flushMicrotasks();

    // Nothing from Project A leaked into Project B
    expect(h.panel.getLastPublishResult()).toBeNull();
    expect(h.panel.getManagedReleases()).toEqual([]);
    expect(h.onPublished).not.toHaveBeenCalled();
    expect(h.container.querySelector('[data-cloud-section="result"]')).toBeNull();
    expect(h.container.querySelector('[data-cloud-section="progress"]')).toBeNull();
    expect(h.container.textContent).not.toContain("Stale Project A Release");
  });

  it("prevents XSS via textContent-only DOM construction and sanitizes unsafe URLs", async () => {
    const xssTitle = '<img src=x onerror="alert(1)"><script>evil()</script>';
    const xssDesc = '"><svg onload=alert(2)>';
    const xssName = "<script>window.pwned=1</script>";

    const hostileRelease = makeRelease({
      releaseId: "relxss0000000001",
      title: xssTitle,
      description: xssDesc,
      playUrl: "javascript:alert(3)",
    });

    const h = setupHarness({
      bridge: {
        cloudGetAuthStatus: vi.fn(async () =>
          makeSignedInStatus({
            user: {
              id: "usr_xss",
              handle: "<b>bad</b>",
              displayName: xssName,
              avatarUrl: "javascript:alert(4)",
              providers: ["github"],
              isAdmin: false,
              createdAt: "2026-12-01T00:00:00.000Z",
            },
          }),
        ),
        cloudListMyReleases: vi.fn(async () => ({ items: [hostileRelease], nextCursor: null })),
      },
    });
    await h.panel.refreshAll();

    // FakeElement throws on any innerHTML access; verify zero injected <script>/<svg> nodes
    expect(h.container.querySelectorAll("script")).toHaveLength(0);
    expect(h.container.querySelectorAll("svg")).toHaveLength(0);
    // Unsafe javascript: avatarUrl is NOT rendered as <img>; fallback initial is used instead
    expect(h.container.querySelector(".pm-cloud-avatar")).toBeNull();
    expect(h.container.querySelector(".pm-cloud-avatar-fallback")).not.toBeNull();

    // Hostile strings are rendered strictly as literal textContent
    const relCard = h.container.querySelector('[data-release-id="relxss0000000001"]')!;
    expect(relCard.textContent).toContain(xssTitle);
    expect(relCard.textContent).toContain(xssDesc);
    // Unsafe javascript: playUrl hides external Open button
    expect(relCard.querySelector('[data-cloud-release-action="open"]')).toBeNull();

    // URL policy helper verification
    expect(isSafeExternalHttpUrl("https://play.bigsmart.cc/g/abc123456789")).toBe(true);
    expect(isSafeExternalHttpUrl("http://localhost:8787/g/abc123456789")).toBe(true);
    expect(isSafeExternalHttpUrl("http://play.localhost:8787/g/abc123456789")).toBe(true);
    expect(isSafeExternalHttpUrl("http://evil.example.com/phish")).toBe(false);
    expect(isSafeExternalHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalHttpUrl("https://user:password@play.bigsmart.cc/g/abc123456789")).toBe(false);
    expect(isSafeExternalHttpUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
  });

  it("renders cleanly in en-US locale as well as zh-CN and keeps pmCloud.* i18n parity without jargon", async () => {
    const h = setupHarness({ locale: "en-US" });
    await h.panel.refreshAll();
    expect(h.container.textContent).toContain("Publish Current Version");
    expect(h.container.textContent).toContain("Published Releases");

    const zhKeys = Object.keys(I18N_DICTIONARIES["zh-CN"]).sort() as I18nKey[];
    const enKeys = Object.keys(I18N_DICTIONARIES["en-US"]).sort() as I18nKey[];
    expect(enKeys).toEqual(zhKeys);

    const placeholders = (s: string) => [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!).sort();
    const pmCloudKeys = zhKeys.filter((k) => k.startsWith("pmCloud."));
    expect(pmCloudKeys.length).toBeGreaterThanOrEqual(80);

    const forbiddenJargon = /\b(?:PKCE|R2|D1|staging|manifest|SHA-256|CAS|RPC|Worker)\b/i;
    for (const key of pmCloudKeys) {
      const zhVal = I18N_DICTIONARIES["zh-CN"][key];
      const enVal = I18N_DICTIONARIES["en-US"][key];
      expect(placeholders(enVal), `placeholder mismatch for ${key}`).toEqual(placeholders(zhVal));
      expect(zhVal, `jargon in zh-CN ${key}`).not.toMatch(forbiddenJargon);
      expect(enVal, `jargon in en-US ${key}`).not.toMatch(forbiddenJargon);
    }
  });

  // ============================================================================
  // Phase 2 Tests: Draft Preservation, Stale Ship-Check Guard, Stable Updates, Opt-in Remix
  // ============================================================================

  it("preserves per-revision form drafts across full ship check, retries, clean cover capture, and snapshot refresh", async () => {
    let shipState: CloudShipCheckState = {
      status: "needs_check",
      revKey: "sess-a:3",
      message: "Run full ship check before publishing",
    };
    let shipCheckAttempt = 0;
    const onRunFullShipCheck = vi.fn(async () => {
      shipCheckAttempt += 1;
      if (shipCheckAttempt === 1) {
        shipState = {
          status: "failed",
          revKey: "sess-a:3",
          message: "Runtime console error detected",
          reasons: ["Uncaught error on startup"],
        };
      } else {
        shipState = {
          status: "passed",
          revKey: "sess-a:3",
          message: "All checks green",
        };
      }
      h.panel.notifyShipCheckChanged();
    });
    const onCaptureCleanCover = vi.fn(
      async (): Promise<CloudDesktopSaveCoverResult> => ({
        ok: true,
        mimeType: "image/webp",
        extension: "webp",
        width: 1280,
        height: 720,
        bytes: 84_000,
        captureMode: "clean_hudless",
        coverDataUrl: "data:image/webp;base64,UklGRkYAAABXRUJQ",
      }),
    );

    const h = setupHarness({
      getShipCheckState: () => shipState,
      onRunFullShipCheck,
      onCaptureCleanCover,
    });
    await h.panel.refreshAll();

    // User fills every field in the publish form
    const titleInput = h.container.querySelector('[data-cloud-input="title"]')!;
    titleInput.value = "Sunlit Cove Deluxe";
    titleInput.dispatchEvent("input");

    const descInput = h.container.querySelector('[data-cloud-input="description"]')!;
    descInput.value = "Draft description that must never vanish.";
    descInput.dispatchEvent("input");

    const tagInput1 = h.container.querySelector('[data-cloud-input="tag"]')!;
    tagInput1.value = "cozy";
    tagInput1.dispatchEvent("keydown", { key: "Enter" });
    const tagInput2 = h.container.querySelector('[data-cloud-input="tag"]')!;
    tagInput2.value = "sailing";
    tagInput2.dispatchEvent("keydown", { key: "Enter" });

    const slugInput = h.container.querySelector('[data-cloud-input="project-slug"]')!;
    slugInput.value = "sunlit-cove-deluxe";
    slugInput.dispatchEvent("input");

    h.container.querySelector('[data-cloud-visibility="public"]')!.click();

    const remixBox = h.container.querySelector('[data-cloud-input="allow-remix"]')!;
    expect(remixBox.checked).toBe(false);
    remixBox.checked = true;
    remixBox.dispatchEvent("change");

    // Publish is initially blocked until full ship check passes for sess-a:3
    const publishBtnBefore = h.container.querySelector('[data-cloud-action="publish"]')!;
    expect(publishBtnBefore.disabled).toBe(true);

    // 1. Run full ship check -> fails first -> form draft stays intact
    h.container.querySelector('[data-cloud-action="run-ship-check"]')!.click();
    await flushMicrotasks();
    expect(onRunFullShipCheck).toHaveBeenCalledTimes(1);
    expect(h.container.querySelector('[data-cloud-ship-check="failed"]')).not.toBeNull();
    expect(h.container.querySelector('[data-cloud-action="publish"]')!.disabled).toBe(true);
    expect(h.container.querySelector('[data-cloud-input="title"]')!.value).toBe("Sunlit Cove Deluxe");
    expect(h.container.querySelector('[data-cloud-input="description"]')!.value).toBe(
      "Draft description that must never vanish.",
    );
    expect(h.container.querySelector('[data-cloud-input="project-slug"]')!.value).toBe(
      "sunlit-cove-deluxe",
    );
    expect(h.container.querySelector('[data-cloud-input="allow-remix"]')!.checked).toBe(true);

    // 2. Capture clean HD cover in-modal -> updates 16:9 preview & badge, preserves all drafts
    h.container.querySelector('[data-cloud-action="capture-clean-cover"]')!.click();
    await flushMicrotasks();
    expect(onCaptureCleanCover).toHaveBeenCalledTimes(1);
    const coverImg = h.container.querySelector(".pm-cloud-cover-thumb")!;
    expect(coverImg.src).toBe("data:image/webp;base64,UklGRkYAAABXRUJQ");
    expect(h.container.querySelector('[data-cloud-cover-mode="clean_hudless"]')).not.toBeNull();
    expect(h.container.querySelector('[data-cloud-input="title"]')!.value).toBe("Sunlit Cove Deluxe");

    // 3. Retry full ship check -> passes -> unlocks publish while preserving drafts
    h.container.querySelector('[data-cloud-action="run-ship-check"]')!.click();
    await flushMicrotasks();
    expect(onRunFullShipCheck).toHaveBeenCalledTimes(2);
    expect(h.container.querySelector('[data-cloud-ship-check="passed"]')).not.toBeNull();
    expect(h.container.querySelector('[data-cloud-action="publish"]')!.disabled).toBe(false);

    // 4. Snapshot refresh does not clobber draft fields for the same projectSessionId:revision
    h.panel.syncTargetAndRefresh();
    expect(h.container.querySelector('[data-cloud-input="title"]')!.value).toBe("Sunlit Cove Deluxe");
    expect(h.container.querySelector('[data-cloud-input="description"]')!.value).toBe(
      "Draft description that must never vanish.",
    );
    expect(h.container.querySelector('[data-cloud-input="project-slug"]')!.value).toBe(
      "sunlit-cove-deluxe",
    );
    expect(h.container.querySelector('[data-cloud-input="allow-remix"]')!.checked).toBe(true);
    expect(h.container.querySelector('[data-cloud-tag="cozy"]')).not.toBeNull();
    expect(h.container.querySelector('[data-cloud-tag="sailing"]')).not.toBeNull();
  });

  it("blocks publishing when a ship-check receipt belongs to a stale revision or another project", async () => {
    let shipState: CloudShipCheckState | null = {
      status: "passed",
      revKey: "sess-a:2",
      message: "Passed for v2",
    };
    const h = setupHarness({
      target: makeTarget({ projectSessionId: "sess-a", revision: 3 }),
      getShipCheckState: () => shipState,
      onRunFullShipCheck: vi.fn(async () => {}),
    });
    await h.panel.refreshAll();

    // Receipt for sess-a:2 MUST NOT unlock publish for sess-a:3
    expect(h.container.querySelector('[data-cloud-ship-check="needs_check"]')).not.toBeNull();
    expect(h.container.querySelector('[data-cloud-action="publish"]')!.disabled).toBe(true);
    await h.panel.publish();
    expect(h.bridge.cloudPublishRevision).not.toHaveBeenCalled();

    shipState = null;
    h.panel.notifyShipCheckChanged();
    expect(h.container.querySelector('[data-cloud-action="publish"]')!.disabled).toBe(true);
    await h.panel.publish();
    expect(h.bridge.cloudPublishRevision).not.toHaveBeenCalled();

    // Receipt for sess-a:3 unlocks sess-a:3
    shipState = { status: "passed", revKey: "sess-a:3", message: "Passed for v3" };
    h.panel.notifyShipCheckChanged();
    expect(h.container.querySelector('[data-cloud-ship-check="passed"]')).not.toBeNull();
    expect(h.container.querySelector('[data-cloud-action="publish"]')!.disabled).toBe(false);

    // Switching to another project with same revision number invalidates the old receipt
    h.setTarget(
      makeTarget({
        projectId: "proj-b",
        projectSessionId: "sess-b",
        projectName: "Other Project",
        revision: 3,
      }),
    );
    h.panel.resetForProjectSwitch();
    expect(h.container.querySelector('[data-cloud-ship-check="needs_check"]')).not.toBeNull();
    expect(h.container.querySelector('[data-cloud-action="publish"]')!.disabled).toBe(true);
    await h.panel.publish();
    expect(h.bridge.cloudPublishRevision).not.toHaveBeenCalled();
  });

  it("auto-detects existing stable projectSlug for in-place update (vN -> vN+1) and prioritizes /p/<slug> in result card", async () => {
    const existingStable = makeRelease({
      releaseId: "rel0123456789ab",
      projectSlug: "sunlit-cove",
      projectUrl: "https://play.bigsmart.cc/p/sunlit-cove",
      revisionNumber: 3,
      visibility: "public",
    });
    const nextRelease = makeRelease({
      releaseId: "rel9999999999cd",
      projectSlug: "sunlit-cove",
      projectUrl: "https://play.bigsmart.cc/p/sunlit-cove",
      previousReleaseId: "rel0123456789ab",
      revisionNumber: 4,
      playUrl: "https://play.bigsmart.cc/g/rel9999999999cd",
    });
    const nextReceipt = makeReceipt({
      releaseId: "rel9999999999cd",
      projectSlug: "sunlit-cove",
      projectUrl: "https://play.bigsmart.cc/p/sunlit-cove",
      previousReleaseId: "rel0123456789ab",
      revision: 4,
      playUrl: "https://play.bigsmart.cc/g/rel9999999999cd",
    });
    const stableQrSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12"><rect width="12" height="12"/></svg>';

    const h = setupHarness({
      target: makeTarget({ revision: 4 }),
      bridge: {
        cloudListMyReleases: vi.fn(async () => ({ items: [existingStable], nextCursor: null })),
        cloudPublishRevision: vi.fn(async (): Promise<CloudDesktopPublishResult> => ({
          ok: true,
          release: nextRelease,
          receipt: nextReceipt,
          projectUrl: "https://play.bigsmart.cc/p/sunlit-cove",
          projectQrSvg: stableQrSvg,
          ...(nextReceipt.qrSvg ? { qrSvg: nextReceipt.qrSvg } : {}),
          warnings: [],
        })),
      },
    });
    await h.panel.refreshAll();

    // Banner clearly communicates in-place stable link update v3 -> v4
    const stableBanner = h.container.querySelector('[data-cloud-stable-update="true"]')!;
    expect(stableBanner).not.toBeNull();
    expect(stableBanner.textContent).toContain("play.bigsmart.cc/p/sunlit-cove");
    expect(stableBanner.textContent).toContain("v3 → v4");
    expect(h.container.querySelector('[data-cloud-input="project-slug"]')).toBeNull();

    // Publish submits projectSlug + expectedLatestReleaseId
    await h.panel.publish();
    expect(h.bridge.cloudPublishRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        projectSlug: "sunlit-cove",
        expectedLatestReleaseId: "rel0123456789ab",
      }),
    );

    // Result card prioritizes stable /p/<slug> URL & projectQrSvg while keeping /g/<releaseId> secondary link
    const resultCard = h.container.querySelector('[data-cloud-section="result"]')!;
    expect(resultCard.textContent).toContain("https://play.bigsmart.cc/p/sunlit-cove");
    expect(resultCard.textContent).toContain("https://play.bigsmart.cc/g/rel9999999999cd");
    const qrImg = resultCard.querySelector(".pm-cloud-result-qr")!;
    expect(qrImg.src).toContain(encodeURIComponent(renderLocalCloudQrSvg(nextRelease.projectUrl!)));
    expect(qrImg.src).not.toContain(encodeURIComponent(stableQrSvg));

    resultCard.querySelector('[data-cloud-action="result-copy-link"]')!.click();
    expect(h.copyText).toHaveBeenCalledWith(
      "https://play.bigsmart.cc/p/sunlit-cove",
      expect.any(String),
    );

    resultCard.querySelector('[data-cloud-action="result-copy-version-link"]')!.click();
    expect(h.copyText).toHaveBeenCalledWith(
      "https://play.bigsmart.cc/g/rel9999999999cd",
      expect.any(String),
    );
  });

  it("validates optional first-publish custom slug, renders read-only Remix attribution, and toggles allowRemix in My Releases", async () => {
    const attribution: CloudRemixAttributionRecord = {
      schemaVersion: 1,
      remixedFromReleaseId: "relsrc000000001",
      remixedFromTitle: "Lantern Harbor",
      remixedFromAuthorHandle: "harbor_dev",
      remixedFromAuthorDisplayName: "Harbor Dev",
      remixedFromPlayUrl: "https://play.bigsmart.cc/g/relsrc000000001",
      sourceEngineId: "phaser-2d",
      sourceArtifactDigestHex: "b".repeat(64),
      importedAt: "2026-12-07T01:00:00.000Z",
      importedFileCount: 8,
      importedTotalBytes: 240_000,
    };

    const existing = makeRelease({
      releaseId: "relmanaged00001",
      allowRemix: false,
      projectSlug: "my-cove",
      projectUrl: "https://play.bigsmart.cc/p/my-cove",
    });

    const cloudUpdateRelease = vi.fn(async (req) =>
      makeRelease({
        ...existing,
        releaseId: req.releaseId,
        ...(req.patch.allowRemix !== undefined ? { allowRemix: req.patch.allowRemix } : {}),
      }),
    );

    const h = setupHarness({
      target: makeTarget({ remixAttribution: attribution }),
      bridge: {
        cloudListMyReleases: vi.fn(async () => ({ items: [existing], nextCursor: null })),
        cloudUpdateRelease,
      },
    });
    await h.panel.refreshAll();

    // Read-only attribution card is rendered for remixed projects
    const attrBox = h.container.querySelector('[data-cloud-remix-attribution="true"]')!;
    expect(attrBox).not.toBeNull();
    expect(attrBox.textContent).toContain("@harbor_dev");
    expect(attrBox.textContent).toContain("Lantern Harbor");

    // Opt-in Remix checkbox defaults to unchecked (false)
    const remixCheck = h.container.querySelector('[data-cloud-input="allow-remix"]')!;
    expect(remixCheck.checked).toBe(false);

    // Toggle allowRemix in "My Releases" list
    const toggleBtn = h.container.querySelector('[data-cloud-release-action="toggle-remix"]')!;
    toggleBtn.click();
    await flushMicrotasks();
    expect(cloudUpdateRelease).toHaveBeenCalledWith(
      expect.objectContaining({
        releaseId: "relmanaged00001",
        patch: { allowRemix: true },
      }),
    );
    expect(h.panel.getManagedReleases()[0]?.allowRemix).toBe(true);

    // First-publish custom slug validation on a fresh project without existing releases
    const hFresh = setupHarness({
      target: makeTarget({ remixAttribution: attribution }),
    });
    await hFresh.panel.refreshAll();

    const slugInput = hFresh.container.querySelector('[data-cloud-input="project-slug"]')!;
    slugInput.value = "api"; // reserved slug
    slugInput.dispatchEvent("input");
    await hFresh.panel.publish();
    expect(hFresh.bridge.cloudPublishRevision).not.toHaveBeenCalled();
    expect(hFresh.container.querySelector('[data-cloud-alert="form-error"]')).not.toBeNull();

    slugInput.value = "lantern-remix";
    slugInput.dispatchEvent("input");
    const freshRemixCheck = hFresh.container.querySelector('[data-cloud-input="allow-remix"]')!;
    freshRemixCheck.checked = true;
    freshRemixCheck.dispatchEvent("change");
    await hFresh.panel.publish();

    expect(hFresh.bridge.cloudPublishRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        projectSlug: "lantern-remix",
        allowRemix: true,
        remixedFromReleaseId: "relsrc000000001",
      }),
    );
  });

  // ============================================================================
  // Batch 1B Red-Team Tests: QR URL Exact-Match, Reopen, Authoritative Pointer,
  // Idempotent publishOpId Reuse, 409 Conflict Preservation, Plain-Chinese Copy
  // ============================================================================

  it("Red-Team #1: NEVER falls back to /g/ receipt.qrSvg when displaying /p/<slug>; decodes real SVG QR to exact /p/<slug> URL and supports retry on failure", async () => {
    /**
     * Independent ISO-18004 Byte-mode QR SVG decoder used in tests to prove
     * the rendered `<img src="data:image/svg+xml,...">` actually decodes to
     * the exact canonical URL string (not just any valid `<svg>`).
     */
    function decodeByteModeQrSvg(svgDataUrl: string): string {
      const prefix = "data:image/svg+xml;charset=utf-8,";
      expect(svgDataUrl.startsWith(prefix)).toBe(true);
      const svg = decodeURIComponent(svgDataUrl.slice(prefix.length));
      const vb = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
      expect(vb).not.toBeNull();
      const total = Number(vb![1]);
      const quietZone = 4;
      const size = total - quietZone * 2;
      const version = (size - 17) / 4;
      expect(Number.isInteger(version) && version >= 1 && version <= 12).toBe(true);

      const grid = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
      const pathMatch = /<path d="([^"]+)"/.exec(svg);
      expect(pathMatch).not.toBeNull();
      for (const m of pathMatch![1]!.matchAll(/M(\d+),(\d+)h(\d+)v1h-\d+z/g)) {
        const x = Number(m[1]) - quietZone;
        const y = Number(m[2]) - quietZone;
        const len = Number(m[3]);
        for (let dx = 0; dx < len; dx += 1) {
          grid[y]![x + dx] = true;
        }
      }

      // Read 15-bit format info around top-left finder
      let formatRaw = 0;
      const fmtCoords: Array<[number, number]> = [
        [0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8],
        [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0],
      ];
      for (let i = 0; i < 15; i += 1) {
        const [r, c] = fmtCoords[i]!;
        if (grid[r]![c]) formatRaw |= 1 << i;
      }
      const unmaskedFmt = formatRaw ^ 0x5412;
      const eccBits = (unmaskedFmt >>> 13) & 0b11;
      const mask = (unmaskedFmt >>> 10) & 0b111;
      expect(eccBits).toBe(0b00); // EC Level M

      // Reconstruct function-module mask for this version
      const isFunc = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
      const mark = (r: number, c: number) => {
        if (r >= 0 && r < size && c >= 0 && c < size) isFunc[r]![c] = true;
      };
      for (let i = 0; i < size; i += 1) {
        mark(6, i);
        mark(i, 6);
      }
      for (const [tr, tc] of [[0, 0], [0, size - 7], [size - 7, 0]] as const) {
        for (let dy = -1; dy <= 7; dy += 1) {
          for (let dx = -1; dx <= 7; dx += 1) mark(tr + dy, tc + dx);
        }
      }
      const alignMap: Record<number, readonly number[]> = {
        1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34],
        7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
        11: [6, 30, 54], 12: [6, 32, 58],
      };
      const centers = alignMap[version] ?? [];
      for (let i = 0; i < centers.length; i += 1) {
        for (let j = 0; j < centers.length; j += 1) {
          if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) continue;
          for (let dy = -2; dy <= 2; dy += 1) {
            for (let dx = -2; dx <= 2; dx += 1) mark(centers[i]! + dy, centers[j]! + dx);
          }
        }
      }
      for (let i = 0; i <= 8; i += 1) { mark(8, i); mark(i, 8); }
      for (let i = 0; i < 8; i += 1) { mark(8, size - 1 - i); mark(size - 1 - i, 8); }
      mark(size - 8, 8);
      if (version >= 7) {
        for (let i = 0; i < 18; i += 1) {
          const a = size - 11 + (i % 3);
          const b = Math.floor(i / 3);
          mark(a, b);
          mark(b, a);
        }
      }
      const applyMask = (r: number, c: number): boolean => {
        switch (mask) {
          case 0: return (r + c) % 2 === 0;
          case 1: return r % 2 === 0;
          case 2: return c % 3 === 0;
          case 3: return (r + c) % 3 === 0;
          case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
          case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
          case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
          case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
          default: return false;
        }
      };

      const bits: number[] = [];
      for (let right = size - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        const upward = ((right + 1) & 2) === 0;
        for (let vert = 0; vert < size; vert += 1) {
          const r = upward ? size - 1 - vert : vert;
          for (let j = 0; j < 2; j += 1) {
            const c = right - j;
            if (isFunc[r]![c]) continue;
            const raw = grid[r]![c]!;
            bits.push((applyMask(r, c) ? !raw : raw) ? 1 : 0);
          }
        }
      }

      const rawCodewords: number[] = [];
      for (let i = 0; i + 8 <= bits.length; i += 8) {
        let byte = 0;
        for (let b = 0; b < 8; b += 1) byte = (byte << 1) | bits[i + b]!;
        rawCodewords.push(byte);
      }

      // De-interleave EC Level M data blocks for Versions 1–12 per ISO/IEC 18004 Table 9
      const blockSpecs: Record<number, { g1: number; g1Data: number; g2: number; g2Data: number }> = {
        1: { g1: 1, g1Data: 16, g2: 0, g2Data: 0 },
        2: { g1: 1, g1Data: 28, g2: 0, g2Data: 0 },
        3: { g1: 1, g1Data: 44, g2: 0, g2Data: 0 },
        4: { g1: 2, g1Data: 32, g2: 0, g2Data: 0 },
        5: { g1: 2, g1Data: 43, g2: 0, g2Data: 0 },
        6: { g1: 4, g1Data: 27, g2: 0, g2Data: 0 },
        7: { g1: 4, g1Data: 31, g2: 0, g2Data: 0 },
        8: { g1: 2, g1Data: 38, g2: 2, g2Data: 39 },
        9: { g1: 3, g1Data: 36, g2: 2, g2Data: 37 },
        10: { g1: 4, g1Data: 43, g2: 1, g2Data: 44 },
        11: { g1: 1, g1Data: 50, g2: 4, g2Data: 51 },
        12: { g1: 6, g1Data: 36, g2: 2, g2Data: 37 },
      };
      const bs = blockSpecs[version]!;
      const blocks: number[][] = [
        ...Array.from({ length: bs.g1 }, () => [] as number[]),
        ...Array.from({ length: bs.g2 }, () => [] as number[]),
      ];
      const blockLimits = [
        ...Array<number>(bs.g1).fill(bs.g1Data),
        ...Array<number>(bs.g2).fill(bs.g2Data),
      ];
      let cwIdx = 0;
      const maxBlockData = Math.max(bs.g1Data, bs.g2Data);
      for (let col = 0; col < maxBlockData; col += 1) {
        for (let b = 0; b < blocks.length; b += 1) {
          if (col < blockLimits[b]!) {
            blocks[b]!.push(rawCodewords[cwIdx++]!);
          }
        }
      }
      const dataBytes = blocks.flat();
      const dataBits: number[] = [];
      for (const byte of dataBytes) {
        for (let b = 7; b >= 0; b -= 1) dataBits.push((byte >>> b) & 1);
      }

      let pos = 0;
      const readBits = (n: number) => {
        let v = 0;
        for (let i = 0; i < n; i += 1) v = (v << 1) | dataBits[pos++]!;
        return v;
      };
      expect(readBits(4)).toBe(0b0100); // Byte mode
      const len = readBits(version <= 9 ? 8 : 16);
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) out[i] = readBits(8);
      return new TextDecoder().decode(out);
    }

    const legacyReleaseQrSvg = renderLocalCloudQrSvg("https://play.bigsmart.cc/g/relold0000000001");
    const stableUrl = "https://play.bigsmart.cc/p/my-slug";
    const stableRelease = makeRelease({
      releaseId: "relnew0000000002",
      previousReleaseId: "relold0000000001",
      projectSlug: "my-slug",
      projectUrl: stableUrl,
      playUrl: "https://play.bigsmart.cc/g/relnew0000000002",
      revisionNumber: 2,
    });
    const legacyReceipt = makeReceipt({
      releaseId: "relnew0000000002",
      previousReleaseId: "relold0000000001",
      projectSlug: "my-slug",
      projectUrl: stableUrl,
      playUrl: "https://play.bigsmart.cc/g/relnew0000000002",
      qrSvg: legacyReleaseQrSvg,
      revision: 2,
    });

    // Case A: result.projectQrSvg is missing while result.qrSvg & receipt.qrSvg encode /g/old-release!
    // MUST NEVER fall back to /g/ QR — MUST encode & decode strictly to /p/my-slug!
    const h = setupHarness({
      bridge: {
        cloudListMyReleases: vi.fn(async () => ({ items: [stableRelease], nextCursor: null })),
        cloudListLocalReceipts: vi.fn(async () => [legacyReceipt]),
        cloudPublishRevision: vi.fn(async (): Promise<CloudDesktopPublishResult> => ({
          ok: true,
          release: stableRelease,
          receipt: legacyReceipt,
          qrSvg: legacyReleaseQrSvg,
          projectUrl: stableUrl,
          // Intentionally omit projectQrSvg to trigger the former bug!
          warnings: [],
        })),
      },
    });
    await h.panel.refreshAll();

    // First verify reopened publish details (before clicking publish) ALSO show exact /p/my-slug QR!
    const reopenedShare = h.container.querySelector('[data-cloud-reopened-share="true"]')!;
    expect(reopenedShare).not.toBeNull();
    const reopenedQrImg = reopenedShare.querySelector(".pm-cloud-result-qr")!;
    expect(reopenedQrImg).not.toBeNull();
    expect(reopenedQrImg.dataset.cloudQrUrl).toBe(stableUrl);
    expect(decodeByteModeQrSvg(reopenedQrImg.src)).toBe(stableUrl);
    expect(reopenedQrImg.src).not.toContain(encodeURIComponent(legacyReleaseQrSvg));

    // Existing published project CTA says "更新试玩"
    expect(h.container.querySelector('[data-cloud-action="publish"]')?.textContent).toBe("更新试玩");

    // Publish and inspect result card
    await h.panel.publish();
    const resultCard = h.container.querySelector('[data-cloud-section="result"]')!;
    expect(resultCard.textContent).toContain("已更新，原链接可继续使用");
    expect(resultCard.querySelector('[data-cloud-action="result-copy-link"]')?.textContent).toBe("复制试玩链接");
    expect(resultCard.textContent).toContain("手机扫码");
    expect(resultCard.textContent).not.toContain("#relnew0000000002");

    const resultQrImg = resultCard.querySelector(".pm-cloud-result-qr")!;
    expect(resultQrImg).not.toBeNull();
    expect(resultQrImg.dataset.cloudQrUrl).toBe(stableUrl);
    expect(decodeByteModeQrSvg(resultQrImg.src)).toBe(stableUrl);
    expect(resultQrImg.src).not.toContain(encodeURIComponent(legacyReleaseQrSvg));

    // Case B: If SVG generation fails AND projectQrSvg is missing (or illegally equals legacy /g/ qrSvg),
    // MUST hide QR image completely (NEVER show mismatched /g/ QR) and render URL + retry button!
    let shouldFailQr = true;
    const hFail = setupHarness({
      renderQrSvg: (url) => {
        if (shouldFailQr) throw new Error("Simulated QR encoder failure");
        return renderLocalCloudQrSvg(url);
      },
      bridge: {
        cloudListMyReleases: vi.fn(async () => ({ items: [], nextCursor: null })),
        cloudPublishRevision: vi.fn(async (): Promise<CloudDesktopPublishResult> => ({
          ok: true,
          release: stableRelease,
          receipt: legacyReceipt,
          qrSvg: legacyReleaseQrSvg,
          projectUrl: stableUrl,
          // Even if a buggy caller copies /g/ qrSvg into projectQrSvg, reject it!
          projectQrSvg: renderLocalCloudQrSvg(legacyReceipt.playUrl),
          warnings: [],
        })),
      },
    });
    await hFail.panel.refreshAll();
    expect(hFail.container.querySelector('[data-cloud-action="publish"]')?.textContent).toBe("发布试玩");

    await hFail.panel.publish();
    const failResultCard = hFail.container.querySelector('[data-cloud-section="result"]')!;
    expect(failResultCard.querySelector(".pm-cloud-result-qr")).toBeNull();
    expect(failResultCard.textContent).toContain(stableUrl);
    const retryBtn = failResultCard.querySelector('[data-cloud-action="result-retry-qr"]')!;
    expect(retryBtn).not.toBeNull();

    // Recover QR encoder and click retry -> now exact /p/my-slug QR renders and decodes!
    shouldFailQr = false;
    retryBtn.click();
    const recoveredQrImg = hFail.container
      .querySelector('[data-cloud-section="result"]')!
      .querySelector(".pm-cloud-result-qr")!;
    expect(recoveredQrImg).not.toBeNull();
    expect(decodeByteModeQrSvg(recoveredQrImg.src)).toBe(stableUrl);

    const lengths = [13, 24, 38, 56, 80, 104, 120, 147, 171, 200, 234, 270];
    for (const [index, length] of lengths.entries()) {
      const base = index < 2 ? "https://a.co/" : "https://play.bigsmart.cc/p/";
      const url = base + "x".repeat(length - base.length);
      const svg = renderLocalCloudQrSvg(url);
      const sizeWithBorder = (index + 1) * 4 + 17 + 8;
      expect(svg).toContain('viewBox="0 0 ' + sizeWithBorder + ' ' + sizeWithBorder + '"');
      expect(svg).toContain('shape-rendering="crispEdges"');
      expect(svg).toContain('fill="#ffffff"');
      expect(svg).toContain('fill="#000000"');
      expect(decodeByteModeQrSvg("data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg))).toBe(url);
    }
  });

  it("Bug 2 Workbench: fetches authoritative server pointer before publish, reuses publishOpId on transient retry, and preserves draft on 409 conflict", async () => {
    const remoteLatest = makeRelease({
      releaseId: "relauth000000001",
      projectKey: "proj-a",
      projectSlug: "authoritative-slug",
      projectUrl: "https://play.bigsmart.cc/p/authoritative-slug",
      revisionNumber: 5,
      isLatestRelease: true,
    });

    // 1. Even if refreshReleases() has NOT been called yet (unloaded local list!),
    // clicking publish() MUST fetch authoritative pointer for (author, projectKey) and pin expectedLatestReleaseId!
    let publishCalls = 0;
    const capturedPublishReqs: Array<Record<string, unknown>> = [];
    let pointer = remoteLatest;
    const cloudListMyReleases = vi.fn(async () => ({
      items: [], nextCursor: "another-page", projectLatestRelease: pointer,
    }));
    const cloudPublishRevision = vi.fn(async (req: Record<string, unknown>) => {
      publishCalls += 1;
      capturedPublishReqs.push(req);
      if (publishCalls === 1) {
        throw new Error("[SERVICE_UNAVAILABLE] Connection reset after commit");
      }
      return makePublishResult({
        release: makeRelease({
          releaseId: "relauth000000002",
          previousReleaseId: "relauth000000001",
          projectKey: "proj-a",
          projectSlug: "authoritative-slug",
          projectUrl: "https://play.bigsmart.cc/p/authoritative-slug",
          revisionNumber: 6,
          artifactDigestHex: "f".repeat(64),
        }),
        receipt: makeReceipt({
          releaseId: "relauth000000002",
          projectSlug: "authoritative-slug",
          revision: 6,
          artifactDigestHex: "f".repeat(64),
        }),
      });
    });

    const h = setupHarness({
      target: makeTarget({ revision: 6, artifactDigestHex: "f".repeat(64) }),
      bridge: {
        cloudListMyReleases,
        cloudPublishRevision: cloudPublishRevision as unknown as PressMakeCloudDesktopBridge["cloudPublishRevision"],
      },
    });
    // Only refresh auth, intentionally SKIP refreshReleases() so local list is empty!
    await h.panel.refreshAuthStatus();

    const titleInput = h.container.querySelector('[data-cloud-input="title"]')!;
    titleInput.value = "My Custom Draft Title";
    titleInput.dispatchEvent("input");

    // Attempt 1: fetches authoritative pointer -> pins expectedLatestReleaseId -> fails with transient network error
    const firstTry = await h.panel.publish();
    expect(firstTry).toBeNull();
    expect(cloudListMyReleases).toHaveBeenCalledWith(expect.objectContaining({ projectId: "proj-a" }));
    expect(capturedPublishReqs[0]).toMatchObject({
      publishOpId: "op-1",
      projectSlug: "authoritative-slug",
      expectedLatestReleaseId: "relauth000000001",
    });

    // Hovering back into the panel refreshes the pointer after the original commit.
    pointer = { ...remoteLatest, releaseId: "relauth000000002", revisionNumber: 6 };
    await h.panel.refreshReleases();
    // Retrying the same draft uses the original operation and its pinned precondition.
    const retryRes = await h.panel.publish();
    expect(retryRes).not.toBeNull();
    expect(capturedPublishReqs[1]).toMatchObject({
      publishOpId: "op-1",
      expectedLatestReleaseId: "relauth000000001",
    });

    // 2. On 409 REVISION_CONFLICT: preserve user's local edits, refresh authoritative state, and show plain Chinese message!
    const hConflict = setupHarness({
      target: makeTarget({ revision: 7 }),
      bridge: {
        cloudListMyReleases: vi.fn(async () => ({ items: [remoteLatest], nextCursor: null })),
        cloudPublishRevision: vi.fn(async () => {
          throw new Error("[REVISION_CONFLICT] HTTP 409 Project latest release changed concurrently");
        }),
      },
    });
    await hConflict.panel.refreshAll();
    const conflictTitle = hConflict.container.querySelector('[data-cloud-input="title"]')!;
    conflictTitle.value = "Unsaved Edits Must Survive 409";
    conflictTitle.dispatchEvent("input");
    const conflictDesc = hConflict.container.querySelector('[data-cloud-input="description"]')!;
    conflictDesc.value = "Keep my description intact";
    conflictDesc.dispatchEvent("input");

    await hConflict.panel.publish();
    expect(hConflict.container.querySelector('[data-cloud-input="title"]')?.value).toBe(
      "Unsaved Edits Must Survive 409",
    );
    expect(hConflict.container.querySelector('[data-cloud-input="description"]')?.value).toBe(
      "Keep my description intact",
    );
    expect(hConflict.container.querySelector('[data-cloud-alert="form-error"]')?.textContent).toBe(
      "另一台设备已更新此作品，查看最新状态后再发布",
    );
  });

  // ============================================================================
  // Round 5-B Tests: LAN Quick Public Link, Same-Artifact 0-Upload Reuse,
  // Public Community Confirmation, One-Click Verify-Then-Publish, Shared Stage
  // Guard, Save-And-Publish, Browser Focus/Visibility Auth Return, Digest Lock
  // ============================================================================

  it("R5-B: LAN quick public link publishes clean verified v1 in 1 explicit click (0 saves, 0 ship checks), pins expectedArtifactDigestHex, and distinguishes cloud vs local revision", async () => {
    const V2_HEX = "b".repeat(64);
    const stableUrl = "https://play.bigsmart.cc/p/sunlit-cove-v2";
    const onRunFullShipCheck = vi.fn(async () => {});
    const onStageGuardAction = vi.fn(async () => ({ ok: true }));
    const capturedReqs: Array<Record<string, unknown>> = [];
    const cloudPublishRevision = vi.fn(async (req: Record<string, unknown>) => {
      capturedReqs.push(req);
      return makePublishResult({
        projectUrl: stableUrl,
        release: makeRelease({
          releaseId: "relr5b0000000001",
          projectKey: "proj-a",
          projectSlug: "sunlit-cove-v2",
          projectUrl: stableUrl,
          revisionNumber: 5,
          artifactDigestHex: V2_HEX,
          visibility: "unlisted",
          allowRemix: false,
        }),
        receipt: makeReceipt({
          releaseId: "relr5b0000000001",
          projectSlug: "sunlit-cove-v2",
          projectUrl: stableUrl,
          revision: 2,
          artifactDigestHex: V2_HEX,
          visibility: "unlisted",
        }),
      });
    });

    const target = makeTarget({
      revision: 2,
      casVersion: 4,
      artifactDigestHex: V2_HEX,
      artifactDigestLabel: "b".repeat(16),
    });

    const h = setupHarness({
      target,
      getStageGuard: () => ({ kind: "ready", target }),
      getShipCheckState: () => ({
        revKey: "sess-a:2",
        status: "passed",
        message: "Passed",
        artifactDigestHex: V2_HEX,
      }),
      onRunFullShipCheck,
      onStageGuardAction,
      bridge: {
        cloudListMyReleases: vi.fn(async () => ({
          items: [],
          nextCursor: null,
          projectLatestRelease: null,
        })),
        cloudListLocalReceipts: vi.fn(async () => []),
        cloudPublishRevision: cloudPublishRevision as unknown as PressMakeCloudDesktopBridge["cloudPublishRevision"],
      },
    });

    h.panel.syncTargetAndRefresh({
      defaultMode: "pressmake-cloud",
      quickPublicLinkFromLan: true,
      expectedHandoff: {
        source: "lan_qr_quick_link",
        projectId: "proj-a",
        projectSessionId: "sess-a",
        revision: 2,
        casVersion: 4,
        artifactDigestHex: V2_HEX,
        artifactDigestLabel: "b".repeat(16),
      },
    });
    await flushMicrotasks();
    await flushMicrotasks();

    // Exactly 1 publish, 0 saves, 0 ship checks, defaults strictly Unlisted + Remix off + digest pinned
    expect(cloudPublishRevision).toHaveBeenCalledTimes(1);
    expect(onRunFullShipCheck).not.toHaveBeenCalled();
    expect(onStageGuardAction).not.toHaveBeenCalled();
    expect(cloudPublishRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-a",
        projectSessionId: "sess-a",
        revision: 2,
        expectedArtifactDigestHex: V2_HEX,
        visibility: "unlisted",
        title: "Sunlit Cove",
      }),
    );
    expect(capturedReqs[0]?.allowRemix).toBeUndefined();

    // Result card renders /p/<slug>, exact QR bound to /p/<slug>, and distinct Cloud #5 vs local v2 + digest verified
    const resultCard = h.container.querySelector('[data-cloud-section="result"]')!;
    expect(resultCard).not.toBeNull();
    expect(resultCard.querySelector('[data-cloud-result-primary-url]')?.textContent).toBe(stableUrl);
    const qrImg = resultCard.querySelector(".pm-cloud-result-qr")!;
    expect(qrImg.dataset.cloudQrUrl).toBe(stableUrl);
    expect(qrImg.src).toContain(encodeURIComponent(renderLocalCloudQrSvg(stableUrl)));
    const lineage = resultCard.querySelector(".pm-cloud-result-lineage")!;
    expect(lineage.dataset.cloudResultCloudRevision).toBe("5");
    expect(lineage.dataset.cloudResultSourceRevision).toBe("2");
    expect(lineage.dataset.cloudResultDigestVerified).toBe("true");
    expect(lineage.textContent).toContain("云端第 5 版");
    expect(lineage.textContent).toContain("本地 v2");
  });

  it("R5-B: reuses identical sealed release with 0 uploads and forces confirmation without downgrading existing public community works", async () => {
    const V1_HEX = "a".repeat(64);
    const V2_HEX = "b".repeat(64);
    const existingUrl = "https://play.bigsmart.cc/p/existing-game";

    // Case 1: Active pointer + local receipt share exact releaseId + full SHA-256 -> 0 uploads!
    const activePointer = makeRelease({
      releaseId: "relsame000000001",
      projectKey: "proj-a",
      projectSlug: "existing-game",
      projectUrl: existingUrl,
      revisionNumber: 3,
      visibility: "public",
      status: "active",
    });
    const matchingReceipt = makeReceipt({
      releaseId: "relsame000000001",
      projectSlug: "existing-game",
      projectUrl: existingUrl,
      revision: 1,
      artifactDigestHex: V1_HEX,
      visibility: "public",
    });
    const targetV1 = makeTarget({ revision: 1, casVersion: 4, artifactDigestHex: V1_HEX });
    const hReuse = setupHarness({
      target: targetV1,
      getStageGuard: () => ({ kind: "ready", target: targetV1 }),
      bridge: {
        cloudListMyReleases: vi.fn(async () => ({
          items: [activePointer],
          nextCursor: null,
          projectLatestRelease: activePointer,
        })),
        cloudListLocalReceipts: vi.fn(async () => [matchingReceipt]),
      },
    });
    hReuse.panel.syncTargetAndRefresh({
      defaultMode: "pressmake-cloud",
      quickPublicLinkFromLan: true,
      expectedHandoff: {
        source: "lan_qr_quick_link",
        projectId: targetV1.projectId,
        projectSessionId: targetV1.projectSessionId,
        revision: 1,
        casVersion: 4,
        artifactDigestHex: V1_HEX,
        artifactDigestLabel: V1_HEX.slice(0, 16),
      },
    });
    await flushMicrotasks();
    await flushMicrotasks();

    expect(hReuse.bridge.cloudPublishRevision).not.toHaveBeenCalled();
    const reusedCard = hReuse.container.querySelector('[data-cloud-section="result"]')!;
    expect(reusedCard).not.toBeNull();
    expect(reusedCard.querySelector('[data-cloud-result-reused="true"]')).not.toBeNull();
    expect(reusedCard.querySelector('[data-cloud-result-primary-url]')?.textContent).toBe(existingUrl);
    expect(reusedCard.querySelector(".pm-cloud-result-qr")?.dataset.cloudQrUrl).toBe(existingUrl);

    // Case 2: Existing public community work with newer sealed artifact V2_HEX -> MUST confirm, preserve Public!
    const targetV2 = makeTarget({ revision: 2, casVersion: 5, artifactDigestHex: V2_HEX });
    const hPublicConfirm = setupHarness({
      target: targetV2,
      getStageGuard: () => ({ kind: "ready", target: targetV2 }),
      bridge: {
        cloudListMyReleases: vi.fn(async () => ({
          items: [activePointer],
          nextCursor: null,
          projectLatestRelease: activePointer,
        })),
        cloudListLocalReceipts: vi.fn(async () => [matchingReceipt]),
      },
    });
    hPublicConfirm.panel.syncTargetAndRefresh({
      defaultMode: "pressmake-cloud",
      quickPublicLinkFromLan: true,
      expectedHandoff: {
        source: "lan_qr_quick_link",
        projectId: targetV2.projectId,
        projectSessionId: targetV2.projectSessionId,
        revision: 2,
        casVersion: 5,
        artifactDigestHex: V2_HEX,
        artifactDigestLabel: V2_HEX.slice(0, 16),
      },
    });
    await flushMicrotasks();
    await flushMicrotasks();

    expect(hPublicConfirm.bridge.cloudPublishRevision).not.toHaveBeenCalled();
    expect(hPublicConfirm.container.querySelector('[data-cloud-quick-notice="confirm-public"]')).not.toBeNull();
    expect(
      hPublicConfirm.container.querySelector('[data-cloud-visibility="public"]')?.getAttribute("aria-checked"),
    ).toBe("true");
    // Explicit confirmation submits with visibility preserved as public (never silently downgraded)
    await hPublicConfirm.panel.publish();
    expect(hPublicConfirm.bridge.cloudPublishRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        visibility: "public",
        expectedLatestReleaseId: "relsame000000001",
        expectedArtifactDigestHex: V2_HEX,
      }),
    );
  });

  it.each(["missing", "snapshot rejected", "target changed", "account changed"] as const)(
    "R5-B: a %s LAN handoff or lookup cannot reuse or upload a release",
    async (failure) => {
      const digest = "a".repeat(64);
      const target = makeTarget({ revision: 1, casVersion: 4, artifactDigestHex: digest });
      const response = deferred<{ items: CloudPublishedRelease[]; nextCursor: null; projectLatestRelease: CloudPublishedRelease }>();
      const pointer = makeRelease({ projectSlug: "sunlit-cove", artifactDigestHex: digest });
      let current = target;
      let switchedAccount = false;
      const h = setupHarness({
        target,
        getStageGuard: () => ({ kind: "ready", target: current }),
        onPrepareBeforePublish: async () => failure === "snapshot rejected"
          ? { ok: false, reason: "Snapshot unavailable" }
          : { ok: true, target: current },
        bridge: {
          cloudGetAuthStatus: async () => {
            const status = makeSignedInStatus();
            return switchedAccount ? { ...status, user: { ...status.user!, id: "other-author" } } : status;
          },
          cloudListMyReleases: vi.fn(() => response.promise),
          cloudListLocalReceipts: vi.fn(async () => [makeReceipt({ revision: 1, projectSlug: "sunlit-cove" })]),
        },
      });
      h.panel.syncTargetAndRefresh({
        quickPublicLinkFromLan: true,
        ...(failure !== "missing" ? {
          expectedHandoff: {
            source: "lan_qr_quick_link",
            projectId: target.projectId,
            projectSessionId: target.projectSessionId,
            revision: target.revision,
            casVersion: 4,
            artifactDigestHex: digest,
            artifactDigestLabel: digest.slice(0, 16),
          },
        } : {}),
      });
      await flushMicrotasks();
      if (failure === "target changed") {
        current = { ...target, revision: 2, casVersion: 5, artifactDigestHex: "b".repeat(64) };
        h.setTarget(current);
      }
      if (failure === "account changed") switchedAccount = true;
      response.resolve({ items: [pointer], nextCursor: null, projectLatestRelease: pointer });
      await flushMicrotasks();

      expect(h.panel.getLastPublishResult()).toBeNull();
      expect(h.bridge.cloudPublishRevision).not.toHaveBeenCalled();
    },
  );

  it("R5-B: never retargets an accepted save while waiting for the author pointer", async () => {
    const v2 = makeTarget({ revision: 2, casVersion: 5, artifactDigestHex: "b".repeat(64) });
    const dirty: CloudStageGuardEvaluation = {
      kind: "blocked",
      reason: "dirty_draft",
      tone: "warn",
      title: "Dirty draft",
      description: "Save first",
      revision: 1,
      nextRevision: 2,
      action: { id: "save-and-publish", label: "Save and publish" },
    };
    const response = deferred<{ items: []; nextCursor: null; projectLatestRelease: null }>();
    let guard: CloudStageGuardEvaluation = dirty;
    const h = setupHarness({
      target: null,
      getStageGuard: () => guard,
      onStageGuardAction: async () => {
        h.setTarget(v2);
        guard = { kind: "ready", target: v2 };
        return { ok: true, target: v2, continuePublish: true };
      },
      bridge: { cloudListMyReleases: vi.fn(() => response.promise) },
    });
    await h.panel.refreshAuthStatus();
    const saving = h.panel.runStageGuardAction(dirty);
    await flushMicrotasks();
    expect(h.bridge.cloudListMyReleases).toHaveBeenCalledTimes(1);

    const v3 = { ...v2, revision: 3, casVersion: 6, artifactDigestHex: "c".repeat(64) };
    guard = { kind: "ready", target: v3 };
    h.setTarget(v3);
    response.resolve({ items: [], nextCursor: null, projectLatestRelease: null });
    await saving;

    expect(h.bridge.cloudPublishRevision).not.toHaveBeenCalled();
    expect(h.panel.getLastPublishResult()).toBeNull();
  });

  it.each(["digest", "visibility", "source revision"] as const)(
    "R5-B: withholds the copy link and QR when the local receipt has the wrong %s",
    async (field) => {
      const target = makeTarget({ artifactDigestHex: "a".repeat(64) });
      const h = setupHarness({
        target,
        bridge: {
          cloudPublishRevision: vi.fn(async (req) => {
            const result = makeBoundPublishResult(req);
            const receipt = {
              ...result.receipt,
              ...(field === "digest" ? { artifactDigestHex: "a".repeat(63) + "b" } : {}),
              ...(field === "visibility" ? { visibility: "public" as const } : {}),
              ...(field === "source revision" ? { revision: target.revision + 1 } : {}),
            };
            return { ...result, receipt };
          }),
        },
      });
      await h.panel.refreshAll();

      expect(await h.panel.publish()).toBeNull();
      expect(h.container.querySelector('[data-cloud-action="result-copy-link"]')).toBeNull();
      expect(h.container.querySelector(".pm-cloud-result-qr")).toBeNull();
      expect(h.container.querySelector('[data-cloud-alert="form-error"]')?.textContent)
        .toContain("无法确认本次公网发布回执");
      expect(h.onPublished).not.toHaveBeenCalled();
    },
  );

  it("R5-B: one-click 「体检并发布」 runs 1 ship check, blocks upload on failure or post-check drift/modal-close/account-switch, and publishes once when clean", async () => {
    const V3_HEX = "c".repeat(64);
    let modalOpen = true;
    let currentTarget = makeTarget({ revision: 3, casVersion: 5, artifactDigestHex: V3_HEX });
    let shipState: CloudShipCheckState = {
      revKey: "sess-a:3",
      status: "needs_check",
      message: "Needs check",
      artifactDigestHex: V3_HEX,
    };
    let shipOutcome: "fail" | "pass" | "drift_after_check" | "close_during_check" | "switch_account" = "fail";

    const onRunFullShipCheck = vi.fn(async () => {
      if (shipOutcome === "fail") {
        shipState = {
          revKey: "sess-a:3",
          status: "failed",
          message: "Gate failed",
          reasons: ["Touch control unresponsive"],
          artifactDigestHex: V3_HEX,
        };
      } else if (shipOutcome === "close_during_check") {
        shipState = { revKey: "sess-a:3", status: "passed", message: "Passed", artifactDigestHex: V3_HEX };
        modalOpen = false;
        h.panel.notifyModalClosed();
      } else if (shipOutcome === "drift_after_check") {
        shipState = { revKey: "sess-a:3", status: "passed", message: "Passed", artifactDigestHex: V3_HEX };
        currentTarget = makeTarget({ revision: 3, casVersion: 6, artifactDigestHex: "d".repeat(64) });
      } else if (shipOutcome === "switch_account") {
        shipState = { revKey: "sess-a:3", status: "passed", message: "Passed", artifactDigestHex: V3_HEX };
        await h.panel.refreshAuthStatus();
      } else {
        shipState = { revKey: "sess-a:3", status: "passed", message: "Passed", artifactDigestHex: V3_HEX };
      }
      h.panel.notifyShipCheckChanged();
    });

    let activeAuthUserId = "usr-author-1";
    const h = setupHarness({
      target: currentTarget,
      getStageGuard: () => ({ kind: "ready", target: currentTarget }),
      getShipCheckState: () => shipState,
      onRunFullShipCheck,
      onPrepareBeforePublish: async (expected) => {
        if (expected && expected.artifactDigestHex !== currentTarget.artifactDigestHex) {
          return { ok: false, reason: "Digest drifted" };
        }
        return { ok: true, target: currentTarget };
      },
      isModalOpen: () => modalOpen,
      bridge: {
        cloudGetAuthStatus: vi.fn(async () => {
          const base = makeSignedInStatus();
          return {
            ...base,
            user: {
              ...base.user!,
              id: activeAuthUserId,
              handle: activeAuthUserId,
              displayName: activeAuthUserId,
            },
          };
        }),
      },
    });
    h.setTarget(currentTarget);
    await h.panel.refreshAll();

    // Button 「体检并发布」 is visible when clean target lacks full ship check
    const btnVerifyPub = h.container.querySelector('[data-cloud-action="verify-and-publish"]')!;
    expect(btnVerifyPub).not.toBeNull();
    expect(btnVerifyPub.textContent).toBe("体检并发布");

    // 1) Failure -> exactly 1 ship check, 0 uploads
    await h.panel.verifyAndPublish();
    expect(onRunFullShipCheck).toHaveBeenCalledTimes(1);
    expect(h.bridge.cloudPublishRevision).not.toHaveBeenCalled();

    // 2) Modal closed during ship check -> 0 uploads
    shipState = { revKey: "sess-a:3", status: "needs_check", message: "Needs check", artifactDigestHex: V3_HEX };
    shipOutcome = "close_during_check";
    await h.panel.verifyAndPublish();
    expect(onRunFullShipCheck).toHaveBeenCalledTimes(2);
    expect(h.bridge.cloudPublishRevision).not.toHaveBeenCalled();
    modalOpen = true;

    // 3) Digest/CAS drift after ship check -> 0 uploads
    shipState = { revKey: "sess-a:3", status: "needs_check", message: "Needs check", artifactDigestHex: V3_HEX };
    shipOutcome = "drift_after_check";
    await h.panel.verifyAndPublish();
    expect(onRunFullShipCheck).toHaveBeenCalledTimes(3);
    expect(h.bridge.cloudPublishRevision).not.toHaveBeenCalled();
    currentTarget = makeTarget({ revision: 3, casVersion: 5, artifactDigestHex: V3_HEX });
    h.setTarget(currentTarget);

    // 4) Cloud author switch during ship check -> 0 uploads
    shipState = { revKey: "sess-a:3", status: "needs_check", message: "Needs check", artifactDigestHex: V3_HEX };
    activeAuthUserId = "usr-other-author";
    shipOutcome = "switch_account";
    await h.panel.verifyAndPublish();
    expect(onRunFullShipCheck).toHaveBeenCalledTimes(4);
    expect(h.bridge.cloudPublishRevision).not.toHaveBeenCalled();

    // 5) Clean pass -> 1 ship check, 1 publish with pinned expectedArtifactDigestHex
    shipState = { revKey: "sess-a:3", status: "needs_check", message: "Needs check", artifactDigestHex: V3_HEX };
    shipOutcome = "pass";
    const pubRes = await h.panel.verifyAndPublish();
    expect(pubRes).not.toBeNull();
    expect(onRunFullShipCheck).toHaveBeenCalledTimes(5);
    expect(h.bridge.cloudPublishRevision).toHaveBeenCalledTimes(1);
    expect(h.bridge.cloudPublishRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedCloudAuthorId: "usr-other-author",
        expectedArtifactDigestHex: V3_HEX,
      }),
    );
  });

  it("R5-B: guards dirty drafts / queued edits / non-clean stage states, handles 「保存并生成公网链接」 pass & fail, and refreshes auth on focus/visibilitychange without auto-upload", async () => {
    const V2_HEX = "2".repeat(64);
    const v2Target = makeTarget({ revision: 2, casVersion: 4, artifactDigestHex: V2_HEX });
    let guardState: CloudStageGuardEvaluation = {
      kind: "blocked",
      reason: "dirty_draft",
      tone: "warn",
      title: "当前有未保存的实时修改（基于 v1）",
      description: "公网链接只会发布已保存并验收的正式版本。",
      revision: 1,
      nextRevision: 2,
      action: { id: "save-and-publish", label: "保存并生成公网链接" },
    };
    let saveShouldPass = false;
    const onStageGuardAction = vi.fn(async (actionId: string) => {
      if (actionId !== "save-and-publish") return { ok: false };
      if (!saveShouldPass) {
        return { ok: false, errorMessage: "保存或验证未通过，草稿已保留" };
      }
      guardState = { kind: "ready", target: v2Target };
      h.setTarget(v2Target);
      return { ok: true, target: v2Target, guard: guardState, continuePublish: true };
    });

    const v2PublishUrl = "https://play.bigsmart.cc/p/saved-v2";
    const h = setupHarness({
      target: null,
      getStageGuard: () => guardState,
      onStageGuardAction,
      bridge: {
        cloudListMyReleases: vi.fn(async () => ({ items: [], nextCursor: null, projectLatestRelease: null })),
        cloudPublishRevision: vi.fn(async () =>
          makePublishResult({
            projectUrl: v2PublishUrl,
            release: makeRelease({
              releaseId: "relsaved00000002",
              projectSlug: "saved-v2",
              projectUrl: v2PublishUrl,
              revisionNumber: 2,
              artifactDigestHex: V2_HEX,
            }),
            receipt: makeReceipt({
              releaseId: "relsaved00000002",
              projectSlug: "saved-v2",
              projectUrl: v2PublishUrl,
              revision: 2,
              artifactDigestHex: V2_HEX,
            }),
          }),
        ),
      },
    });
    await h.panel.refreshAll();

    // Dirty draft blocks upload & hides verify-and-publish; shows 「保存并生成公网链接」
    expect(h.container.querySelector('[data-cloud-stage-guard="dirty_draft"]')).not.toBeNull();
    expect(h.container.querySelector('[data-cloud-guard-action="save-and-publish"]')?.textContent).toBe(
      "保存并生成公网链接",
    );
    expect(h.container.querySelector('[data-cloud-action="verify-and-publish"]')).toBeNull();
    await h.panel.publish();
    expect(h.bridge.cloudPublishRevision).not.toHaveBeenCalled();

    // Save fails -> preserves dirty guard & 0 upload
    h.container.querySelector('[data-cloud-guard-action="save-and-publish"]')!.click();
    await flushMicrotasks();
    expect(onStageGuardAction).toHaveBeenCalledTimes(1);
    expect(h.bridge.cloudPublishRevision).not.toHaveBeenCalled();
    expect(h.container.querySelector('[data-cloud-alert="stage-guard-error"]')?.textContent).toContain("草稿已保留");

    // Save passes -> claims v2 and publishes ONLY v2 link/QR with V2_HEX
    saveShouldPass = true;
    h.container.querySelector('[data-cloud-guard-action="save-and-publish"]')!.click();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(h.bridge.cloudPublishRevision).toHaveBeenCalledTimes(1);
    expect(h.bridge.cloudPublishRevision).toHaveBeenCalledWith(
      expect.objectContaining({ revision: 2, expectedArtifactDigestHex: V2_HEX }),
    );
    expect(h.container.querySelector('[data-cloud-result-primary-url]')?.textContent).toBe(v2PublishUrl);

    // Browser login return: focus + visibilitychange refreshes auth ONCE without auto-uploading, preserving draft & manual code!
    const fakeWin = new EventTarget();
    const fakeDoc = Object.assign(new EventTarget(), {
      visibilityState: "visible",
      createElement: (tag: string) => new FakeElement(tag),
    });
    vi.stubGlobal("window", fakeWin);
    vi.stubGlobal("document", fakeDoc);

    let signedInNow = false;
    const authSpy = vi.fn(async () => (signedInNow ? makeSignedInStatus() : makeSignedOutStatus()));
    const hAuthReturn = setupHarness({
      target: v2Target,
      getStageGuard: () => ({ kind: "ready", target: v2Target }),
      isModalOpen: () => true,
      bridge: {
        cloudGetAuthStatus: authSpy,
      },
    });
    try {
      await hAuthReturn.panel.refreshAll();
      expect(authSpy).toHaveBeenCalledTimes(1);

      // Edit draft title while signed out & start browser login -> manual code fallback remains available
      const titleInput = hAuthReturn.container.querySelector('[data-cloud-input="title"]')!;
      titleInput.value = "Draft Kept Across Login";
      titleInput.dispatchEvent("input");
      await hAuthReturn.panel.startBrowserLogin("github");
      expect(hAuthReturn.container.querySelector('[data-cloud-manual-fallback="true"]')).not.toBeNull();
      expect(hAuthReturn.container.querySelector('[data-cloud-action="check-login-status"]')).not.toBeNull();

      // Separate browser events can arrive after the first auth check has already settled.
      fakeDoc.dispatchEvent(new Event("visibilitychange"));
      await flushMicrotasks();
      fakeWin.dispatchEvent(new Event("focus"));
      await flushMicrotasks();
      expect(authSpy).toHaveBeenCalledTimes(2);
      expect(hAuthReturn.panel.getAuthStatus()?.signedIn).toBe(false);
      hAuthReturn.container.querySelector('[data-cloud-action="reopen-auth-browser"]')!.click();

      // Browser completes login -> window regains visibility & focus simultaneously
      signedInNow = true;
      fakeDoc.dispatchEvent(new Event("visibilitychange"));
      fakeWin.dispatchEvent(new Event("focus"));
      await flushMicrotasks();
      await flushMicrotasks();

      // Auto-checked auth exactly ONCE (deduped), refreshed UI, preserved draft, and 0 background uploads!
      expect(authSpy).toHaveBeenCalledTimes(3);
      expect(hAuthReturn.panel.getAuthStatus()?.signedIn).toBe(true);
      expect(hAuthReturn.container.querySelector('[data-cloud-input="title"]')?.value).toBe(
        "Draft Kept Across Login",
      );
      expect(hAuthReturn.bridge.cloudPublishRevision).not.toHaveBeenCalled();
    } finally {
      hAuthReturn.panel.dispose();
    }
  });

  it("R5-B: aborts pre-commit on queued edit / modal close / project switch, preserves publishOpId + expectedLatestReleaseId + expectedArtifactDigestHex on lost commit retry, and clears attempt on terminal digest mismatch", async () => {
    const V3_HEX = "3".repeat(64);
    const target = makeTarget({ revision: 3, casVersion: 5, artifactDigestHex: V3_HEX });

    // 1) Queued edit detected during onPrepareBeforePublish -> 0 uploads
    const hQueued = setupHarness({
      target,
      getStageGuard: () => ({ kind: "ready", target }),
      onPrepareBeforePublish: async () => ({
        ok: false,
        reason: "Detected queued edit after flush",
      }),
    });
    await hQueued.panel.refreshAll();
    const resQueued = await hQueued.panel.publish();
    expect(resQueued).toBeNull();
    expect(hQueued.bridge.cloudPublishRevision).not.toHaveBeenCalled();

    // 2) Closing unsubmitted modal while authoritative pointer fetch is in flight -> 0 uploads
    let modalOpen = true;
    const pointerDeferred = deferred<{ items: CloudPublishedRelease[]; nextCursor: null; projectLatestRelease: null }>();
    const hClosePointer = setupHarness({
      target,
      getStageGuard: () => ({ kind: "ready", target }),
      isModalOpen: () => modalOpen,
      bridge: {
        cloudListMyReleases: vi.fn(() => pointerDeferred.promise),
      },
    });
    await hClosePointer.panel.refreshAuthStatus();
    const pendingPub = hClosePointer.panel.publish();
    modalOpen = false;
    hClosePointer.panel.notifyModalClosed();
    pointerDeferred.resolve({ items: [], nextCursor: null, projectLatestRelease: null });
    expect(await pendingPub).toBeNull();
    expect(hClosePointer.bridge.cloudPublishRevision).not.toHaveBeenCalled();

    // 3) Commit response dropped -> retry keeps exact publishOpId, expectedLatestReleaseId, expectedArtifactDigestHex
    const prevRelease = makeRelease({
      releaseId: "relprev000000001",
      projectKey: "proj-a",
      projectSlug: "idempotent-game",
      projectUrl: "https://play.bigsmart.cc/p/idempotent-game",
      revisionNumber: 2,
      visibility: "unlisted",
    });
    const captured: Array<Record<string, unknown>> = [];
    let attemptNum = 0;
    let latestRelease = prevRelease;
    let retryModalOpen = true;
    const firstCommit = deferred<CloudDesktopPublishResult>();
    const hRetry = setupHarness({
      target,
      getStageGuard: () => ({ kind: "ready", target }),
      isModalOpen: () => retryModalOpen,
      bridge: {
        cloudListMyReleases: vi.fn(async () => ({
          items: [prevRelease],
          nextCursor: null,
          projectLatestRelease: latestRelease,
        })),
        cloudPublishRevision: vi.fn(async (req: Record<string, unknown>) => {
          attemptNum += 1;
          captured.push(req);
          if (attemptNum === 1) {
            return firstCommit.promise;
          }
          if (attemptNum === 2) {
            latestRelease = makeRelease({
              releaseId: "relprev000000002",
              previousReleaseId: "relprev000000001",
              projectSlug: "idempotent-game",
              projectUrl: "https://play.bigsmart.cc/p/idempotent-game",
              revisionNumber: 3,
              artifactDigestHex: V3_HEX,
            });
            return makePublishResult({
              projectUrl: "https://play.bigsmart.cc/p/idempotent-game",
              release: latestRelease,
              receipt: makeReceipt({
                releaseId: "relprev000000002",
                projectSlug: "idempotent-game",
                projectUrl: "https://play.bigsmart.cc/p/idempotent-game",
                revision: 3,
                artifactDigestHex: V3_HEX,
              }),
            });
          }
          throw new Error("[ARTIFACT_DIGEST_MISMATCH] Digest changed before upload");
        }) as unknown as PressMakeCloudDesktopBridge["cloudPublishRevision"],
      },
    });
    await hRetry.panel.refreshAll();
    const firstAttempt = hRetry.panel.publish();
    await flushMicrotasks();
    expect(captured).toHaveLength(1);
    hRetry.emitProgress({
      publishOpId: "op-1",
      projectId: target.projectId,
      revision: target.revision,
      stage: "committing",
      completedFiles: 1,
      totalFiles: 1,
      uploadedBytes: 500,
      totalBytes: 500,
    });
    retryModalOpen = false;
    hRetry.panel.notifyModalClosed();
    expect(hRetry.bridge.cloudCancelPublish).not.toHaveBeenCalled();
    firstCommit.reject(new Error("[PUBLISH_COMMIT_IN_PROGRESS] Response dropped after commit"));
    expect(await firstAttempt).toBeNull();
    retryModalOpen = true;
    const okRetry = await hRetry.panel.publish();
    expect(okRetry).not.toBeNull();
    expect(captured[0]).toMatchObject({
      publishOpId: "op-1",
      expectedLatestReleaseId: "relprev000000001",
      expectedArtifactDigestHex: V3_HEX,
    });
    expect(captured[1]).toMatchObject({
      publishOpId: "op-1",
      expectedLatestReleaseId: "relprev000000001",
      expectedArtifactDigestHex: V3_HEX,
    });

    // 4) Terminal [ARTIFACT_DIGEST_MISMATCH] clears pending attempt so next retry allocates fresh opId
    expect(await hRetry.panel.publish()).toBeNull();
    expect(captured[2]?.publishOpId).toBe("op-2");
    expect(await hRetry.panel.publish()).toBeNull();
    expect(captured[3]?.publishOpId).toBe("op-3");
  });
});

// ============================================================================
// Phase 2 Clean HUD-less 16:9 Cover Capture Bridge Unit Tests
// ============================================================================

describe("captureCleanCloudCover (Phase 2 HUD-less 16:9 Cover Bridge)", () => {
  function createFakeMessageBus() {
    const listeners = new Set<(ev: CleanCoverMessageEventLike) => void>();
    const target: CleanCoverMessageTargetLike = {
      addEventListener: (_type, fn) => listeners.add(fn),
      removeEventListener: (_type, fn) => listeners.delete(fn),
    };
    const emit = (ev: CleanCoverMessageEventLike) => {
      for (const fn of [...listeners]) fn(ev);
    };
    return { target, emit, listenerCount: () => listeners.size };
  }

  function createFakeCanvas(options?: { readonly supportWebp?: boolean }) {
    const drawCalls: Array<{
      sx: number;
      sy: number;
      sw: number;
      sh: number;
      dx: number;
      dy: number;
      dw: number;
      dh: number;
    }> = [];
    const ctx: CleanCoverCanvasContextLike = {
      drawImage: (_img, sx, sy, sw, sh, dx, dy, dw, dh) => {
        drawCalls.push({ sx, sy, sw, sh, dx, dy, dw, dh });
      },
    };
    const canvas: CleanCoverCanvasLike = {
      width: 0,
      height: 0,
      getContext: () => ctx,
      toDataURL: (type?: string) => {
        if (type === "image/webp" && options?.supportWebp !== false) {
          return "data:image/webp;base64,UklGRkYAAABXRUJQ";
        }
        return "data:image/png;base64,iVBORw0KGgo=";
      },
    };
    return { canvas, drawCalls };
  }

  it("captures HUD-less 16:9 HD WebP when locked local preview sends ack, and always restores HUD & modal visibility", async () => {
    const bus = createFakeMessageBus();
    const { canvas, drawCalls } = createFakeCanvas({ supportWebp: true });
    const posted: Array<{ message: unknown; targetOrigin: string }> = [];
    const iframeWindow = {
      postMessage: vi.fn((message: unknown, targetOrigin: string) => {
        posted.push({ message, targetOrigin });
        const rec = message as { type?: string; requestId?: string };
        if (rec.type === CLOUD_CLEAN_COVER_BRIDGE_EVENTS.requestHideHud) {
          // Spoofed origin must be ignored
          bus.emit({
            origin: "https://evil.example",
            source: iframeWindow,
            data: {
              type: CLOUD_CLEAN_COVER_BRIDGE_EVENTS.ackHudHidden,
              requestId: rec.requestId,
              hudHidden: true,
            },
          });
          // Legitimate ack from locked local preview origin
          queueMicrotask(() => {
            bus.emit({
              origin: "http://127.0.0.1:4123",
              source: iframeWindow,
              data: {
                type: CLOUD_CLEAN_COVER_BRIDGE_EVENTS.ackHudHidden,
                requestId: rec.requestId,
                hudHidden: true,
              },
            });
          });
        }
      }),
    };

    const occludingElement = { style: { visibility: "visible", pointerEvents: "auto" } };
    let visibilityDuringCapture = "";
    const captureStageFrame = vi.fn(async () => {
      visibilityDuringCapture = occludingElement.style.visibility;
      return { dataUrl: "data:image/png;base64,iVBORw0KGgo=" };
    });
    const saveCloudCover = vi.fn(
      async (req): Promise<CloudDesktopSaveCoverResult> => ({
        ok: true,
        mimeType: "image/webp",
        extension: "webp",
        width: 1280,
        height: 720,
        bytes: 40_960,
        captureMode: req.captureMode ?? "stage_fallback",
        coverDataUrl: req.imageDataUrl,
      }),
    );

    const res = await captureCleanCloudCover({
      projectId: "proj-a",
      projectSessionId: "sess-a",
      stageFrameBox: {
        getBoundingClientRect: () => ({ left: 10, top: 20, width: 1600, height: 1200 }),
      },
      iframe: { contentWindow: iframeWindow, src: "http://127.0.0.1:4123/index.html" },
      previewOrigin: "http://127.0.0.1:4123",
      occludingElement,
      captureStageFrame,
      saveCloudCover,
      ackTimeoutMs: 200,
      createRequestId: () => "req-clean-1",
      messageTarget: bus.target,
      loadImage: async () => ({ width: 1600, height: 1200, naturalWidth: 1600, naturalHeight: 1200 }),
      createCanvas: () => canvas,
      waitForRepaint: async () => {},
    });

    expect(res.captureMode).toBe("clean_hudless");
    expect(visibilityDuringCapture).toBe("hidden");
    expect(occludingElement.style.visibility).toBe("visible");
    expect(occludingElement.style.pointerEvents).toBe("auto");

    // Verify centered 16:9 crop of 1600x1200 -> 1600x900 (sy=150) scaled to 1280x720
    expect(drawCalls).toEqual([
      { sx: 0, sy: 150, sw: 1600, sh: 900, dx: 0, dy: 0, dw: 1280, dh: 720 },
    ]);
    expect(saveCloudCover).toHaveBeenCalledWith({
      projectId: "proj-a",
      projectSessionId: "sess-a",
      imageDataUrl: "data:image/webp;base64,UklGRkYAAABXRUJQ",
      captureMode: "clean_hudless",
    });

    // Strict origin locking on BOTH request and restore messages
    expect(posted).toEqual([
      {
        message: {
          type: CLOUD_CLEAN_COVER_BRIDGE_EVENTS.requestHideHud,
          requestId: "req-clean-1",
          targetWidth: 1280,
          targetHeight: 720,
        },
        targetOrigin: "http://127.0.0.1:4123",
      },
      {
        message: {
          type: CLOUD_CLEAN_COVER_BRIDGE_EVENTS.restoreHud,
          requestId: "req-clean-1",
        },
        targetOrigin: "http://127.0.0.1:4123",
      },
    ]);
    expect(bus.listenerCount()).toBe(0);

    // Pure helpers sanity checks
    expect(resolveLockedLocalPreviewOrigin("https://evil.example")).toBeNull();
    expect(resolveLockedLocalPreviewOrigin("http://127.0.0.1:5173/game")).toBe("http://127.0.0.1:5173");
    expect(resolveLockedLocalPreviewOrigin("http://127.0.0.1:5173", "http://127.0.0.1:5174/game")).toBeNull();
    expect(computeCentered16x9CropPlan(2560, 1440)).toEqual({
      sx: 0,
      sy: 0,
      sw: 2560,
      sh: 1440,
      outWidth: 1280,
      outHeight: 720,
    });
  });

  it("gracefully degrades to stage_fallback on ack timeout (with PNG fallback) and still sends restore", async () => {
    const bus = createFakeMessageBus();
    const { canvas } = createFakeCanvas({ supportWebp: false });
    const postMessage = vi.fn();
    const saveCloudCover = vi.fn(
      async (req): Promise<CloudDesktopSaveCoverResult> => ({
        ok: true,
        mimeType: "image/png",
        extension: "png",
        width: 1280,
        height: 720,
        bytes: 60_000,
        captureMode: req.captureMode ?? "stage_fallback",
        coverDataUrl: req.imageDataUrl,
      }),
    );

    const res = await captureCleanCloudCover({
      projectId: "proj-a",
      stageFrameBox: {
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
      },
      iframe: { contentWindow: { postMessage }, src: "http://localhost:4321/" },
      previewOrigin: "http://localhost:4321",
      captureStageFrame: async () => ({ dataUrl: "data:image/png;base64,iVBORw0KGgo=" }),
      saveCloudCover,
      ackTimeoutMs: 15,
      createRequestId: () => "req-timeout-2",
      messageTarget: bus.target,
      loadImage: async () => ({ width: 1280, height: 720 }),
      createCanvas: () => canvas,
      waitForRepaint: async () => {},
    });

    expect(res.captureMode).toBe("stage_fallback");
    expect(saveCloudCover).toHaveBeenCalledWith(
      expect.objectContaining({
        imageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
        captureMode: "stage_fallback",
      }),
    );
    expect(postMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        type: CLOUD_CLEAN_COVER_BRIDGE_EVENTS.requestHideHud,
        requestId: "req-timeout-2",
      }),
      "http://localhost:4321",
    );
    expect(postMessage).toHaveBeenNthCalledWith(
      2,
      {
        type: CLOUD_CLEAN_COVER_BRIDGE_EVENTS.restoreHud,
        requestId: "req-timeout-2",
      },
      "http://localhost:4321",
    );
    expect(bus.listenerCount()).toBe(0);
  });

  it("unconditionally sends restore and restores occluding element even when captureStageFrame throws", async () => {
    const bus = createFakeMessageBus();
    const postMessage = vi.fn((message: unknown) => {
      const rec = message as { type?: string; requestId?: string };
      if (rec.type === CLOUD_CLEAN_COVER_BRIDGE_EVENTS.requestHideHud) {
        queueMicrotask(() => {
          bus.emit({
            origin: "http://127.0.0.1:4123",
            source: iframeWindow,
            data: {
              type: CLOUD_CLEAN_COVER_BRIDGE_EVENTS.ackHudHidden,
              requestId: rec.requestId,
              hudHidden: true,
            },
          });
        });
      }
    });
    const iframeWindow = { postMessage };
    const occludingElement = { style: { visibility: "", pointerEvents: "" } };
    const saveCloudCover = vi.fn();

    await expect(
      captureCleanCloudCover({
        projectId: "proj-a",
        stageFrameBox: {
          getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
        },
        iframe: { contentWindow: iframeWindow, src: "http://127.0.0.1:4123/" },
        previewOrigin: "http://127.0.0.1:4123",
        occludingElement,
        captureStageFrame: async () => {
          throw new Error("Simulated stage capture failure");
        },
        saveCloudCover,
        ackTimeoutMs: 100,
        createRequestId: () => "req-err-3",
        messageTarget: bus.target,
        waitForRepaint: async () => {},
      }),
    ).rejects.toThrow("Simulated stage capture failure");

    // Restore MUST have fired in finally, modal visibility restored, and saveCloudCover skipped
    expect(saveCloudCover).not.toHaveBeenCalled();
    expect(occludingElement.style.visibility).toBe("");
    expect(occludingElement.style.pointerEvents).toBe("");
    expect(postMessage).toHaveBeenCalledWith(
      {
        type: CLOUD_CLEAN_COVER_BRIDGE_EVENTS.restoreHud,
        requestId: "req-err-3",
      },
      "http://127.0.0.1:4123",
    );
    expect(bus.listenerCount()).toBe(0);
  });
});
