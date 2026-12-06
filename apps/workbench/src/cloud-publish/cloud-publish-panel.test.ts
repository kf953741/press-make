import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CloudBeginBrowserLoginResult,
  CloudDesktopAuthStatus,
  CloudDesktopPublishResult,
  CloudLocalReleaseReceipt,
  CloudPublishedRelease,
  CloudUploadProgressEvent,
  PressMakeCloudDesktopBridge,
} from "@pressmake/cloud-contract";
import { createWorkbenchI18n, I18N_DICTIONARIES, type I18nKey } from "../i18n.js";
import {
  createCloudPublishPanel,
  formatCloudUploadPercent,
  isCloudEngineSupported,
  isSafeExternalHttpUrl,
  type CloudPublishTargetInfo,
} from "./index.js";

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
      cloudPublishRevision: vi.fn(async () => makePublishResult()),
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
});
