export const CLEAN_COVER_CAPTURE_EVENTS = Object.freeze({
  requestHideHud: "pressmake:capture-clean-cover" as const,
  ackHudHidden: "pressmake:capture-clean-cover:ready" as const,
  restoreHud: "pressmake:capture-clean-cover:restore" as const,
});

export const CLEAN_COVER_HUD_ATTRIBUTE = "data-pm-clean-cover-hud";
export const CLEAN_COVER_WATCHDOG_MS = 2500;

export type CleanCoverToggleHandler = (hidden: boolean) => void;

interface CleanCoverScope {
  hidden: boolean;
  readonly handlers: Set<CleanCoverToggleHandler>;
}

const REGISTRY_SYMBOL = Symbol.for("pressmake.threeRuntime.cleanCoverHandlers");
const hiddenElements = new WeakMap<HTMLElement, { count: number; restore: () => void }>();

function getCleanCoverRegistry(): WeakMap<object, CleanCoverScope> {
  const g = globalThis as Record<symbol, unknown>;
  let map = g[REGISTRY_SYMBOL] as WeakMap<object, CleanCoverScope> | undefined;
  if (!map) {
    map = new WeakMap<object, CleanCoverScope>();
    g[REGISTRY_SYMBOL] = map;
  }
  return map;
}

function getCleanCoverScope(container: object): CleanCoverScope {
  const registry = getCleanCoverRegistry();
  let scope = registry.get(container);
  if (!scope) {
    scope = { hidden: false, handlers: new Set() };
    registry.set(container, scope);
  }
  return scope;
}

export function registerCleanCoverToggleHandler(
  container: HTMLElement | null,
  handler: CleanCoverToggleHandler,
): () => void {
  if (!container) return () => {};
  const scope = getCleanCoverScope(container);
  scope.handlers.add(handler);
  if (scope.hidden) handler(true);
  return () => {
    scope.handlers.delete(handler);
    if (!scope.hidden && scope.handlers.size === 0) getCleanCoverRegistry().delete(container);
  };
}

function setCleanCoverScopeHidden(container: HTMLElement | null, hidden: boolean): void {
  if (!container) return;
  const scope = getCleanCoverScope(container);
  scope.hidden = hidden;
  for (const handler of scope.handlers) {
    try {
      handler(hidden);
    } catch {
      // Other overlays still need to receive the transition.
    }
  }
  if (!hidden && scope.handlers.size === 0) getCleanCoverRegistry().delete(container);
}

/** Keep the original inline values and priorities even if two HUD owners hide the same element. */
export function hideCleanCoverElement(element: HTMLElement): () => void {
  let entry = hiddenElements.get(element);
  if (!entry) {
    const style = element.style;
    const saved = (["visibility", "display"] as const).map((property) => ({
      property,
      value: style[property] ?? "",
      priority: style.getPropertyPriority?.(property) ?? "",
    }));
    const setStyle = (property: "visibility" | "display", value: string, priority: string) => {
      if (typeof style.setProperty === "function") style.setProperty(property, value, priority);
      else style[property] = value;
    };
    const restore = () => {
      for (const { property, value, priority } of saved) {
        try { setStyle(property, value, priority); } catch { /* Restore the remaining properties. */ }
      }
    };
    try {
      setStyle("visibility", "hidden", "important");
      setStyle("display", "none", "important");
    } catch (error) {
      restore();
      throw error;
    }
    entry = { count: 0, restore };
    hiddenElements.set(element, entry);
  }
  const lease = entry;
  lease.count += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    lease.count -= 1;
    if (lease.count === 0) {
      hiddenElements.delete(element);
      lease.restore();
    }
  };
}

function isCleanCoverParentOrigin(origin: string, localOrigin: string | undefined): boolean {
  // Electron registers this exact origin as the privileged Workbench scheme.
  if (origin === "pressmake://workbench") return true;
  if (origin !== localOrigin) return false;
  try {
    const parsed = new URL(origin);
    if (origin !== parsed.origin || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return false;
    const host = parsed.hostname;
    return host === "127.0.0.1" || host === "localhost" || host.endsWith(".localhost") || host === "[::1]";
  } catch {
    return false;
  }
}

function scheduleCleanCoverFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function") {
    const id = requestAnimationFrame(() => callback());
    return () => cancelAnimationFrame(id);
  }
  const timer = setTimeout(callback, 0);
  return () => clearTimeout(timer);
}

interface CleanCoverCapture {
  readonly requestId: string;
  readonly origin: string;
  readonly releaseElements: Array<() => void>;
  watchdog?: ReturnType<typeof setTimeout>;
  cancelFrame?: () => void;
  notified: boolean;
}

export function mountCleanCoverBridge(options: {
  readonly container: HTMLElement | null;
  readonly getHudRoot: () => HTMLElement | null;
  readonly getCustomHud?: () => readonly (HTMLElement | null | undefined)[];
  readonly onToggle?: CleanCoverToggleHandler;
}): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => {};
  const host = window;
  const { container, getHudRoot, getCustomHud, onToggle } = options;
  let disposed = false;
  let active: CleanCoverCapture | null = null;

  const restore = (capture: CleanCoverCapture): void => {
    if (active !== capture) return;
    active = null;
    clearTimeout(capture.watchdog);
    try { capture.cancelFrame?.(); } catch { /* The inactive capture cannot post an acknowledgement. */ }
    for (const release of capture.releaseElements) release();
    if (capture.notified) {
      setCleanCoverScopeHidden(container, false);
      try { onToggle?.(false); } catch { /* The HUD styles are already restored. */ }
    }
  };

  const onMessage = (event: MessageEvent): void => {
    if (disposed || !event.source || event.source !== host.parent || event.source === host) return;
    const data = event.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const { type, requestId } = data as Record<string, unknown>;
    if (type !== CLEAN_COVER_CAPTURE_EVENTS.requestHideHud && type !== CLEAN_COVER_CAPTURE_EVENTS.restoreHud) return;
    if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 128 || /[^a-z0-9_-]/i.test(requestId)) return;
    const { origin, source } = event;
    if (!isCleanCoverParentOrigin(origin, host.location?.origin)) return;

    if (type === CLEAN_COVER_CAPTURE_EVENTS.restoreHud) {
      if (active?.requestId === requestId && active.origin === origin) restore(active);
      return;
    }
    // Only one capture can own the HUD. Repeats cannot prolong its watchdog.
    if (active) return;

    const capture: CleanCoverCapture = { origin, requestId, releaseElements: [], notified: false };
    active = capture;
    capture.watchdog = setTimeout(() => restore(capture), CLEAN_COVER_WATCHDOG_MS);
    try {
      const elements = new Set([getHudRoot(), ...(getCustomHud?.() ?? [])]);
      if (active !== capture) return;
      container?.querySelectorAll?.<HTMLElement>(`[${CLEAN_COVER_HUD_ATTRIBUTE}="true"]`)
        .forEach((element) => elements.add(element));
      for (const element of elements) {
        if (element) capture.releaseElements.push(hideCleanCoverElement(element));
      }
      capture.notified = true;
      setCleanCoverScopeHidden(container, true);
      onToggle?.(true);
      if (active !== capture) return;

      const ready = () => {
        if (active !== capture) return;
        try {
          source.postMessage({ type: CLEAN_COVER_CAPTURE_EVENTS.ackHudHidden, requestId, hudHidden: true }, origin);
        } catch {
          restore(capture);
        }
      };
      capture.cancelFrame = scheduleCleanCoverFrame(() => {
        if (active !== capture) return;
        try {
          capture.cancelFrame = scheduleCleanCoverFrame(ready);
        } catch {
          restore(capture);
        }
      });
    } catch {
      restore(capture);
    }
  };

  host.addEventListener("message", onMessage);
  return () => {
    disposed = true;
    try {
      host.removeEventListener("message", onMessage);
    } finally {
      if (active) restore(active);
    }
  };
}
