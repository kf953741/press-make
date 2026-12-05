import type { WorkbenchTab } from "./types.js";

export type UiMode = "creator" | "developer";

export const UI_MODE_STORAGE_KEY = "pressmake.uiMode";
export const DEFAULT_UI_MODE: UiMode = "creator";
export const DEV_ONLY_TABS: readonly WorkbenchTab[] = ["code", "diff"] as const;
export const UI_MODE_TOGGLE_EVENT = "pressmake:toggle-ui-mode";
export const UI_MODE_CHANGE_EVENT = "pressmake:ui-mode-change";

export interface UiModeStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface CreatorAutoPolicies {
  silentAutoEnhance: boolean;
  silentAutoCompact: boolean;
  autoEffortMode: boolean;
  forceExecuteMode: boolean;
}

export interface UiModeToggleCopy {
  label: string;
  title: string;
}

export interface UiModeDatasetHostLike {
  dataset: Record<string, string | undefined>;
}

export interface UiModeDocumentLike {
  documentElement?: UiModeDatasetHostLike | null;
  body?: UiModeDatasetHostLike | null;
}

export interface UiModeToggleButtonLike {
  textContent: string | null;
  title: string;
  classList: {
    toggle(token: string, force?: boolean): boolean;
  };
  setAttribute(name: string, value: string): void;
  addEventListener?(type: string, listener: (event: Event) => void): void;
  removeEventListener?(type: string, listener: (event: Event) => void): void;
}

export interface UiModeShortcutEventLike {
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key: string;
  preventDefault?: () => void;
}

export interface UiModeShortcutTargetLike {
  addEventListener(type: string, listener: (event: UiModeShortcutEventLike) => void): void;
  removeEventListener(type: string, listener: (event: UiModeShortcutEventLike) => void): void;
}

export type UiModeChangeListener = (
  mode: UiMode,
  policies: CreatorAutoPolicies,
  previousMode: UiMode,
) => void;

export interface UiModeControllerOptions {
  initialMode?: UiMode;
  storage?: UiModeStorageLike | null;
  search?: string;
  documentRef?: UiModeDocumentLike | null;
  toggleButton?: UiModeToggleButtonLike | null;
  getActiveTab?: () => WorkbenchTab | string | null | undefined;
  onSwitchToSafeTab?: (tab: "game") => void;
  onModeChange?: UiModeChangeListener;
  getLocale?: () => "zh-CN" | "en-US";
  bindShortcutTarget?: UiModeShortcutTargetLike | null;
}

export interface SetUiModeOptions {
  persist?: boolean;
  silent?: boolean;
}

export interface UiModeController {
  getMode(): UiMode;
  isCreatorMode(): boolean;
  isDeveloperMode(): boolean;
  getPolicies(): CreatorAutoPolicies;
  apply(): UiMode;
  setMode(nextMode: UiMode, opts?: SetUiModeOptions): UiMode;
  toggle(): UiMode;
  refreshLabels(): void;
  subscribe(listener: UiModeChangeListener): () => void;
  dispose(): void;
}

export function normalizeUiMode(raw: unknown): UiMode | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "creator" || trimmed === "developer") {
    return trimmed;
  }
  return null;
}

export function isDevOnlyTab(tab: string | null | undefined): boolean {
  return tab === "code" || tab === "diff";
}

export function getCreatorAutoPolicies(mode: UiMode): CreatorAutoPolicies {
  const isCreator = mode === "creator";
  return {
    silentAutoEnhance: isCreator,
    silentAutoCompact: isCreator,
    autoEffortMode: isCreator,
    forceExecuteMode: isCreator,
  };
}

export function getUiModeToggleCopy(
  mode: UiMode,
  locale: "zh-CN" | "en-US" = "zh-CN",
): UiModeToggleCopy {
  if (locale === "en-US") {
    return mode === "developer"
      ? { label: "Developer", title: "Switch between Creator Mode and Developer Mode (⌘⇧D)" }
      : { label: "Creator", title: "Switch between Creator Mode and Developer Mode (⌘⇧D)" };
  }
  return mode === "developer"
    ? { label: "开发", title: "切换极简创作模式 / 开发者模式（⌘⇧D）" }
    : { label: "创作", title: "切换极简创作模式 / 开发者模式（⌘⇧D）" };
}

export function isUiModeToggleShortcut(event: UiModeShortcutEventLike): boolean {
  return (
    (event.metaKey || event.ctrlKey) &&
    event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === "d"
  );
}

function getDefaultStorage(): UiModeStorageLike | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Restricted storage environment.
  }
  return null;
}

function getDefaultSearch(): string {
  try {
    if (typeof window !== "undefined" && typeof window.location?.search === "string") {
      return window.location.search;
    }
  } catch {
    // Non-browser environment.
  }
  return "";
}

function getDefaultDocument(): UiModeDocumentLike | null {
  if (typeof document === "undefined") return null;
  return document as unknown as UiModeDocumentLike;
}

export function resolveInitialUiMode(
  storage?: UiModeStorageLike | null,
  search?: string,
): UiMode {
  const effectiveSearch = search === undefined ? getDefaultSearch() : search;
  if (effectiveSearch) {
    const query = effectiveSearch.startsWith("?") ? effectiveSearch.slice(1) : effectiveSearch;
    const params = new URLSearchParams(query);
    const fromQuery = normalizeUiMode(params.get("uiMode") ?? params.get("uimode"));
    if (fromQuery) return fromQuery;
  }

  const effectiveStorage = storage === undefined ? getDefaultStorage() : storage;
  if (effectiveStorage) {
    try {
      const stored = normalizeUiMode(effectiveStorage.getItem(UI_MODE_STORAGE_KEY));
      if (stored) return stored;
    } catch {
      // Ignore storage access errors and fall back to default.
    }
  }

  return DEFAULT_UI_MODE;
}

export function createUiModeController(options: UiModeControllerOptions = {}): UiModeController {
  const storage = options.storage === undefined ? getDefaultStorage() : options.storage;
  const doc = options.documentRef === undefined ? getDefaultDocument() : options.documentRef;
  const toggleButton = options.toggleButton ?? null;
  const shortcutTarget = options.bindShortcutTarget ?? null;
  const listeners = new Set<UiModeChangeListener>();

  let currentMode: UiMode =
    normalizeUiMode(options.initialMode) ?? resolveInitialUiMode(storage, options.search);

  const useWindowEvents =
    options.documentRef === undefined &&
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function";

  function syncSecondaryToggles(copy: UiModeToggleCopy, isDev: boolean): void {
    if (!useWindowEvents || typeof document === "undefined") return;
    const secondaryNodes = document.querySelectorAll<HTMLElement>(
      "#btn-studio-ui-mode-toggle, [data-ui-mode-toggle='true']",
    );
    for (const node of secondaryNodes) {
      if ((node as unknown) === toggleButton) continue;
      node.setAttribute("data-ui-mode", currentMode);
      node.classList.toggle("is-developer", isDev);
      if (node.classList.contains("pm-switch")) {
        node.classList.toggle("is-on", isDev);
        node.setAttribute("aria-checked", isDev ? "true" : "false");
      } else {
        node.setAttribute("aria-pressed", isDev ? "true" : "false");
        if (!node.title) node.title = copy.title;
        if (node.childElementCount === 0) {
          node.textContent = copy.label;
        }
      }
    }
  }

  function syncToggleButton(): void {
    const locale = options.getLocale?.() ?? "zh-CN";
    const copy = getUiModeToggleCopy(currentMode, locale);
    const isDev = currentMode === "developer";
    if (toggleButton) {
      toggleButton.textContent = copy.label;
      toggleButton.title = copy.title;
      toggleButton.setAttribute("aria-pressed", isDev ? "true" : "false");
      toggleButton.setAttribute("data-ui-mode", currentMode);
      toggleButton.classList.toggle("is-developer", isDev);
    }
    syncSecondaryToggles(copy, isDev);
  }

  function apply(): UiMode {
    if (doc?.documentElement?.dataset) {
      doc.documentElement.dataset.uiMode = currentMode;
    }
    if (doc?.body?.dataset) {
      doc.body.dataset.uiMode = currentMode;
    }
    syncToggleButton();
    return currentMode;
  }

  function enforceSafeTabIfNeeded(): void {
    if (currentMode !== "creator") return;
    const activeTab = options.getActiveTab?.();
    if (isDevOnlyTab(activeTab)) {
      options.onSwitchToSafeTab?.("game");
    }
  }

  function persistMode(mode: UiMode): void {
    if (!storage) return;
    try {
      storage.setItem(UI_MODE_STORAGE_KEY, mode);
    } catch {
      // Ignore storage quota or security errors.
    }
  }

  function setMode(nextMode: UiMode, opts?: SetUiModeOptions): UiMode {
    const normalized = normalizeUiMode(nextMode);
    if (!normalized) return currentMode;
    const previousMode = currentMode;
    const changed = normalized !== previousMode;
    currentMode = normalized;
    if (opts?.persist !== false) {
      persistMode(currentMode);
    }
    apply();
    enforceSafeTabIfNeeded();
    if (changed && !opts?.silent) {
      const policies = getCreatorAutoPolicies(currentMode);
      options.onModeChange?.(currentMode, policies, previousMode);
      for (const listener of listeners) {
        listener(currentMode, policies, previousMode);
      }
      if (useWindowEvents && typeof CustomEvent !== "undefined") {
        window.dispatchEvent(
          new CustomEvent(UI_MODE_CHANGE_EVENT, {
            detail: { mode: currentMode, policies, previousMode },
          }),
        );
      }
    }
    return currentMode;
  }

  function toggle(): UiMode {
    return setMode(currentMode === "creator" ? "developer" : "creator");
  }

  const handleToggleClick = (): void => {
    toggle();
  };

  const handleShortcutKeydown = (event: UiModeShortcutEventLike): void => {
    if (!isUiModeToggleShortcut(event)) return;
    event.preventDefault?.();
    toggle();
  };

  const handleCustomToggleEvent = (event: Event): void => {
    const detail = (event as CustomEvent<unknown>).detail;
    const requested = normalizeUiMode(
      typeof detail === "object" && detail !== null && "mode" in detail
        ? (detail as { mode?: unknown }).mode
        : detail,
    );
    if (requested) {
      setMode(requested);
    } else {
      toggle();
    }
  };

  if (toggleButton?.addEventListener) {
    toggleButton.addEventListener("click", handleToggleClick);
  }
  if (shortcutTarget) {
    shortcutTarget.addEventListener("keydown", handleShortcutKeydown);
  }
  if (useWindowEvents) {
    window.addEventListener(UI_MODE_TOGGLE_EVENT, handleCustomToggleEvent);
  }

  apply();
  enforceSafeTabIfNeeded();

  return {
    getMode: () => currentMode,
    isCreatorMode: () => currentMode === "creator",
    isDeveloperMode: () => currentMode === "developer",
    getPolicies: () => getCreatorAutoPolicies(currentMode),
    apply,
    setMode,
    toggle,
    refreshLabels: syncToggleButton,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      toggleButton?.removeEventListener?.("click", handleToggleClick);
      shortcutTarget?.removeEventListener("keydown", handleShortcutKeydown);
      if (useWindowEvents) {
        window.removeEventListener(UI_MODE_TOGGLE_EVENT, handleCustomToggleEvent);
      }
      listeners.clear();
    },
  };
}
