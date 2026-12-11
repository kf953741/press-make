import {
  LOCAL_HARBOR_POST_SKELETON_ID,
  LOCAL_PLAYABLE_PILOTS,
  LOCAL_RULE_PUZZLE_SKELETON_ID,
} from "@pressmake/protocol";
import type { WorkbenchLocale } from "./i18n.js";
import { engineShortDimensionLabel } from "./rail-templates-craft/index.js";
import { formatAbsoluteTimestamp, formatRelativeTime } from "./state.js";
import type {
  ListManagedProjectsOptions,
  ManagedProjectSummary,
  WorkbenchSurface,
} from "./types.js";

const NEON_INSPO_PROMPT_ZH = "做一个快节奏 2D 霓虹战机躲避弹幕生存游戏";
const NEON_INSPO_PROMPT_EN = "Make a fast-paced 2D neon starfighter bullet-hell survival game";

export type HomeInspoKey = "harbor" | "clockwork" | "neon";

export function getHomeInspirationPrompt(key: HomeInspoKey, locale: WorkbenchLocale = "zh-CN"): string {
  const isEn = locale === "en-US";
  if (key === "harbor") {
    const pilot = LOCAL_PLAYABLE_PILOTS[LOCAL_HARBOR_POST_SKELETON_ID];
    return isEn ? pilot.welcomeExampleEn : pilot.welcomeExampleZh;
  }
  if (key === "clockwork") {
    const pilot = LOCAL_PLAYABLE_PILOTS[LOCAL_RULE_PUZZLE_SKELETON_ID];
    return isEn ? pilot.welcomeExampleEn : pilot.welcomeExampleZh;
  }
  return isEn ? NEON_INSPO_PROMPT_EN : NEON_INSPO_PROMPT_ZH;
}

export interface SharedComposerNodes {
  readonly homeAttachmentsSlot: HTMLElement;
  readonly homeComposerToolsSlot: HTMLElement;
  readonly welcomeHeroForm: HTMLElement;
  readonly wsAttachmentsSlot: HTMLElement;
  readonly wsComposerToolsSlot: HTMLElement;
  readonly composerWrap: HTMLElement | null;
  readonly tbSettingsSlot: HTMLElement;
  readonly stageMoreSettingsSlot: HTMLElement;
  readonly composerAttachmentsRow: HTMLElement;
  readonly inpComposerFile: HTMLInputElement;
  readonly btnComposerAttach: HTMLButtonElement;
  readonly btnComposerAi: HTMLButtonElement;
  readonly composerFastBriefBar: HTMLElement;
  readonly modelSwitcherPopover: HTMLElement;
  readonly btnRailAiSettings: HTMLButtonElement;
}

export function createHomeSharedToolsController(
  nodes: SharedComposerNodes,
  hooks: {
    closePopoversBeforeMove: () => void;
  },
) {
  function blurIfInside(container: HTMLElement): void {
    if (typeof document === "undefined") return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && container.contains(active)) {
      active.blur();
    }
  }

  function appendIfNotChild(parent: HTMLElement | null, child: HTMLElement): void {
    if (!parent || child.parentElement === parent) return;
    parent.appendChild(child);
  }

  function mountForSurface(surface: WorkbenchSurface): void {
    hooks.closePopoversBeforeMove();
    blurIfInside(nodes.btnComposerAi);
    blurIfInside(nodes.btnComposerAttach);
    blurIfInside(nodes.composerFastBriefBar);
    blurIfInside(nodes.modelSwitcherPopover);

    if (surface === "home") {
      appendIfNotChild(nodes.homeAttachmentsSlot, nodes.composerAttachmentsRow);
      appendIfNotChild(nodes.homeComposerToolsSlot, nodes.inpComposerFile);
      appendIfNotChild(nodes.homeComposerToolsSlot, nodes.btnComposerAttach);
      appendIfNotChild(nodes.homeComposerToolsSlot, nodes.btnComposerAi);
      appendIfNotChild(nodes.homeComposerToolsSlot, nodes.composerFastBriefBar);
      appendIfNotChild(nodes.welcomeHeroForm, nodes.modelSwitcherPopover);
      appendIfNotChild(nodes.tbSettingsSlot, nodes.btnRailAiSettings);
      nodes.btnComposerAi.setAttribute("aria-controls", "model-switcher-popover");
      return;
    }

    if (surface === "community") {
      appendIfNotChild(nodes.tbSettingsSlot, nodes.btnRailAiSettings);
      return;
    }

    // workspace
    appendIfNotChild(nodes.wsAttachmentsSlot, nodes.composerAttachmentsRow);
    appendIfNotChild(nodes.wsComposerToolsSlot, nodes.inpComposerFile);
    appendIfNotChild(nodes.wsComposerToolsSlot, nodes.btnComposerAttach);
    appendIfNotChild(nodes.wsComposerToolsSlot, nodes.btnComposerAi);
    appendIfNotChild(nodes.wsComposerToolsSlot, nodes.composerFastBriefBar);
    appendIfNotChild(nodes.composerWrap, nodes.modelSwitcherPopover);
    appendIfNotChild(nodes.stageMoreSettingsSlot, nodes.btnRailAiSettings);
    nodes.btnComposerAi.setAttribute("aria-controls", "model-switcher-popover");
  }

  return {
    mountForSurface,
  };
}

export function bindHomeInspirationChips(options: {
  container: HTMLElement | null | undefined;
  inputEl: HTMLTextAreaElement | null | undefined;
  getLocale: () => WorkbenchLocale;
  onBeforeFill?: () => void;
}): () => void {
  const { container, inputEl, getLocale, onBeforeFill } = options;
  if (!container || !inputEl) return () => {};

  const onClick = (ev: Event) => {
    const target = ev.target as Element | null;
    const chip = target?.closest?.<HTMLButtonElement>("[data-home-inspo]");
    if (!chip) return;
    const key = chip.dataset.homeInspo as HomeInspoKey | undefined;
    if (key !== "harbor" && key !== "clockwork" && key !== "neon") return;
    if (inputEl.value.trim().length > 0) {
      // Never overwrite user's non-whitespace draft, selection, style, or attachments.
      inputEl.focus();
      return;
    }
    onBeforeFill?.();
    const prompt = getHomeInspirationPrompt(key, getLocale());
    inputEl.value = prompt;
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    inputEl.focus();
    const end = inputEl.value.length;
    if (typeof inputEl.setSelectionRange === "function") {
      inputEl.setSelectionRange(end, end);
    }
  };

  container.addEventListener("click", onClick);
  return () => container.removeEventListener("click", onClick);
}

interface HomeCoverCacheEntry {
  previewRev: number | null;
  updatedAt: string;
  coverDataUrl: string | null;
}

interface RecentCardHandle {
  key: string;
  proj: ManagedProjectSummary;
  button: HTMLButtonElement;
  art: HTMLDivElement;
  procedural: HTMLDivElement;
  img: HTMLImageElement | null;
  imgSrc: string | null;
  continuePill: HTMLSpanElement;
  nameEl: HTMLSpanElement;
  subEl: HTMLSpanElement;
}

function makeRecentKey(proj: Pick<ManagedProjectSummary, "workspaceDir" | "projectId">): string {
  return `${proj.workspaceDir}::${proj.projectId}`;
}

function computeProceduralTone(proj: Pick<ManagedProjectSummary, "projectId" | "skeletonId">): string {
  const seed = `${proj.projectId}:${proj.skeletonId}`;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return String((hash >>> 0) % 6);
}

const BUNDLED_HOME_COVER_URL = /^\.\/media\/[a-z0-9][a-z0-9._-]*\.(?:png|jpe?g|webp)$/i;
const RASTER_HOME_COVER_DATA_URL = /^data:image\/(?:webp|png|jpeg);base64,[a-z0-9+/=\s]+$/i;
const MAX_HOME_COVER_URL_LENGTH = 256 * 1024 + 32;

export function isValidHomeCoverDataUrl(url: string | null | undefined): url is string {
  if (typeof url !== "string" || url.length > MAX_HOME_COVER_URL_LENGTH) return false;
  const trimmed = url.trim();
  return RASTER_HOME_COVER_DATA_URL.test(trimmed) || BUNDLED_HOME_COVER_URL.test(trimmed);
}

export interface HomeRecentsControllerOptions {
  readonly sectionEl: HTMLElement | null | undefined;
  readonly listEl: HTMLElement | null | undefined;
  readonly getSurface: () => WorkbenchSurface;
  readonly getLocale: () => WorkbenchLocale;
  readonly getManagedProjects: () => readonly ManagedProjectSummary[];
  readonly canLoadCovers: () => boolean;
  readonly listHomeCovers: (opts: ListManagedProjectsOptions) => Promise<ManagedProjectSummary[] | null>;
  readonly onOpenProject: (proj: ManagedProjectSummary) => void;
}

/**
 * Stable 4-card Home Recents renderer with an independent 4-entry Home cover cache
 * and IntersectionObserver + idle-scheduled deferred cover backfill.
 */
export function createHomeRecentsController(options: HomeRecentsControllerOptions) {
  const cardCache = new Map<string, RecentCardHandle>();
  const homeCoverCache = new Map<string, HomeCoverCacheEntry>();
  const lastOrdinaryCoverByKey = new Map<string, string | null>();
  let backfillGen = 0;
  let backfillInFlight = false;
  let queuedBackfillGen: number | null = null;
  let topFourIdentity = "";
  let idleHandle: number | ReturnType<typeof setTimeout> | null = null;
  let idleIsRic = false;
  let intersectionObserver: IntersectionObserver | null = null;
  let recentsIntersecting = false;

  function cancelScheduledIdle(): void {
    if (idleHandle === null) return;
    if (idleIsRic && typeof window !== "undefined" && typeof window.cancelIdleCallback === "function") {
      window.cancelIdleCallback(idleHandle as number);
    } else {
      clearTimeout(idleHandle as ReturnType<typeof setTimeout>);
    }
    idleHandle = null;
    idleIsRic = false;
  }

  function disconnectObserver(): void {
    if (intersectionObserver) {
      intersectionObserver.disconnect();
      intersectionObserver = null;
    }
  }

  function trimHomeCoverCache(validKeys: ReadonlySet<string>): void {
    for (const key of homeCoverCache.keys()) {
      if (!validKeys.has(key)) homeCoverCache.delete(key);
    }
    while (homeCoverCache.size > 4) {
      const oldest = homeCoverCache.keys().next().value;
      if (oldest === undefined) break;
      homeCoverCache.delete(oldest);
    }
  }

  function getVerifiedHomeCover(proj: ManagedProjectSummary): string | null {
    const key = makeRecentKey(proj);
    const cached = homeCoverCache.get(key);
    if (!cached) return null;
    if (cached.previewRev !== (proj.previewRev ?? null) || cached.updatedAt !== proj.updatedAt) {
      homeCoverCache.delete(key);
      return null;
    }
    return cached.coverDataUrl;
  }

  function needsBackfillForTopFour(): boolean {
    const topFour = options.getManagedProjects().filter((p) => !p.missing).slice(0, 4);
    if (topFour.length === 0) return false;
    return topFour.some((proj) => {
      const key = makeRecentKey(proj);
      const cached = homeCoverCache.get(key);
      return !cached || cached.previewRev !== (proj.previewRev ?? null) || cached.updatedAt !== proj.updatedAt;
    });
  }

  function syncCardCover(handle: RecentCardHandle, coverUrl: string | null): void {
    if (typeof document === "undefined") return;
    const safeUrl = isValidHomeCoverDataUrl(coverUrl) ? coverUrl.trim() : null;
    if (safeUrl) {
      if (handle.img && handle.imgSrc === safeUrl) return;
      if (handle.img) {
        handle.img.remove();
        handle.img = null;
        handle.imgSrc = null;
      }
      handle.procedural.classList.remove("hidden");
      const img = document.createElement("img");
      img.className = "pm-recent-cover-img";
      img.alt = "";
      img.loading = "lazy";
      img.decoding = "async";
      img.addEventListener("error", () => {
        if (handle.img === img) {
          img.remove();
          handle.img = null;
          handle.imgSrc = null;
          handle.procedural.classList.remove("hidden");
        }
      });
      img.addEventListener("load", () => {
        if (handle.img === img) {
          handle.procedural.classList.add("hidden");
        }
      });
      img.src = safeUrl;
      handle.img = img;
      handle.imgSrc = safeUrl;
      if (handle.art.firstChild && typeof handle.art.insertBefore === "function") {
        handle.art.insertBefore(img, handle.art.firstChild);
      } else {
        handle.art.appendChild(img);
      }
      if (img.complete && img.naturalWidth > 0) {
        handle.procedural.classList.add("hidden");
      }
    } else if (handle.img) {
      handle.img.remove();
      handle.img = null;
      handle.imgSrc = null;
      handle.procedural.classList.remove("hidden");
    } else {
      handle.procedural.classList.remove("hidden");
    }
  }

  function formatSubline(proj: ManagedProjectSummary, locale: WorkbenchLocale): string {
    const isEn = locale === "en-US";
    const dim = engineShortDimensionLabel(proj.engineId);
    const revStr = proj.previewRev === undefined ? "" :
      proj.previewRev === null ? (isEn ? "Draft" : "草稿") : `v${proj.previewRev}`;
    const relTime = formatRelativeTime(proj.updatedAt, locale);
    return [dim, revStr, relTime].filter(Boolean).join(" · ");
  }

  function createCardHandle(proj: ManagedProjectSummary, locale: WorkbenchLocale): RecentCardHandle {
    const key = makeRecentKey(proj);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "welcome-recent-item pm-recent-card";

    const art = document.createElement("div");
    art.className = "pm-recent-art";

    const procedural = document.createElement("div");
    procedural.className = "pm-recent-procedural";
    procedural.dataset.tone = computeProceduralTone(proj);
    procedural.setAttribute("aria-hidden", "true");

    const actions = document.createElement("div");
    actions.className = "pm-card-actions";
    const continuePill = document.createElement("span");
    continuePill.className = "pm-glass-pill";
    continuePill.textContent = locale === "en-US" ? "Continue" : "继续创作";
    actions.appendChild(continuePill);

    art.append(procedural, actions);

    const meta = document.createElement("div");
    meta.className = "pm-card-meta welcome-recent-meta";

    const nameEl = document.createElement("span");
    nameEl.className = "welcome-recent-name pm-card-title";

    const subEl = document.createElement("span");
    subEl.className = "welcome-recent-sub pm-card-sub";

    meta.append(nameEl, subEl);
    button.append(art, meta);

    const handle: RecentCardHandle = {
      key,
      proj,
      button,
      art,
      procedural,
      img: null,
      imgSrc: null,
      continuePill,
      nameEl,
      subEl,
    };

    button.addEventListener("click", () => {
      options.onOpenProject(handle.proj);
    });

    return handle;
  }

  function updateCardHandle(handle: RecentCardHandle, proj: ManagedProjectSummary, locale: WorkbenchLocale): void {
    handle.proj = proj;
    handle.button.dataset.projectId = proj.projectId;
    handle.button.dataset.workspaceDir = proj.workspaceDir;
    handle.button.dataset.engine = proj.engineId;
    handle.procedural.dataset.tone = computeProceduralTone(proj);
    handle.nameEl.textContent = proj.name;
    handle.subEl.textContent = formatSubline(proj, locale);
    handle.continuePill.textContent = locale === "en-US" ? "Continue" : "继续创作";
    const absTs = formatAbsoluteTimestamp(proj.updatedAt, locale);
    handle.subEl.title = absTs;
    handle.button.title = absTs ? `${proj.name} · ${absTs}` : proj.name;
    syncCardCover(handle, getVerifiedHomeCover(proj));
  }

  function invalidateIfOrdinaryCoverChanged(projects: readonly ManagedProjectSummary[]): boolean {
    let invalidated = false;
    const activeKeys = new Set<string>();
    for (const proj of projects) {
      if (proj.missing) continue;
      const key = makeRecentKey(proj);
      activeKeys.add(key);
      const nextOrdinary = proj.coverDataUrl ?? null;
      const cached = homeCoverCache.get(key);
      if (
        nextOrdinary !== null &&
        ((lastOrdinaryCoverByKey.get(key) !== nextOrdinary && cached?.coverDataUrl !== nextOrdinary) ||
          cached?.coverDataUrl === null)
      ) {
        // Cover capture or newly available template/evidence artwork can replace an empty/older cover
        // without touching revision or timestamp.
        homeCoverCache.delete(key);
        invalidated = true;
      }
      if (nextOrdinary !== null) {
        lastOrdinaryCoverByKey.set(key, nextOrdinary);
      }
    }
    for (const key of lastOrdinaryCoverByKey.keys()) {
      if (!activeKeys.has(key)) lastOrdinaryCoverByKey.delete(key);
    }
    return invalidated;
  }

  function render(opts?: { notifyOrdinaryRefresh?: boolean }): void {
    const listEl = options.listEl;
    if (!listEl || typeof document === "undefined") return;
    const locale = options.getLocale();
    const allProjects = options.getManagedProjects();
    const topFour = allProjects.filter((p) => !p.missing).slice(0, 4);
    const identity = JSON.stringify(topFour.map((p) => [makeRecentKey(p), p.previewRev ?? null, p.updatedAt]));
    const coverChanged = opts?.notifyOrdinaryRefresh && invalidateIfOrdinaryCoverChanged(topFour);
    if (identity !== topFourIdentity || coverChanged) {
      topFourIdentity = identity;
      backfillGen += 1;
      cancelScheduledIdle();
      disconnectObserver();
    }
    listEl.classList.toggle("hidden", topFour.length === 0);

    const activeKeys = new Set(topFour.map(makeRecentKey));
    trimHomeCoverCache(activeKeys);

    for (const [key, handle] of cardCache) {
      if (!activeKeys.has(key)) {
        handle.button.remove?.();
        cardCache.delete(key);
      }
    }

    const orderedButtons: HTMLButtonElement[] = [];
    for (const proj of topFour) {
      const key = makeRecentKey(proj);
      let handle = cardCache.get(key);
      if (!handle) {
        handle = createCardHandle(proj, locale);
        cardCache.set(key, handle);
      }
      updateCardHandle(handle, proj, locale);
      orderedButtons.push(handle.button);
    }

    // Reconcile DOM order in place without destroying stable cards.
    for (let i = 0; i < orderedButtons.length; i += 1) {
      const desired = orderedButtons[i]!;
      const currentAtI = listEl.children?.[i];
      if (currentAtI === desired) continue;
      if (currentAtI && typeof listEl.insertBefore === "function") {
        listEl.insertBefore(desired, currentAtI);
      } else {
        listEl.appendChild(desired);
      }
    }

    if (options.getSurface() === "home" && topFour.length > 0 && needsBackfillForTopFour()) {
      scheduleBackfill();
    }
  }

  async function runBackfill(gen: number): Promise<void> {
    if (typeof document === "undefined" || gen !== backfillGen || options.getSurface() !== "home") return;
    if (!needsBackfillForTopFour()) return;
    if (backfillInFlight) {
      queuedBackfillGen = gen;
      return;
    }
    backfillInFlight = true;
    try {
      const rows = await options.listHomeCovers({
        mode: "rail",
        includeDiskBytes: false,
        coverLimit: 4,
        coverPurpose: "home",
      });
      if (typeof document === "undefined" || gen !== backfillGen || options.getSurface() !== "home" || !Array.isArray(rows)) return;
      const liveTopFour = options.getManagedProjects().filter((p) => !p.missing).slice(0, 4);
      const liveByKey = new Map(liveTopFour.map((proj) => [makeRecentKey(proj), proj]));
      let touched = false;
      for (const row of rows.filter((r) => !r.missing).slice(0, 4)) {
        const key = makeRecentKey(row);
        const live = liveByKey.get(key);
        if (!live || (live.previewRev ?? null) !== (row.previewRev ?? null) || live.updatedAt !== row.updatedAt) {
          continue;
        }
        const coverUrl = isValidHomeCoverDataUrl(row.coverDataUrl) ? row.coverDataUrl.trim() : null;
        homeCoverCache.set(key, {
          previewRev: live.previewRev ?? null,
          updatedAt: live.updatedAt,
          coverDataUrl: coverUrl,
        });
        const handle = cardCache.get(key);
        if (handle && (handle.proj.previewRev ?? null) === (live.previewRev ?? null) && handle.proj.updatedAt === live.updatedAt) {
          syncCardCover(handle, coverUrl);
          touched = true;
        }
      }
      if (touched) {
        trimHomeCoverCache(new Set(liveByKey.keys()));
      }
    } finally {
      backfillInFlight = false;
      const nextGen = queuedBackfillGen;
      queuedBackfillGen = null;
      if (nextGen === backfillGen && options.getSurface() === "home" && needsBackfillForTopFour()) {
        scheduleIdleBackfill(nextGen);
      }
    }
  }

  function scheduleIdleBackfill(gen: number): void {
    cancelScheduledIdle();
    if (typeof document === "undefined") return;
    const kick = () => {
      idleHandle = null;
      idleIsRic = false;
      void runBackfill(gen);
    };
    if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
      idleIsRic = true;
      idleHandle = window.requestIdleCallback(kick, { timeout: 350 });
    } else {
      idleIsRic = false;
      idleHandle = setTimeout(kick, 40);
    }
  }

  function scheduleBackfill(): void {
    if (options.getSurface() !== "home" || !options.canLoadCovers() || !needsBackfillForTopFour() ||
        idleHandle !== null || intersectionObserver) return;
    const gen = backfillGen;
    const target = options.sectionEl;
    if (
      !target ||
      recentsIntersecting ||
      typeof IntersectionObserver === "undefined" ||
      typeof target.getBoundingClientRect !== "function"
    ) {
      scheduleIdleBackfill(gen);
      return;
    }
    disconnectObserver();
    intersectionObserver = new IntersectionObserver(
      (entries) => {
        if (gen === backfillGen && entries.some((entry) => entry.isIntersecting)) {
          recentsIntersecting = true;
          disconnectObserver();
          if (gen === backfillGen && options.getSurface() === "home") {
            scheduleIdleBackfill(gen);
          }
        }
      },
      { rootMargin: "160px 0px" },
    );
    intersectionObserver.observe(target);
  }

  function onSurfaceChange(surface: WorkbenchSurface): void {
    if (surface !== "home") {
      backfillGen += 1;
      recentsIntersecting = false;
      cancelScheduledIdle();
      disconnectObserver();
      return;
    }
    // Never stay pinned on a previously empty cover when returning to Home; keep loaded covers intact.
    for (const [key, entry] of homeCoverCache) {
      if (entry.coverDataUrl === null) {
        homeCoverCache.delete(key);
      }
    }
    render();
    scheduleBackfill();
  }

  function invalidateProjectCover(workspaceDir: string, projectId?: string): void {
    for (const key of homeCoverCache.keys()) {
      if (projectId ? key === `${workspaceDir}::${projectId}` : key.startsWith(`${workspaceDir}::`)) {
        homeCoverCache.delete(key);
      }
    }
    backfillGen += 1;
    cancelScheduledIdle();
    disconnectObserver();
    if (options.getSurface() === "home") {
      render();
      scheduleBackfill();
    }
  }

  function dispose(): void {
    backfillGen += 1;
    cancelScheduledIdle();
    disconnectObserver();
    cardCache.clear();
    homeCoverCache.clear();
    lastOrdinaryCoverByKey.clear();
  }

  return {
    render,
    scheduleBackfill,
    onSurfaceChange,
    invalidateProjectCover,
    dispose,
  };
}
