import {
  LOCAL_HARBOR_POST_SKELETON_ID,
  LOCAL_PLAYABLE_PILOTS,
  STUDIO_ENGINE_CATALOG,
  findLocalPlayablePilot,
  isLocalPlayablePilotSkeleton,
  meetsGodotMinimumVersion,
  minimumGodotVersionForTemplate,
  parseLocalPlayablePlanMetadata,
  resolvePromptStart,
  type ArtRecipeFamilyId,
  type UserPromptImageAttachment,
} from "@pressmake/protocol";
import { applyArtRecipePreferenceToPrompt } from "./studio-ux/fast-brief-bar.js";
import type { WorkbenchAppContext } from "./app-context.js";
import {
  createWelcomeAttachmentDraftKey,
  deleteWelcomeDraftAttachments,
  loadWelcomeDraftAttachments,
  pruneWelcomeDraftAttachments,
  saveWelcomeDraftAttachments,
} from "./composer-attachments.js";
import { el } from "./dom.js";
import {
  bindHomeInspirationChips,
  createHomeRecentsController,
} from "./home-lobby.js";
import {
  engineDisplayName,
  formatBytes,
  formatRelativeTime,
  isBlankUninitializedProject,
  makeTurnToken,
} from "./state.js";
import {
  findCatalogTemplateBySkeleton,
  resolveTemplatesForEngine,
} from "./template-catalog.js";
import type {
  CasStorageUsage,
  FastFirstPlayablePlanResponse,
  ListManagedProjectsOptions,
  ManagedProjectSummary,
  StudioEngineCatalogItem,
  StudioProjectSnapshot,
  StudioTemplateCatalogItem,
  WorkbenchSurface,
} from "./types.js";
import { readCachedRailProjects, writeCachedRailProjects } from "./rail-projects-cache.js";
import {
  clearElementChildren,
  createBlankStartCard,
  createSelectedCheckBadge,
  engineShortDimensionLabel,
  resolveProjectCoverUrl,
  resolveTemplateCoverImage,
} from "./rail-templates-craft/index.js";
import {
  HARBOR_POST_PILOT_TEMPLATE,
  buildWelcomeRemixCards,
  countSelectableTemplates,
  getHarborPilotInitialPrompt,
  renderWelcomeRemixFilters,
  renderWelcomeRemixGallery,
  type WelcomeRemixFilter,
} from "./welcome-remix.js";
import {
  AI_SETTINGS_UPDATED_EVENT,
  getPendingAiSettingsWrite,
  waitForAiSettingsWrites,
} from "./settings/ai-settings-sync.js";
import {
  canReusePreparedOriginalDraft,
  classifyWelcomeOriginalCreateError,
  computeAiConnectionFingerprint,
  computeExpectedManagedWorkspaceDir,
  createWelcomeOriginalController,
  createWelcomeOriginalRequestId,
  getWelcomeOriginalCopy,
  hasWelcomeOriginalDiskTarget,
  needsWelcomeOriginalDiskCheck,
  type WelcomeOriginalCancelReason,
  type WelcomeOriginalDraftRecord,
  type WelcomeOriginalRecoveryAction,
} from "./welcome-original.js";
import { isComposerImeActive } from "./workshop-helpers.js";

type ProjectsWorkspaceContext = Pick<WorkbenchAppContext,
  "assets" | "desktop" | "dom" | "exporter" | "preview" | "revisions" | "settings" | "shell" | "skills"
  | "stage" | "state" | "stream" | "tuning" | "turns"
> & Partial<Pick<WorkbenchAppContext, "creatorSession" | "liveGrowth">>;

const FAST_PLAN_MAX_PROMPT_CHARS = 4000;

export function isLocalPlayablePilotProject(snap: StudioProjectSnapshot | null): boolean {
  return Boolean(snap && isLocalPlayablePilotSkeleton(snap.project.skeletonId));
}

export function createProjectsWorkspace(context: ProjectsWorkspaceContext) {
  const { dom, desktop, stage, shell, state } = context;
  const defaultWelcomeHeroPlaceholder = dom.inpWelcomeHeroIdea?.placeholder ?? "";

  const {
    project: projectState,
    shell: shellState,
    settings: settingsState,
    turn: turnState,
    stage: stageState,
    tuning: tuningState,
  } = state;

  const localState = {
    storageUsage: null as CasStorageUsage | null,
    storageRequest: 0,
    pruningStorageSessionId: null as string | null,
    hubSearch: "",
    hubEngineFilter: "all" as "all" | "phaser-2d" | "three-3d" | "godot-4",
    hubSort: "updated" as "updated" | "name" | "size",
    hubConfirmDeleteDir: null as string | null,
    hubRenamingProjectId: null as string | null,
    newProjStarterMode: "blank" as "blank" | "template",
    newProjStarterModeUserLocked: false,
    newProjTemplatePicked: false,
    newProjEnginePicked: false,
    newProjEngineId: "phaser-2d" as "phaser-2d" | "three-3d" | "godot-4",
    newProjTemplateFilter: "all" as "all" | StudioEngineCatalogItem["engineId"],
    newProjSkeletonId: "sunlit-cove",
    newProjNameEdited: false,
    newProjUseCustomDir: false,
    newProjCustomDir: "",
    newProjEnhancing: false,
    newProjEnhanceSeq: 0,
    newProjEnhanceRequestId: null as string | null,
    newProjEnhanceOriginalDraft: null as string | null,
    newProjEnhanceStreamText: "",
    newProjEnhanceChars: 0,
    newProjEnhanceUndoOriginal: null as string | null,
    welcomeRemixFilter: "all" as WelcomeRemixFilter,
  };

  function isGodotVisible(): boolean {
    return Boolean(context.settings.isGodotSurfaceVisible?.());
  }

  interface HubCardHandle {
    proj: ManagedProjectSummary;
    card: HTMLDivElement;
    cover: HTMLDivElement;
    coverImg: HTMLImageElement | null;
    coverSrc: string | null;
    titleEl: HTMLDivElement | null;
    revSpan: HTMLSpanElement;
    sizeSpan: HTMLSpanElement;
    modeKey: string;
  }

  let managedProjectsRefreshSeq = 0;
  let hubBackfillSeq = 0;
  let projectSwitchGen = 0;
  let liveManagedProjectsLoaded = false;
  let lastAppliedProjectsSeq = 0;
  let lastAppliedHubDetailSeq = 0;
  let pendingWelcomeRequest: symbol | null = null;
  let welcomeAiFingerprintInUse: string | undefined;
  let cachedHostSignature: string | null = null;
  let restoringWelcomeDraft = false;
  let welcomeSubmitHandler:
    | ((opts?: {
        reprepare: boolean;
        draft: WelcomeOriginalDraftRecord;
        attachments?: UserPromptImageAttachment[];
        preserveHomeDraft?: boolean;
      }) => Promise<void>)
    | null = null;
  let deferredWorkspaceStage: { sessionId: string; announcePilotReady: boolean } | null = null;
  let workspaceStageMount: { sessionId: string; controller: AbortController; announcePilotReady: boolean } | null = null;
  const hubCardCache = new Map<string, HubCardHandle>();

  function getSurface(): WorkbenchSurface {
    if (shell.getSurface) return shell.getSurface();
    return dom.welcomeOverlay.classList.contains("hidden") ? "workspace" : "home";
  }

  function currentLocale(): "zh-CN" | "en-US" {
    return /^en/i.test(context.settings?.getLocale?.() ?? "zh-CN") ? "en-US" : "zh-CN";
  }

  function autoResizeWelcomeHeroInput(): void {
    const input = dom.inpWelcomeHeroIdea;
    if (!input || !input.style) return;
    input.style.height = "auto";
    if (!input.value) {
      input.style.height = "";
      return;
    }
    const scrollH = input.scrollHeight;
    if (scrollH > 0) {
      input.style.height = `${Math.min(180, Math.max(54, scrollH))}px`;
    }
  }

  function getCurrentAiFingerprint(): string {
    return computeAiConnectionFingerprint(
      settingsState.aiSettings,
      Boolean(context.settings?.isAiReady?.()),
    );
  }

  async function resolveHostSignature(): Promise<string | undefined> {
    try {
      const status = await desktop.getHostStatus?.();
      if (status && typeof status.hostInstanceId === "string" && status.hostInstanceId.trim()) {
        cachedHostSignature = status.hostInstanceId.trim();
        return cachedHostSignature;
      }
    } catch {
      // The previous instance cannot attest to the current Host's in-memory cache.
    }
    cachedHostSignature = null;
    return undefined;
  }

  function restoreWelcomePromptStyle(style: ArtRecipeFamilyId | null): void {
    if ((shell.getWelcomePromptStyle?.() ?? null) === style) return;
    restoringWelcomeDraft = true;
    try {
      if (style === null) {
        shell.clearWelcomePromptStyle?.();
        return;
      }
      if (shell.setWelcomePromptStyle) {
        shell.setWelcomePromptStyle(style, { silent: true });
        return;
      }
      const option =
        typeof document !== "undefined" && typeof document.getElementById === "function"
          ? document
              .getElementById("composer-fast-brief-bar")
              ?.querySelector<HTMLButtonElement>(`[data-brief-recipe="${style}"]`)
          : null;
      if (option && typeof option.click === "function") {
        option.click();
      }
    } finally {
      restoringWelcomeDraft = false;
    }
  }

  const welcomeOriginal = createWelcomeOriginalController({
    anchorForm: dom?.welcomeHeroForm ?? null,
    inputEl: dom?.inpWelcomeHeroIdea ?? null,
    submitBtn: dom?.btnWelcomeHeroCreate ?? null,
    getLocale: () => context.settings?.getLocale?.() ?? "zh-CN",
    getAiFingerprint: getCurrentAiFingerprint,
    getHostSignature: () => cachedHostSignature,
    getManagedProjects: () => projectState.managedProjects,
    onCancelClick: () => cancelWelcomePreparation("button"),
    onRecoveryAction: handleWelcomeRecoveryAction,
    hasConflictingDraftOptions: (draft) => {
      const style = shell.getWelcomePromptStyle?.();
      return Boolean((style && style !== draft.style) || context.turns.getDraftAttachments?.("home").length ||
        context.turns.isReadingDraftAttachments?.("home"));
    },
    onDraftCleared: (prev) => {
      if (prev.attachmentDraftKey) {
        void deleteWelcomeDraftAttachments(prev.attachmentDraftKey);
      }
    },
  });

  function cancelWelcomePreparation(reason: WelcomeOriginalCancelReason = "other"): void {
    pendingWelcomeRequest = null;
    welcomeAiFingerprintInUse = undefined;
    const { cancelledRequestId } = welcomeOriginal.cancel(reason);
    if (cancelledRequestId) {
      void desktop.cancelEnhancePrompt?.({ requestId: cancelledRequestId }).catch(() => {});
    }
  }

  function syncWelcomeHeroIdeaPlaceholder(): void {
    const input = dom.inpWelcomeHeroIdea;
    if (!input || input.value) return;
    if (welcomeOriginal.getDraft()) {
      input.placeholder = defaultWelcomeHeroPlaceholder;
      return;
    }
    const harborPilot = LOCAL_PLAYABLE_PILOTS[LOCAL_HARBOR_POST_SKELETON_ID];
    const locale = context.settings?.getLocale?.() ?? "zh-CN";
    input.placeholder = /^en/i.test(locale)
      ? `Try: "${harborPilot.welcomeExampleEn}"`
      : `例如「${harborPilot.welcomeExampleZh}」`;
  }

  function handleWelcomeRecoveryAction(
    action: WelcomeOriginalRecoveryAction,
    draft: WelcomeOriginalDraftRecord,
    recoveryOpts?: { forceReplace?: boolean; dropMissingAttachments?: boolean },
  ): void {
    if (action === "dismiss") {
      welcomeOriginal.dismissDraft();
      syncWelcomeHeroIdeaPlaceholder();
      return;
    }
    if (
      pendingWelcomeRequest ||
      welcomeOriginal.isBusy() ||
      shell.isAnyWriteRunning() ||
      projectState.projectSwitching
    ) {
      return;
    }
    const navGen = shell.getSurfaceNavGen?.();
    const epoch = welcomeOriginal.getEpoch();
    const canApplyRecovery = () => getSurface() === "home" && shell.getSurfaceNavGen?.() === navGen &&
      welcomeOriginal.getEpoch() === epoch && welcomeOriginal.getDraft()?.updatedAtMs === draft.updatedAtMs &&
      !pendingWelcomeRequest && !welcomeOriginal.isBusy() && !shell.isAnyWriteRunning() && !projectState.projectSwitching;
    void (async () => {
      let restoredAttachments: UserPromptImageAttachment[] = [];
      const matched = draft.projectId
        ? projectState.managedProjects.find((p) => !p.missing && p.projectId === draft.projectId)
        : undefined;
      if (action === "open_project" && matched && matched.previewRev != null && matched.previewRev >= 1) {
        if (canApplyRecovery()) await welcomeSubmitHandler?.({ draft, reprepare: false, preserveHomeDraft: true });
        return;
      }
      if (draft.attachmentDraftKey && !recoveryOpts?.dropMissingAttachments) {
        const loaded = await loadWelcomeDraftAttachments(draft.attachmentDraftKey, {
          ...(draft.attachmentCount ? { expectedCount: draft.attachmentCount } : {}),
        });
        if (!canApplyRecovery()) return;
        if (!loaded.ok) {
          welcomeOriginal.reportRecoveryAttachmentIssue(action, draft, loaded.reason);
          return;
        }
        restoredAttachments = loaded.attachments;
      }
      if (!canApplyRecovery()) return;
      restoringWelcomeDraft = true;
      try {
        if (dom.inpWelcomeHeroIdea) {
          dom.inpWelcomeHeroIdea.value = draft.rawPrompt;
          autoResizeWelcomeHeroInput();
        }
        restoreWelcomePromptStyle(draft.style);
        context.turns.setDraftAttachments?.("home", restoredAttachments);
      } finally {
        restoringWelcomeDraft = false;
      }
      if (action === "restore_input") {
        dom.inpWelcomeHeroIdea?.focus?.();
        return;
      }
      await welcomeSubmitHandler?.({
        draft,
        reprepare: action === "reprepare",
        ...(restoredAttachments.length > 0 ? { attachments: restoredAttachments } : {}),
      });
    })();
  }

  function closeWelcome(opts?: { preserveWelcomePrep?: boolean }): void {
    if (!opts?.preserveWelcomePrep) {
      cancelWelcomePreparation("leave");
    }
    if (shell.enterWorkspace && projectState.snapshot) {
      if (getSurface() !== "workspace") {
        shell.enterWorkspace({ tab: shellState.activeTab, preserveWelcomePrep: Boolean(opts?.preserveWelcomePrep) });
      }
    } else {
      dom.welcomeOverlay.classList.add("hidden");
    }
  }

  function canShowWorkspaceStage(): boolean {
    return getSurface() === "workspace" && shellState.activeTab === "game";
  }

  function suspendWorkspaceStageMount(): void {
    const mount = workspaceStageMount;
    if (mount) {
      deferredWorkspaceStage = { sessionId: mount.sessionId, announcePilotReady: mount.announcePilotReady };
      mount.controller.abort();
    }
  }

  function resumeWorkspaceStage(): void {
    const snap = projectState.snapshot;
    const deferred = deferredWorkspaceStage;
    if (!snap || deferred?.sessionId !== snap.projectSessionId || !canShowWorkspaceStage() ||
        workspaceStageMount || projectState.projectSwitching || shell.isAnyWriteRunning()) return;
    deferredWorkspaceStage = null;
    if (isLocalPlayablePilotProject(snap) && snap.pointers.previewRev === null) {
      void ensureLocalPilotReady(snap);
    } else {
      void mountWorkspaceStage(snap, deferred.announcePilotReady);
    }
  }

  const homeRecents = createHomeRecentsController({
    sectionEl: dom?.welcomeRecents,
    listEl: dom?.welcomeRecentsList,
    getSurface,
    getLocale: currentLocale,
    getManagedProjects: () => projectState.managedProjects,
    canLoadCovers: () => liveManagedProjectsLoaded,
    listHomeCovers: (opts) => desktop.listManagedProjects(opts).catch(() => null),
    onOpenProject: (proj) => {
      void openProjectByPath(proj.workspaceDir, { resumeIfCurrent: true });
    },
  });

  function renderRail(opts?: { notifyOrdinaryRefresh?: boolean }): void {
    homeRecents.render(opts);
    if (dom.projectsHubModal.classList.contains("open")) {
      renderProjectsHubGrid();
    }
  }

  function setProjectCoverImage(img: HTMLImageElement, src: string, skeletonId: string, onError: () => void): void {
    const fallback = resolveTemplateCoverImage({ skeletonId });
    img.addEventListener("error", () => {
      if (fallback && img.getAttribute("src") !== fallback) {
        img.src = fallback;
      } else {
        onError();
      }
    });
    img.src = src;
  }

  function renderWelcomeRecents(): void {
    homeRecents.render();
  }

  function renderStoragePopoverSection(): void {
    const snap = projectState.snapshot;
    const usage = localState.storageUsage;
    dom.bridgeCasSection.classList.toggle("hidden", !snap);
    if (!snap) return;
    if (!usage) {
      dom.bridgeCasSize.textContent = "统计中…";
      dom.bridgeCasDetail.textContent = "已自动节省重复文件空间（历史版本随时可回退）";
      dom.btnBridgePruneCache.disabled = true;
      return;
    }
    dom.bridgeCasSize.textContent = formatBytes(usage.totalBytes);
    dom.bridgeCasDetail.textContent = `历史快照 ${usage.sourceSnapshotCount} 个 · 构建缓存 ${usage.artifactCount} 份 · 可清理释放约 ${formatBytes(usage.reclaimableBytes)}`;
    dom.btnBridgePruneCache.disabled =
      shell.isAnyWriteRunning() || localState.pruningStorageSessionId === snap.projectSessionId;
  }

  async function refreshStorageUsage(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) {
      localState.storageUsage = null;
      renderStoragePopoverSection();
      return;
    }
    const origSessionId = snap.projectSessionId;
    if (localState.pruningStorageSessionId === origSessionId) return;
    const request = ++localState.storageRequest;
    const isCurrent = () =>
      projectState.snapshot?.projectSessionId === origSessionId && localState.storageRequest === request;
    try {
      const usage = await desktop.getProjectStorageStats({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
      });
      if (!isCurrent()) return;
      localState.storageUsage = usage;
    } catch {
      if (!isCurrent()) return;
      localState.storageUsage = null;
    }
    renderStoragePopoverSection();
  }

  async function handlePruneProjectCache(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || shell.isAnyWriteRunning()) return;
    const origSessionId = snap.projectSessionId;
    if (localState.pruningStorageSessionId === origSessionId) return;
    localState.pruningStorageSessionId = origSessionId;
    ++localState.storageRequest;
    dom.btnBridgePruneCache.disabled = true;
    try {
      const res = await desktop.pruneProjectCache({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
      });
      if (projectState.snapshot?.projectSessionId !== origSessionId) return;
      localState.storageUsage = res.usageAfter;
      renderStoragePopoverSection();
      await refreshManagedProjects();
      if (projectState.snapshot?.projectSessionId !== origSessionId) return;
      shell.showToast(
        res.freedBytes > 0
          ? `已释放 ${formatBytes(res.freedBytes)} 缓存（所有历史版本仍可随时按需回退）`
          : "当前项目缓存已处于最精简状态",
        3600,
      );
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === origSessionId) {
        shell.showToast(`清理缓存失败：${err instanceof Error ? err.message : String(err)}`, 4000);
      }
    } finally {
      if (localState.pruningStorageSessionId === origSessionId) {
        localState.pruningStorageSessionId = null;
      }
      if (projectState.snapshot?.projectSessionId === origSessionId) {
        renderStoragePopoverSection();
      }
    }
  }

  function openProjectsHub(): void {
    cancelWelcomePreparation();
    localState.hubConfirmDeleteDir = null;
    localState.hubRenamingProjectId = null;
    dom.projectsHubModal.classList.add("open");
    dom.projectsHubModal.setAttribute("aria-hidden", "false");
    renderProjectsHubGrid();
    const myHubSeq = ++hubBackfillSeq;
    const needsCoverStageFirst =
      !liveManagedProjectsLoaded ||
      projectState.managedProjects.some((p) => !p.missing && p.coverDataUrl === null);
    void (async () => {
      if (needsCoverStageFirst) {
        await refreshManagedProjects({ mode: "full", includeDiskBytes: false });
        if (myHubSeq !== hubBackfillSeq || !dom.projectsHubModal.classList.contains("open")) return;
      }
      await refreshManagedProjects({ mode: "full", includeDiskBytes: true });
    })();
  }

  function closeProjectsHub(): void {
    hubBackfillSeq += 1;
    localState.hubConfirmDeleteDir = null;
    localState.hubRenamingProjectId = null;
    dom.projectsHubModal.classList.remove("open");
    dom.projectsHubModal.setAttribute("aria-hidden", "true");
  }

  function syncProjectsHubEngineFilterPills(): void {
    const showGodotFilter = isGodotVisible() || projectState.managedProjects.some((p) => p.engineId === "godot-4");
    const godotPill = dom.hubFilterPills?.querySelector<HTMLButtonElement>('[data-engine-filter="godot-4"]');
    if (godotPill) {
      godotPill.classList.toggle("hidden", !showGodotFilter);
    }
    if (!showGodotFilter && localState.hubEngineFilter === "godot-4") {
      localState.hubEngineFilter = "all";
      for (const b of dom.hubFilterPills?.querySelectorAll<HTMLButtonElement>(".filter-pill") ?? []) {
        b.classList.toggle("active", b.dataset.engineFilter === "all");
      }
    }
  }

  function formatHubRevText(proj: ManagedProjectSummary): string {
    return proj.previewRev
      ? `v${proj.previewRev}（共 ${proj.revisionCount ?? 1} 版）`
      : "尚未生成 v1";
  }

  function formatHubSizeText(proj: ManagedProjectSummary): string {
    const sizeLabel = proj.missing
      ? formatBytes(proj.diskBytes ?? 0)
      : proj.diskBytes === undefined
        ? "统计中…"
        : formatBytes(proj.diskBytes);
    return `${sizeLabel} · ${formatRelativeTime(proj.updatedAt)}`;
  }

  function applyHubCardCover(handle: HubCardHandle, proj: ManagedProjectSummary, hubCoverSrc: string | null): void {
    if (handle.coverSrc === hubCoverSrc) return;
    if (handle.coverImg) {
      handle.coverImg.remove?.();
      handle.coverImg = null;
    }
    handle.coverSrc = hubCoverSrc;
    if (hubCoverSrc) {
      const img = document.createElement("img");
      setProjectCoverImage(img, hubCoverSrc, proj.skeletonId, () => {
        img.remove?.();
        if (handle.coverImg === img) {
          handle.coverImg = null;
          handle.coverSrc = null;
        }
      });
      img.alt = proj.name;
      if (handle.cover.firstChild && typeof handle.cover.insertBefore === "function") {
        handle.cover.insertBefore(img, handle.cover.firstChild);
      } else {
        handle.cover.appendChild(img);
      }
      handle.coverImg = img;
    }
  }

  function buildHubProjectCard(
    proj: ManagedProjectSummary,
    isActive: boolean,
    modeKey: string,
    hubCoverSrc: string | null,
  ): HubCardHandle {
    const card = document.createElement("div");
    card.className = `proj-card${isActive ? " active" : ""}`;
    card.dataset.hubProjectDir = proj.workspaceDir;

    const cover = document.createElement("div");
    cover.className = "proj-cover";
    cover.setAttribute("data-engine", proj.engineId);
    const badges = document.createElement("div");
    badges.className = "proj-cover-badges";
    const engineBadge = document.createElement("span");
    engineBadge.className = "proj-badge";
    engineBadge.textContent = engineDisplayName(proj.engineId);
    badges.appendChild(engineBadge);
    if (proj.missing) {
      const warn = document.createElement("span");
      warn.className = "proj-badge warn";
      warn.textContent = "目录已移动";
      badges.appendChild(warn);
    } else if (isActive) {
      const cur = document.createElement("span");
      cur.className = "proj-badge active";
      cur.textContent = "当前打开";
      badges.appendChild(cur);
    } else if (proj.isExternal) {
      const ext = document.createElement("span");
      ext.className = "proj-badge";
      ext.textContent = "外部目录";
      badges.appendChild(ext);
    }
    cover.appendChild(badges);
    card.appendChild(cover);

    const body = document.createElement("div");
    body.className = "proj-card-body";

    let titleEl: HTMLDivElement | null = null;
    const revSpan = document.createElement("span");
    revSpan.textContent = formatHubRevText(proj);
    const sizeSpan = document.createElement("span");
    sizeSpan.textContent = formatHubSizeText(proj);

    const handle: HubCardHandle = {
      proj,
      card,
      cover,
      coverImg: null,
      coverSrc: null,
      titleEl: null,
      revSpan,
      sizeSpan,
      modeKey,
    };

    applyHubCardCover(handle, proj, hubCoverSrc);

    if (isActive && localState.hubRenamingProjectId === proj.projectId) {
      const renameRow = document.createElement("div");
      renameRow.className = "proj-rename-row";
      const inp = document.createElement("input");
      inp.className = "text-field";
      inp.value = proj.name;
      inp.maxLength = 80;
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "primary-btn";
      saveBtn.textContent = "保存";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "outline-btn";
      cancelBtn.textContent = "取消";
      const commitRename = async () => {
        const nextName = inp.value.trim();
        if (!nextName || !projectState.snapshot) return;
        try {
          const updated = await desktop.renameProject({
            projectId: projectState.snapshot.project.projectId,
            projectSessionId: projectState.snapshot.projectSessionId,
            name: nextName,
          });
          if (projectState.snapshot?.projectSessionId !== updated.projectSessionId) return;
          setProjectSnapshot(updated);
          localState.hubRenamingProjectId = null;
          shell.updateStatusChrome();
          await refreshManagedProjects({ mode: "full", includeDiskBytes: true });
          shell.showToast(`项目已重命名为「${nextName}」`);
        } catch (err) {
          shell.showToast(`重命名失败：${err instanceof Error ? err.message : String(err)}`);
        }
      };
      saveBtn.addEventListener("click", () => void commitRename());
      cancelBtn.addEventListener("click", () => {
        localState.hubRenamingProjectId = null;
        renderProjectsHubGrid();
      });
      inp.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") void commitRename();
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          localState.hubRenamingProjectId = null;
          renderProjectsHubGrid();
        }
      });
      renameRow.append(inp, saveBtn, cancelBtn);
      body.appendChild(renameRow);
    } else {
      titleEl = document.createElement("div");
      titleEl.className = "proj-card-title";
      titleEl.textContent = proj.name;
      titleEl.title = proj.name;
      body.appendChild(titleEl);
      handle.titleEl = titleEl;
    }

    const meta = document.createElement("div");
    meta.className = "proj-card-meta";
    meta.append(revSpan, sizeSpan);
    body.appendChild(meta);

    const pathEl = document.createElement("div");
    pathEl.className = "proj-card-path";
    pathEl.textContent = proj.workspaceDir;
    pathEl.title = proj.workspaceDir;
    body.appendChild(pathEl);

    if (localState.hubConfirmDeleteDir === proj.workspaceDir) {
      const confirmRow = document.createElement("div");
      confirmRow.className = "proj-delete-confirm";
      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "danger-btn";
      confirmBtn.textContent = proj.missing ? "确认移除记录" : "确认移入废纸篓";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "outline-btn";
      cancelBtn.textContent = "取消";
      confirmBtn.addEventListener("click", async () => {
        const curProj = handle.proj;
        const closingActive = isActive && !projectState.projectSwitching &&
          projectState.snapshot?.project.projectId === curProj.projectId;
        if (closingActive) {
          projectState.projectSwitching = true;
          resetWorkspacePanels();
        }
        try {
          const res = await desktop.deleteProject({
            workspaceDir: curProj.workspaceDir,
            projectId: curProj.projectId,
            mode: curProj.missing ? "remove_recent" : "trash",
          });
          localState.hubConfirmDeleteDir = null;
          if (res.closedActive) {
            await resetToNoProjectState();
          }
          await refreshManagedProjects({ mode: "full", includeDiskBytes: true });
          shell.showToast(
            curProj.missing
              ? `已从最近列表中移除「${curProj.name}」`
              : `已将「${curProj.name}」安全移入系统废纸篓`,
          );
        } catch (err) {
          shell.showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`, 4200);
        } finally {
          if (closingActive) {
            projectState.projectSwitching = false;
            void context.skills.refreshProjectSkills(projectState.snapshot);
            if (shellState.activeTab === "code") void context.revisions.refreshCodeExplorer();
            if (shellState.activeTab === "assets") void context.assets.refreshWorkspaceMediaSection();
            shell.updateStatusChrome();
          }
        }
      });
      cancelBtn.addEventListener("click", () => {
        localState.hubConfirmDeleteDir = null;
        renderProjectsHubGrid();
      });
      confirmRow.append(confirmBtn, cancelBtn);
      body.appendChild(confirmRow);
    } else {
      const actions = document.createElement("div");
      actions.className = "proj-card-actions";
      if (proj.missing) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "danger-btn";
        removeBtn.textContent = "从列表移除";
        removeBtn.addEventListener("click", () => {
          localState.hubConfirmDeleteDir = handle.proj.workspaceDir;
          renderProjectsHubGrid();
        });
        actions.appendChild(removeBtn);
      } else {
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = isActive ? "outline-btn" : "primary-btn";
        openBtn.textContent = isActive ? "继续编辑" : "打开";
        openBtn.addEventListener("click", () => {
          closeProjectsHub();
          void openProjectByPath(handle.proj.workspaceDir, { resumeIfCurrent: true });
        });
        actions.appendChild(openBtn);

        if (isActive) {
          const renameBtn = document.createElement("button");
          renameBtn.type = "button";
          renameBtn.className = "outline-btn";
          renameBtn.textContent = "重命名";
          renameBtn.addEventListener("click", () => {
            localState.hubRenamingProjectId = handle.proj.projectId;
            renderProjectsHubGrid();
          });
          actions.appendChild(renameBtn);

          const pruneBtn = document.createElement("button");
          pruneBtn.type = "button";
          pruneBtn.className = "outline-btn";
          pruneBtn.textContent = "清理缓存";
          pruneBtn.addEventListener("click", () => void handlePruneProjectCache());
          actions.appendChild(pruneBtn);
        }

        const dupBtn = document.createElement("button");
        dupBtn.type = "button";
        dupBtn.className = "outline-btn";
        dupBtn.textContent = "克隆";
        dupBtn.addEventListener("click", async () => {
          const curProj = handle.proj;
          dupBtn.disabled = true;
          try {
            const copyName = `${curProj.name.slice(0, 68)} 副本`;
            await desktop.duplicateProject({
              sourceWorkspaceDir: curProj.workspaceDir,
              newName: copyName,
            });
            await refreshManagedProjects({ mode: "full", includeDiskBytes: true });
            shell.showToast(`已克隆为新项目「${copyName}」`);
          } catch (err) {
            shell.showToast(`克隆失败：${err instanceof Error ? err.message : String(err)}`, 4200);
          } finally {
            dupBtn.disabled = false;
          }
        });
        actions.appendChild(dupBtn);

        const revealBtn = document.createElement("button");
        revealBtn.type = "button";
        revealBtn.className = "outline-btn";
        revealBtn.textContent = "显示目录";
        revealBtn.addEventListener("click", () => {
          void desktop.revealProjectInFolder({ workspaceDir: handle.proj.workspaceDir }).catch((err) => {
            shell.showToast(`打开目录失败：${err instanceof Error ? err.message : String(err)}`);
          });
        });
        actions.appendChild(revealBtn);

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "danger-btn";
        delBtn.textContent = "删除";
        delBtn.addEventListener("click", () => {
          localState.hubConfirmDeleteDir = handle.proj.workspaceDir;
          renderProjectsHubGrid();
        });
        actions.appendChild(delBtn);
      }
      body.appendChild(actions);
    }

    card.appendChild(body);
    return handle;
  }

  function renderProjectsHubGrid(): void {
    syncProjectsHubEngineFilterPills();
    const q = localState.hubSearch.trim().toLowerCase();
    const filtered = projectState.managedProjects
      .filter((p) => {
        if (localState.hubEngineFilter !== "all" && p.engineId !== localState.hubEngineFilter) return false;
        if (!q) return true;
        return (
          p.name.toLowerCase().includes(q) ||
          p.workspaceDir.toLowerCase().includes(q) ||
          p.engineId.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (localState.hubSort === "name") return a.name.localeCompare(b.name);
        if (localState.hubSort === "size") return (b.diskBytes ?? 0) - (a.diskBytes ?? 0);
        return Date.parse(b.updatedAt || "0") - Date.parse(a.updatedAt || "0");
      });

    const hasPendingDiskBytes = projectState.managedProjects.some(
      (p) => !p.missing && p.diskBytes === undefined,
    );
    const totalBytes = projectState.managedProjects.reduce((acc, p) => acc + (p.diskBytes ?? 0), 0);
    const totalSizeLabel = hasPendingDiskBytes
      ? localState.hubSort === "size"
        ? "正在计算大小以排序…"
        : "统计中…"
      : formatBytes(totalBytes);
    dom.hubModalSub.textContent = `共 ${projectState.managedProjects.length} 个项目 · 总占用 ${totalSizeLabel} · 删除操作安全移入系统废纸篓`;

    if (filtered.length === 0) {
      hubCardCache.clear();
      clearElementChildren(dom.hubProjectGrid);
      const empty = document.createElement("div");
      empty.className = "hub-empty";
      empty.textContent =
        projectState.managedProjects.length === 0
          ? "还没有游戏项目，点击右上角「+ 新建项目」创建 Phaser 2D、Three.js 3D 或 Godot 4 游戏吧。"
          : "没有匹配当前筛选条件的项目。";
      dom.hubProjectGrid.appendChild(empty);
      return;
    }

    const nextKeys = new Set(filtered.map((p) => p.workspaceDir));
    for (const [dir, existing] of hubCardCache) {
      if (!nextKeys.has(dir)) {
        existing.card.remove?.();
        hubCardCache.delete(dir);
      }
    }

    // Remove non-card placeholders (e.g. `.hub-empty`) or stale detached children without touching live cards.
    const currentChildren = Array.from(dom.hubProjectGrid.children ?? []) as HTMLElement[];
    for (const child of currentChildren) {
      const key = child.dataset?.hubProjectDir;
      if (!key || !nextKeys.has(key)) {
        child.remove?.();
      }
    }

    const orderedCards: HTMLDivElement[] = [];
    for (const proj of filtered) {
      const isActive = proj.workspaceDir === projectState.snapshot?.workspaceDir && !proj.missing;
      const isRenaming = isActive && localState.hubRenamingProjectId === proj.projectId;
      const isConfirmingDelete = localState.hubConfirmDeleteDir === proj.workspaceDir;
      const modeKey = `${isActive ? 1 : 0}|${proj.missing ? 1 : 0}|${proj.isExternal ? 1 : 0}|${isRenaming ? 1 : 0}|${isConfirmingDelete ? 1 : 0}|${proj.engineId}`;
      const hubCoverSrc = resolveProjectCoverUrl({
        coverDataUrl: proj.coverDataUrl,
        previewImage: (proj as { previewImage?: string | null }).previewImage,
        skeletonId: proj.skeletonId,
      });

      const existing = hubCardCache.get(proj.workspaceDir);
      if (existing && existing.modeKey === modeKey) {
        existing.proj = proj;
        applyHubCardCover(existing, proj, hubCoverSrc);
        if (existing.titleEl && existing.titleEl.textContent !== proj.name) {
          existing.titleEl.textContent = proj.name;
          existing.titleEl.title = proj.name;
        }
        const nextRevText = formatHubRevText(proj);
        if (existing.revSpan.textContent !== nextRevText) {
          existing.revSpan.textContent = nextRevText;
        }
        const nextSizeText = formatHubSizeText(proj);
        if (existing.sizeSpan.textContent !== nextSizeText) {
          existing.sizeSpan.textContent = nextSizeText;
        }
        orderedCards.push(existing.card);
      } else {
        const nextHandle = buildHubProjectCard(proj, isActive, modeKey, hubCoverSrc);
        if (existing) {
          if (typeof existing.card.replaceWith === "function") {
            existing.card.replaceWith(nextHandle.card);
          } else {
            existing.card.remove?.();
          }
        }
        hubCardCache.set(proj.workspaceDir, nextHandle);
        orderedCards.push(nextHandle.card);
      }
    }

    // Reconcile child order incrementally: untouched cards in the same order are never re-inserted.
    for (let i = 0; i < orderedCards.length; i += 1) {
      const desired = orderedCards[i]!;
      const currentAtI = dom.hubProjectGrid.children?.[i];
      if (currentAtI === desired) continue;
      if (currentAtI && typeof dom.hubProjectGrid.insertBefore === "function") {
        dom.hubProjectGrid.insertBefore(desired, currentAtI);
      } else {
        dom.hubProjectGrid.appendChild(desired);
      }
    }
  }

  function getDefaultNewProjectName(
    engineId: "phaser-2d" | "three-3d" | "godot-4",
    mode: "blank" | "template",
    skeletonId?: string,
  ): string {
    const matched = projectState.engineCatalog.find((e) => e.engineId === engineId);
    if (mode === "blank") {
      if (matched?.blankProjectName) return matched.blankProjectName;
      if (engineId === "three-3d") return "My 3D Game";
      if (engineId === "godot-4") return "My Godot Game";
      return "My 2D Game";
    }
    const tpl = findCatalogTemplateBySkeleton(projectState.engineCatalog, skeletonId);
    if (tpl && tpl.engineId === engineId) return tpl.name;
    if (matched?.defaultProjectName) return matched.defaultProjectName;
    if (engineId === "three-3d") return STUDIO_ENGINE_CATALOG.find(item => item.engineId === engineId)!.defaultProjectName;
    if (engineId === "godot-4") return "Lantern Hopper";
    return "Sunlit Cove";
  }

  function selectableTemplatesForEngine(
    catalog: readonly StudioEngineCatalogItem[],
    engineId: StudioEngineCatalogItem["engineId"],
  ): StudioTemplateCatalogItem[] {
    const base = [...resolveTemplatesForEngine(catalog, engineId)];
    if (engineId === "three-3d" && !base.some((item) => item.skeletonId === LOCAL_HARBOR_POST_SKELETON_ID)) {
      base.unshift(HARBOR_POST_PILOT_TEMPLATE);
    }
    return base;
  }

  function updateWelcomeTemplateCount(): void {
    const count = countSelectableTemplates(projectState.engineCatalog, isGodotVisible());
    const isEn = currentLocale() === "en-US";
    dom.btnWelcomeStart.textContent = isEn ? `All ${count} ›` : `全部 ${count} 套 ›`;
  }

  function renderWelcomeRemixGalleryView(): void {
    const godotVisible = isGodotVisible();
    const locale = currentLocale();
    if (!godotVisible && localState.welcomeRemixFilter === "godot-4") {
      localState.welcomeRemixFilter = "all";
    }
    renderWelcomeRemixFilters(
      dom.welcomeRemixFilters,
      localState.welcomeRemixFilter,
      godotVisible,
      (nextFilter) => {
        if (localState.welcomeRemixFilter === nextFilter) return;
        localState.welcomeRemixFilter = nextFilter;
        renderWelcomeRemixGalleryView();
      },
      { locale },
    );
    const cards = buildWelcomeRemixCards({
      catalog: projectState.engineCatalog,
      godotEnabled: godotVisible,
      filter: localState.welcomeRemixFilter,
      locale,
    });
    const disabled = projectState.projectSwitching || turnState.isBootstrapping;
    renderWelcomeRemixGallery(dom.welcomeQuickTemplates, cards, {
      disabled,
      locale,
      onPlay: (card) => {
        void startZeroKeyQuickStart({
          engineId: card.engineId,
          skeletonId: card.skeletonId,
          name: card.name,
          ...(card.initialPrompt ? { initialPrompt: card.initialPrompt } : {}),
        });
      },
      onRemix: (card) => {
        void startZeroKeyQuickStart({
          engineId: card.engineId,
          skeletonId: card.skeletonId,
          name: card.name,
          remixPrompt: card.remixPrompt,
          ...(card.initialPrompt ? { initialPrompt: card.initialPrompt } : {}),
        });
      },
    });
  }

  function availableEngines(): readonly StudioEngineCatalogItem[] {
    const full = projectState.engineCatalog.length ? projectState.engineCatalog : STUDIO_ENGINE_CATALOG;
    return isGodotVisible() ? full : full.filter((item) => item.engineId !== "godot-4");
  }

  function defaultSkeleton(engineId: string): string {
    return (availableEngines().find(item => item.engineId === engineId) ?? STUDIO_ENGINE_CATALOG[0]!).defaultSkeletonId;
  }

  function renderNewProjectEngineCards(): void {
    const catalog = availableEngines();
    if (!isGodotVisible()) {
      if (localState.newProjEngineId === "godot-4") {
        localState.newProjEngineId = "phaser-2d";
        localState.newProjSkeletonId = defaultSkeleton("phaser-2d");
      }
      if (localState.newProjTemplateFilter === "godot-4") {
        localState.newProjTemplateFilter = "all";
      }
    }

    for (const btn of dom.newProjStarterGrid.querySelectorAll<HTMLButtonElement>("[data-starter-mode]")) {
      const selected = btn.dataset.starterMode === localState.newProjStarterMode;
      btn.classList.toggle("selected", selected);
      btn.setAttribute("aria-pressed", String(selected));
    }

    const isBlank = localState.newProjStarterMode === "blank";
    const modalCard = dom.newProjectModal.querySelector?.<HTMLElement>(".modal-card-new-proj");
    modalCard?.setAttribute("data-modal-starter-mode", localState.newProjStarterMode);
    const engineTemplates = selectableTemplatesForEngine(catalog, localState.newProjEngineId);
    if (!isBlank && !engineTemplates.some((t) => t.skeletonId === localState.newProjSkeletonId)) {
      localState.newProjSkeletonId = defaultSkeleton(localState.newProjEngineId);
    }

    dom.inpNewProjName.placeholder = `例如：${getDefaultNewProjectName(localState.newProjEngineId, localState.newProjStarterMode, localState.newProjSkeletonId)}`;
    el("new-proj-template-badge").textContent = context.settings.isAiReady() ? "可试玩" : "推荐入门";
    el("new-proj-engine-label").textContent = isBlank ? "选择游戏引擎" : "按引擎筛选";

    clearElementChildren(dom.newProjEngineGrid);
    dom.newProjEngineGrid.classList.toggle("template-engine-filters", !isBlank);
    const templates = catalog.flatMap((item) => selectableTemplatesForEngine(catalog, item.engineId));
    if (!isBlank) {
      const filters = [
        { id: "all" as const, label: `全部 (${templates.length})` },
        ...catalog.map((item) => ({
          id: item.engineId,
          label: `${item.displayName} (${selectableTemplatesForEngine(catalog, item.engineId).length})`,
        })),
      ];
      for (const { id, label } of filters) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.templateEngine = id;
        const active = localState.newProjTemplateFilter === id;
        btn.className = `filter-pill${active ? " active" : ""}`;
        btn.setAttribute("aria-pressed", String(active));
        btn.textContent = label;
        btn.addEventListener("click", () => {
          if (active) return;
          localState.newProjTemplateFilter = id;
          if (id !== "all" && localState.newProjEngineId !== id) {
            localState.newProjEngineId = id;
            localState.newProjSkeletonId = defaultSkeleton(id);
            localState.newProjTemplatePicked = false;
            if (!localState.newProjNameEdited) {
              dom.inpNewProjName.value = getDefaultNewProjectName(id, "template", localState.newProjSkeletonId);
            }
          }
          renderNewProjectEngineCards();
          dom.newProjEngineGrid.querySelector<HTMLButtonElement>(`[data-template-engine="${id}"]`)?.focus();
        });
        dom.newProjEngineGrid.appendChild(btn);
      }
    }
    for (const item of isBlank ? catalog : []) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `engine-card${localState.newProjEngineId === item.engineId ? " selected" : ""}`;
      let badgeText = "零依赖";
      if (item.engineId === "godot-4") {
        if (settingsState.godotStatus?.available) badgeText = `Godot ${settingsState.godotStatus.version ?? "4"} 已就绪`;
        else if (settingsState.godotStatus?.found && settingsState.godotStatus.problem === null) badgeText = "缺 17MB 模板";
        else badgeText = "需本机 Godot 4.3+";
      }
      const head = document.createElement("div");
      head.className = "engine-card-head";
      const nameSpan = document.createElement("span");
      nameSpan.className = "engine-card-name";
      nameSpan.textContent = item.displayName;
      const badgeSpan = document.createElement("span");
      badgeSpan.className = "secret-badge";
      badgeSpan.textContent = badgeText;
      head.append(nameSpan, badgeSpan);
      const descSpan = document.createElement("span");
      descSpan.className = "engine-card-desc";
      descSpan.textContent = item.blankTagline ?? item.tagline;
      btn.append(head, descSpan);
      btn.addEventListener("click", () => {
        localState.newProjEnginePicked = true;
        if (localState.newProjEngineId === item.engineId) return;
        localState.newProjEngineId = item.engineId;
        localState.newProjSkeletonId = item.defaultSkeletonId;
        if (!localState.newProjNameEdited) {
          dom.inpNewProjName.value = getDefaultNewProjectName(
            item.engineId,
            localState.newProjStarterMode,
            localState.newProjSkeletonId,
          );
        }
        renderNewProjectEngineCards();
      });
      dom.newProjEngineGrid.appendChild(btn);
    }

    dom.newProjTemplateSection.classList.toggle("hidden", isBlank);
    clearElementChildren(dom.newProjTemplateGrid);
    if (!isBlank) {
      const locale = context.settings.getLocale?.() ?? "zh-CN";
      const isEn = locale === "en-US";
      const filter = localState.newProjTemplateFilter;
      const visibleTemplates = filter === "all" ? templates : selectableTemplatesForEngine(catalog, filter);
      el("new-proj-template-count").textContent = `${visibleTemplates.length} 套 · 支持实时调参`;
      for (const tpl of visibleTemplates) {
        const isSelected = localState.newProjSkeletonId === tpl.skeletonId;
        const card = document.createElement("button");
        card.type = "button";
        card.dataset.skeletonId = tpl.skeletonId;
        card.className = `template-card pm-arcade-tpl-card${isSelected ? " selected" : ""}`;
        card.setAttribute("aria-pressed", String(isSelected));
        if (tpl.palette[0]) {
          card.style.setProperty("--tpl-accent", tpl.palette[0]);
        }

        const coverFrame = document.createElement("div");
        coverFrame.className = "pm-arcade-cover";
        const coverSrc = resolveTemplateCoverImage(tpl);
        const buildFallback = () => {
          const fb = document.createElement("div");
          fb.className = "welcome-remix-fallback-cover";
          const [c0, c1, c2] = tpl.palette;
          fb.style.background = `linear-gradient(135deg, ${c0} 0%, ${c1} 58%, ${c2} 100%)`;
          const fbTitle = document.createElement("span");
          fbTitle.className = "welcome-remix-fallback-title";
          fbTitle.textContent = isEn ? tpl.name : tpl.nameZh;
          fb.appendChild(fbTitle);
          return fb;
        };
        if (coverSrc) {
          const cover = document.createElement("img");
          cover.className = "template-card-cover pm-arcade-cover-img";
          cover.src = coverSrc;
          cover.alt = "";
          cover.loading = "lazy";
          cover.addEventListener("error", () => {
            cover.remove();
            if (!coverFrame.querySelector(".welcome-remix-fallback-cover")) {
              coverFrame.prepend(buildFallback());
            }
          });
          coverFrame.appendChild(cover);
        } else {
          coverFrame.appendChild(buildFallback());
        }

        // Apple Arcade hover scrim: concise tagline + pure white frosted Play Now capsule (zero corner badges)
        const scrim = document.createElement("div");
        scrim.className = "pm-arcade-hover-scrim";
        const hoverDesc = document.createElement("p");
        hoverDesc.className = "pm-arcade-hover-desc";
        hoverDesc.textContent = tpl.tagline;
        const hoverActions = document.createElement("div");
        hoverActions.className = "pm-arcade-hover-actions";
        const playPill = document.createElement("span");
        playPill.className = "pm-arcade-play-pill";
        playPill.setAttribute("data-i18n", "tpl.playNow");
        playPill.textContent = isEn ? "▶ Play Now" : "▶ 立刻开玩";
        hoverActions.appendChild(playPill);
        scrim.append(hoverDesc, hoverActions);

        coverFrame.append(scrim, createSelectedCheckBadge());

        // Quiet below-canvas Apple Arcade typography
        const metaWrap = document.createElement("div");
        metaWrap.className = "pm-arcade-meta";

        const top = document.createElement("div");
        top.className = "template-card-top pm-arcade-meta-row1";
        const title = document.createElement("span");
        title.className = "template-card-title pm-arcade-title";
        title.textContent = tpl.nameZh;
        const enSep = document.createElement("span");
        enSep.className = "pm-arcade-en-sub";
        enSep.textContent = ` · ${tpl.name}`;
        title.appendChild(enSep);

        const dimLabel = document.createElement("span");
        dimLabel.className = "pm-arcade-dim";
        dimLabel.textContent = engineShortDimensionLabel(tpl.engineId);
        top.append(title, dimLabel);

        const metaRow2 = document.createElement("div");
        metaRow2.className = "template-card-meta pm-arcade-meta-row2";
        const genreSpan = document.createElement("span");
        genreSpan.textContent = tpl.genre;
        const dot = document.createElement("span");
        dot.className = "pm-arcade-meta-dot";
        dot.setAttribute("aria-hidden", "true");
        dot.textContent = "·";
        const engineTag = document.createElement("span");
        engineTag.className = "pm-arcade-engine-text";
        const minimum = minimumGodotVersionForTemplate(tpl.skeletonId);
        const godotStatus = settingsState.godotStatus;
        engineTag.textContent =
          tpl.engineId === "godot-4" &&
          (!godotStatus?.available || !meetsGodotMinimumVersion(godotStatus.version, minimum))
            ? `需本机 Godot ${minimum}+ 与 Web 模板`
            : engineDisplayName(tpl.engineId);
        metaRow2.append(genreSpan, dot, engineTag);

        metaWrap.append(top, metaRow2);
        card.append(coverFrame, metaWrap);

        card.addEventListener("click", () => {
          localState.newProjEngineId = tpl.engineId;
          localState.newProjSkeletonId = tpl.skeletonId;
          localState.newProjTemplatePicked = true;
          if (!localState.newProjNameEdited) {
            dom.inpNewProjName.value = tpl.name;
          }
          renderNewProjectEngineCards();
          dom.newProjTemplateGrid.querySelector<HTMLButtonElement>(".template-card.selected")?.focus();
        });
        card.addEventListener("dblclick", () => {
          localState.newProjEngineId = tpl.engineId;
          localState.newProjSkeletonId = tpl.skeletonId;
          localState.newProjTemplatePicked = true;
          if (!localState.newProjNameEdited) {
            dom.inpNewProjName.value = tpl.name;
          }
          void handleCreateProjectFromModal();
        });
        dom.newProjTemplateGrid.appendChild(card);
      }

      dom.newProjTemplateGrid.appendChild(
        createBlankStartCard({
          locale,
          onClick: () => {
            localState.newProjStarterMode = "blank";
            localState.newProjStarterModeUserLocked = true;
            localState.newProjTemplatePicked = false;
            if (!localState.newProjNameEdited) {
              dom.inpNewProjName.value = getDefaultNewProjectName(
                localState.newProjEngineId,
                "blank",
                "blank",
              );
            }
            renderNewProjectEngineCards();
            dom.inpNewProjPrompt.focus();
          },
        }),
      );
    }

    const hasIdea = Boolean(dom.inpNewProjPrompt.value.trim());
    dom.btnConfirmNewProj.textContent = newProjectCreatePending
      ? "正在创建…"
      : isBlank
        ? (hasIdea ? "创建并开始生成" : "创建空白项目")
        : "用模板创建项目";
    const activeTpl = engineTemplates.find((t) => t.skeletonId === localState.newProjSkeletonId);
    dom.newProjFootHint.textContent = isBlank
      ? localState.newProjEngineId === "godot-4"
        ? "从本机 Godot 4.3+ 编辑器或已连接的 AI 开始创作。"
        : context.settings.isAiReady()
          ? "用对话或代码从零创作。"
          : "空白项目可用代码编辑。首次体验推荐选择演示模板，开玩和调参都无需连接 AI。"
      : localState.newProjEngineId === "godot-4"
        ? `${activeTpl?.name ?? "此模板"}需要本机 Godot ${minimumGodotVersionForTemplate(activeTpl?.skeletonId)}+。创建后可在应用内下载 Web 模板。`
        : activeTpl?.aspect === "9:16"
          ? `已选「${activeTpl.nameZh}」（9:16 竖屏），创建后自动切换竖屏舞台并支持单文件试玩导出`
          : `已选「${activeTpl?.nameZh ?? "演示模板"}」，创建后即可立刻开玩并实时调手感`;
    if (!isBlank && hasIdea) {
      dom.newProjFootHint.textContent += "。创意会填入对话框，不会自动改造模板；准备好后点击「发送」。";
    }
  }

  function updateNewProjectLocationUi(): void {
    dom.radLocManaged.checked = !localState.newProjUseCustomDir;
    dom.radLocCustom.checked = localState.newProjUseCustomDir;
    dom.btnPickNewProjDir.classList.toggle("hidden", !localState.newProjUseCustomDir);
    if (localState.newProjUseCustomDir) {
      dom.inpNewProjDir.value = localState.newProjCustomDir;
      dom.inpNewProjDir.placeholder = "点击右侧选择一个空文件夹（可在系统弹窗内新建目录）";
      dom.newProjLocSummary.textContent = localState.newProjCustomDir
        ? `自定义目录：${localState.newProjCustomDir}`
        : "自定义目录（待选择）";
    } else {
      dom.inpNewProjDir.value = shellState.desktopInfo?.managedProjectsRoot ?? "Documents/PressMakeProjects";
      dom.newProjLocSummary.textContent = "默认项目目录（点击可修改）";
    }
  }

  let newProjectModalRequest = 0;
  let newProjectFolderRequest = 0;
  let newProjectCreatePending = false;

  function showNewProjectCreateError(message: string | null): void {
    dom.newProjCreateError.classList.toggle("hidden", !message);
    dom.newProjCreateError.textContent = message ?? "";
  }

  function autoResizeNewProjPrompt(): void {
    const input = dom.inpNewProjPrompt;
    input.style.height = "auto";
    if (!input.value) {
      input.style.height = "";
      return;
    }
    const scrollH = input.scrollHeight;
    if (scrollH > 0) {
      input.style.height = `${Math.min(260, Math.max(72, scrollH))}px`;
    }
  }

  function syncNewProjEnhanceUi(): void {
    const t = context.settings.t;
    const busy = localState.newProjEnhancing;
    dom.btnNewProjEnhance.disabled = newProjectCreatePending;
    dom.btnNewProjEnhance.classList.toggle("is-busy", busy);
    dom.btnNewProjEnhance.textContent = busy
      ? localState.newProjEnhanceChars > 0
        ? t("newProj.enhanceStreaming", { chars: localState.newProjEnhanceChars })
        : t("newProj.enhanceCancel")
      : t("newProj.enhance").replace(/^✨\s*/, "");
    const hasUndo = !busy && localState.newProjEnhanceUndoOriginal !== null;
    dom.btnNewProjEnhanceUndo.classList.toggle("hidden", !hasUndo);
    dom.btnNewProjEnhanceUndo.disabled = busy || newProjectCreatePending;
    if (dom.chkNewProjAutoEnhance) {
      dom.chkNewProjAutoEnhance.checked = context.turns.getAutoEnhanceFirstTurn?.() ?? true;
      dom.chkNewProjAutoEnhance.disabled = newProjectCreatePending;
    }
  }

  function cancelNewProjectEnhance(showToastMessage = true, restoreDraft = true): void {
    if (!localState.newProjEnhancing) return;
    const reqId = localState.newProjEnhanceRequestId;
    const original = localState.newProjEnhanceOriginalDraft;
    localState.newProjEnhanceSeq += 1;
    localState.newProjEnhancing = false;
    localState.newProjEnhanceRequestId = null;
    localState.newProjEnhanceOriginalDraft = null;
    localState.newProjEnhanceStreamText = "";
    localState.newProjEnhanceChars = 0;
    if (reqId) {
      void desktop.cancelEnhancePrompt?.({ requestId: reqId }).catch(() => {});
    }
    if (restoreDraft && original !== null) {
      dom.inpNewProjPrompt.value = original;
      autoResizeNewProjPrompt();
      renderNewProjectEngineCards();
    }
    syncNewProjEnhanceUi();
    if (showToastMessage) {
      shell.showToast(context.settings.t("composer.enhanceCancelled"));
    }
  }

  function handleNewProjectEnhanceDelta(requestId: string, delta: string, totalChars: number): void {
    if (!localState.newProjEnhancing || requestId !== localState.newProjEnhanceRequestId) return;
    localState.newProjEnhanceStreamText += delta;
    localState.newProjEnhanceChars = Math.max(totalChars, localState.newProjEnhanceStreamText.length);
    dom.inpNewProjPrompt.value = localState.newProjEnhanceStreamText.replace(/^```[a-zA-Z0-9_-]*\r?\n/, "");
    autoResizeNewProjPrompt();
    if (typeof dom.inpNewProjPrompt.scrollTop === "number" && typeof dom.inpNewProjPrompt.scrollHeight === "number") {
      dom.inpNewProjPrompt.scrollTop = dom.inpNewProjPrompt.scrollHeight;
    }
    syncNewProjEnhanceUi();
  }

  async function handleNewProjectEnhance(): Promise<void> {
    if (newProjectCreatePending) return;
    if (localState.newProjEnhancing) {
      cancelNewProjectEnhance(true);
      return;
    }
    const t = context.settings.t;
    const rawDraft = dom.inpNewProjPrompt.value;
    const trimmed = rawDraft.trim();
    if (!trimmed) {
      shell.showToast(t("composer.enhanceEmpty"));
      dom.inpNewProjPrompt.focus();
      return;
    }
    if (!context.settings.isAiReady()) {
      shell.showToast(t("composer.enhanceNeedAi"), 3600);
      void context.settings.openAiSettingsModal("agent");
      return;
    }
    if (typeof desktop.enhancePrompt !== "function") {
      shell.showToast(t("composer.enhanceUnavailable"));
      return;
    }
    const reqSeq = ++localState.newProjEnhanceSeq;
    const modalReq = newProjectModalRequest;
    const requestId = `newproj-enh-${Date.now()}-${reqSeq}`;
    localState.newProjEnhancing = true;
    localState.newProjEnhanceRequestId = requestId;
    localState.newProjEnhanceOriginalDraft = rawDraft;
    localState.newProjEnhanceStreamText = "";
    localState.newProjEnhanceChars = 0;
    syncNewProjEnhanceUi();
    try {
      const projectName = dom.inpNewProjName.value.trim();
      const res = await desktop.enhancePrompt({
        prompt: trimmed,
        requestId,
        engineId: localState.newProjEngineId,
        ...(projectName ? { projectName } : {}),
      });
      if (reqSeq !== localState.newProjEnhanceSeq || modalReq !== newProjectModalRequest) return;
      localState.newProjEnhanceUndoOriginal = rawDraft;
      dom.inpNewProjPrompt.value = res.enhancedPrompt;
      autoResizeNewProjPrompt();
      renderNewProjectEngineCards();
      dom.inpNewProjPrompt.focus();
      dom.inpNewProjPrompt.setSelectionRange(res.enhancedPrompt.length, res.enhancedPrompt.length);
      shell.showToast(t("composer.enhanceSuccess"), 3200);
    } catch (err) {
      if (reqSeq !== localState.newProjEnhanceSeq || modalReq !== newProjectModalRequest) return;
      if (localState.newProjEnhanceOriginalDraft !== null) {
        dom.inpNewProjPrompt.value = localState.newProjEnhanceOriginalDraft;
        autoResizeNewProjPrompt();
      }
      const isAbort = err instanceof Error && (err.name === "AbortError" || /已取消/.test(err.message));
      if (!isAbort) {
        const msg = err instanceof Error ? err.message : String(err);
        shell.showToast(`扩写失败：${msg}`, 4200);
      }
    } finally {
      if (reqSeq === localState.newProjEnhanceSeq) {
        localState.newProjEnhancing = false;
        localState.newProjEnhanceRequestId = null;
        localState.newProjEnhanceOriginalDraft = null;
        localState.newProjEnhanceStreamText = "";
        localState.newProjEnhanceChars = 0;
        syncNewProjEnhanceUi();
      }
    }
  }

  function handleNewProjectEnhanceUndo(): void {
    if (localState.newProjEnhancing || newProjectCreatePending || localState.newProjEnhanceUndoOriginal === null) {
      return;
    }
    const original = localState.newProjEnhanceUndoOriginal;
    localState.newProjEnhanceUndoOriginal = null;
    dom.inpNewProjPrompt.value = original;
    autoResizeNewProjPrompt();
    renderNewProjectEngineCards();
    syncNewProjEnhanceUi();
    dom.inpNewProjPrompt.focus();
    dom.inpNewProjPrompt.setSelectionRange(original.length, original.length);
    shell.showToast(context.settings.t("composer.enhanceUndone"));
  }

  function setNewProjectCreatePending(pending: boolean): void {
    newProjectCreatePending = pending;
    dom.newProjModalBody.inert = pending;
    dom.btnCloseNewProjModal.disabled = pending;
    dom.btnCancelNewProj.disabled = pending;
    dom.btnConfirmNewProj.disabled = pending;
    syncNewProjEnhanceUi();
    if (pending) {
      dom.btnConfirmNewProj.textContent = "正在创建…";
    } else {
      renderNewProjectEngineCards();
    }
  }

  async function openNewProjectModal(
    initialEngine?: "phaser-2d" | "three-3d" | "godot-4",
    initialMode: "blank" | "template" = context.settings.isAiReady() ? "blank" : "template",
    lockStarterMode = false,
  ): Promise<void> {
    if (newProjectCreatePending) return;
    cancelWelcomePreparation();
    cancelNewProjectEnhance(false);
    const request = ++newProjectModalRequest;
    closeProjectsHub();
    showNewProjectCreateError(null);
    localState.newProjStarterMode = initialMode;
    localState.newProjStarterModeUserLocked = lockStarterMode;
    localState.newProjTemplatePicked = false;
    const effectiveInitialEngine =
      initialEngine === "godot-4" && !isGodotVisible() ? "phaser-2d" : initialEngine;
    localState.newProjEnginePicked = effectiveInitialEngine !== undefined;
    localState.newProjEngineId = effectiveInitialEngine ?? "phaser-2d";
    localState.newProjTemplateFilter = effectiveInitialEngine ?? "all";
    localState.newProjSkeletonId = defaultSkeleton(localState.newProjEngineId);
    dom.inpNewProjPrompt.value = "";
    dom.inpNewProjPrompt.style.height = "";
    localState.newProjEnhanceSeq += 1;
    localState.newProjEnhancing = false;
    localState.newProjEnhanceUndoOriginal = null;
    syncNewProjEnhanceUi();
    localState.newProjNameEdited = false;
    localState.newProjUseCustomDir = false;
    localState.newProjCustomDir = "";
    dom.inpNewProjName.value = getDefaultNewProjectName(
      localState.newProjEngineId,
      localState.newProjStarterMode,
      localState.newProjSkeletonId,
    );
    updateNewProjectLocationUi();
    renderNewProjectEngineCards();
    dom.newProjectModal.classList.add("open");
    dom.newProjectModal.setAttribute("aria-hidden", "false");
    if (projectState.engineCatalog.length === 0) {
      const catalog = await desktop.listEngineCatalog().catch(() => []);
      if (request !== newProjectModalRequest) return;
      projectState.engineCatalog = catalog;
      updateWelcomeTemplateCount();
      renderNewProjectEngineCards();
    }
    void context.settings.refreshGodotStatus().then(() => {
      if (request === newProjectModalRequest) renderNewProjectEngineCards();
    });
  }

  function closeNewProjectModal(): void {
    if (newProjectCreatePending) return;
    newProjectModalRequest += 1;
    cancelNewProjectEnhance(false);
    localState.newProjEnhanceSeq += 1;
    localState.newProjEnhancing = false;
    localState.newProjEnhanceUndoOriginal = null;
    syncNewProjEnhanceUi();
    dom.newProjectModal.classList.remove("open");
    dom.newProjectModal.setAttribute("aria-hidden", "true");
  }

  function renderBlankStageBanner(): void {
    const snap = projectState.snapshot;
    const godotBannerVisible = !dom.godotStageBanner.classList.contains("hidden");
    const show = Boolean(
      isBlankUninitializedProject(snap) &&
      !stage.getCurrentPreview() &&
      !context.liveGrowth?.hasLivePreview() &&
      !godotBannerVisible,
    );
    dom.blankStageBanner.classList.toggle("hidden", !show);
    if (show && snap) {
      dom.blankStageTitle.textContent = `${snap.project.name} · 空白项目已就绪`;
      dom.blankStageBadge.textContent = `${engineDisplayName(snap.project.engineId)} · 空白`;
      dom.blankStageDesc.textContent = shell.isAnyWriteRunning()
        ? `正在${turnState.activeTurnPhase ?? "生成首版游戏"}… 完成后将自动通过双视口试玩并保存为 v1。`
        : "这是一个纯净的空白项目，没有预设游戏玩法或锁定规则。在左侧直接告诉 AI 你想做什么游戏（推荐先用 Plan 模式规划方案），或切到「代码」页开始编写；首版构建并通过双视口自动试玩后将自动保存为 v1 并呈现在此舞台。";
      dom.btnBlankStartAi.disabled = shell.isAnyWriteRunning();
      dom.btnBlankStartPlan.disabled = shell.isAnyWriteRunning();
      dom.btnBlankOpenCode.disabled = shell.isAnyWriteRunning();
    }
  }

  function resetWorkspacePanels(): void {
    context.revisions.closeVersionPopover?.();
    context.liveGrowth?.resetForProjectSwitch(projectState.snapshot?.projectSessionId ?? null);
    turnState.pendingConflictRetry = null;
    context.turns.clearPromptQueueAndRetry("workspace_reset");
    context.exporter.closeExportFactoryModal();
    context.exporter.closeCloudPublishModal();
    context.skills.resetProjectSkillContext();
    context.preview.cancelStageRecording();
    context.preview.resetWave3Tools();
    context.preview.setStageMoreOpen(false);
    dom.exportPopover.classList.remove("open");
    context.revisions.resetWorkspaceCode();
    context.preview.resetLanPreview();
    context.revisions.resetDiffFilmstrip();
    context.assets.resetWorkspaceAssets();
    context.revisions.renderCodeFileTree();
    context.revisions.updateCodeEditorChrome();
  }

  function setProjectSnapshot(snap: StudioProjectSnapshot | null): void {
    const previous = projectState.snapshot;
    const wasSyncPending = shell.isSyncPendingSnapshot(previous);
    projectState.snapshot = snap;
    projectState.workspaceSyncPending = Boolean(snap && (snap.syncState.pendingSyncSourceRev ||
      snap.syncState.syncedCasVersion < snap.pointers.casVersion));
    const sessionChanged = previous?.projectSessionId !== snap?.projectSessionId;
    const revisionChanged = previous?.pointers.casVersion !== snap?.pointers.casVersion ||
      previous?.pointers.previewRev !== snap?.pointers.previewRev;
    const syncChanged = wasSyncPending !== projectState.workspaceSyncPending;
    context.assets.syncArtBibleSnapshot(snap, syncChanged);
    if (sessionChanged) {
      cancelWelcomePreparation("project_switch");
      workspaceStageMount?.controller.abort();
      deferredWorkspaceStage = null;
      localState.storageUsage = null;
      renderStoragePopoverSection();
      context.exporter.invalidateProjectOperations();
      context.settings.syncGodotPluginVisibility?.();
      context.settings.refreshStudioForProject();
      stageState.aiPreviewPending = false;
      stageState.aiRevisionDraft = null;
      stageState.creatorTarget = null;
      context.stream.clearStaleFailureAttempts();
      context.revisions.resetRevisionEvidence();
      context.skills.clearProjectSkillDrafts();
      resetWorkspacePanels();
      context.turns.setComposerPromptText?.("", false);
      context.turns.resetComposerAttachments();
      shell.clearComposerPromptStyle?.();
      if (!projectState.projectSwitching) void context.skills.refreshProjectSkills(snap);
    } else if (revisionChanged || syncChanged) {
      if (revisionChanged) context.assets.invalidateImageCandidates();
      context.revisions.resetWorkspaceCode({ keepDirtyDrafts: true });
      context.assets.resetWorkspaceMedia();
      context.revisions.renderCodeFileTree();
    }
    context.revisions.updateCodeEditorChrome();
    context.turns.drainPromptQueueIfIdle();
    context.liveGrowth?.syncProjectSnapshot(snap, stage.getCurrentPreview());
    welcomeOriginal.reconcileWithSnapshot(snap);
    if (sessionChanged || revisionChanged || !snap) {
      void context.creatorSession?.syncFromProject(snap).then((editor) => {
        if (!sessionChanged || !snap || projectState.snapshot?.projectSessionId !== snap.projectSessionId ||
            editor?.projectSessionId !== snap.projectSessionId) return;
        const handoff = editor.postCommitHandoff;
        if (handoff?.status === "archived_conflict" && handoff.archivedJournalFile) {
          shell.showToast(`旧草稿已归档至 .pressmake/creator-session/${handoff.archivedJournalFile}`, 6000);
        }
      });
    }
    if (snap && !projectState.projectSwitching && !projectState.workspaceSyncPending &&
        (sessionChanged || revisionChanged || syncChanged)) {
      if (shellState.activeTab === "code") void context.revisions.refreshCodeExplorer();
      if (shellState.activeTab === "assets") void context.assets.refreshWorkspaceMediaSection();
    }
  }

  async function refreshSnapshot(
    expectedSessionId?: string,
    options?: { skipWhileSwitching?: boolean },
  ): Promise<StudioProjectSnapshot | null> {
    const atStart = projectState.snapshot;
    const canApply = () => projectState.snapshot?.projectSessionId === atStart?.projectSessionId &&
      !(options?.skipWhileSwitching && projectState.projectSwitching);
    if (!canApply() || (expectedSessionId && atStart?.projectSessionId !== expectedSessionId)) return null;
    try {
      const snap = await desktop.getProjectState();
      if (!canApply() || (expectedSessionId && snap.projectSessionId !== expectedSessionId)) return null;
      if (snap.projectSessionId === projectState.snapshot?.projectSessionId && snap.pointers.casVersion < projectState.snapshot.pointers.casVersion) {
        return projectState.snapshot;
      }
      setProjectSnapshot(snap);
      return snap;
    } catch {
      if (!expectedSessionId && canApply()) setProjectSnapshot(null);
      return null;
    }
  }

  async function resetToNoProjectState(): Promise<void> {
    const switchGen = ++projectSwitchGen;
    if (stageState.stageFullscreen) context.preview.setStageFullscreen(false);
    if (stageState.theatreMode) context.preview.setStageTheatreMode(false);
    setProjectSnapshot(null);
    resetWorkspacePanels();
    localState.storageUsage = null;
    projectState.workspaceSyncPending = false;
    context.preview.discardDeferredMount();
    tuningState.draftValues = {};
    tuningState.dirtyKeys.clear();
    tuningState.savedPreAbDraft = null;
    context.revisions.clearRevisionDiffs();
    context.stream.clearHistory();
    await stage.unmount(dom.stageFrame);
    if (switchGen !== projectSwitchGen) return;
    projectState.projectSwitching = false;
    context.preview.clearSelectionUi();
    dom.godotStageBanner.classList.add("hidden");
    dom.blankStageBanner.classList.add("hidden");
    if (shell.showHome) {
      if (getSurface() === "workspace") shell.showHome();
    } else {
      dom.welcomeOverlay.classList.remove("hidden");
    }
    welcomeOriginal.refreshRecoveryView();
    renderStoragePopoverSection();
    renderRail();
    context.tuning.renderTuningPanel();
    context.assets.renderAssetsPanel();
    context.revisions.renderVersionPopover();
    context.stream.renderStream();
    shell.updateStatusChrome();
  }

  function hydrateRailFromCache(storage?: Storage | null): boolean {
    if (liveManagedProjectsLoaded || projectState.managedProjects.length > 0) return false;
    const cached = readCachedRailProjects(storage);
    if (cached.length === 0) return false;
    projectState.managedProjects = cached;
    renderRail();
    return true;
  }

  function mergeManagedProjectsPreservingHydratedDetail(
    previous: readonly ManagedProjectSummary[],
    incoming: readonly ManagedProjectSummary[],
    requestOptions: ListManagedProjectsOptions,
  ): ManagedProjectSummary[] {
    const prevByDir = new Map(previous.map((item) => [item.workspaceDir, item]));
    const preserveDiskBytes = requestOptions.includeDiskBytes === false;
    const coverLimit = requestOptions.coverLimit;
    let coverIndex = 0;
    return incoming.map((proj) => {
      const coverSkipped = !proj.missing && coverLimit !== undefined && coverIndex++ >= coverLimit;
      const prev = prevByDir.get(proj.workspaceDir);
      if (!prev || prev.projectId !== proj.projectId || proj.missing || prev.missing) return proj;
      if (requestOptions.metadataOnly && proj.previewRev === undefined) return prev;
      if (prev.updatedAt !== proj.updatedAt || prev.previewRev !== proj.previewRev) return proj;
      return {
        ...proj,
        ...(preserveDiskBytes && proj.diskBytes === undefined && prev.diskBytes !== undefined
          ? { diskBytes: prev.diskBytes } : {}),
        ...(coverSkipped && proj.coverDataUrl === null && prev.coverDataUrl
          ? { coverDataUrl: prev.coverDataUrl } : {}),
      };
    });
  }

  async function refreshManagedProjects(options?: ListManagedProjectsOptions): Promise<void> {
    const seq = ++managedProjectsRefreshSeq;
    const requestOptions: ListManagedProjectsOptions = options?.mode === "full"
      ? { includeDiskBytes: true, ...options }
      : { mode: "rail", includeDiskBytes: false, coverLimit: 8, ...options };
    const projects = await desktop.listManagedProjects(requestOptions).catch(() => null);
    if (!Array.isArray(projects)) return;
    const isHubDetail = requestOptions.mode === "full";
    if (isHubDetail && seq < lastAppliedHubDetailSeq) return;

    if (seq >= lastAppliedProjectsSeq) {
      lastAppliedProjectsSeq = seq;
      projectState.managedProjects = mergeManagedProjectsPreservingHydratedDetail(
        projectState.managedProjects, projects, requestOptions,
      );
    } else if (isHubDetail) {
      // Rail results own the newer list. Older detail can fill matching rows without replacing it.
      const byDir = new Map(projects.map((project) => [project.workspaceDir, project]));
      projectState.managedProjects = projectState.managedProjects.map((current) => {
        const detail = byDir.get(current.workspaceDir);
        if (!detail || detail.projectId !== current.projectId || current.missing || detail.missing ||
            detail.updatedAt !== current.updatedAt || detail.previewRev !== current.previewRev) return current;
        return {
          ...current,
          ...(detail.diskBytes !== undefined ? { diskBytes: detail.diskBytes } : {}),
          ...(detail.coverDataUrl && !current.coverDataUrl ? { coverDataUrl: detail.coverDataUrl } : {}),
        };
      });
    } else {
      return;
    }
    if (isHubDetail) lastAppliedHubDetailSeq = seq;
    if (!requestOptions.metadataOnly) {
      liveManagedProjectsLoaded = true;
      writeCachedRailProjects(projectState.managedProjects);
    }
    renderRail({ notifyOrdinaryRefresh: requestOptions.coverPurpose !== "home" });
    welcomeOriginal.refreshRecoveryView();
  }

  async function mountWorkspaceStage(snap: StudioProjectSnapshot, announcePilotReady = false): Promise<void> {
    const sessionId = snap.projectSessionId;
    const revision = snap.pointers.previewRev;
    const isPilot = isLocalPlayablePilotProject(snap);
    const isCurrent = () =>
      projectState.snapshot?.projectSessionId === sessionId &&
      projectState.snapshot.pointers.previewRev === revision;
    if (!isCurrent() || workspaceStageMount?.sessionId === sessionId) return;
    if (isPilot && (revision === null || snap.needsRepair || snap.busyByOtherProcess ||
        shell.isSyncPendingSnapshot(snap))) return;
    if (!canShowWorkspaceStage()) {
      deferredWorkspaceStage = { sessionId, announcePilotReady };
      return;
    }

    const controller = new AbortController();
    const mount = { sessionId, controller, announcePilotReady };
    workspaceStageMount = mount;
    const canPublish = () => isCurrent() && !controller.signal.aborted && canShowWorkspaceStage();
    try {
      const sealedRevision = isPilot ? snap.revisions.find((rec) => rec.revision === revision) : undefined;
      if (isPilot && !sealedRevision?.artifactDigestHex) throw new Error("未读到已封存的版本记录");

      const mounted = await context.preview.mountPreviewRevision({
        projectSessionId: sessionId,
        ...(revision === null ? {} : { revision }),
        captureFreeze: false,
        signal: controller.signal,
        // Require the existing digest-pinned frame check, runtime error gate and
        // live bridge before publishing a sealed pilot. No candidate lease is involved.
        ...(isPilot ? {
          settleCandidate: async (accept: boolean) => accept && canPublish() && stage.getBridgeMode() === "connected",
          requireFreezeFrame: false,
        } : {}),
      });
      if (!canPublish() || !isPilot) return;
      if (!mounted || mounted !== stage.getCurrentPreview() || mounted.projectSessionId !== sessionId ||
          mounted.revision !== revision || mounted.isPrebuiltSample || mounted.isDraft ||
          !sealedRevision?.artifactDigestHex ||
          mounted.artifactDigestHex.toLowerCase() !== sealedRevision.artifactDigestHex.toLowerCase() ||
          stage.getBridgeMode() !== "connected") {
        throw new Error("舞台尚未就绪");
      }
      if (announcePilotReady) {
        const pilot = findLocalPlayablePilot(snap.project.skeletonId);
        context.stream.addNote("agent", `已锁定首个可回退版本 v${revision}（双视口试玩验收全部通过），舞台已就绪。`, {
          subtext: pilot?.readyHintZh ?? "点击开始即可试玩。",
        });
      }
    } catch (err) {
      if (!canPublish()) return;
      const message = err instanceof Error ? err.message : String(err);
      if (isPilot) {
        context.stream.addNote("agent", `v${revision} 已封存，舞台加载遇到问题（${message}）。`, {
          subtext: "在当前项目重试挂载舞台。",
          actionLabel: "重新挂载舞台",
          onAction: () => {
            if (isCurrent() && !projectState.projectSwitching && !shell.isAnyWriteRunning()) {
              void mountWorkspaceStage(snap, announcePilotReady);
            }
          },
        });
      } else {
        shell.showToast(`预览启动失败：${message}`, 3600);
      }
    } finally {
      if (workspaceStageMount === mount) {
        workspaceStageMount = null;
        if (isCurrent()) {
          shell.updateStatusChrome();
          context.settings.renderGodotUi();
          context.stream.renderStream();
          resumeWorkspaceStage();
        }
      }
    }
  }

  async function runBackgroundV1Bootstrap(snap: StudioProjectSnapshot): Promise<void> {
    if (projectState.projectSwitching || shell.isAnyWriteRunning() ||
        projectState.snapshot?.projectSessionId !== snap.projectSessionId ||
        projectState.snapshot.pointers.previewRev !== null || snap.project.skeletonId === "blank" ||
        snap.needsRepair || snap.busyByOtherProcess || shell.isSyncPendingSnapshot(snap)) return;
    const isPilot = isLocalPlayablePilotProject(snap);
    const token = makeTurnToken("v1");
    const origSessionId = snap.projectSessionId;
    const isCurrentProject = () =>
      projectState.snapshot?.projectSessionId === origSessionId &&
      !projectState.projectSwitching;
    const isCurrent = () => isCurrentProject() && turnState.activeTurnToken === token;
    const addPilotRetryNote = (headline: string, detail: string) => {
      context.stream.addNote("agent", headline, {
        subtext: detail,
        actionLabel: "重试构建 v1",
        onAction: () => {
          const cur = projectState.snapshot;
          if (cur && cur.projectSessionId === origSessionId && !shell.isAnyWriteRunning()) {
            void runBackgroundV1Bootstrap(cur);
          }
        },
      });
    };
    turnState.isBootstrapping = true;
    turnState.activeTurnToken = token;
    turnState.activeTurnPhase = "构建与验收 v1";
    shell.updateStatusChrome();
    try {
      const res = await desktop.ensureV1Bootstrapped({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        turnToken: token,
      });
      if (!isCurrent()) return;

      const latestSnap = await refreshSnapshot(origSessionId);
      if (!isCurrent()) return;

      if (isPilot && (res?.committed || latestSnap?.pointers.previewRev != null)) {
        if (res?.workspaceSyncPending || shell.isSyncPendingSnapshot(latestSnap)) {
          projectState.workspaceSyncPending = true;
          context.stream.addNote("agent", "首版已提交到账本，工作区同步待恢复。", {
            actionLabel: "重新打开恢复工作区",
            onAction: () => {
              if (isCurrentProject()) void openProjectByPath(snap.workspaceDir);
            },
          });
        } else if (latestSnap && latestSnap.pointers.previewRev !== null) {
          await mountWorkspaceStage(latestSnap, true);
        } else {
          context.stream.addNote("agent", "首版已提交，等待重新读取版本记录。", {
            actionLabel: "重新打开项目",
            onAction: () => {
              if (isCurrentProject()) void openProjectByPath(snap.workspaceDir);
            },
          });
        }
      } else if (res?.committed && res.revision) {
        if (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latestSnap)) {
          projectState.workspaceSyncPending = true;
          context.stream.addNote("agent", `v${res.revision.revision} 已提交到账本，但工作区同步待恢复。`, {
            subtext: "请点击下方按钮重新打开项目自动完成工作区同步。",
            actionLabel: "重新打开恢复工作区",
            onAction: () => {
              if (latestSnap) void openProjectByPath(latestSnap.workspaceDir);
            },
          });
        } else {
          context.stream.addNote("agent", `已锁定首个可回退版本 v${res.revision.revision}（双视口试玩验收全部通过）。`, {
            subtext:
              tuningState.dirtyKeys.size > 0
                ? "你当前的滑条草稿已保留，点击「保存为 v2」即可生成你的专属版本。"
                : "你可以继续微调手感、点击「点选」图标框选舞台对象，或导出 itch.io HTML5 ZIP。",
          });
          if (
            !stage.getCurrentPreview() ||
            (tuningState.dirtyKeys.size === 0 && stage.getCurrentPreview()?.isPrebuiltSample)
          ) {
            // Mount newly committed v1 immediately for Godot (no draft preview) or menu-phase draft!
            const phase = stage.getLastProjection()?.phase;
            if (!stage.getCurrentPreview() || !phase || phase === "menu") {
              await context.preview.mountPreviewRevision({
                projectSessionId: origSessionId,
                revision: res.revision.revision,
                captureFreeze: Boolean(stage.getCurrentPreview()),
              });
            }
          }
        }
      } else if (res?.errorCode === "TURN_CANCELLED") {
        if (isPilot) {
          addPilotRetryNote(
            "已取消首版 v1 构建与验收。",
            "尚未生成可玩版本；你可以直接在当前项目点击重试，不会重复新建项目。",
          );
        } else {
          context.stream.addNote("agent", "已取消 v1 验收（草稿仍可继续试玩和实时调手感）。", {
            actionLabel: "重新初始化 v1",
            onAction: () => {
              if (projectState.snapshot && !shell.isAnyWriteRunning()) {
                void runBackgroundV1Bootstrap(projectState.snapshot);
              }
            },
          });
        }
      } else if (res?.errorMessage) {
        shell.showToast(`v1 验证未通过：${res.errorMessage}`, 4200);
        if (isPilot) {
          addPilotRetryNote(
            `首版 v1 构建或验收未通过：${res.errorMessage}`,
            "已保留当前项目，请修复或重试构建 v1（不会重复创建新项目）。",
          );
        }
      } else if (isPilot && (!latestSnap || latestSnap.pointers.previewRev === null)) {
        addPilotRetryNote(
          "首版 v1 尚未封存，舞台暂不可试玩。",
          "点击下方按钮可在当前项目重新执行构建与双视口验收。",
        );
      }

      if (!isCurrent()) return;
      void refreshStorageUsage();
      void refreshManagedProjects();
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === origSessionId && !projectState.projectSwitching) {
        const msg = err instanceof Error ? err.message : String(err);
        shell.showToast(`v1 初始化异常：${msg}`, 4200);
        if (isPilot) {
          addPilotRetryNote(
            `首版 v1 初始化异常：${msg}`,
            "已保留当前项目，点击下方按钮可在同一项目重试构建 v1。",
          );
        }
      }
    } finally {
      if (turnState.activeTurnToken === token) {
        turnState.isBootstrapping = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
        context.settings.renderGodotUi();
        context.turns.drainPromptQueueIfIdle();
        resumeWorkspaceStage();
      }
      if (projectState.snapshot?.projectSessionId === origSessionId && !projectState.projectSwitching) {
        context.tuning.renderTuningPanel();
        context.assets.renderAssetsPanel();
        context.revisions.renderVersionPopover();
        context.stream.renderStream();
      }
    }
  }

  async function ensureLocalPilotReady(snap: StudioProjectSnapshot): Promise<void> {
    const current = projectState.snapshot;
    if (!current || current.projectSessionId !== snap.projectSessionId ||
        projectState.projectSwitching || !isLocalPlayablePilotProject(current)) return;

    if (current.needsRepair || current.busyByOtherProcess || shell.isAnyWriteRunning() ||
        shell.isSyncPendingSnapshot(current)) {
      shell.updateStatusChrome();
      context.settings.renderGodotUi();
      return;
    }

    if (!canShowWorkspaceStage()) {
      deferredWorkspaceStage = { sessionId: current.projectSessionId, announcePilotReady: false };
      return;
    }

    if (current.pointers.previewRev !== null) {
      await mountWorkspaceStage(current);
      return;
    }

    const pilot = findLocalPlayablePilot(current.project.skeletonId);
    context.stream.addNote(
      "agent",
      `正在构建首版${pilot?.bootstrappingLabelZh ?? "本地可玩"}「${current.project.name}」（v1）…`,
      {
        subtext: "桌面与竖屏试玩验收通过后，舞台会自动加载。",
      },
    );
    await runBackgroundV1Bootstrap(current);
  }

  async function activateNewProjectSnapshot(
    snap: StudioProjectSnapshot,
    initialPrompt?: string,
    initialComposerStyle?: ArtRecipeFamilyId | null,
    original?: { isAiConnectionCurrent: () => boolean; recovered: boolean },
    initialAttachments?: readonly UserPromptImageAttachment[],
    claimForeground = true,
  ): Promise<void> {
    const switchGen = ++projectSwitchGen;
    const isPilot = isLocalPlayablePilotProject(snap);
    const isCurrent = () =>
      switchGen === projectSwitchGen &&
      projectState.snapshot?.projectSessionId === snap.projectSessionId;
    setProjectSnapshot(snap);
    const activationEpoch = welcomeOriginal.getEpoch();
    if (shell.enterWorkspace && claimForeground) {
      shell.enterWorkspace({ tab: "game", preserveWelcomePrep: true });
    } else if (!shell.enterWorkspace && isPilot) {
      closeWelcome({ preserveWelcomePrep: true });
      shell.setActiveTab("game");
    }
    const handoffNavGen = shell.getSurfaceNavGen?.() ?? 0;
    if (initialAttachments && initialAttachments.length > 0) {
      context.turns.setDraftAttachments?.(snap.projectSessionId, initialAttachments);
    }
    if (initialComposerStyle !== undefined) {
      shell.updateStatusChrome();
      shell.setComposerPromptStyle?.(initialComposerStyle);
    }
    if (initialPrompt) {
      dom.composerInput.value = initialPrompt;
      dom.composerInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    context.revisions.clearRevisionDiffs();
    context.stream.clearHistory();
    context.stream.clearNotes();
    tuningState.savedPreAbDraft = null;
    stage.setAbState(null);
    await stage.unmount(dom.stageFrame);
    if (!isCurrent()) return;
    if (original && activationEpoch !== welcomeOriginal.getEpoch()) return;
    context.tuning.syncDraftFromSnapshot();
    context.preview.applyStageAspectForSkeleton(snap.project.skeletonId);
    if (!isPilot && !shell.enterWorkspace) shell.setActiveTab("game");
    context.tuning.renderTuningPanel();
    context.assets.renderAssetsPanel();
    context.stream.renderStream();
    void refreshManagedProjects({ mode: "rail" });
    void refreshStorageUsage();

    if (isBlankUninitializedProject(snap)) {
      if (!shell.enterWorkspace) closeWelcome({ preserveWelcomePrep: true });
      const firstTurnEpoch = welcomeOriginal.getEpoch();
      turnState.isBootstrapping = false;
      turnState.activeTurnPhase = null;
      if (snap.project.engineId === "godot-4") {
        await context.settings.refreshGodotStatus();
        if (!isCurrent()) return;
      }
      shell.updateStatusChrome();
      context.settings.renderGodotUi();
      if (original && initialPrompt) {
        const canStart = () => {
          const latest = projectState.snapshot;
          const attachments = context.turns.getDraftAttachments?.(snap.projectSessionId) ?? initialAttachments ?? [];
          const surfaceOk =
            getSurface() === "workspace" &&
            (shell.getSurfaceNavGen ? shell.getSurfaceNavGen() === handoffNavGen : true);
          return Boolean(
            isCurrent() && surfaceOk && latest && latest.pointers.previewRev === null &&
            latest.pointers.casVersion === snap.pointers.casVersion && !latest.activeTurn &&
            !latest.needsRepair && !latest.busyByOtherProcess && !shell.isSyncPendingSnapshot(latest) &&
            welcomeOriginal.getEpoch() === firstTurnEpoch && !projectState.projectSwitching &&
            !dom.aiSettingsModal?.classList.contains("open") && original.isAiConnectionCurrent() &&
            context.settings.isAiReady() && dom.composerInput.value === initialPrompt &&
            !context.turns.isReadingDraftAttachments?.(snap.projectSessionId) &&
            attachments.length === (initialAttachments?.length ?? 0) &&
            attachments.every((image, index) => image === initialAttachments?.[index]) &&
            (snap.project.engineId !== "godot-4" || settingsState.godotStatus?.available)
          );
        };
        if (!canStart() || shell.isAnyWriteRunning()) return;
        if (original.recovered) {
          const history = await desktop.getChatHistory?.({
            projectId: snap.project.projectId,
            projectSessionId: snap.projectSessionId,
          }).catch(() => null);
          if (!canStart() || shell.isAnyWriteRunning()) return;
          if (!history || history.revision !== 0 || history.interruptedTurn) {
            if (history?.interruptedTurn) void context.stream.refreshChatHistory(snap);
            return;
          }
        }
        await context.turns.submitWelcomeOriginalFirstTurn(snap, canStart, {
          ...(initialAttachments?.length ? { userAttachments: [...initialAttachments] } : {}),
          onAttemptStarted: (attemptId) => {
            welcomeOriginal.recordFirstTurnAttemptId(snap.project.projectId, attemptId);
          },
        });
        return;
      }
      if (initialPrompt && getSurface() === "workspace" && shell.getSurfaceNavGen?.() === handoffNavGen &&
          context.settings.isAiReady() &&
          projectState.snapshot?.projectSessionId === snap.projectSessionId &&
          (snap.project.engineId !== "godot-4" || settingsState.godotStatus?.available)) {
        await context.turns.handleComposerSubmit();
      } else {
        context.stream.addNote("agent", `已创建 ${engineDisplayName(snap.project.engineId)} 项目「${snap.project.name}」。`, {
          subtext: initialPrompt ? "创意已保存在项目中。配置好创作环境后即可发送。" : "在下方输入游戏创意，或打开代码开始制作。",
        });
      }
      return;
    }

    if (isPilot) {
      turnState.isBootstrapping = false;
      turnState.activeTurnPhase = null;
      await ensureLocalPilotReady(snap);
      return;
    }

    if (original && snap.pointers.previewRev !== null) {
      await mountWorkspaceStage(snap);
      return;
    }

    if (initialPrompt) {
      context.stream.addNote("agent", "创意已填入对话框，模板尚未改动。", {
        subtext: context.settings.isAiReady()
          ? "先试玩也可以；准备好后点击「发送」开始按你的创意改造。"
          : "你可以先试玩模板；连接 AI 后再点击「发送」。",
      });
    }

    if (snap.project.engineId === "godot-4") {
      if (!shell.enterWorkspace) closeWelcome();
      await context.settings.refreshGodotStatus();
      if (!isCurrent()) return;
      turnState.isBootstrapping = false;
      turnState.activeTurnPhase = null;
      shell.updateStatusChrome();
      context.settings.renderGodotUi();
      context.stream.addNote("agent", `已创建 Godot 4 项目「${snap.project.name}」。准备好 Godot 环境后，点击「构建并试玩 v1」即可开始构建。`);
      return;
    }

    const tplMeta = findCatalogTemplateBySkeleton(projectState.engineCatalog, snap.project.skeletonId);
    const label =
      snap.project.skeletonId === "neon-survivor"
        ? `${snap.project.name}（霓虹割草模板）已启动！使用 WASD / 方向键走位、自动索敌射击、空格释放脉冲清屏，拖动下方滑条即可实时调参。`
        : snap.project.skeletonId === "pixel-dash"
          ? `${snap.project.name}（横版跳跃跑酷模板）已启动！A/D 移动、W/↑/空格跳跃（含土狼时间与缓冲）、Shift 空中冲刺，拖动下方滑条实时调 3C 手感。`
          : snap.project.skeletonId === "gate-rush"
            ? `${snap.project.name}（9:16 竖屏算术门试玩模板）已启动！已自动切到 9:16 竖屏比例，左右移动穿过蓝色增益门壮大军团，拖动下方滑条可实时调节奏。`
            : snap.project.skeletonId === "voxel-arena"
              ? `${snap.project.name}（Three.js 3D 方块防御模板）已启动！使用 WASD / 方向键驾驶机甲巡防星核、空格释放等离子脉冲，也可拖动下方滑条实时调参。`
              : snap.project.skeletonId === "reedlight-post"
                ? `${snap.project.name}（苇灯邮航）已启动。按 ↑ 或空格划桨，← / → 转向，↓ 倒划。触屏可用画面下方的按钮。`
                : snap.project.skeletonId === "toy-warehouse-night-race"
                    ? `${snap.project.name}（玩具仓库夜赛）已启动。↑ 油门、↓ 刹车、左右键转向，空格或 Shift 漂移；触屏用画面下方的按键。`
                  : snap.project.engineId === "three-3d"
                    ? `${snap.project.name}（${tplMeta?.nameZh ?? "Three.js 3D 滑翔模板"}）已启动！使用 A/D 或左右方向键倾斜滑翔、空格滑翔加速，也可直接拖动下方滑条实时调 3D 手感。`
                    : `${snap.project.name} 试玩草稿已启动！你可以立刻使用 WASD / 方向键开船、空格冲刺，或直接拖动下方滑条实时调手感。`;
    context.stream.addNote("agent", label, { subtext: "可直接试玩。保存改动或主动生成可发布版本时才会运行自动验收。" });
    await context.preview.mountPreviewRevision({ projectSessionId: snap.projectSessionId, captureFreeze: false });
    if (!isCurrent()) return;
    turnState.isBootstrapping = false;
    turnState.activeTurnPhase = null;
    shell.updateStatusChrome();
  }

  async function startZeroKeyQuickStart(opts?: {
    name?: string;
    engineId?: "phaser-2d" | "three-3d" | "godot-4";
    skeletonId?: string;
    remixPrompt?: string;
    initialPrompt?: string;
  }): Promise<void> {
    if (shell.isAnyWriteRunning() || projectState.projectSwitching) return;
    cancelWelcomePreparation();
    closeNewProjectModal();
    const navGen = shell.getSurfaceNavGen?.();
    projectState.projectSwitching = true;
    context.turns.clearPromptQueueAndRetry("project_switch");
    context.exporter.closeExportFactoryModal();
    context.exporter.closeCloudPublishModal();
    context.preview.closeClipStudioModal();
    context.skills.resetProjectSkillContext();
    try {
      turnState.isBootstrapping = true;
      turnState.activeTurnPhase = "准备试玩舞台";
      shell.updateStatusChrome();

      const engineId = opts?.engineId ?? "phaser-2d";
      const skeletonId = opts?.skeletonId ?? defaultSkeleton(engineId);
      const pilotInitialPrompt = skeletonId === LOCAL_HARBOR_POST_SKELETON_ID
        ? (opts?.initialPrompt?.trim() || getHarborPilotInitialPrompt(currentLocale()))
        : undefined;
      const snap = await desktop.createManagedProject({
        name: opts?.name ?? "Sunlit Cove",
        engineId,
        skeletonId,
        ...(pilotInitialPrompt ? { initialPrompt: pilotInitialPrompt } : {}),
        autoBootstrapV1: false,
      });
      projectState.projectSwitching = false;
      const claimForeground = shell.getSurfaceNavGen?.() === navGen;
      await activateNewProjectSnapshot(snap, opts?.remixPrompt, undefined, undefined, undefined, claimForeground);
      if (opts?.remixPrompt && getSurface() === "workspace" && projectState.snapshot?.projectSessionId === snap.projectSessionId &&
          !projectState.projectSwitching && dom.composerInput.value === opts.remixPrompt) {
        context.turns.setComposerPromptText?.(opts.remixPrompt, true);
        shell.showToast("已加载可玩模板并填入改编灵感，直接按 Enter 即可一键改编", 3400);
      }
    } catch (err) {
      projectState.projectSwitching = false;
      void context.skills.refreshProjectSkills(await refreshSnapshot());
      turnState.isBootstrapping = false;
      turnState.activeTurnToken = null;
      turnState.activeTurnPhase = null;
      shell.updateStatusChrome();
      shell.showToast(`启动失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  }

  async function handleCreateProjectFromModal(): Promise<void> {
    if (newProjectCreatePending || shell.isAnyWriteRunning() || projectState.projectSwitching) return;
    showNewProjectCreateError(null);
    const name = dom.inpNewProjName.value.trim();
    if (!name) {
      showNewProjectCreateError("请填写项目名称。");
      dom.inpNewProjName.focus();
      return;
    }
    const engineId = localState.newProjEngineId;
    const engineTemplates = selectableTemplatesForEngine(availableEngines(), engineId);
    const selectedTemplate = engineTemplates.find((t) => t.skeletonId === localState.newProjSkeletonId);
    const skeletonId =
      localState.newProjStarterMode === "blank"
        ? "blank"
        : selectedTemplate?.skeletonId ?? defaultSkeleton(engineId);
    const initialPrompt = dom.inpNewProjPrompt.value.trim();
    const createInitialPrompt =
      skeletonId === LOCAL_HARBOR_POST_SKELETON_ID
        ? getHarborPilotInitialPrompt(currentLocale())
        : initialPrompt && skeletonId === "blank"
          ? initialPrompt
          : undefined;
    const selection = {
      engineId,
      skeletonId,
      ...(createInitialPrompt ? { initialPrompt: createInitialPrompt } : {}),
    };
    if (localState.newProjUseCustomDir && !localState.newProjCustomDir) {
      showNewProjectCreateError("请先选择一个空文件夹，或改用默认项目目录。");
      dom.newProjLocDetails.open = true;
      dom.btnPickNewProjDir.focus();
      return;
    }

    setNewProjectCreatePending(true);
    const navGen = shell.getSurfaceNavGen?.();
    projectState.projectSwitching = true;
    let created = false;
    try {
      turnState.isBootstrapping = true;
      turnState.activeTurnPhase = "创建项目";
      shell.updateStatusChrome();

      const snap = localState.newProjUseCustomDir
        ? await desktop.createProjectAtAuthorizedDir({
            targetDir: localState.newProjCustomDir,
            name,
            ...selection,
            autoBootstrapV1: false,
          })
        : await desktop.createManagedProject({
            name,
            ...selection,
            autoBootstrapV1: false,
          });
      created = true;
      setNewProjectCreatePending(false);
      closeNewProjectModal();
      context.turns.clearPromptQueueAndRetry("project_switch");
      context.exporter.closeExportFactoryModal();
      context.exporter.closeCloudPublishModal();
      context.preview.closeClipStudioModal();
      context.skills.resetProjectSkillContext();
      projectState.projectSwitching = false;
      await activateNewProjectSnapshot(snap, initialPrompt, undefined, undefined, undefined, shell.getSurfaceNavGen?.() === navGen);
    } catch (err) {
      projectState.projectSwitching = false;
      turnState.isBootstrapping = false;
      turnState.activeTurnToken = null;
      turnState.activeTurnPhase = null;
      shell.updateStatusChrome();
      const reason = err instanceof Error ? err.message : String(err);
      if (!created) {
        setNewProjectCreatePending(false);
        showNewProjectCreateError(`无法创建项目。名称、游戏创意和设置仍在，检查后可重试。
${reason}`);
        dom.newProjCreateError.focus();
      } else {
        // The project already exists; do not invite a retry that would create a duplicate.
        shell.showToast(`项目已创建，但未能打开。请从「全部项目」打开。
${reason}`, 5400);
        void refreshManagedProjects();
      }
      void context.skills.refreshProjectSkills(await refreshSnapshot());
    }
  }

  async function openProjectByPath(projectDir: string, opts?: { preserveView?: true; resumeIfCurrent?: true }): Promise<void> {
    cancelWelcomePreparation("project_switch");
    if (projectState.projectSwitching) return;
    if (opts?.resumeIfCurrent && projectDir === projectState.snapshot?.workspaceDir) {
      if (getSurface() !== "workspace") closeWelcome();
      return;
    }
    if (shell.isAnyWriteRunning()) return;
    if (!opts?.preserveView) closeNewProjectModal();
    const switchGen = ++projectSwitchGen;
    const navGen = shell.getSurfaceNavGen?.();
    const preserveView = () => opts?.preserveView || shell.getSurfaceNavGen?.() !== navGen;
    const isCurrentSwitch = (sessionId: string) =>
      switchGen === projectSwitchGen &&
      projectState.snapshot?.projectSessionId === sessionId;

    projectState.projectSwitching = true;
    let opened = false;
    try {
      resetWorkspacePanels();
      workspaceStageMount?.controller.abort();
      const snap = await desktop.openProject({ projectDir, autoBootstrapV1: false });
      if (switchGen !== projectSwitchGen) return;
      opened = true;
      context.preview.discardDeferredMount();
      context.stream.clearHistory();
      await stage.unmount(dom.stageFrame);
      if (switchGen !== projectSwitchGen) return;
      context.preview.clearSelectionUi();
      setProjectSnapshot(snap);
      context.revisions.clearRevisionDiffs();
      context.stream.clearNotes();
      tuningState.savedPreAbDraft = null;
      stage.setAbState(null);
      context.tuning.syncDraftFromSnapshot();
      context.preview.applyStageAspectForSkeleton(snap.project.skeletonId);
      if (!preserveView()) {
        if (shell.enterWorkspace) {
          shell.enterWorkspace({ tab: "game", preserveWelcomePrep: true });
        } else {
          closeWelcome();
          shell.setActiveTab("game");
        }
      }

      // Launch chat history, lightweight rail refresh, and storage stats asynchronously in parallel
      // under strict generation + session fencing so first-frame preview mounting is NEVER blocked.
      const launchParallelPostSwitchTasks = (): void => {
        void Promise.resolve()
          .then(() => {
            if (isCurrentSwitch(snap.projectSessionId)) return context.stream.refreshChatHistory(snap);
          })
          .catch(() => {});
        void refreshManagedProjects({ mode: "rail" });
        void refreshStorageUsage();
        renderRail();
        context.tuning.renderTuningPanel();
        context.stream.showWorkspaceRecoveryBackup(snap);
        context.stream.renderStream();
        // Defer non-visible tab & popover renders so stage mounting claims the main thread first.
        queueMicrotask(() => {
          if (!isCurrentSwitch(snap.projectSessionId)) return;
          context.assets.renderAssetsPanel();
          context.revisions.renderVersionPopover();
        });
      };

      if (preserveView() && !canShowWorkspaceStage()) {
        launchParallelPostSwitchTasks();
        if (!isBlankUninitializedProject(snap) &&
            (snap.project.engineId !== "godot-4" || snap.pointers.previewRev !== null)) {
          deferredWorkspaceStage = { sessionId: snap.projectSessionId, announcePilotReady: false };
        }
        return;
      }

      if (isBlankUninitializedProject(snap)) {
        closeWelcome();
        launchParallelPostSwitchTasks();
        if (snap.project.preparedOriginal && snap.constraints?.creatorRequest && !dom.composerInput.value.trim()) {
          context.turns.setComposerPromptText?.(snap.constraints.creatorRequest, true);
        }
        if (snap.project.engineId === "godot-4") {
          await context.settings.refreshGodotStatus();
          if (!isCurrentSwitch(snap.projectSessionId)) return;
        }
        shell.updateStatusChrome();
        context.settings.renderGodotUi();
        return;
      }

      if (snap.project.engineId === "godot-4" && snap.pointers.previewRev === null) {
        closeWelcome();
        launchParallelPostSwitchTasks();
        await context.settings.refreshGodotStatus();
        if (!isCurrentSwitch(snap.projectSessionId)) return;
        shell.updateStatusChrome();
        context.settings.renderGodotUi();
        return;
      }

      if (isLocalPlayablePilotProject(snap)) {
        closeWelcome();
        launchParallelPostSwitchTasks();
        projectState.projectSwitching = false;
        await ensureLocalPilotReady(snap);
        return;
      }

      if (preserveView()) {
        launchParallelPostSwitchTasks();
        await mountWorkspaceStage(snap);
        return;
      }

      // Mount the stage preview immediately once openProject returns the authoritative snapshot.
      const mountPromise = context.preview.mountPreviewRevision({
        projectSessionId: snap.projectSessionId,
        captureFreeze: false,
      });
      launchParallelPostSwitchTasks();
      await mountPromise;
      if (!isCurrentSwitch(snap.projectSessionId)) return;
      shell.updateStatusChrome();
      context.settings.renderGodotUi();
    } catch (err) {
      if (switchGen !== projectSwitchGen) return;
      // A cancelled Welcome request may have left its newly created project
      // active in the host. Never activate it while recovering the previous view.
      if (opts?.preserveView && !opened) {
        await desktop.closeProject().catch(() => {});
        if (switchGen !== projectSwitchGen) return;
        setProjectSnapshot(null);
        shell.showToast(`重新打开原项目失败：${err instanceof Error ? err.message : String(err)}`, 4200);
        return;
      }
      const actual = await refreshSnapshot();
      if (switchGen !== projectSwitchGen) return;
      if (!actual) {
        await resetToNoProjectState();
      } else {
        if (!opened && stage.getCurrentPreview()?.projectSessionId !== actual.projectSessionId) {
          void context.stream.refreshChatHistory(actual).catch(() => {});
          if (actual.pointers.previewRev !== null && isLocalPlayablePilotProject(actual)) {
            await mountWorkspaceStage(actual);
          } else if (actual.pointers.previewRev !== null) {
            void context.preview.mountPreviewRevision({
              projectSessionId: actual.projectSessionId,
              captureFreeze: false,
            }).catch(() => {});
          }
        }
        renderRail();
        context.tuning.renderTuningPanel();
        context.assets.renderAssetsPanel();
        context.revisions.renderVersionPopover();
        shell.updateStatusChrome();
      }
      shell.showToast(`打开项目失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    } finally {
      if (switchGen === projectSwitchGen) {
        projectState.projectSwitching = false;
        const activeSnap = projectState.snapshot;
        void context.skills.refreshProjectSkills(activeSnap);
        context.assets.renderArtBibleCard();
        if (shellState.activeTab === "code") void context.revisions.refreshCodeExplorer();
        if (shellState.activeTab === "assets") void context.assets.refreshWorkspaceMediaSection();
        context.tuning.renderGuardrailsSection();
        shell.updateStatusChrome();
        resumeWorkspaceStage();
      }
    }
  }

  function bindEvents(): void {
    dom.btnWelcomeStart.addEventListener("click", () => void openNewProjectModal(undefined, "template"));
    dom.btnWelcomeSeeAll.addEventListener("click", () => openProjectsHub());
    bindHomeInspirationChips({
      container: dom.homeInspoRow,
      inputEl: dom.inpWelcomeHeroIdea,
      getLocale: currentLocale,
      onBeforeFill: () => cancelWelcomePreparation("input"),
    });
    context.turns.setOnHomeAttachmentsChanged?.(() => cancelWelcomePreparation("attachments"));
    const handleWelcomeHeroSubmit = async (opts?: {
      draft: WelcomeOriginalDraftRecord;
      reprepare: boolean;
      attachments?: UserPromptImageAttachment[];
      preserveHomeDraft?: boolean;
    }) => {
      if (pendingWelcomeRequest || welcomeOriginal.isBusy() || shell.isAnyWriteRunning() || projectState.projectSwitching) return;
      if (!opts && context.turns.isReadingDraftAttachments?.("home")) {
        shell.showToast("正在读取参考图，请稍候再试。", 2400);
        return;
      }
      const welcomeIsActive = () =>
        getSurface() === "home" &&
        !dom.projectsHubModal.classList.contains("open") &&
        !dom.newProjectModal.classList.contains("open") &&
        !dom.aiSettingsModal?.classList.contains("open");
      if (!welcomeIsActive()) return;
      const observedInput = dom.inpWelcomeHeroIdea?.value.trim() ?? "";
      const rawIdea = opts?.draft.rawPrompt ?? observedInput;
      if (!rawIdea) {
        dom.inpWelcomeHeroIdea?.focus();
        shell.showToast("先用一句话描述你想做的游戏，或点击下方精选模板立即试玩！", 2800);
        return;
      }
      const observedStyle = shell.getWelcomePromptStyle?.() ?? null;
      const style = opts ? opts.draft.style : observedStyle;
      const idea = applyArtRecipePreferenceToPrompt(rawIdea, style);
      const route = resolvePromptStart(rawIdea);
      const homeAttachments = opts
        ? [...(opts.attachments ?? [])]
        : [...(context.turns.getDraftAttachments?.("home") ?? [])];
      const latestDraft = opts?.draft ?? welcomeOriginal.getDraft();
      const draft = latestDraft?.rawPrompt === rawIdea && latestDraft.style === style ? latestDraft : null;
      const diskDraft = draft && hasWelcomeOriginalDiskTarget(draft) ? draft : null;
      if (draft && needsWelcomeOriginalDiskCheck(draft) && !diskDraft) return;
      const startingSnapshot = projectState.snapshot;
      const startingSwitchGen = projectSwitchGen;
      const sameProjectSelection = () => projectSwitchGen === startingSwitchGen &&
        projectState.snapshot?.projectSessionId === startingSnapshot?.projectSessionId;
      const token = Symbol();
      pendingWelcomeRequest = token;
      const tracksOriginal = route.skeletonId === "blank" || Boolean(diskDraft);
      const epoch = tracksOriginal ? welcomeOriginal.beginSubmit().epoch : welcomeOriginal.getEpoch();
      const isWelcomeRequestCurrent = () => pendingWelcomeRequest === token &&
        welcomeOriginal.getEpoch() === epoch &&
        sameProjectSelection() && welcomeIsActive() &&
        (dom.inpWelcomeHeroIdea?.value.trim() ?? "") === observedInput &&
        (shell.getWelcomePromptStyle?.() ?? null) === observedStyle;
      let aiFingerprint = getCurrentAiFingerprint();
      const isAiConnectionCurrent = () => !getPendingAiSettingsWrite(settingsState) &&
        getCurrentAiFingerprint() === aiFingerprint;
      const canContinue = () => isWelcomeRequestCurrent() && !shell.isAnyWriteRunning() && !projectState.projectSwitching;
      type PreparedTarget = {
        preparationId: string;
        engineId: typeof route.engineId;
        projectName: string;
        decoratedPrompt: string;
        creationId?: string;
        projectId?: string;
        aiFingerprint?: string;
        hostSignature?: string;
        workspaceDir?: string;
        expectedWorkspaceDir?: string;
      };
      let prepared: PreparedTarget | undefined;
      let localPlayable: FastFirstPlayablePlanResponse["localPlayable"];
      let saved: StudioProjectSnapshot | undefined;
      let handedOff = false;
      let persistedAttachmentKey = opts && homeAttachments.length ? draft?.attachmentDraftKey : undefined;
      let newlyWrittenAttachmentKey: string | undefined;
      const failure = { stage: "preparing" as "preparing" | "creating" };

      async function saveProject(target?: PreparedTarget, verifyOnly = false): Promise<StudioProjectSnapshot> {
        const skeletonId = target ? "blank" : localPlayable?.skeletonId ?? route.skeletonId;
        const engineId = target?.engineId ?? localPlayable?.engineId ?? route.engineId;
        const name = target?.projectName ?? localPlayable?.title.trim() ??
          getDefaultNewProjectName(engineId, skeletonId === "blank" ? "blank" : "template", skeletonId);
        const creationId = target?.creationId ?? target?.preparationId;
        const expectedWorkspaceDir = target?.workspaceDir ?? target?.expectedWorkspaceDir ??
          (creationId ? computeExpectedManagedWorkspaceDir(shellState.desktopInfo?.managedProjectsRoot, name, creationId) : undefined);
        if (tracksOriginal) {
          welcomeOriginal.enterCreating(epoch, {
            saving: !verifyOnly,
            verifying: verifyOnly,
            ...(target ? { persistOriginal: {
              ...target,
              rawPrompt: rawIdea,
              style,
              ...(expectedWorkspaceDir ? { expectedWorkspaceDir } : {}),
              ...(persistedAttachmentKey ? { attachmentDraftKey: persistedAttachmentKey } : {}),
              ...(homeAttachments.length > 0 ? { attachmentCount: homeAttachments.length } : {}),
            } } : {}),
          });
        }
        failure.stage = "creating";
        projectState.projectSwitching = true;
        turnState.isBootstrapping = true;
        turnState.activeTurnPhase = "创建项目";
        shell.updateStatusChrome();
        try {
          const request = {
            name,
            engineId,
            skeletonId,
            ...(localPlayable || skeletonId === "blank" ? { initialPrompt: target?.decoratedPrompt ?? idea } : {}),
            ...(target ? { preparationId: target.preparationId } : {}),
            ...(target && creationId && (target.creationId || verifyOnly || target.projectId)
              ? { originalRecovery: {
                creationId,
                verifyOnly,
                ...(target.projectId ? { projectId: target.projectId } : {}),
                ...(expectedWorkspaceDir ? { expectedWorkspaceDir } : {}),
              } }
              : {}),
            autoBootstrapV1: false,
          };
          return await desktop.createManagedProject(request);
        } finally {
          projectState.projectSwitching = false;
          turnState.isBootstrapping = false;
          turnState.activeTurnPhase = null;
          shell.updateStatusChrome();
        }
      }

      async function restorePreviousSelection(actual?: StudioProjectSnapshot): Promise<void> {
        if (!sameProjectSelection() || actual?.projectSessionId === startingSnapshot?.projectSessionId) return;
        if (startingSnapshot) {
          await openProjectByPath(startingSnapshot.workspaceDir, { preserveView: true });
        } else if (actual) {
          projectState.projectSwitching = true;
          try {
            await desktop.closeProject();
          } finally {
            projectState.projectSwitching = false;
            shell.updateStatusChrome();
          }
        }
        void refreshManagedProjects();
      }

      try {
        // The local planner handles the zero-key pilots before any AI or credential work.
        if (!opts && !draft && route.skeletonId === "blank" &&
            idea.length <= FAST_PLAN_MAX_PROMPT_CHARS && typeof desktop.planFastFirstPlayable === "function") {
          const plan = await desktop.planFastFirstPlayable({
            prompt: idea, ...(style ? { preferredArtRecipeFamily: style } : {}),
          }).catch(() => undefined);
          if (!canContinue()) return;
          const candidate = parseLocalPlayablePlanMetadata(plan?.localPlayable);
          if (candidate) {
            localPlayable = candidate;
          }
        }

        if (!localPlayable && tracksOriginal) {
          // Persist reference image payloads under an immutable key BEFORE updating text record or calling enhancePrompt.
          if (homeAttachments.length > 0 && !persistedAttachmentKey &&
              (diskDraft || context.settings.isAiReady() || getPendingAiSettingsWrite(settingsState))) {
            const freshKey = createWelcomeAttachmentDraftKey();
            const stored = await saveWelcomeDraftAttachments(freshKey, homeAttachments);
            if (!canContinue()) {
              if (stored.ok) void deleteWelcomeDraftAttachments(freshKey);
              return;
            }
            if (!stored.ok) {
              welcomeOriginal.markFailed(epoch, {
                stage: "preparing",
                message: `${stored.reason}。参考图仍在当前输入中，可以重试，或移除参考图后用文字继续。`,
                isOriginal: false,
              });
              return;
            }
            persistedAttachmentKey = freshKey;
            newlyWrittenAttachmentKey = freshKey;
          }
          let recorded = true;
          if (draft && !opts) {
            recorded = welcomeOriginal.replaceDraftAttachments(persistedAttachmentKey, persistedAttachmentKey ? homeAttachments.length : undefined);
          } else if (!draft && (context.settings.isAiReady() || getPendingAiSettingsWrite(settingsState))) {
            recorded = welcomeOriginal.rememberSubmittedIdea({
              rawPrompt: rawIdea,
              decoratedPrompt: idea,
              style,
              ...(persistedAttachmentKey ? { attachmentDraftKey: persistedAttachmentKey } : {}),
              ...(homeAttachments.length > 0 ? { attachmentCount: homeAttachments.length } : {}),
            });
          }
          if (newlyWrittenAttachmentKey) {
            if (!recorded) {
              welcomeOriginal.markFailed(epoch, {
                stage: "preparing",
                message: "无法保存参考图的恢复记录。参考图仍在当前输入中，可以重试，或移除参考图后用文字继续。",
                isOriginal: false,
              });
              return;
            }
            void pruneWelcomeDraftAttachments();
            newlyWrittenAttachmentKey = undefined;
          }
          if (getPendingAiSettingsWrite(settingsState)) await waitForAiSettingsWrites(settingsState);
          if (!canContinue()) return;
          aiFingerprint = getCurrentAiFingerprint();
          welcomeAiFingerprintInUse = aiFingerprint;
          const aiReady = context.settings.isAiReady() && typeof desktop.enhancePrompt === "function";
          const hostSignature = diskDraft || aiReady ? await resolveHostSignature() : undefined;
          if (getPendingAiSettingsWrite(settingsState)) await waitForAiSettingsWrites(settingsState);
          if (!canContinue() || !isAiConnectionCurrent()) return;
          const canReuse = (candidate: WelcomeOriginalDraftRecord) => Boolean(hostSignature &&
            candidate.hostSignature === hostSignature && canReusePreparedOriginalDraft(candidate, {
              rawPrompt: rawIdea, style, aiFingerprint, hostSignature,
            }));
          const reprepare = opts?.reprepare === true;

          if (diskDraft) {
            if (diskDraft.stage === "reprepare_required" && !reprepare) return;
            prepared = diskDraft;
            // Even a managed-project match is only a hint. Host verifies the sealed identity.
            try {
              saved = await saveProject(prepared, reprepare || Boolean(diskDraft.projectId) || !canReuse(diskDraft));
            } catch (err) {
              if (!reprepare || diskDraft.projectId || classifyWelcomeOriginalCreateError(err) !== "expired") throw err;
              welcomeOriginal.markFailed(epoch, {
                stage: "creating",
                message: err instanceof Error ? err.message : String(err),
                errorKind: "expired",
                isOriginal: true,
              });
            }
            if (!saved && (!canContinue() || !isAiConnectionCurrent())) return;
          } else if (draft?.stage === "prepared" && !reprepare) {
            if (!canReuse(draft) || !draft.preparationId || !draft.engineId || !draft.projectName) {
              welcomeOriginal.markPreparedCacheExpired(welcomeOriginal.getDraft() ?? draft);
              return;
            }
            prepared = {
              ...draft,
              preparationId: draft.preparationId,
              engineId: draft.engineId,
              projectName: draft.projectName,
            };
          }

          if (!saved && (!prepared || reprepare)) {
            if (!aiReady && opts) {
              shell.showToast(getWelcomeOriginalCopy(context.settings.getLocale?.()).needsAi, 3200);
              return;
            }
            if (aiReady) {
              failure.stage = "preparing";
              const requestId = createWelcomeOriginalRequestId(epoch);
              const recoveryTarget = diskDraft ? welcomeOriginal.getDraft() ?? diskDraft : undefined;
              welcomeOriginal.enterPreparing(epoch, {
                requestId,
                rawPrompt: rawIdea,
                decoratedPrompt: idea,
                style,
                aiFingerprint,
                ...(hostSignature ? { hostSignature } : {}),
                ...(persistedAttachmentKey ? { attachmentDraftKey: persistedAttachmentKey } : {}),
                ...(homeAttachments.length > 0 ? { attachmentCount: homeAttachments.length } : {}),
                ...(recoveryTarget ? { recoveryTarget } : {}),
              });
              const preparation = await desktop.enhancePrompt!({ prompt: idea, scope: "prepare-original", requestId });
              if (getPendingAiSettingsWrite(settingsState)) await waitForAiSettingsWrites(settingsState);
              if (!canContinue() || !isAiConnectionCurrent()) return;
              if (!preparation.preparationId || !preparation.engineId) throw new Error("游戏方案未准备完成");
              prepared = {
                preparationId: preparation.preparationId,
                engineId: preparation.engineId,
                projectName: diskDraft?.projectName ?? (preparation.direction?.title?.trim() ||
                  getDefaultNewProjectName(preparation.engineId, "blank", "blank")),
                decoratedPrompt: idea,
                aiFingerprint,
                ...(hostSignature ? { hostSignature } : {}),
                ...(diskDraft ? {
                  creationId: diskDraft.creationId ?? diskDraft.preparationId,
                  ...(diskDraft.expectedWorkspaceDir ? { expectedWorkspaceDir: diskDraft.expectedWorkspaceDir } : {}),
                } : {}),
              };
              const expectedWorkspaceDir = prepared.expectedWorkspaceDir ?? computeExpectedManagedWorkspaceDir(
                shellState.desktopInfo?.managedProjectsRoot, prepared.projectName,
                prepared.creationId ?? prepared.preparationId,
              );
              welcomeOriginal.markPrepared(epoch, {
                ...prepared, rawPrompt: rawIdea, style, aiFingerprint,
                ...(expectedWorkspaceDir ? { expectedWorkspaceDir } : {}),
                ...(persistedAttachmentKey ? { attachmentDraftKey: persistedAttachmentKey } : {}),
                ...(homeAttachments.length > 0 ? { attachmentCount: homeAttachments.length } : {}),
              });
            }
          }
        }

        if (!saved) {
          if (!canContinue() || (prepared && !isAiConnectionCurrent())) return;
          saved = await saveProject(prepared);
        }
        if (!isWelcomeRequestCurrent() || (prepared && !isAiConnectionCurrent())) {
          if (prepared) {
            welcomeOriginal.markCreatedAfterCancel({
              projectId: saved.project.projectId,
              workspaceDir: saved.workspaceDir,
              preparationId: prepared.preparationId,
            });
          }
          await restorePreviousSelection(saved);
          return;
        }
        handedOff = true;
        if (tracksOriginal) {
          welcomeOriginal.markHandedOff(epoch, {
            isOriginal: Boolean(prepared),
            projectId: saved.project.projectId,
            workspaceDir: saved.workspaceDir,
            previewRev: saved.pointers.previewRev,
          });
        }
        if (!opts?.preserveHomeDraft) {
          if (dom.inpWelcomeHeroIdea) {
            dom.inpWelcomeHeroIdea.value = "";
            autoResizeWelcomeHeroInput();
          }
          shell.clearWelcomePromptStyle?.();
          context.turns.clearDraftAttachments?.("home");
        }
        context.turns.clearPromptQueueAndRetry("project_switch");
        context.exporter.closeExportFactoryModal();
        context.exporter.closeCloudPublishModal();
        context.preview.closeClipStudioModal();
        context.skills.resetProjectSkillContext();
        if (prepared) {
          await activateNewProjectSnapshot(
            saved,
            saved.pointers.previewRev === null && !opts?.preserveHomeDraft ? saved.constraints?.creatorRequest : undefined,
            null,
            {
              isAiConnectionCurrent,
              recovered: Boolean(diskDraft),
            },
            homeAttachments,
          );
        } else if (localPlayable) {
          await activateNewProjectSnapshot(saved, undefined, undefined, undefined, homeAttachments);
        } else {
          const willKeepDraft = saved.project.skeletonId !== "blank" || !context.settings.isAiReady();
          await activateNewProjectSnapshot(
            saved,
            willKeepDraft ? rawIdea : idea,
            willKeepDraft ? style : undefined,
            undefined,
            homeAttachments,
          );
          if (willKeepDraft && projectState.snapshot?.projectSessionId === saved.projectSessionId &&
              !projectState.projectSwitching && dom.composerInput.value === rawIdea) {
            context.turns.setComposerPromptText?.(rawIdea, true);
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (saved) {
          void refreshManagedProjects();
          shell.showToast(`项目已保存，可从「全部项目」打开（${message}）。`, 4800);
        } else if (failure.stage === "creating" && prepared) {
          const errorKind = classifyWelcomeOriginalCreateError(err);
          welcomeOriginal.markFailed(epoch, { stage: "creating", message, errorKind, isOriginal: true });
          if (errorKind === "other" && sameProjectSelection()) {
            const actual = await desktop.getProjectState?.().catch(() => undefined);
            await restorePreviousSelection(actual).catch(() => {});
          }
        } else if (isWelcomeRequestCurrent()) {
          if (tracksOriginal) {
            welcomeOriginal.markFailed(epoch, { stage: failure.stage, message, isOriginal: failure.stage === "preparing" });
          } else {
            shell.showToast(`创建失败：${message}`, 4200);
          }
        }
      } finally {
        if (newlyWrittenAttachmentKey) {
          void deleteWelcomeDraftAttachments(newlyWrittenAttachmentKey);
          newlyWrittenAttachmentKey = undefined;
        }
        if (pendingWelcomeRequest === token) {
          pendingWelcomeRequest = null;
          welcomeAiFingerprintInUse = undefined;
        }
        if (tracksOriginal && !handedOff && welcomeOriginal.getEpoch() === epoch && welcomeOriginal.isBusy()) {
          welcomeOriginal.cancel("other");
        }
      }
    };
    welcomeSubmitHandler = handleWelcomeHeroSubmit;
    dom.inpWelcomeHeroIdea?.addEventListener("input", () => {
      autoResizeWelcomeHeroInput();
      if (!restoringWelcomeDraft) cancelWelcomePreparation("input");
      syncWelcomeHeroIdeaPlaceholder();
    });
    for (const button of [dom.btnRailAiSettings, dom.btnComposerAi, dom.btnSwitcherOpenSettings]) {
      button?.addEventListener("click", () => cancelWelcomePreparation("ai_config"));
    }
    dom.welcomeOverlay?.addEventListener("click", (e) => {
      if (restoringWelcomeDraft) return;
      const option = (e.target as Element | null)?.closest<HTMLButtonElement>("[data-brief-recipe]");
      if (option && option.dataset.briefRecipe !== (shell.getWelcomePromptStyle?.() ?? "auto")) {
        cancelWelcomePreparation("style");
      }
    }, true);
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener(AI_SETTINGS_UPDATED_EVENT, () => {
        if (welcomeAiFingerprintInUse !== undefined && welcomeAiFingerprintInUse !== getCurrentAiFingerprint()) {
          cancelWelcomePreparation("ai_config");
        } else {
          welcomeOriginal.refreshRecoveryView();
          syncWelcomeHeroIdeaPlaceholder();
        }
      });
    }
    syncWelcomeHeroIdeaPlaceholder();
    dom.selStudioLocale?.addEventListener?.("change", () => {
      welcomeOriginal.render();
      syncWelcomeHeroIdeaPlaceholder();
      updateWelcomeTemplateCount();
      renderWelcomeRemixGalleryView();
      renderWelcomeRecents();
    });
    let welcomeImeComposing = false;
    let welcomeImeEnter = false;
    dom.inpWelcomeHeroIdea?.addEventListener("compositionstart", () => {
      welcomeImeComposing = true;
      cancelWelcomePreparation("input");
    });
    dom.inpWelcomeHeroIdea?.addEventListener("compositionend", () => { welcomeImeComposing = false; });
    dom.inpWelcomeHeroIdea?.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      welcomeImeEnter = isComposerImeActive({
        isComposing: e.isComposing,
        keyCode: e.keyCode,
        imeComposingState: welcomeImeComposing,
      });
      if (welcomeImeEnter) {
        if (!e.isComposing && !welcomeImeComposing) e.preventDefault();
        return;
      }
      // Shift+Enter inserts a newline inside the Home textarea; plain Enter submits once via requestSubmit.
      if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      if (typeof dom.welcomeHeroForm?.requestSubmit === "function") {
        dom.welcomeHeroForm.requestSubmit();
      } else {
        dom.welcomeHeroForm?.dispatchEvent(new Event("submit", { cancelable: true }));
      }
    });
    dom.inpWelcomeHeroIdea?.addEventListener("keyup", (e) => {
      if (e.key === "Enter") welcomeImeEnter = false;
    });
    dom.inpWelcomeHeroIdea?.addEventListener("blur", () => {
      welcomeImeComposing = false;
      welcomeImeEnter = false;
    });
    dom.welcomeHeroForm?.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!welcomeImeComposing && !welcomeImeEnter) void handleWelcomeHeroSubmit();
    });
    for (const card of dom.welcomeQuickTemplates.querySelectorAll<HTMLButtonElement>("[data-quick-skeleton]")) {
      card.addEventListener("click", () => {
        const engineId = (card.dataset.quickEngine as "phaser-2d" | "three-3d" | "godot-4" | undefined) ?? "phaser-2d";
        const skeletonId = card.dataset.quickSkeleton ?? "sunlit-cove";
        const name = card.dataset.quickName ?? "Sunlit Cove";
        const remixPrompt = card.dataset.remixPrompt;
        void startZeroKeyQuickStart({ engineId, skeletonId, name, ...(remixPrompt ? { remixPrompt } : {}) });
      });
    }
    for (const chip of dom.blankIdeaChips.querySelectorAll<HTMLButtonElement>("[data-blank-idea]")) {
      chip.addEventListener("click", () => {
        const idea = chip.dataset.blankIdea?.trim();
        if (!idea) return;
        dom.composerInput.value = idea;
        dom.composerInput.focus();
        dom.composerInput.setSelectionRange(idea.length, idea.length);
        if (!context.settings.isAiReady()) {
          shell.showToast("已填入想法！请先点左下角连接 AI 引擎即可发送生成", 3400);
        } else {
          shell.showToast("已填入想法，按回车即可让 AI 开始制作！", 2600);
        }
      });
    }
    const showWelcomeHome = () => {
      closeProjectsHub();
      closeNewProjectModal();
      if (shell.showHome) {
        shell.showHome({ focus: true });
      } else {
        cancelWelcomePreparation("leave");
        context.preview.setStageMoreOpen(false);
        if (stageState.stageFullscreen) context.preview.setStageFullscreen(false);
        shell.setActiveTab("game");
        dom.welcomeOverlay.classList.remove("hidden");
        suspendWorkspaceStageMount();
        enterHomeSurface();
      }
    };
    dom.btnRailHome.addEventListener("click", () => showWelcomeHome());
    dom.btnHubHome.addEventListener("click", () => showWelcomeHome());
    let projectOpenPickerRequest = 0;
    const openPickerFlow = async () => {
      cancelWelcomePreparation();
      const pickerRequest = ++projectOpenPickerRequest;
      const navGen = shell.getSurfaceNavGen?.();
      const switchGen = projectSwitchGen;
      const isCurrent = () => pickerRequest === projectOpenPickerRequest &&
        navGen === shell.getSurfaceNavGen?.() && switchGen === projectSwitchGen;
      try {
        const picked = await desktop.pickProjectDirectory();
        if (!picked.canceled && isCurrent()) {
          closeProjectsHub();
          await openProjectByPath(picked.path, { resumeIfCurrent: true });
        }
      } catch (err) {
        if (isCurrent()) shell.showToast(`无法选择项目文件夹：${err instanceof Error ? err.message : String(err)}`);
      }
    };
    dom.btnWelcomeOpen.addEventListener("click", () => void openPickerFlow());
    dom.btnOpenProjectTop.addEventListener("click", () => openProjectsHub());
    // Projects Hub events
    dom.btnCloseHubModal.addEventListener("click", () => closeProjectsHub());
    dom.projectsHubModal.addEventListener("click", (e) => {
      if (e.target === dom.projectsHubModal) closeProjectsHub();
    });
    dom.btnHubOpenFolder.addEventListener("click", () => void openPickerFlow());
    dom.btnHubNewProject.addEventListener("click", () => void openNewProjectModal());
    dom.hubSearchInput.addEventListener("input", () => {
      localState.hubSearch = dom.hubSearchInput.value;
      renderProjectsHubGrid();
    });
    for (const pill of dom.hubFilterPills.querySelectorAll<HTMLButtonElement>(".filter-pill")) {
      pill.addEventListener("click", () => {
        const f = pill.dataset.engineFilter as "all" | "phaser-2d" | "three-3d" | "godot-4" | undefined;
        if (!f) return;
        localState.hubEngineFilter = f;
        for (const b of dom.hubFilterPills.querySelectorAll<HTMLButtonElement>(".filter-pill")) {
          b.classList.toggle("active", b === pill);
        }
        renderProjectsHubGrid();
      });
    }
    const refreshHub = document.createElement("button");
    refreshHub.type = "button";
    refreshHub.className = "outline-btn";
    refreshHub.textContent = "刷新";
    refreshHub.addEventListener("click", () => {
      refreshHub.disabled = true;
      void refreshManagedProjects({ mode: "full", includeDiskBytes: true, bypassDiskBytesCache: true })
        .finally(() => { refreshHub.disabled = false; });
    });
    dom.hubSortSelect.parentElement?.appendChild(refreshHub);
    dom.hubSortSelect.addEventListener("change", () => {
      localState.hubSort = dom.hubSortSelect.value as "updated" | "name" | "size";
      renderProjectsHubGrid();
      if (localState.hubSort === "size" && projectState.managedProjects.some((project) =>
        !project.missing && project.diskBytes === undefined
      )) {
        void refreshManagedProjects({ mode: "full", includeDiskBytes: true });
      }
    });
    // New Project Modal events
    dom.btnCloseNewProjModal.addEventListener("click", () => closeNewProjectModal());
    dom.btnCancelNewProj.addEventListener("click", () => closeNewProjectModal());
    dom.newProjectModal.addEventListener("click", (e) => {
      if (e.target === dom.newProjectModal) closeNewProjectModal();
    });
    dom.btnNewProjEnhance.addEventListener("click", () => void handleNewProjectEnhance());
    dom.btnNewProjEnhanceUndo.addEventListener("click", () => handleNewProjectEnhanceUndo());
    dom.chkNewProjAutoEnhance?.addEventListener("change", () => {
      context.turns.setAutoEnhanceFirstTurn?.(Boolean(dom.chkNewProjAutoEnhance?.checked), false);
    });
    dom.inpNewProjPrompt.addEventListener("input", () => {
      cancelNewProjectEnhance(false, false);
      autoResizeNewProjPrompt();
      const prompt = dom.inpNewProjPrompt.value.trim();
      if (!prompt || localState.newProjTemplatePicked ||
          (localState.newProjStarterModeUserLocked && localState.newProjStarterMode === "template")) {
        renderNewProjectEngineCards();
        return;
      }
      const rawRoute = resolvePromptStart(prompt, localState.newProjEnginePicked ? localState.newProjEngineId : undefined);
      const route = rawRoute.engineId === "godot-4" && !isGodotVisible()
        ? { engineId: "three-3d" as const, skeletonId: "blank" }
        : rawRoute;
      if (!localState.newProjStarterModeUserLocked) {
        localState.newProjStarterMode = route.skeletonId === "blank" ? "blank" : "template";
      }
      localState.newProjEngineId = route.engineId;
      localState.newProjSkeletonId = localState.newProjStarterMode === "blank" ? "blank" : route.skeletonId;
      if (!localState.newProjNameEdited) {
        dom.inpNewProjName.value = getDefaultNewProjectName(route.engineId, localState.newProjStarterMode, route.skeletonId);
      }
      renderNewProjectEngineCards();
    });
    dom.inpNewProjName.addEventListener("input", () => {
      localState.newProjNameEdited = true;
    });
    for (const btn of dom.newProjStarterGrid.querySelectorAll<HTMLButtonElement>("[data-starter-mode]")) {
      btn.addEventListener("click", () => {
        const mode = btn.dataset.starterMode === "template" ? "template" : "blank";
        localState.newProjStarterMode = mode;
        localState.newProjStarterModeUserLocked = true;
        localState.newProjTemplatePicked = false;
        if (mode === "template") localState.newProjTemplateFilter = "all";
        if (!localState.newProjNameEdited) {
          dom.inpNewProjName.value = getDefaultNewProjectName(
            localState.newProjEngineId,
            mode,
            localState.newProjSkeletonId,
          );
        }
        renderNewProjectEngineCards();
      });
    }
    dom.btnBlankStartAi.addEventListener("click", () => {
      if (!context.settings.isAiReady()) {
        void context.settings.openAiSettingsModal("agent");
        return;
      }
      context.turns.setComposerMode("execute");
      dom.composerInput.focus();
    });
    dom.btnBlankStartPlan.addEventListener("click", () => {
      if (!context.settings.isAiReady()) {
        void context.settings.openAiSettingsModal("agent");
        return;
      }
      context.turns.setComposerMode("plan");
      dom.composerInput.focus();
    });
    dom.btnBlankOpenCode.addEventListener("click", () => {
      shell.setActiveTab("code");
    });
    dom.radLocManaged.addEventListener("change", () => {
      newProjectFolderRequest += 1;
      localState.newProjUseCustomDir = false;
      updateNewProjectLocationUi();
    });
    dom.radLocCustom.addEventListener("change", () => {
      localState.newProjUseCustomDir = true;
      updateNewProjectLocationUi();
    });
    dom.btnPickNewProjDir.addEventListener("click", async () => {
      const modalRequest = newProjectModalRequest;
      const folderRequest = ++newProjectFolderRequest;
      const isCurrent = () => modalRequest === newProjectModalRequest && folderRequest === newProjectFolderRequest &&
        dom.newProjectModal.classList.contains("open") && localState.newProjUseCustomDir && !newProjectCreatePending;
      try {
        const picked = await desktop.pickProjectDirectory();
        if (!picked.canceled && isCurrent()) {
          localState.newProjCustomDir = picked.path;
          updateNewProjectLocationUi();
        }
      } catch (err) {
        if (isCurrent()) shell.showToast(`无法选择项目文件夹：${err instanceof Error ? err.message : String(err)}`);
      }
    });
    dom.btnConfirmNewProj.addEventListener("click", () => void handleCreateProjectFromModal());
    // CAS Cache Cleanup inside Environment Popover
    dom.btnBridgePruneCache.addEventListener("click", () => void handlePruneProjectCache());
    // Hydrate any persisted 24h recovery draft on Welcome without triggering outbound requests.
    welcomeOriginal.refreshRecoveryView();
  }

  function enterHomeSurface(): void {
    dom.welcomeOverlay.scrollTop = 0;
    renderWelcomeRemixGalleryView();
    welcomeOriginal.refreshRecoveryView();
    syncWelcomeHeroIdeaPlaceholder();
    homeRecents.onSurfaceChange("home");
    if (!context.settings.isAiReady()) {
      void context.settings.refreshOnboardingCapabilities?.().catch(() => {});
    }
    void refreshManagedProjects({ mode: "rail", includeDiskBytes: false, coverLimit: 0 });
    shell.updateStatusChrome();
  }

  return {
    bindEvents,
    cancelWelcomePreparation,
    closeWelcome,
    enterHomeSurface,
    onHomeSurfaceChange: (surface: WorkbenchSurface) => homeRecents.onSurfaceChange(surface),
    invalidateHomeCover: (workspaceDir: string, projectId?: string) => homeRecents.invalidateProjectCover(workspaceDir, projectId),
    closeNewProjectModal,
    handleNewProjectEnhance,
    handleNewProjectEnhanceDelta,
    handleNewProjectEnhanceUndo,
    handleWelcomeOriginalEnhanceDelta: (requestId: string, delta: string, totalChars: number) =>
      welcomeOriginal.handleEnhanceDelta(requestId, delta, totalChars),
    getWelcomeOriginalState: () => welcomeOriginal.getState(),
    recordWelcomeOriginalAttemptId: welcomeOriginal.recordFirstTurnAttemptId,
    refreshWelcomeOriginalRecovery: () => {
      welcomeOriginal.refreshRecoveryView();
      syncWelcomeHeroIdeaPlaceholder();
    },
    disposeWelcomeOriginal: () => {
      homeRecents.dispose();
      welcomeOriginal.dispose();
    },
    closeProjectsHub,
    hydrateRailFromCache,
    openNewProjectModal,
    openProjectByPath,
    openProjectsHub,
    refreshManagedProjects,
    backfillStartupProjectMetadata: () => {
      if (!liveManagedProjectsLoaded && projectState.managedProjects.length > 0) {
        void refreshManagedProjects({ mode: "rail", includeDiskBytes: false, coverLimit: 0 });
      }
    },
    refreshSnapshot,
    refreshStorageUsage,
    updateWelcomeTemplateCount,
    renderWelcomeRemixGallery: renderWelcomeRemixGalleryView,
    renderBlankStageBanner,
    renderProjectsHubGrid,
    renderRail,
    hideRailHoverCard: () => {},
    runBackgroundV1Bootstrap,
    ensureLocalPilotReady,
    isLocalPlayablePilot: isLocalPlayablePilotProject,
    resumeWorkspaceStage,
    suspendWorkspaceStageMount,
  };
}
