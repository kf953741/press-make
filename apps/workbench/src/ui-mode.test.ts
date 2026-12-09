import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_UI_MODE,
  UI_MODE_STORAGE_KEY,
  createUiModeController,
  getCreatorAutoPolicies,
  isDevOnlyTab,
  isUiModeToggleShortcut,
  resolveInitialUiMode,
  type UiMode,
  type UiModeDocumentLike,
  type UiModeShortcutEventLike,
  type UiModeShortcutTargetLike,
  type UiModeStorageLike,
  type UiModeToggleButtonLike,
} from "./ui-mode.js";

function createMemoryStorage(initial?: Record<string, string>): UiModeStorageLike {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function createMockDoc(): {
  doc: UiModeDocumentLike;
  rootDataset: Record<string, string | undefined>;
  bodyDataset: Record<string, string | undefined>;
} {
  const rootDataset: Record<string, string | undefined> = {};
  const bodyDataset: Record<string, string | undefined> = {};
  return {
    doc: {
      documentElement: { dataset: rootDataset },
      body: { dataset: bodyDataset },
    },
    rootDataset,
    bodyDataset,
  };
}

function createMockToggleButton(): UiModeToggleButtonLike & {
  attrs: Map<string, string>;
  classes: Set<string>;
  click: () => void;
} {
  const attrs = new Map<string, string>();
  const classes = new Set<string>();
  const clickListeners = new Set<(ev: Event) => void>();
  return {
    textContent: "",
    title: "",
    attrs,
    classes,
    classList: {
      toggle(token: string, force?: boolean) {
        const shouldAdd = force ?? !classes.has(token);
        if (shouldAdd) classes.add(token);
        else classes.delete(token);
        return shouldAdd;
      },
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    addEventListener(type: string, listener: (ev: Event) => void) {
      if (type === "click") clickListeners.add(listener);
    },
    removeEventListener(type: string, listener: (ev: Event) => void) {
      if (type === "click") clickListeners.delete(listener);
    },
    click() {
      for (const listener of clickListeners) listener({} as Event);
    },
  };
}

function createMockShortcutTarget(): UiModeShortcutTargetLike & {
  dispatchKeydown: (ev: UiModeShortcutEventLike) => void;
} {
  const listeners = new Set<(ev: UiModeShortcutEventLike) => void>();
  return {
    addEventListener(type, listener) {
      if (type === "keydown") listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "keydown") listeners.delete(listener);
    },
    dispatchKeydown(ev) {
      for (const listener of listeners) listener(ev);
    },
  };
}

describe("ui-mode: Creator Mode vs Developer Mode", () => {
  it("resolves initial mode from query override, then storage, defaulting to creator", () => {
    const empty = createMemoryStorage();
    expect(resolveInitialUiMode(empty, "")).toBe(DEFAULT_UI_MODE);
    expect(resolveInitialUiMode(null, "")).toBe("creator");

    const devStored = createMemoryStorage({ [UI_MODE_STORAGE_KEY]: "developer" });
    expect(resolveInitialUiMode(devStored, "")).toBe("developer");
    expect(resolveInitialUiMode(devStored, "?foo=1&uiMode=creator")).toBe("creator");
    expect(resolveInitialUiMode(empty, "?uiMode=DEVELOPER")).toBe("developer");
    expect(resolveInitialUiMode(empty, "uiMode=developer")).toBe("developer");

    // Invalid query falls through to storage, invalid storage falls through to creator
    expect(resolveInitialUiMode(devStored, "?uiMode=invalid")).toBe("developer");
    const badStorage = createMemoryStorage({ [UI_MODE_STORAGE_KEY]: "wizard" });
    expect(resolveInitialUiMode(badStorage, "?uiMode=unknown")).toBe("creator");

    // Throwing storage degrades cleanly to default
    const throwingStorage: UiModeStorageLike = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(resolveInitialUiMode(throwingStorage, "")).toBe("creator");
    expect(resolveInitialUiMode(throwingStorage, "?uiMode=developer")).toBe("developer");
  });

  it("computes Creator Auto-Policies accurately for both modes", () => {
    expect(getCreatorAutoPolicies("creator")).toEqual({
      silentAutoEnhance: true,
      silentAutoCompact: true,
      autoEffortMode: true,
      forceExecuteMode: true,
    });
    expect(getCreatorAutoPolicies("developer")).toEqual({
      silentAutoEnhance: false,
      silentAutoCompact: false,
      autoEffortMode: false,
      forceExecuteMode: false,
    });
  });

  it("classifies dev-only tabs and matches Cmd/Ctrl+Shift+D shortcut", () => {
    expect(isDevOnlyTab("code")).toBe(true);
    expect(isDevOnlyTab("diff")).toBe(true);
    expect(isDevOnlyTab("game")).toBe(false);
    expect(isDevOnlyTab("tuning")).toBe(false);
    expect(isDevOnlyTab("assets")).toBe(false);
    expect(isDevOnlyTab(undefined)).toBe(false);

    expect(
      isUiModeToggleShortcut({ metaKey: true, ctrlKey: false, shiftKey: true, altKey: false, key: "D" }),
    ).toBe(true);
    expect(
      isUiModeToggleShortcut({ metaKey: false, ctrlKey: true, shiftKey: true, altKey: false, key: "d" }),
    ).toBe(true);
    expect(
      isUiModeToggleShortcut({ metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, key: "d" }),
    ).toBe(false);
    expect(
      isUiModeToggleShortcut({ metaKey: true, ctrlKey: false, shiftKey: true, altKey: true, key: "d" }),
    ).toBe(false);
  });

  it("applies dataset attributes, updates toggle button, persists changes, and switches dev-only tabs back to game", () => {
    const storage = createMemoryStorage();
    const { doc, rootDataset, bodyDataset } = createMockDoc();
    const button = createMockToggleButton();
    const shortcutTarget = createMockShortcutTarget();
    let activeTab = "game";
    const onSwitchToSafeTab = vi.fn((tab: "game") => {
      activeTab = tab;
    });
    const onModeChange = vi.fn();

    const controller = createUiModeController({
      storage,
      search: "",
      documentRef: doc,
      toggleButton: button,
      getActiveTab: () => activeTab,
      onSwitchToSafeTab,
      onModeChange,
      bindShortcutTarget: shortcutTarget,
    });

    // Initial boot in creator mode
    expect(controller.getMode()).toBe("creator");
    expect(controller.isCreatorMode()).toBe(true);
    expect(controller.isDeveloperMode()).toBe(false);
    expect(rootDataset.uiMode).toBe("creator");
    expect(bodyDataset.uiMode).toBe("creator");
    expect(button.textContent).toBe("创作");
    expect(button.attrs.get("aria-pressed")).toBe("false");
    expect(button.classes.has("is-developer")).toBe(false);
    expect(storage.getItem(UI_MODE_STORAGE_KEY)).toBeNull();
    expect(onSwitchToSafeTab).not.toHaveBeenCalled();

    // Toggle to developer mode via button click
    button.click();
    expect(controller.getMode()).toBe("developer");
    expect(controller.isDeveloperMode()).toBe(true);
    expect(rootDataset.uiMode).toBe("developer");
    expect(bodyDataset.uiMode).toBe("developer");
    expect(button.textContent).toBe("开发");
    expect(button.attrs.get("aria-pressed")).toBe("true");
    expect(button.classes.has("is-developer")).toBe(true);
    expect(storage.getItem(UI_MODE_STORAGE_KEY)).toBe("developer");
    expect(onModeChange).toHaveBeenCalledWith("developer", getCreatorAutoPolicies("developer"), "creator");

    // Navigate to code tab, then switch back to creator mode via Cmd+Shift+D
    activeTab = "code";
    const preventDefault = vi.fn();
    shortcutTarget.dispatchKeydown({
      metaKey: true,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      key: "D",
      preventDefault,
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(controller.getMode()).toBe("creator");
    expect(onSwitchToSafeTab).toHaveBeenCalledWith("game");
    expect(activeTab).toBe("game");
    expect(button.textContent).toBe("创作");
    expect(button.attrs.get("aria-pressed")).toBe("false");

    // Also switches away from diff tab
    controller.setMode("developer");
    activeTab = "diff";
    controller.setMode("creator");
    expect(onSwitchToSafeTab).toHaveBeenCalledTimes(2);
    expect(activeTab).toBe("game");

    // Does not force-switch safe tabs (tuning / assets)
    controller.setMode("developer");
    activeTab = "tuning";
    controller.setMode("creator");
    expect(onSwitchToSafeTab).toHaveBeenCalledTimes(2);
    expect(activeTab).toBe("tuning");

    // Dispose detaches click and keyboard listeners
    controller.dispose();
    button.click();
    expect(controller.getMode()).toBe("creator");
    shortcutTarget.dispatchKeydown({
      metaKey: true,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      key: "d",
    });
    expect(controller.getMode()).toBe("creator");
  });

  it("supports query override without clobbering storage, locale refresh, and subscribe/unsubscribe", () => {
    const storage = createMemoryStorage({ [UI_MODE_STORAGE_KEY]: "creator" });
    const { doc, rootDataset } = createMockDoc();
    const button = createMockToggleButton();
    let locale: "zh-CN" | "en-US" = "zh-CN";
    const observed: UiMode[] = [];

    const controller = createUiModeController({
      storage,
      search: "?uiMode=developer",
      documentRef: doc,
      toggleButton: button,
      getLocale: () => locale,
    });

    expect(controller.getMode()).toBe("developer");
    expect(rootDataset.uiMode).toBe("developer");
    // Query override should not overwrite persisted storage on boot
    expect(storage.getItem(UI_MODE_STORAGE_KEY)).toBe("creator");

    locale = "en-US";
    controller.refreshLabels();
    expect(button.textContent).toBe("Developer");

    const unsubscribe = controller.subscribe((mode) => observed.push(mode));
    controller.setMode("creator", { persist: false });
    expect(button.textContent).toBe("Creator");
    expect(observed).toEqual(["creator"]);
    expect(storage.getItem(UI_MODE_STORAGE_KEY)).toBe("creator");

    unsubscribe();
    controller.setMode("developer");
    expect(observed).toEqual(["creator"]);
    expect(storage.getItem(UI_MODE_STORAGE_KEY)).toBe("developer");
  });

  it("redirects immediately on boot if creator mode starts on a dev-only tab", () => {
    const onSwitchToSafeTab = vi.fn();
    createUiModeController({
      storage: null,
      search: "",
      documentRef: null,
      getActiveTab: () => "code",
      onSwitchToSafeTab,
    });
    expect(onSwitchToSafeTab).toHaveBeenCalledWith("game");
  });
});

describe("workbench HTML partials assembly & declarative Creator Mode attributes", () => {
  it("assembles src/index.html cleanly with zero leftover @include directives and all required markers", async () => {
    const buildScriptUrl = new URL("../scripts/build.mjs", import.meta.url).href;
    const { assembleHtmlEntry } = (await import(buildScriptUrl)) as {
      assembleHtmlEntry: (entryPath?: string, opts?: { rootDir?: string }) => string;
    };
    const html = assembleHtmlEntry();

    expect(html).not.toMatch(/<!--\s*@include\b/);
    expect(html).toContain('data-surface="home"');
    expect(html).toContain('id="chk-studio-dev-mode"');
    expect(html).toContain('id="btn-welcome-open"');
    expect(html).not.toContain('id="btn-ui-mode-toggle"');
    expect(html).not.toContain('id="btn-studio-ui-mode-toggle"');
    expect(html).not.toContain('id="rail-projects"');
    expect(html).not.toContain('id="btn-welcome-ai-pill"');

    // Verify every required dev-only control carries data-dev-only="true"
    const devOnlyIds = [
      "btn-chat-compact",
      "btn-composer-skills",
      "btn-composer-enhance",
      "btn-composer-auto-enhance",
      "btn-composer-enhance-undo",
      "btn-composer-effort",
      "composer-mode-seg",
      "btn-inspector-toggle",
      "btn-clip-studio",
      "btn-theatre-toggle",
      "btn-ab-toggle",
      "btn-stage-title",
      "btn-console-toggle",
      "btn-diagnostics-toggle",
      "bridgeIcon",
    ];
    for (const id of devOnlyIds) {
      const tagRe = new RegExp(`<[^>]*\\bid="${id}"[^>]*>`);
      const match = tagRe.exec(html);
      expect(match, `expected element #${id}`).not.toBeNull();
      expect(match![0], `expected #${id} to have data-dev-only="true"`).toContain('data-dev-only="true"');
    }
    expect(html).toMatch(/<button[^>]*data-tab="code"[^>]*data-dev-only="true"[^>]*>/);
    expect(html).toMatch(/<button[^>]*data-tab="diff"[^>]*data-dev-only="true"[^>]*>/);

    // Verify Share-First ordering in #exportPopover
    const popoverStart = html.indexOf('id="exportPopover"');
    expect(popoverStart).toBeGreaterThan(-1);
    const popoverSlice = html.slice(popoverStart, html.indexOf('id="bridgePopover"'));
    const shipBannerPos = popoverSlice.indexOf('id="export-ship-check-banner"');
    const cloudPos = popoverSlice.indexOf('id="btn-open-cloud-publish"');
    const lanPos = popoverSlice.indexOf('id="btn-export-lan-share"');
    const singleHtmlPos = popoverSlice.indexOf('id="btn-export-single-html"');
    const itchPos = popoverSlice.indexOf('id="btn-export-itch-zip"');
    const sourcePos = popoverSlice.indexOf('id="btn-export-menu-source-zip"');
    const advancedPos = popoverSlice.indexOf('id="export-advanced-details"');
    const mraidPos = popoverSlice.indexOf('id="btn-export-mraid-html"');
    const factoryPos = popoverSlice.indexOf('id="btn-open-export-factory"');

    expect(shipBannerPos).toBeGreaterThan(-1);
    expect(shipBannerPos).toBeLessThan(cloudPos);
    expect(cloudPos).toBeLessThan(lanPos);
    expect(lanPos).toBeLessThan(singleHtmlPos);
    expect(singleHtmlPos).toBeLessThan(itchPos);
    expect(itchPos).toBeLessThan(sourcePos);
    expect(sourcePos).toBeLessThan(advancedPos);
    expect(advancedPos).toBeLessThan(mraidPos);
    expect(advancedPos).toBeLessThan(factoryPos);
  });

  it("rejects circular @include cycles and directory traversal", async () => {
    const buildScriptUrl = new URL("../scripts/build.mjs", import.meta.url).href;
    const { assembleHtmlEntry } = (await import(buildScriptUrl)) as {
      assembleHtmlEntry: (entryPath?: string, opts?: { rootDir?: string }) => string;
    };
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pressmake-partials-test-"));
    try {
      const aPath = path.join(tmpDir, "a.html");
      const bPath = path.join(tmpDir, "b.html");
      writeFileSync(aPath, "<div><!-- @include b.html --></div>", "utf8");
      writeFileSync(bPath, "<span><!-- @include a.html --></span>", "utf8");
      expect(() => assembleHtmlEntry(aPath, { rootDir: tmpDir })).toThrow(/Circular HTML @include/);

      const escapePath = path.join(tmpDir, "escape.html");
      writeFileSync(escapePath, "<!-- @include ../outside.html -->", "utf8");
      expect(() => assembleHtmlEntry(escapePath, { rootDir: tmpDir })).toThrow(/escapes root directory/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
