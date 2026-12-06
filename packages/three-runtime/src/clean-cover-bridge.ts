/**
 * Internal bridge constants and container-scoped handler registry for the
 * `pressmake:capture-clean-cover` HUD-less 16:9 cover capture protocol.
 */

export const CLEAN_COVER_CAPTURE_EVENTS = Object.freeze({
  requestHideHud: "pressmake:capture-clean-cover" as const,
  ackHudHidden: "pressmake:capture-clean-cover:ready" as const,
  restoreHud: "pressmake:capture-clean-cover:restore" as const,
});

export const CLEAN_COVER_HUD_ATTRIBUTE = "data-pm-clean-cover-hud";
export const CLEAN_COVER_WATCHDOG_MS = 2500;

export type CleanCoverToggleHandler = (hidden: boolean) => void;

const REGISTRY_SYMBOL = Symbol.for("pressmake.threeRuntime.cleanCoverHandlers");

function getCleanCoverRegistry(): WeakMap<object, Set<CleanCoverToggleHandler>> {
  const g = globalThis as Record<symbol, unknown>;
  let map = g[REGISTRY_SYMBOL] as WeakMap<object, Set<CleanCoverToggleHandler>> | undefined;
  if (!map) {
    map = new WeakMap<object, Set<CleanCoverToggleHandler>>();
    g[REGISTRY_SYMBOL] = map;
  }
  return map;
}

export function registerCleanCoverToggleHandler(
  container: object | null | undefined,
  handler: CleanCoverToggleHandler,
): () => void {
  if (!container || typeof container !== "object") return () => {};
  const registry = getCleanCoverRegistry();
  let set = registry.get(container);
  if (!set) {
    set = new Set<CleanCoverToggleHandler>();
    registry.set(container, set);
  }
  set.add(handler);
  return () => {
    const existing = registry.get(container);
    if (!existing) return;
    existing.delete(handler);
    if (existing.size === 0) registry.delete(container);
  };
}

export function notifyCleanCoverToggleHandlers(
  container: object | null | undefined,
  hidden: boolean,
): void {
  if (!container || typeof container !== "object") return;
  const set = getCleanCoverRegistry().get(container);
  if (!set || set.size === 0) return;
  for (const handler of [...set]) {
    try {
      handler(hidden);
    } catch {
      // Never let a single HUD listener block cover capture or restoration.
    }
  }
}
