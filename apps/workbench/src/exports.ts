import type { PlayableAdMode } from "@pressmake/protocol";
import {
  EXPORT_TARGET_PROFILE_LIST,
  EXPORT_TARGET_PROFILES,
  isExportTargetId,
} from "@pressmake/protocol/export-profiles";
import {
  validateRemixAttributionRecord,
  type CloudRemixAttributionRecord,
} from "@pressmake/cloud-contract";
import type { WorkbenchAppContext } from "./app-context.js";
import { el } from "./dom.js";
import { setLocalizedText, type I18nKey, type I18nParams } from "./i18n.js";
import {
  evaluateSealedStageTargetSnapshot,
  formatQrSvgDataUrl,
  isValidFullSha256Hex,
  type CloudPublishHandoffContext,
  type SharedStageTargetEvaluation,
} from "./preview-stage.js";
import { engineDisplayName, formatBytes } from "./state.js";
import { isPortraitSkeleton } from "./template-catalog.js";
import { formatPlayableAdBudgetBadge, validatePlayableCtaUrlInput } from "./workshop-helpers.js";
import {
  buildFallbackExportTargetsGrouped,
  buildFallbackQualificationReport,
  renderGroupedExportTargets,
  renderQualificationBadges,
} from "./studio-ux/qualification-badge.js";
import {
  createCloudPublishPanel,
  isCloudEngineSupported,
  isSameCloudPublishTarget,
  type CloudPrepareBeforePublishResult,
  type CloudPublishPanel,
  type CloudPublishTargetInfo,
  type CloudShipCheckState,
  type CloudStageGuardActionId,
  type CloudStageGuardActionResult,
  type CloudStageGuardBlocked,
  type CloudStageGuardEvaluation,
} from "./cloud-publish/cloud-publish-panel.js";
import { captureCleanCloudCover } from "./cloud-publish/clean-cover-capture.js";
import type {
  ExportTargetProfileItem,
  ExportTargetsGroupedResponse,
  FourLayerQualificationReportResponse,
} from "./types.js";

type ExportPopoverContext = Pick<WorkbenchAppContext,
  "desktop" | "dom" | "preview" | "projects" | "settings" | "shell" | "stage" | "state" | "stream"
> & { uiMode?: WorkbenchAppContext["uiMode"] } & Partial<Pick<WorkbenchAppContext, "tuning" | "creatorSession">>;

export type OpenCloudPublishModalOptions =
  | { readonly source?: "default" }
  | { readonly source: "lan_qr_quick_link"; readonly handoff: CloudPublishHandoffContext };

const DEFAULT_EXPORT_PROFILE = EXPORT_TARGET_PROFILES.mraid;

type CloudProviderId = "cloudflare-pages" | "s3-r2" | "github-pages" | "byo-zip";
type GodotDesktopPlatform = "macOS" | "Windows Desktop" | "Linux";
type GodotDesktopArch = "x86_64" | "arm64" | "universal" | "x86_32";

export function createExportPopover(
  context: ExportPopoverContext,
  generateLanShare?: () => Promise<unknown>,
) {
  const { dom, desktop, stage, shell, state } = context;

  const { project: projectState } = state;

  const t = (key: I18nKey, params?: I18nParams) => context.settings.t(key, params);
  const localizedText = (node: HTMLElement, key?: I18nKey, params?: I18nParams) => setLocalizedText(node, t, key, params);

  function isCreatorUiMode(): boolean {
    if (context.uiMode) return context.uiMode.isCreatorMode();
    if (typeof document !== "undefined") {
      return document.documentElement?.dataset?.uiMode === "creator";
    }
    return false;
  }

  function syncSelectDevOnlyOptions(selectEl: HTMLSelectElement | null | undefined, creatorMode: boolean): void {
    if (!selectEl || typeof selectEl.querySelectorAll !== "function") return;
    for (const node of selectEl.querySelectorAll<HTMLElement>('[data-dev-only="true"]')) {
      node.hidden = creatorMode;
      if ("disabled" in node) {
        (node as HTMLOptionElement | HTMLOptGroupElement).disabled = creatorMode;
      }
    }
  }

  const requests = { factory: 0, cloudSecrets: 0, cloudPublish: 0, quick: 0, shareSummary: 0, shipCheck: 0, qualification: 0 };
  let latestGroupedTargets: ExportTargetsGroupedResponse = buildFallbackExportTargetsGrouped();
  let latestQualificationReport: FourLayerQualificationReportResponse | null = null;
  let qualificationKey: string | null = null;
  const groupedEngines = new Set<string>();
  let groupedExtensionSelection: string | null = null;
  let fullShipCheckBusy = false;
  let shipCheckOwnerSeq: number | null = null;
  let shipCheckOwnerKey: string | null = null;
  const shipCheckVerifiedKeys = new Set<string>();
  const shipCheckFailureMessages = new Map<string, string>();
  const shipCheckFailureReasons = new Map<string, readonly string[]>();
  const shipCheckStateByKey = new Map<string, CloudShipCheckState>();
  const projectRemixAttributions = new Map<string, CloudRemixAttributionRecord>();
  let cloudUploadInFlight: {
    sessionId: string;
    revision: number;
    providerId: CloudProviderId;
    statusKey: I18nKey;
  } | null = null;

  function beginExportRequest(kind: keyof typeof requests): () => boolean {
    const seq = ++requests[kind];
    const sessionId = projectState.snapshot?.projectSessionId;
    return () => sessionId === projectState.snapshot?.projectSessionId && requests[kind] === seq &&
      !projectState.projectSwitching;
  }

  function invalidateProjectOperations(): void {
    requests.quick++;
    requests.shareSummary++;
    requests.shipCheck++;
    requests.qualification++;
    qualificationKey = null;
    latestQualificationReport = null;
    requests.cloudSecrets++;
    requests.cloudPublish++;
    fullShipCheckBusy = false;
    shipCheckOwnerSeq = null;
    shipCheckOwnerKey = null;
    shipCheckVerifiedKeys.clear();
    shipCheckFailureMessages.clear();
    shipCheckFailureReasons.clear();
    shipCheckStateByKey.clear();
    cloudUploadInFlight = null;
    cloudPublishBusy = false;
    pressmakeCloudPanel?.resetForProjectSwitch();
    closeExportFactoryModal();
    closeCloudPublishModal();
  }

  async function handleExportSourceZip(): Promise<void> {
    const target = getExportTarget();
    if (!target) return;
    const { scope, slug, revision, casVersion } = target;
    const revLabel = revision > 0 ? `-v${revision}` : "";
    const current = beginExportRequest("quick");
    try {
      const picked = await desktop.pickExportZipPath(`${slug}${revLabel}-source.zip`);
      if (!current() || picked.canceled) return;
      const res = await desktop.exportSourceZip({
        ...scope,
        revision,
        ...(revision === 0 ? { expectedCasVersion: casVersion } : {}),
        outZipPath: picked.path,
      });
      if (!current()) return;
      context.stream.addNote(
        "agent",
        `已导出纯净独立源码 ZIP（${target.label}，${res.fileCount} 个源码与资源文件，${Math.round(res.zipBytes / 1024)} KB）。`,
        { subtext: res.outZipPath },
      );
      shell.showToast(`纯净源码 ZIP 导出成功（${res.fileCount} 个文件）`, 3600);
    } catch (err) {
      if (!current()) return;
      shell.showToast(`导出源码 ZIP 失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  }

  function getExportTarget() {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || shell.isAnyWriteRunning() || shell.isSyncPendingSnapshot(snap) || snap.needsRepair) return null;
    const ab = stage.getAbState();
    const preview = stage.getCurrentPreview();
    const mountedRev = preview?.projectSessionId === snap.projectSessionId ? preview.revision : null;
    const revision = ab?.active
      ? (ab.showing === "A" ? ab.revA : ab.revB)
      : mountedRev ?? snap.pointers.previewRev ?? 0;
    const label = ab?.active ? `${ab.showing} 侧 · v${revision}` : revision ? `v${revision}` : "未发布的项目源码";
    return {
      scope: { projectId: snap.project.projectId, projectSessionId: snap.projectSessionId },
      revision,
      casVersion: snap.pointers.casVersion,
      label,
      projectName: snap.project.name,
      abSide: ab?.active ? ab.showing : null,
      engineId: snap.project.engineId,
      slug: snap.project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "pressmake-game",
    };
  }

  async function handleExportZip(): Promise<void> {
    const target = getExportTarget();
    if (!target?.revision) return;
    const { scope, revision, slug } = target;
    const current = beginExportRequest("quick");
    try {
      const picked = await desktop.pickExportZipPath(`${slug}-v${revision}-itch.zip`);
      if (!current() || picked.canceled) return;
      const res = await desktop.exportRevisionZip({
        ...scope,
        revision,
        outZipPath: picked.path,
      });
      if (!current()) return;
      context.stream.addNote(
        "agent",
        `已导出 itch.io HTML5 ZIP（v${revision}，${res.fileCount} 个文件，${Math.round(res.zipBytes / 1024)} KB），并通过相对路径与离线完整性校验。`,
        { subtext: res.outZipPath },
      );
      shell.showToast(`导出成功并通过 itch.io 校验（${res.fileCount} 个文件）`, 3600);
    } catch (err) {
      if (!current()) return;
      shell.showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  }

  function renderBannerInto(
    banner: HTMLElement | null,
    stateInfo: {
      tone: "pass" | "warn" | "fail";
      message: string;
      showRunButton: boolean;
      runButtonLabel?: string;
    } | null,
    target: ReturnType<typeof getExportTarget> | undefined,
    buttonId: string,
  ): void {
    if (!banner) return;
    if (!stateInfo) {
      banner.classList.add("hidden");
      banner.classList.remove("is-pass", "is-warn", "is-fail");
      banner.replaceChildren();
      return;
    }
    banner.classList.remove("hidden", "is-pass", "is-warn", "is-fail");
    banner.classList.add(`is-${stateInfo.tone}`);
    const textSpan = document.createElement("span");
    textSpan.textContent = stateInfo.message;
    const nodes: HTMLElement[] = [textSpan];
    if (stateInfo.showRunButton && target?.revision) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = buttonId;
      btn.className = "export-ship-check-btn";
      btn.disabled = fullShipCheckBusy;
      btn.textContent = fullShipCheckBusy
        ? "正在运行发布前全量体检…"
        : (stateInfo.runButtonLabel ?? "运行发布前全量体检");
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        void handleRunFullShipVerification(target);
      });
      nodes.push(btn);
    }
    banner.replaceChildren(...nodes);
  }

  function renderShipCheckBannerState(
    stateInfo: {
      tone: "pass" | "warn" | "fail";
      message: string;
      showRunButton: boolean;
      runButtonLabel?: string;
    } | null,
    target?: ReturnType<typeof getExportTarget>,
  ): void {
    renderBannerInto(dom.exportShipCheckBanner, stateInfo, target, "btn-run-full-ship-check");
    const cloudReadinessBanner =
      typeof document !== "undefined"
        ? document.getElementById("cloud-publish-readiness-banner")
        : null;
    if (pressmakeCloudPanel?.getMode() === "pressmake-cloud") {
      renderBannerInto(cloudReadinessBanner, null, target, "btn-cloud-run-full-ship-check");
      pressmakeCloudPanel.notifyShipCheckChanged();
    } else {
      renderBannerInto(cloudReadinessBanner, stateInfo, target, "btn-cloud-run-full-ship-check");
    }
  }

  function renderConfirmedTargetMeta(
    metaEl: HTMLElement,
    target: ReturnType<typeof getExportTarget>,
    emptyKey: I18nKey,
  ): void {
    if (!target) {
      localizedText(metaEl, emptyKey);
      return;
    }
    metaEl.removeAttribute("data-i18n");
    const revBadgeText = target.revision > 0 ? `v${target.revision}` : "未封存源码";
    const badge = document.createElement("span");
    badge.className = target.abSide ? "publish-target-badge is-ab" : "publish-target-badge";
    badge.textContent = target.abSide
      ? `${target.projectName} · ${revBadgeText} · ${target.abSide} 侧`
      : `${target.projectName} · ${revBadgeText}`;
    const detail = document.createElement("span");
    detail.className = "publish-target-engine";
    detail.textContent = target.abSide
      ? ` · ${engineDisplayName(target.engineId)} · 当前导出 A/B 对比 ${target.abSide} 侧版本`
      : ` · ${engineDisplayName(target.engineId)}`;
    metaEl.replaceChildren(badge, detail);
  }

  function formatShipCheckFailMessage(reasons?: readonly string[]): string {
    const cleaned = (reasons ?? []).map((item) => item.trim()).filter(Boolean);
    return cleaned.length > 0
      ? `发布前全量体检未通过 · 点击重试：${cleaned.join("；")}`
      : "发布前全量体检未通过 · 点击重试";
  }

  async function handleRunFullShipVerification(
    target: NonNullable<ReturnType<typeof getExportTarget>>,
    expectedArtifactDigestHex?: string,
  ): Promise<boolean> {
    if (fullShipCheckBusy || !target.revision) return false;
    if (typeof desktop.runFullShipVerification !== "function") {
      shell.showToast("当前宿主版本暂不支持按需全量体检", 3200);
      return false;
    }
    const revKey = `${target.scope.projectSessionId}:${target.revision}`;
    const requestedDigestHex = getLedgerDigest(target.scope.projectSessionId, target.revision);
    const current = beginExportRequest("shipCheck");
    const ownerSeq = requests.shipCheck;
    shipCheckOwnerSeq = ownerSeq;
    shipCheckOwnerKey = revKey;
    fullShipCheckBusy = true;
    renderShipCheckBannerState(
      { tone: "warn", message: "正在运行发布前全量体检…", showRunButton: true },
      target,
    );
    let failureMessage: string | undefined;
    let failureReasons: readonly string[] | undefined;
    let verifiedDigestHex = requestedDigestHex;
    try {
      const res = await desktop.runFullShipVerification({
        ...target.scope,
        revision: target.revision,
      });
      const record = (res as typeof res & {
        revisionRecord?: { artifactDigestHex?: string };
      }).revisionRecord;
      if (isValidFullSha256Hex(record?.artifactDigestHex)) {
        verifiedDigestHex = record.artifactDigestHex.toLowerCase();
      }
      if (!res.ok || res.needsFullShipCheck || res.revision !== target.revision) {
        failureReasons = (res.reasons ?? []).map((item) => item.trim()).filter(Boolean);
        failureMessage = formatShipCheckFailMessage(failureReasons);
      } else if (expectedArtifactDigestHex &&
          (!isValidFullSha256Hex(record?.artifactDigestHex) ||
           verifiedDigestHex !== expectedArtifactDigestHex ||
           !["gameplay_verified", "full"].includes(res.verificationLevel))) {
        failureReasons = [t("pmCloud.shipCheck.receiptMismatch")];
        failureMessage = formatShipCheckFailMessage(failureReasons);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failureReasons = [msg];
      failureMessage = formatShipCheckFailMessage(failureReasons);
    } finally {
      if (shipCheckOwnerSeq === ownerSeq) {
        fullShipCheckBusy = false;
        shipCheckOwnerSeq = null;
        shipCheckOwnerKey = null;
      }
    }

    if (!current()) return false;
    const receiptDigestHex = failureMessage ? requestedDigestHex : verifiedDigestHex;
    if (failureMessage) {
      shipCheckVerifiedKeys.delete(revKey);
      shipCheckFailureMessages.set(revKey, failureMessage);
      if (failureReasons && failureReasons.length > 0) {
        shipCheckFailureReasons.set(revKey, failureReasons);
      } else {
        shipCheckFailureReasons.delete(revKey);
      }
      shipCheckStateByKey.set(revKey, {
        revKey,
        status: "failed",
        message: failureMessage,
        ...(receiptDigestHex ? { artifactDigestHex: receiptDigestHex } : {}),
        ...(failureReasons && failureReasons.length > 0 ? { reasons: failureReasons } : {}),
      });
    } else {
      shipCheckVerifiedKeys.add(revKey);
      shipCheckFailureMessages.delete(revKey);
      shipCheckFailureReasons.delete(revKey);
      shipCheckStateByKey.set(revKey, {
        revKey,
        status: "passed",
        message: "已通过双视口发布体检，可直接在线分享",
        ...(receiptDigestHex ? { artifactDigestHex: receiptDigestHex } : {}),
      });
    }

    const selected = getExportTarget();
    if (selected?.revision !== target.revision) {
      refreshExportShipReadiness(selected);
      return false;
    }
    // Earlier summary responses describe evidence from before this check.
    requests.shareSummary++;
    if (failureMessage) {
      renderShipCheckBannerState(
        { tone: "fail", message: failureMessage, showRunButton: true, runButtonLabel: "重试发布前全量体检" },
        target,
      );
      shell.showToast(failureMessage, 4200);
      return false;
    }

    renderShipCheckBannerState(
      { tone: "pass", message: "已通过双视口发布体检，可直接在线分享", showRunButton: false },
      target,
    );
    await context.projects.refreshSnapshot(target.scope.projectSessionId).catch(() => {});
    if (!current() || getExportTarget()?.revision !== target.revision) return false;
    shell.updateStatusChrome();
    shell.showToast("已通过双视口发布体检，可直接在线分享", 3600);
    return true;
  }

  function getLedgerDigest(sessionId: string, revision: number): string | undefined {
    const snap = projectState.snapshot;
    const digest = snap?.projectSessionId === sessionId
      ? snap.revisions.find((r) => r.revision === revision)?.artifactDigestHex
      : undefined;
    return isValidFullSha256Hex(digest) ? digest.toLowerCase() : undefined;
  }

  function applyShareSummaryReadiness(
    target: { readonly projectSessionId: string; readonly revision: number; readonly artifactDigestHex?: string },
    summary: {
      readonly readiness: {
        readonly status: string;
        readonly reasonZh?: string;
        readonly recommendsFullShipCheck?: boolean;
        readonly readyForInstantShare?: boolean;
      };
    },
  ): {
    readonly tone: "pass" | "warn" | "fail";
    readonly message: string;
    readonly showRunButton: boolean;
    readonly runButtonLabel?: string;
  } | null {
    const revKey = `${target.projectSessionId}:${target.revision}`;
    const digestHex = target.artifactDigestHex;
    const readinessStatus = summary.readiness.status;
    if (readinessStatus === "failed") {
      shipCheckVerifiedKeys.delete(revKey);
      const failMessage =
        shipCheckFailureMessages.get(revKey) ??
        formatShipCheckFailMessage(summary.readiness.reasonZh ? [summary.readiness.reasonZh] : undefined);
      const reasons =
        shipCheckFailureReasons.get(revKey) ?? (summary.readiness.reasonZh ? [summary.readiness.reasonZh] : undefined);
      shipCheckStateByKey.set(revKey, {
        revKey,
        status: "failed",
        message: failMessage,
        ...(digestHex ? { artifactDigestHex: digestHex } : {}),
        ...(reasons && reasons.length > 0 ? { reasons } : {}),
      });
      return {
        tone: "fail",
        message: failMessage,
        showRunButton: true,
        runButtonLabel: "重试发布前全量体检",
      };
    }
    if (readinessStatus === "unverified") {
      shipCheckVerifiedKeys.delete(revKey);
      const msg = summary.readiness.reasonZh || "尚未记录当前版本的试玩验收证据，建议先运行发布前全量体检";
      shipCheckStateByKey.set(revKey, {
        revKey,
        status: "needs_check",
        message: msg,
        ...(digestHex ? { artifactDigestHex: digestHex } : {}),
      });
      return { tone: "warn", message: msg, showRunButton: true };
    }
    if (summary.readiness.recommendsFullShipCheck) {
      shipCheckVerifiedKeys.delete(revKey);
      const isFail = !summary.readiness.readyForInstantShare;
      const failMessage =
        shipCheckFailureMessages.get(revKey) ??
        formatShipCheckFailMessage(summary.readiness.reasonZh ? [summary.readiness.reasonZh] : undefined);
      const msg = isFail ? failMessage : "当前版本经快轨微调生成（仅快速冒烟检查，建议发布前全量体检）";
      shipCheckStateByKey.set(revKey, {
        revKey,
        status: isFail ? "failed" : "needs_check",
        message: msg,
        ...(digestHex ? { artifactDigestHex: digestHex } : {}),
      });
      return {
        tone: isFail ? "fail" : "warn",
        message: msg,
        showRunButton: true,
        ...(isFail ? { runButtonLabel: "重试发布前全量体检" } : {}),
      };
    }
    if (summary.readiness.readyForInstantShare) {
      shipCheckVerifiedKeys.add(revKey);
      shipCheckFailureMessages.delete(revKey);
      shipCheckFailureReasons.delete(revKey);
      shipCheckStateByKey.set(revKey, {
        revKey,
        status: "passed",
        message: "已通过双视口发布体检，可直接在线分享",
        ...(digestHex ? { artifactDigestHex: digestHex } : {}),
      });
      return { tone: "pass", message: "已通过双视口发布体检，可直接在线分享", showRunButton: false };
    }
    return null;
  }

  function refreshExportShipReadiness(target: ReturnType<typeof getExportTarget>): void {
    const snap = projectState.snapshot;
    if (!snap || !target?.revision) {
      renderShipCheckBannerState(null);
      return;
    }
    const revKey = `${target.scope.projectSessionId}:${target.revision}`;
    const revRecord = snap.revisions.find((r) => r.revision === target.revision);
    const revVerificationLevel = (revRecord as { verificationLevel?: string } | undefined)?.verificationLevel?.trim().toLowerCase();
    const localFailed = !shipCheckVerifiedKeys.has(revKey) && revVerificationLevel === "failed";
    const localFastTrack =
      !shipCheckVerifiedKeys.has(revKey) &&
      Boolean(
        revRecord?.needsFullShipCheck ||
        revRecord?.verificationTrack === "fast_tweak" ||
        revVerificationLevel === "boot_smoke_only",
      );
    const hasConfirmedFullEvidence =
      shipCheckVerifiedKeys.has(revKey) ||
      ((revVerificationLevel === "gameplay_verified" || revVerificationLevel === "full") && !revRecord?.needsFullShipCheck) ||
      (revRecord?.verificationTrack === "full_gate" &&
        !revRecord?.needsFullShipCheck &&
        revVerificationLevel !== "failed" &&
        revVerificationLevel !== "boot_smoke_only");
    const cachedFail = shipCheckFailureMessages.get(revKey);
    if (fullShipCheckBusy && shipCheckOwnerKey === revKey) {
      renderShipCheckBannerState(
        { tone: "warn", message: "正在运行发布前全量体检…", showRunButton: true },
        target,
      );
    } else if (cachedFail || localFailed) {
      renderShipCheckBannerState(
        {
          tone: "fail",
          message: cachedFail ?? formatShipCheckFailMessage(),
          showRunButton: true,
          runButtonLabel: "重试发布前全量体检",
        },
        target,
      );
    } else if (localFastTrack) {
      renderShipCheckBannerState(
        {
          tone: "warn",
          message: "当前版本经快轨微调生成（仅快速冒烟检查，建议发布前全量体检）",
          showRunButton: true,
        },
        target,
      );
    } else if (hasConfirmedFullEvidence) {
      renderShipCheckBannerState(
        { tone: "pass", message: "已通过双视口发布体检，可直接在线分享", showRunButton: false },
        target,
      );
    } else {
      renderShipCheckBannerState(
        {
          tone: "warn",
          message: "当前版本尚未完成发布前全量体检，建议先运行检查后再公开发布",
          showRunButton: true,
        },
        target,
      );
    }

    if (typeof desktop.getShareSummary !== "function") return;
    const current = beginExportRequest("shareSummary");
    const digest = getLedgerDigest(target.scope.projectSessionId, target.revision);
    void desktop
      .getShareSummary({
        ...target.scope,
        revision: target.revision,
      })
      .then((summary) => {
        if (!current() || getExportTarget()?.revision !== target.revision ||
            summary.revision !== target.revision ||
            digest !== getLedgerDigest(target.scope.projectSessionId, target.revision)) return;
        if (fullShipCheckBusy && shipCheckOwnerKey === revKey) return;
        const bannerState = applyShareSummaryReadiness(
          {
            projectSessionId: target.scope.projectSessionId,
            revision: target.revision,
            ...(digest ? { artifactDigestHex: digest } : {}),
          },
          summary,
        );
        if (bannerState) {
          renderShipCheckBannerState(bannerState, target);
        }
      })
      .catch(() => {
        // Keep immediate snapshot fallback banner when host share summary is unavailable.
      });
  }

  function narrowEngineId(
    engineId: string | undefined,
  ): "phaser-2d" | "three-3d" | "godot-4" | undefined {
    if (engineId === "phaser-2d" || engineId === "three-3d" || engineId === "godot-4") {
      return engineId;
    }
    return undefined;
  }

  function renderStudioUxPublishPanels(target: ReturnType<typeof getExportTarget>): void {
    const report = target && publishTargetKey(target) === qualificationKey && latestQualificationReport
      ? latestQualificationReport
      : buildFallbackQualificationReport(projectState.snapshot, target?.revision);
    renderQualificationBadges(
      typeof document !== "undefined" ? document.getElementById("export-popover-qualification") : null,
      report,
      { variant: "compact" },
    );
    renderQualificationBadges(
      typeof document !== "undefined" ? document.getElementById("export-modal-qualification") : null,
      report,
      { variant: "detailed" },
    );
    renderQualificationBadges(
      typeof document !== "undefined" ? document.getElementById("cloud-publish-qualification") : null,
      report,
      { variant: "compact" },
    );
    renderGroupedExportTargets(
      typeof document !== "undefined" ? document.getElementById("export-grouped-panel") : null,
      latestGroupedTargets,
      {
        engineId: target?.engineId,
        canExportBuilt: Boolean(target?.revision),
        selectedExtensionId: dom.selExportFactoryTarget?.value || null,
        onTriggerCoreTarget: (coreId) => {
          if (coreId === "fixed-link-qr") {
            const feedbackSection = document.getElementById("studio-share-feedback-panel");
            feedbackSection?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
            void generateLanShare?.();
          } else if (coreId === "itch-zip") {
            void handleExportZip();
          } else if (coreId === "single-file-html") {
            void handleExportSingleHtml("standard");
          }
        },
        onSelectExtensionTarget: (profileId) => {
          if (exportFactoryBusy) return;
          if (dom.selExportFactoryTarget) {
            groupedExtensionSelection = profileId;
            dom.selExportFactoryTarget.value = profileId;
            renderExportFactoryProfileMeta();
          }
          const legacyDetails = document.getElementById("export-factory-legacy-config") as HTMLDetailsElement | null;
          if (legacyDetails) {
            legacyDetails.open = true;
            legacyDetails.scrollIntoView({ block: "nearest" });
          }
          renderStudioUxPublishPanels(getExportTarget());
        },
      },
    );
  }

  function publishTargetKey(target: ReturnType<typeof getExportTarget>): string | null {
    return target ? JSON.stringify([target.scope.projectSessionId, target.revision, target.engineId]) : null;
  }

  function refreshStudioUxPublishSurfaces(target = getExportTarget()): void {
    const key = publishTargetKey(target);
    renderStudioUxPublishPanels(target);
    if (key === qualificationKey) return;
    qualificationKey = key;
    latestQualificationReport = null;
    if (!target) return;
    const ownsRequest = beginExportRequest("qualification");
    const current = () => ownsRequest() && publishTargetKey(getExportTarget()) === key;
    const engineId = narrowEngineId(target.engineId);

    if (engineId && !groupedEngines.has(engineId) && desktop.listExportTargetsGrouped) {
      void desktop.listExportTargetsGrouped({ engineId }).then((grouped) => {
        if (!current()) return;
        groupedEngines.add(engineId);
        latestGroupedTargets = grouped;
        renderStudioUxPublishPanels(getExportTarget());
      }).catch(() => {});
    }
    if (target.revision > 0 && desktop.getQualificationReport) {
      void desktop.getQualificationReport({ ...target.scope, revision: target.revision }).then((report) => {
        if (!current() || report.projectId !== target.scope.projectId ||
            report.checkpointId !== "v" + target.revision) return;
        latestQualificationReport = report;
        renderStudioUxPublishPanels(getExportTarget());
      }).catch(() => {});
    }
  }

  function openUnifiedLanPreview(): void {
    if (typeof context.preview.openLanPreviewModal === "function") {
      void context.preview.openLanPreviewModal();
      return;
    }
    if (dom.btnLanPreview && !dom.btnLanPreview.disabled) {
      dom.btnLanPreview.click();
      return;
    }
    shell.showToast("请先打开可试玩的游戏版本，再生成手机扫码二维码", 3200);
  }

  function renderExportPopover(): void {
    const target = getExportTarget();
    const canExportBuilt = Boolean(target?.revision);
    const isGodot = projectState.snapshot?.project.engineId === "godot-4";
    const snap = projectState.snapshot;
    const canLanShare = Boolean(
      snap &&
        !projectState.projectSwitching &&
        (stage.getCurrentPreview() ||
          snap.pointers.previewRev !== null ||
          shell.isSyncPendingSnapshot(snap) ||
          snap.needsRepair),
    );

    dom.exportTargetLabel.textContent = target ? `导出目标：${target.label}` : "当前无法导出";
    refreshExportShipReadiness(target);
    refreshStudioUxPublishSurfaces(target);
    const shareFeedbackBtn =
      typeof document !== "undefined"
        ? (document.getElementById("btn-open-share-feedback") as HTMLButtonElement | null)
        : null;
    if (shareFeedbackBtn) shareFeedbackBtn.disabled = !target?.revision;
    dom.btnExportVerifyTemplate.hidden = !target || canExportBuilt || !snap ||
      snap.project.skeletonId === "blank" || snap.project.engineId === "godot-4" || snap.busyByOtherProcess ||
      snap.pointers.previewRev !== null;
    if (dom.btnExportLanShare) dom.btnExportLanShare.disabled = !canLanShare;
    dom.btnExportItchZip.disabled = !canExportBuilt;
    dom.btnExportSingleHtml.disabled = !canExportBuilt || isGodot;
    dom.exportSingleHtmlSub.textContent = isGodot
      ? "含 Godot WASM / PCK 请改用下方网页发布包 (.zip) · 单文件上限 24 MiB"
      : "上限 24 MiB · 若含 Godot WASM / PCK 请改用网页发布包 .zip";
    dom.btnExportMraidHtml.disabled = !canExportBuilt || isGodot;
    dom.exportMraidCtaInput.disabled = !canExportBuilt || isGodot;
    dom.exportMraidHtmlSub.textContent = isGodot
      ? "Godot 4 项目暂不支持单文件 MRAID 导出"
      : "内置试玩 CTA · 显示原始 HTML 体积与 2/5 MiB gzip 估算档位";
    dom.btnExportMenuSourceZip.disabled = !target;
    dom.btnOpenExportFactory.disabled = !canExportBuilt;
    dom.btnOpenCloudPublish.disabled = !snap || projectState.projectSwitching;
  }

  const exportProfiles = new Map<string, ExportTargetProfileItem>(
    EXPORT_TARGET_PROFILE_LIST.map((profile) => [profile.id, profile]),
  );
  const exportTargetSelect = dom.selExportFactoryTarget;
  const adExportOptions = exportTargetSelect.querySelector?.<HTMLOptGroupElement>('[data-i18n-label="export.adGroup"]');
  const webExportOptions = exportTargetSelect.querySelector?.<HTMLOptGroupElement>('[data-i18n-label="export.webGroup"]');
  if (adExportOptions && webExportOptions) {
    for (const profile of EXPORT_TARGET_PROFILE_LIST) {
      const option = document.createElement("option");
      option.value = profile.id;
      const group = profile.category === "playable-ad" ? adExportOptions : webExportOptions;
      group.appendChild(option);
    }
  }
  let configuredDeployProviders = new Set<string>();
  let exportFactoryBusy = false;
  let cloudPublishBusy = false;
  let pressmakeCloudPanel: CloudPublishPanel | null = null;

  function setProjectRemixAttribution(
    projectId: string,
    attribution: CloudRemixAttributionRecord,
  ): void {
    projectRemixAttributions.set(projectId, attribution);
  }

  function resolveSnapshotRemixAttribution(
    projectId: string,
    snap: NonNullable<typeof projectState.snapshot>,
    managed: (typeof projectState.managedProjects)[number] | undefined,
  ): CloudRemixAttributionRecord | null {
    const cached = projectRemixAttributions.get(projectId);
    if (cached) return cached;
    const rawCandidates: unknown[] = [
      (snap as unknown as Record<string, unknown>).remixAttribution,
      (snap.project as unknown as Record<string, unknown>).remixAttribution,
      (managed as unknown as Record<string, unknown> | undefined)?.remixAttribution,
    ];
    for (const raw of rawCandidates) {
      if (!raw) continue;
      const checked = validateRemixAttributionRecord(raw);
      if (checked.ok) return checked.value;
    }
    return null;
  }

  function getShipCheckStateForCloudTarget(
    target: CloudPublishTargetInfo,
  ): CloudShipCheckState | null {
    if (!target.revision) return null;
    const revKey = `${target.projectSessionId}:${target.revision}`;
    const digestHex = target.artifactDigestHex?.trim().toLowerCase();
    if (fullShipCheckBusy && shipCheckOwnerKey === revKey) {
      return {
        revKey,
        status: "running",
        message: "正在运行发布前全量体检…",
        ...(digestHex ? { artifactDigestHex: digestHex } : {}),
      };
    }
    const tracked = shipCheckStateByKey.get(revKey);
    const trackedMatchesDigest = Boolean(digestHex && tracked?.artifactDigestHex === digestHex);
    if (shipCheckVerifiedKeys.has(revKey) && trackedMatchesDigest) {
      return {
        revKey,
        status: "passed",
        message: "已通过双视口发布体检，可直接在线分享",
        ...(digestHex ? { artifactDigestHex: digestHex } : {}),
      };
    }
    const cachedFail = shipCheckFailureMessages.get(revKey);
    if (cachedFail && trackedMatchesDigest) {
      const reasons = shipCheckFailureReasons.get(revKey);
      return {
        revKey,
        status: "failed",
        message: cachedFail,
        ...(digestHex ? { artifactDigestHex: digestHex } : {}),
        ...(reasons && reasons.length > 0 ? { reasons } : {}),
      };
    }
    if (tracked && tracked.revKey === revKey && trackedMatchesDigest) {
      return tracked;
    }

    const snap = projectState.snapshot;
    if (!snap || snap.projectSessionId !== target.projectSessionId ||
        !digestHex || getLedgerDigest(target.projectSessionId, target.revision) !== digestHex) {
      return {
        revKey,
        status: "needs_check",
        message: "当前版本尚未完成发布前全量体检，建议先运行检查后再公开发布",
      };
    }
    const revRecord = snap.revisions.find((r) => r.revision === target.revision);
    const revVerificationLevel = (revRecord as { verificationLevel?: string } | undefined)?.verificationLevel
      ?.trim()
      .toLowerCase();
    if (revVerificationLevel === "failed") {
      return { revKey, status: "failed", message: formatShipCheckFailMessage(), artifactDigestHex: digestHex };
    }
    const localFastTrack = Boolean(
      revRecord?.needsFullShipCheck ||
        revRecord?.verificationTrack === "fast_tweak" ||
        revVerificationLevel === "boot_smoke_only",
    );
    if (localFastTrack) {
      return {
        revKey,
        status: "needs_check",
        message: "当前版本经快轨微调生成（仅快速冒烟检查，建议发布前全量体检）",
        artifactDigestHex: digestHex,
      };
    }
    const hasConfirmedFullEvidence =
      ((revVerificationLevel === "gameplay_verified" || revVerificationLevel === "full") &&
        !revRecord?.needsFullShipCheck) ||
      (revRecord?.verificationTrack === "full_gate" &&
        !revRecord?.needsFullShipCheck &&
        revVerificationLevel !== "failed" &&
        revVerificationLevel !== "boot_smoke_only");
    if (hasConfirmedFullEvidence) {
      return {
        revKey,
        status: "passed",
        message: "已通过双视口发布体检，可直接在线分享",
        ...(digestHex ? { artifactDigestHex: digestHex } : {}),
      };
    }
    return {
      revKey,
      status: "needs_check",
      message: "当前版本尚未完成发布前全量体检，建议先运行检查后再公开发布",
      ...(digestHex ? { artifactDigestHex: digestHex } : {}),
    };
  }

  function hasUnsavedLiveDraftFallback(): boolean {
    if (state.tuning.dirtyKeys.size > 0) return true;
    if (context.tuning && Object.keys(context.tuning.getDirtyPatch()).length > 0) return true;
    if (context.creatorSession?.hasDirtyDraft?.()) return true;
    if (context.creatorSession?.hasEntityOverlayChanges?.()) return true;
    return false;
  }

  function evaluateRawSharedStageTarget(): SharedStageTargetEvaluation {
    const allowDeveloperExplicitRevision = !isCreatorUiMode();
    if (typeof context.preview.evaluateSealedStageTarget === "function") {
      return context.preview.evaluateSealedStageTarget({ allowDeveloperExplicitRevision });
    }
    const snap = projectState.snapshot;
    const canBootstrapV1 = Boolean(
      snap &&
        snap.project.engineId !== "godot-4" &&
        (typeof context.projects.runBackgroundV1Bootstrap === "function" ||
          typeof desktop.ensureV1Bootstrapped === "function"),
    );
    return evaluateSealedStageTargetSnapshot({
      snapshot: snap,
      projectSwitching: projectState.projectSwitching,
      isSyncPending: Boolean(snap && shell.isSyncPendingSnapshot(snap)),
      isAnyWriteRunning: shell.isAnyWriteRunning(),
      abState: stage.getAbState(),
      mountedPreview: stage.getCurrentPreview(),
      hasDraftRequest: false,
      creatorSessionDegraded: Boolean(context.creatorSession?.getRecoveryState?.().degraded),
      hasUnsavedLiveDraft: hasUnsavedLiveDraftFallback(),
      aiPreviewPending: state.stage.aiPreviewPending,
      canBootstrapV1,
      allowDeveloperExplicitRevision,
    });
  }

  function evaluateCloudStageGuard(): CloudStageGuardEvaluation {
    const snap = projectState.snapshot;
    const servingProfile = (snap?.project as { servingProfile?: string } | undefined)?.servingProfile;
    if (snap && !projectState.projectSwitching) {
      const support = isCloudEngineSupported({
        engineId: snap.project.engineId,
        ...(servingProfile ? { servingProfile } : {}),
      });
      if (!support.supported) {
        const detail = support.reason === "godot"
          ? t("pmCloud.preflight.godotUnsupported")
          : support.reason === "profile"
            ? t("pmCloud.preflight.profileUnsupported", { profile: servingProfile ?? "" })
            : t("pmCloud.preflight.engineUnsupported", { engine: snap.project.engineId });
        return {
          kind: "blocked",
          reason: "unsupported_engine",
          tone: "warn",
          title: detail,
          description: detail,
          revision: snap.pointers.previewRev,
          action: { id: "open-export-fallback", label: t("pmCloud.preflight.openExportFallback") },
        };
      }
    }
    const evaluated = evaluateRawSharedStageTarget();
    if (evaluated.kind === "ready") {
      if (!snap) {
        return {
          kind: "blocked",
          reason: "no_project",
          tone: "warn",
          title: t("pmCloud.preflight.noRevision"),
          description: t("pmCloud.preflight.noRevision"),
          revision: null,
        };
      }
      const managed = projectState.managedProjects.find((p) => p.projectId === evaluated.target.projectId);
      const revRecord = snap.revisions.find((r) => r.revision === evaluated.target.revision);
      const remixAttribution = resolveSnapshotRemixAttribution(evaluated.target.projectId, snap, managed);
      return {
        kind: "ready",
        target: {
          projectId: evaluated.target.projectId,
          projectSessionId: evaluated.target.projectSessionId,
          projectName: snap.project.name,
          revision: evaluated.target.revision,
          casVersion: evaluated.target.casVersion,
          engineId: snap.project.engineId,
          ...(servingProfile ? { servingProfile } : {}),
          artifactDigestHex: evaluated.target.artifactDigestHex,
          artifactDigestLabel: evaluated.target.artifactDigestLabel,
          ...(managed?.coverDataUrl ? { hasCover: true, coverDataUrl: managed.coverDataUrl } : {}),
          abSide: evaluated.target.abSide,
          needsFullShipCheck: Boolean(revRecord?.needsFullShipCheck),
          ...(remixAttribution ? { remixAttribution } : {}),
        },
      };
    }

    if (evaluated.kind === "no_project" || !snap) {
      return {
        kind: "blocked",
        reason: "no_project",
        tone: "warn",
        title: t("pmCloud.preflight.noRevision"),
        description: t("pmCloud.preflight.noRevision"),
        revision: null,
      };
    }
    if (evaluated.kind === "project_switching") {
      return {
        kind: "blocked",
        reason: "project_switching",
        tone: "info",
        title: t("pmCloud.guard.switchingTitle"),
        description: t("pmCloud.guard.switchingDesc"),
        revision: evaluated.revision,
        action: { id: "retry-check", label: t("pmCloud.guard.retryCheckBtn") },
      };
    }
    if (evaluated.kind === "needs_repair") {
      return {
        kind: "blocked",
        reason: "needs_repair",
        tone: "error",
        title: t("pmCloud.guard.needsRepairTitle"),
        description: t("pmCloud.guard.needsRepairDesc"),
        revision: evaluated.revision,
        action: { id: "reopen-sync", label: t("pmCloud.guard.reopenSyncBtn") },
      };
    }
    if (evaluated.kind === "sync_pending") {
      return {
        kind: "blocked",
        reason: "sync_pending",
        tone: "warn",
        title: t("pmCloud.guard.syncPendingTitle"),
        description: t("pmCloud.guard.syncPendingDesc"),
        revision: evaluated.revision,
        action: { id: "reopen-sync", label: t("pmCloud.guard.reopenSyncBtn") },
      };
    }
    if (evaluated.kind === "busy") {
      return {
        kind: "blocked",
        reason: "busy",
        tone: "info",
        title: t("pmCloud.guard.busyTitle"),
        description: t("pmCloud.guard.busyDesc"),
        revision: evaluated.revision,
        action: { id: "retry-check", label: t("pmCloud.guard.retryCheckBtn") },
      };
    }
    if (evaluated.kind === "ab_compare") {
      const abState = evaluated.abState ?? { revA: 1, revB: 2, showing: "A" as const };
      const showingRev = abState.showing === "A" ? abState.revA : abState.revB;
      return {
        kind: "blocked",
        reason: "ab_compare",
        tone: "warn",
        title: t("pmCloud.guard.abTitle"),
        description: t("pmCloud.guard.abDesc", {
          revA: abState.revA,
          revB: abState.revB,
          side: abState.showing,
          showingRev,
        }),
        revision: showingRev,
        action: { id: "exit-ab", label: t("pmCloud.guard.exitAbBtn") },
      };
    }
    if (evaluated.kind === "historical_revision") {
      const rev = evaluated.revision ?? 1;
      const mountedRev = evaluated.mountedRevision ?? rev;
      return {
        kind: "blocked",
        reason: "historical_revision",
        tone: "warn",
        title: t("pmCloud.guard.historicalTitle", { mountedRev }),
        description: t("pmCloud.guard.historicalDesc", { mountedRev, rev }),
        revision: rev,
        action: { id: "mount-latest", label: t("pmCloud.guard.switchLatestBtn", { rev }) },
      };
    }
    if (evaluated.kind === "unsealed_draft_preview") {
      return {
        kind: "blocked",
        reason: "unsealed_draft_preview",
        tone: "warn",
        title: t("pmCloud.guard.draftPreviewTitle"),
        description: t("pmCloud.guard.draftPreviewDesc"),
        revision: evaluated.revision,
        action: { id: "exit-draft-preview", label: t("pmCloud.guard.exitDraftBtn") },
      };
    }
    if (evaluated.kind === "creator_session_degraded") {
      return {
        kind: "blocked",
        reason: "creator_session_degraded",
        tone: "warn",
        title: t("pmCloud.guard.degradedSessionTitle"),
        description: t("pmCloud.guard.degradedSessionDesc"),
        revision: evaluated.revision,
        action: { id: "reopen-sync", label: t("pmCloud.guard.reopenSyncBtn") },
      };
    }
    if (evaluated.kind === "dirty_draft") {
      const baseRev = evaluated.revision;
      const nextRev = evaluated.nextRevision ?? Math.max(0, ...snap.revisions.map((r) => r.revision)) + 1;
      return {
        kind: "blocked",
        reason: "dirty_draft",
        tone: "warn",
        title:
          baseRev !== null
            ? t("pmCloud.guard.dirtyTitle", { rev: baseRev })
            : t("pmCloud.guard.dirtyTitleNoBase"),
        description:
          baseRev !== null
            ? t("pmCloud.guard.dirtyDesc", { rev: baseRev, nextRev })
            : t("pmCloud.guard.dirtyDescNoBase", { nextRev }),
        revision: baseRev,
        nextRevision: nextRev,
        action: { id: "save-and-publish", label: t("pmCloud.guard.saveAndPublishBtn") },
      };
    }
    if (evaluated.kind === "blank_project") {
      return {
        kind: "blocked",
        reason: "blank_project",
        tone: "info",
        title: t("pmCloud.guard.blankTitle"),
        description: t("pmCloud.guard.blankDesc"),
        revision: null,
        action: { id: "return-to-creation", label: t("pmCloud.guard.createFirstVersionBtn") },
      };
    }
    if (evaluated.kind === "preset_demo") {
      return {
        kind: "blocked",
        reason: "preset_demo",
        tone: "warn",
        title: t("pmCloud.guard.presetTitle"),
        description: t("pmCloud.guard.presetDesc"),
        revision: null,
        ...(evaluated.canBootstrapV1
          ? { action: { id: "verify-v1", label: t("pmCloud.guard.verifyV1Btn") } }
          : {}),
      };
    }
    if (evaluated.kind === "ai_preview_pending") {
      const rev = evaluated.revision ?? 1;
      return {
        kind: "blocked",
        reason: "ai_preview_pending",
        tone: "info",
        title: t("pmCloud.guard.aiPendingTitle", { rev }),
        description: t("pmCloud.guard.aiPendingDesc", { rev }),
        revision: rev,
        action: { id: "mount-latest", label: t("pmCloud.guard.switchLatestBtn", { rev }) },
      };
    }
    if (evaluated.kind === "mount_mismatch") {
      const rev = evaluated.revision ?? 1;
      const currentDesc = evaluated.mountedIsPrebuiltSample
        ? t("pmCloud.guard.sampleLabel")
        : evaluated.mountedRevision
          ? `v${evaluated.mountedRevision}`
          : t("pmCloud.guard.unmountedLabel");
      return {
        kind: "blocked",
        reason: "mount_mismatch",
        tone: "info",
        title: t("pmCloud.guard.mountMismatchTitle", { rev }),
        description: t("pmCloud.guard.mountMismatchDesc", { rev, current: currentDesc }),
        revision: rev,
        action: { id: "mount-latest", label: t("pmCloud.guard.mountLatestBtn", { rev }) },
      };
    }
    const rev = evaluated.revision ?? 1;
    return {
      kind: "blocked",
      reason: "digest_mismatch",
      tone: "error",
      title: t("pmCloud.guard.digestMismatchTitle", { rev }),
      description: t("pmCloud.guard.digestMismatchDesc", { rev }),
      revision: rev,
      action: { id: "mount-latest", label: t("pmCloud.guard.remountBtn", { rev }) },
    };
  }

  function getCloudPublishTargetInfo(): CloudPublishTargetInfo | null {
    const guard = evaluateCloudStageGuard();
    return guard.kind === "ready" ? guard.target : null;
  }

  async function prepareBeforeCloudPublish(
    expectedTarget?: CloudPublishTargetInfo | null,
  ): Promise<CloudPrepareBeforePublishResult> {
    const sessionId = expectedTarget?.projectSessionId ?? projectState.snapshot?.projectSessionId;
    await context.creatorSession?.flushPendingEdits();
    if (sessionId) {
      const refreshed = await context.projects.refreshSnapshot(sessionId, { skipWhileSwitching: true });
      if (!refreshed) return { ok: false, reason: t("pmCloud.guard.snapshotUnavailable") };
    }
    await context.creatorSession?.flushPendingEdits();
    const guard = evaluateCloudStageGuard();
    if (guard.kind !== "ready") {
      return { ok: false, guard, reason: guard.description };
    }
    if (expectedTarget && !isSameCloudPublishTarget(guard.target, expectedTarget)) {
      return { ok: false, guard, reason: t("pmCloud.quick.targetChanged") };
    }
    return { ok: true, target: guard.target, guard };
  }

  async function ensureShipCheckReadinessForCloudTarget(
    cloudTarget: CloudPublishTargetInfo,
  ): Promise<CloudShipCheckState | null> {
    if (typeof desktop.getShareSummary === "function") {
      const current = beginExportRequest("shareSummary");
      try {
        const summary = await desktop.getShareSummary({
          projectId: cloudTarget.projectId,
          projectSessionId: cloudTarget.projectSessionId,
          revision: cloudTarget.revision,
        });
        if (!current() || summary.revision !== cloudTarget.revision ||
            !isSameCloudPublishTarget(getCloudPublishTargetInfo(), cloudTarget)) {
          return null;
        }
        applyShareSummaryReadiness(
          {
            projectSessionId: cloudTarget.projectSessionId,
            revision: cloudTarget.revision,
            ...(cloudTarget.artifactDigestHex ? { artifactDigestHex: cloudTarget.artifactDigestHex } : {}),
          },
          summary,
        );
      } catch {
        return null;
      }
    }
    return getShipCheckStateForCloudTarget(cloudTarget);
  }

  async function handleCloudStageGuardAction(
    actionId: CloudStageGuardActionId,
    _guard: CloudStageGuardBlocked,
  ): Promise<CloudStageGuardActionResult> {
    const snap = projectState.snapshot;
    if (!snap) return { ok: false };
    const origSessionId = snap.projectSessionId;

    if (actionId === "save-and-publish") {
      if (typeof context.tuning?.handleSaveTuning !== "function") {
        return { ok: false, errorMessage: t("pmCloud.guard.saveFailed", { reason: "当前宿主暂不支持保存修改" }) };
      }
      const expectedCasVersion = snap.pointers.casVersion + 1;
      const nextRev = Math.max(0, ...snap.revisions.map((r) => r.revision)) + 1;
      let receipt;
      try {
        receipt = await context.tuning.handleSaveTuning();
      } catch (err) {
        return {
          ok: false,
          errorMessage: t("pmCloud.guard.saveFailed", {
            reason: err instanceof Error ? err.message : String(err),
          }),
        };
      }
      if (
        !dom.cloudPublishModal.classList.contains("open") ||
        projectState.projectSwitching ||
        projectState.snapshot?.projectSessionId !== origSessionId
      ) {
        return { ok: false };
      }
      if (receipt.status === "committed" && receipt.revision !== null) {
        const latestSnap = projectState.snapshot;
        if (
          !latestSnap ||
          receipt.projectSessionId !== origSessionId ||
          receipt.revision !== nextRev ||
          latestSnap.pointers.previewRev !== receipt.revision ||
          receipt.casVersion !== expectedCasVersion ||
          latestSnap.pointers.casVersion !== receipt.casVersion ||
          shell.isSyncPendingSnapshot(latestSnap)
        ) {
          return {
            ok: false,
            guard: evaluateCloudStageGuard(),
            errorMessage: t("pmCloud.quick.targetChanged"),
          };
        }
        const postSaveGuard = evaluateCloudStageGuard();
        if (postSaveGuard.kind !== "ready") {
          return {
            ok: false,
            guard: postSaveGuard,
            errorMessage: postSaveGuard.description,
          };
        }
        if (
          !receipt.mountedPreview ||
          stage.getCurrentPreview() !== receipt.mountedPreview ||
          !isValidFullSha256Hex(receipt.artifactDigestHex) ||
          postSaveGuard.target.artifactDigestHex !== receipt.artifactDigestHex.toLowerCase() ||
          postSaveGuard.target.artifactDigestLabel !== receipt.artifactDigestLabel
        ) {
          return {
            ok: false,
            guard: postSaveGuard,
            errorMessage: t("pmCloud.guard.digestMismatchDesc", { rev: receipt.revision }),
          };
        }
        const exportTarget = getExportTarget();
        renderConfirmedTargetMeta(dom.cloudPublishTargetMeta, exportTarget, "cloud.noRevision");
        refreshExportShipReadiness(exportTarget);
        return {
          ok: true,
          target: postSaveGuard.target,
          guard: postSaveGuard,
          continuePublish: true,
        };
      }
      if (receipt.status === "cancelled") {
        return { ok: false, errorMessage: t("pmCloud.guard.saveCanceled") };
      }
      if (receipt.status === "sync_pending") {
        return {
          ok: false,
          guard: evaluateCloudStageGuard(),
          errorMessage: t("pmCloud.guard.syncPendingDesc"),
        };
      }
      if (receipt.status === "noop" || receipt.status === "superseded") {
        return {
          ok: false,
          guard: evaluateCloudStageGuard(),
          errorMessage: receipt.reason || t("pmCloud.quick.targetChanged"),
        };
      }
      return {
        ok: false,
        errorMessage: t("pmCloud.guard.saveFailed", { reason: receipt.reason ?? "试玩门禁未通过" }),
      };
    }

    if (actionId === "return-to-creation") {
      closeCloudPublishModal();
      dom.composerInput.focus();
      return { ok: false };
    } else if (actionId === "exit-ab") {
      await context.preview.exitAbCompare?.();
    } else if (actionId === "exit-draft-preview") {
      await context.preview.stopDraftPreview?.();
    } else if (actionId === "reopen-sync") {
      closeCloudPublishModal();
      if (typeof context.projects.openProjectByPath === "function") {
        void context.projects.openProjectByPath(snap.workspaceDir);
      }
      return { ok: false };
    } else if (actionId === "verify-v1") {
      if (typeof context.projects.runBackgroundV1Bootstrap === "function") {
        await context.projects.runBackgroundV1Bootstrap(snap);
      } else if (typeof desktop.ensureV1Bootstrapped === "function") {
        await desktop.ensureV1Bootstrapped({
          projectId: snap.project.projectId,
          projectSessionId: origSessionId,
        });
        await context.projects.refreshSnapshot(origSessionId);
      }
      if (
        !projectState.projectSwitching &&
        projectState.snapshot?.projectSessionId === origSessionId &&
        projectState.snapshot.pointers.previewRev !== null
      ) {
        const afterBootstrap = evaluateCloudStageGuard();
        if (afterBootstrap.kind === "blocked" && afterBootstrap.reason === "mount_mismatch") {
          shell.setActiveTab("game");
          await context.preview.mountPreviewRevision?.({
            projectSessionId: origSessionId,
            revision: projectState.snapshot.pointers.previewRev,
            captureFreeze: true,
          });
        }
      }
    } else if (actionId === "mount-latest") {
      if (snap.pointers.previewRev === null) return { ok: false };
      if (state.stage.aiPreviewPending) {
        await context.preview.playLatestAiRevision?.(snap);
      } else {
        shell.setActiveTab("game");
        await context.projects.refreshSnapshot?.(origSessionId);
        if (projectState.projectSwitching || projectState.snapshot?.projectSessionId !== origSessionId) {
          return { ok: false };
        }
        const latestRev = projectState.snapshot?.pointers.previewRev ?? snap.pointers.previewRev;
        await context.preview.mountPreviewRevision?.({
          projectSessionId: origSessionId,
          revision: latestRev,
          captureFreeze: true,
        });
      }
    } else if (actionId === "retry-check") {
      await context.creatorSession?.flushPendingEdits();
      await context.projects.refreshSnapshot?.(origSessionId, { skipWhileSwitching: true }).catch(() => null);
    }

    if (projectState.projectSwitching || projectState.snapshot?.projectSessionId !== origSessionId) {
      return { ok: false };
    }
    const exportTarget = getExportTarget();
    renderConfirmedTargetMeta(dom.cloudPublishTargetMeta, exportTarget, "cloud.noRevision");
    refreshExportShipReadiness(exportTarget);
    const nextGuard = evaluateCloudStageGuard();
    return {
      ok: nextGuard.kind === "ready",
      ...(nextGuard.kind === "ready" ? { target: nextGuard.target } : {}),
      guard: nextGuard,
    };
  }

  function ensurePressMakeCloudPanel(): CloudPublishPanel | null {
    if (pressmakeCloudPanel) return pressmakeCloudPanel;
    if (typeof document === "undefined") return null;
    const container = document.getElementById("pressmake-cloud-publish-root");
    if (!container) return null;
    pressmakeCloudPanel = createCloudPublishPanel({
      container,
      modeBar: document.getElementById("cloud-publish-mode-bar"),
      legacyHost: document.getElementById("cloud-publish-legacy-host"),
      legacyFooterElements: [dom.btnCloudPublishRun, dom.cloudPublishStatus],
      bridge: desktop,
      getTarget: getCloudPublishTargetInfo,
      getProjectScope: () => {
        const snap = projectState.snapshot;
        return snap ? { projectId: snap.project.projectId, projectSessionId: snap.projectSessionId } : null;
      },
      t,
      formatBytes,
      formatQrSvgDataUrl,
      copyText: (text, label) => shell.copyTextWithToast(text, label),
      openExternalUrl: (url) => {
        if (typeof desktop.openExternalUrl === "function") {
          void desktop.openExternalUrl({ url });
        } else {
          void shell.copyTextWithToast(url, t("pmCloud.result.playUrlLabel"));
        }
      },
      showToast: (msg, ms) => shell.showToast(msg, ms),
      onOpenLanShare: () => {
        closeCloudPublishModal();
        openUnifiedLanPreview();
      },
      onOpenExportFallback: () => {
        closeCloudPublishModal();
        openExportFactoryModal();
      },
      onCaptureCover: () => {
        closeCloudPublishModal();
        dom.btnCaptureCover?.click();
      },
      ...(typeof desktop.cloudSaveCloudCover === "function"
        ? {
            onCaptureCleanCover: async (cloudTarget: CloudPublishTargetInfo) => {
              const mountedPreview = stage.getCurrentPreview();
              const mountGeneration = stage.getMountGeneration();
              const assertCurrentPreview = () => {
                const selected = getExportTarget();
                if (!mountedPreview || mountedPreview.isDraft ||
                    mountedPreview.projectSessionId !== cloudTarget.projectSessionId ||
                    mountedPreview.revision !== cloudTarget.revision ||
                    stage.getMountGeneration() !== mountGeneration || stage.getCurrentPreview() !== mountedPreview ||
                    selected?.scope.projectSessionId !== cloudTarget.projectSessionId || selected.revision !== cloudTarget.revision) {
                  throw new Error("The preview changed before the cloud cover could be saved");
                }
              };
              assertCurrentPreview();
              const saved = await captureCleanCloudCover({
                projectId: cloudTarget.projectId,
                projectSessionId: cloudTarget.projectSessionId,
                stageFrameBox: dom.stageFrameBox,
                iframe: dom.stageFrame,
                previewOrigin: mountedPreview?.origin ?? null,
                occludingElement: dom.cloudPublishModal,
                captureStageFrame: (req) => {
                  assertCurrentPreview();
                  return desktop.captureStageFrame(req);
                },
                saveCloudCover: (req) => {
                  assertCurrentPreview();
                  return desktop.cloudSaveCloudCover!(req);
                },
              });
              void context.projects.refreshManagedProjects?.();
              return saved;
            },
          }
        : {}),
      getShipCheckState: (cloudTarget) => getShipCheckStateForCloudTarget(cloudTarget),
      onEnsureShipCheckReadiness: (cloudTarget) => ensureShipCheckReadinessForCloudTarget(cloudTarget),
      getStageGuard: () => evaluateCloudStageGuard(),
      onPrepareBeforePublish: (expectedTarget) => prepareBeforeCloudPublish(expectedTarget),
      onStageGuardAction: (actionId, guard) => handleCloudStageGuardAction(actionId, guard),
      isModalOpen: () => dom.cloudPublishModal.classList.contains("open"),
      onRunFullShipCheck: async (cloudTarget) => {
        const guard = evaluateCloudStageGuard();
        const snap = projectState.snapshot;
        if (!snap || guard.kind !== "ready" ||
            !isSameCloudPublishTarget(guard.target, cloudTarget)) return false;
        return handleRunFullShipVerification({
          scope: { projectId: guard.target.projectId, projectSessionId: guard.target.projectSessionId },
          revision: guard.target.revision,
          casVersion: guard.target.casVersion ?? snap.pointers.casVersion,
          label: guard.target.abSide ? `${guard.target.abSide} 侧 · v${guard.target.revision}` : `v${guard.target.revision}`,
          projectName: guard.target.projectName,
          abSide: guard.target.abSide ?? null,
          engineId: guard.target.engineId,
          slug:
            guard.target.projectName
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-+|-+$/g, "") || "pressmake-game",
        }, cloudTarget.artifactDigestHex);
      },
      onModeChange: () => {
        refreshExportShipReadiness(getExportTarget());
      },
      onPublished: (result, target) => {
        if (projectState.snapshot?.projectSessionId === target.projectSessionId) {
          context.stream.addNote(
            "agent",
            t("pmCloud.result.publishedToast"),
            { subtext: result.projectUrl ?? result.release.projectUrl ?? result.release.playUrl },
          );
          void context.projects.refreshSnapshot(target.projectSessionId);
        }
      },
    });
    return pressmakeCloudPanel;
  }

  function createCheckRow(
    status: "pass" | "warn" | "fail",
    label: string,
    message: string,
    translation?: { key: I18nKey; params?: I18nParams },
  ): HTMLDivElement {
    const row = document.createElement("div");
    row.className = "export-check-row";
    const badge = document.createElement("span");
    badge.className = `export-check-badge is-${status}`;
    badge.textContent = label;
    const msg = document.createElement("span");
    msg.className = "export-check-msg";
    if (translation) localizedText(msg, translation.key, translation.params);
    else msg.textContent = message;
    row.append(badge, msg);
    return row;
  }

  function renderExportFactoryProfileMeta(): void {
    const creatorMode = isCreatorUiMode();
    const selectedId = exportTargetSelect.value;
    const groupedSelection = groupedExtensionSelection === selectedId;
    for (const option of exportTargetSelect.querySelectorAll?.<HTMLOptionElement>("option") ?? []) {
      const profile = exportProfiles.get(option.value);
      if (!profile || !isExportTargetId(option.value)) continue;
      const hidden = creatorMode && profile.surfaceTier !== "core_web" && !(groupedSelection && option.value === selectedId);
      option.hidden = hidden;
      option.disabled = hidden;
      localizedText(option, `export.option.${option.value}`, {
        format: profile.format,
        maxBytes: formatBytes(profile.maxBytes).replace(/\.0 ([A-Z]+)$/, " $1"),
      });
    }
    if (adExportOptions) adExportOptions.hidden = !adExportOptions.querySelector("option:not([hidden])");
    if (creatorMode && !groupedSelection && !isCoreExportProfile(selectedId)) {
      exportTargetSelect.value = "itch-zip";
    }
    exportTargetSelect.disabled = exportFactoryBusy;
    const targetId = exportTargetSelect.value || (creatorMode ? "itch-zip" : DEFAULT_EXPORT_PROFILE.id);
    const profile: ExportTargetProfileItem = exportProfiles.get(targetId) ?? DEFAULT_EXPORT_PROFILE;
    const target = getExportTarget();
    const engineId = target?.engineId;
    const incompatibleEngine = engineId !== undefined && profile.supportedEngines?.includes(engineId) === false;

    dom.exportFactoryFormatBadge.textContent = `${profile.format.toUpperCase()} · ≤ ${formatBytes(profile.maxBytes)}`;
    const description = document.createElement("span");
    if (isExportTargetId(targetId)) {
      localizedText(description, `export.profile.${targetId}` as I18nKey);
    } else {
      description.textContent = profile.description ?? profile.label;
    }
    dom.exportFactoryProfileMeta.replaceChildren(description);
    if (!isCoreExportProfile(targetId)) {
      const label = document.createElement("span");
      localizedText(label, "export.extensionUnverified");
      dom.exportFactoryProfileMeta.appendChild(label);
    }
    if (incompatibleEngine) {
      const hint = document.createElement("span");
      localizedText(hint, engineId === "godot-4" ? "export.godotIncompatible" : "export.engineIncompatible");
      dom.exportFactoryProfileMeta.appendChild(hint);
    }
    dom.btnExportFactoryRun.disabled = exportFactoryBusy || !target?.revision || incompatibleEngine;
  }

  function isCoreExportProfile(targetId: string): boolean {
    return exportProfiles.get(targetId)?.surfaceTier === "core_web";
  }

  function renderGodotDesktopSection(): void {
    const target = getExportTarget();
    const isGodot = target?.engineId === "godot-4";
    const showGodotSection = isGodot || Boolean(context.settings.isGodotSurfaceVisible?.());
    dom.exportFactoryGodotSection?.classList.toggle("hidden", !showGodotSection);
    const enabled = isGodot && Boolean(target?.revision) && !exportFactoryBusy;
    localizedText(dom.godotDesktopAvailBadge, isGodot ? "export.godotReady" : "export.godotOnly");
    localizedText(dom.godotDesktopHint, isGodot ? "export.godotHint" : "export.godotOtherHint");
    dom.selGodotDesktopPlatform.disabled = !isGodot || exportFactoryBusy;
    dom.selGodotDesktopArch.disabled = !isGodot || exportFactoryBusy;
    dom.inpGodotDesktopAppName.disabled = !isGodot || exportFactoryBusy;
    dom.inpGodotDesktopBundleId.disabled = !isGodot || exportFactoryBusy;
    dom.btnCheckGodotDesktopTpl.disabled = !isGodot || exportFactoryBusy;
    dom.btnExportGodotDesktop.disabled = !enabled;
  }

  async function refreshExportTargetProfiles(): Promise<void> {
    if (typeof desktop.listExportTargetProfiles !== "function") return;
    const current = beginExportRequest("factory");
    try {
      const raw = (await desktop.listExportTargetProfiles()) as unknown;
      if (!current()) return;
      const list = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object"
          ? Object.values(raw as Record<string, unknown>)
          : [];
      for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        const item = entry as Partial<ExportTargetProfileItem>;
        if (!item.id || !item.label || (item.format !== "html" && item.format !== "zip")) continue;
        const existing = exportProfiles.get(item.id);
        exportProfiles.set(item.id, {
          ...existing,
          id: item.id,
          label: item.label,
          category: item.category ?? existing?.category ?? "platform",
          format: item.format,
          maxBytes: typeof item.maxBytes === "number" ? item.maxBytes : existing?.maxBytes ?? DEFAULT_EXPORT_PROFILE.maxBytes,
          ...(item.description ? { description: item.description } : {}),
          ...(item.outputKind === "scaffold" ? { outputKind: item.outputKind } : {}),
          ...(item.surfaceTier ? { surfaceTier: item.surfaceTier } : {}),
          ...(item.maturity ? { maturity: item.maturity } : {}),
          ...(Array.isArray(item.supportedEngines) ? { supportedEngines: item.supportedEngines } : {}),
        });
      }
      renderExportFactoryProfileMeta();
    } catch {
      // Keep fallback metadata if desktop bridge fails
    }
  }

  function openExportFactoryModal(): void {
    dom.exportPopover.classList.remove("open");
    groupedExtensionSelection = null;
    const target = getExportTarget();
    const snap = projectState.snapshot;
    renderConfirmedTargetMeta(dom.exportFactoryTargetMeta, target, "export.noRevision");
    if (snap) {
      dom.selExportFactoryOrientation.value = isPortraitSkeleton(projectState.engineCatalog, snap.project.skeletonId) ? "portrait" : "landscape";
      if (!dom.inpGodotDesktopAppName.value.trim()) {
        dom.inpGodotDesktopAppName.value = snap.project.name;
      }
      if (snap.project.engineId === "godot-4") {
        const current = exportProfiles.get(exportTargetSelect.value);
        if (!current?.supportedEngines?.includes(snap.project.engineId)) {
          exportTargetSelect.value = "desktop-launcher-zip";
        }
      }
    }
    localizedText(dom.exportFactoryStatus);
    dom.exportFactoryChecks.replaceChildren();
    dom.godotDesktopTplStatus.replaceChildren();
    renderExportFactoryProfileMeta();
    renderGodotDesktopSection();
    dom.exportFactoryModal.classList.add("open");
    dom.exportFactoryModal.setAttribute("aria-hidden", "false");
    const legacyDetails =
      typeof document !== "undefined"
        ? (document.getElementById("export-factory-legacy-config") as HTMLDetailsElement | null)
        : null;
    if (legacyDetails) legacyDetails.open = false;
    const extensionDetails = document.getElementById("export-extensions-details") as HTMLDetailsElement | null;
    if (extensionDetails) extensionDetails.open = false;
    qualificationKey = null;
    refreshStudioUxPublishSurfaces(target);
    void refreshExportTargetProfiles();
  }

  function closeExportFactoryModal(): void {
    requests.factory++;
    exportFactoryBusy = false;
    dom.exportFactoryModal.classList.remove("open");
    dom.exportFactoryModal.setAttribute("aria-hidden", "true");
  }

  async function handleExportFactoryRun(): Promise<void> {
    if (exportFactoryBusy) return;
    const target = getExportTarget();
    if (!target?.revision) {
      shell.showToast(t("export.noRevision"));
      return;
    }
    if (typeof desktop.exportTargetPackage !== "function") {
      shell.showToast(t("export.unavailable"), 3600);
      return;
    }
    const selectedId = dom.selExportFactoryTarget.value || DEFAULT_EXPORT_PROFILE.id;
    const allowGroupedExtension = groupedExtensionSelection === selectedId;
    const targetId = isCreatorUiMode() && !isCoreExportProfile(selectedId) && !allowGroupedExtension ? "itch-zip" : selectedId;
    const profile = exportProfiles.get(targetId) ?? DEFAULT_EXPORT_PROFILE;
    const ctaCheck = validatePlayableCtaUrlInput(dom.inpExportFactoryCta.value);
    if (!ctaCheck.ok) {
      shell.showToast(t("export.invalidCta"), 3600);
      return;
    }
    const ext = profile.format === "html" ? "html" : "zip";
    const defaultName = `${target.slug}-v${target.revision}-${targetId}.${ext}`;
    const current = beginExportRequest("factory");
    const orientation = dom.selExportFactoryOrientation.value === "portrait" ? "portrait" : "landscape";
    const appId = dom.inpExportFactoryAppId.value.trim();
    const snap = projectState.snapshot;
    exportFactoryBusy = true;
    localizedText(dom.exportFactoryStatus, "export.packagingNow");
    renderExportFactoryProfileMeta();
    renderGodotDesktopSection();
    try {
      const picked =
        profile.format === "html"
          ? typeof desktop.pickExportHtmlPath === "function"
            ? await desktop.pickExportHtmlPath(defaultName)
            : { canceled: true as const }
          : await desktop.pickExportZipPath(defaultName);
      if (!current()) return;
      if (picked.canceled) {
        localizedText(dom.exportFactoryStatus);
        return;
      }
      const res = await desktop.exportTargetPackage({
        ...target.scope,
        revision: target.revision,
        targetId,
        outPath: picked.path,
        ...(snap?.project.name ? { title: snap.project.name } : {}),
        ...(ctaCheck.url ? { ctaUrl: ctaCheck.url } : {}),
        orientation,
        ...(appId ? { appId } : {}),
      });
      if (!current()) return;
      const nodes: HTMLElement[] = [];
      const banner = document.createElement("div");
      banner.className = "export-summary-banner";
      const headline = document.createElement("strong");
      const label = document.createElement("strong");
      localizedText(label, profile.outputKind ? "export.scaffold" : profile.maturity === "scaffold" || !isCoreExportProfile(targetId)
        ? "export.extensionUnverified" : res.compliant ? "export.pass" : "export.warn");
      headline.append(label, ` · ${profile.label} (${res.format.toUpperCase()})`);
      const stats = document.createElement("span");
      stats.className = "agent-muted";
      localizedText(stats, "export.stats", {
        bytes: formatBytes(res.bytes), compressed: formatBytes(res.gzipBytes),
        count: res.files.length, digest: res.sha256Hex.slice(0, 12),
      });
      const pathLine = document.createElement("span");
      pathLine.className = "agent-muted";
      localizedText(pathLine, "export.output", { path: res.outPath });
      banner.append(headline, stats, pathLine);
      nodes.push(banner);
      for (const chk of res.checks) {
        const badgeText = chk.status === "pass" ? "PASS" : chk.status === "warn" ? "WARN" : "FAIL";
        nodes.push(createCheckRow(chk.status, badgeText, chk.message,
          chk.id === "platform_scaffold" ? { key: "export.scaffoldCheck" } : undefined));
      }
      dom.exportFactoryChecks.replaceChildren(...nodes);
      localizedText(dom.exportFactoryStatus, res.checks.some((check) => check.status !== "pass") ? "export.completedWarn" : "export.completed");
      if (projectState.snapshot?.projectSessionId === target.scope.projectSessionId) {
        context.stream.addNote(
          "agent",
          `已通过多渠道导出工坊输出「${profile.label}」（v${target.revision}，${formatBytes(res.bytes)}，gzip ${formatBytes(res.gzipBytes)}）。`,
          { subtext: res.outPath },
        );
      }
      shell.showToast(t("export.done", { profile: profile.label }), 3600);
    } catch (err) {
      if (!current()) return;
      const msg = err instanceof Error ? err.message : String(err);
      localizedText(dom.exportFactoryStatus, "export.error", { error: msg });
      dom.exportFactoryChecks.replaceChildren(createCheckRow("fail", "ERROR", msg));
      shell.showToast(t("export.error", { error: msg }), 4200);
    } finally {
      if (current()) {
        exportFactoryBusy = false;
        renderExportFactoryProfileMeta();
        renderGodotDesktopSection();
      }
    }
  }

  async function handleCheckGodotDesktopTemplates(): Promise<void> {
    if (exportFactoryBusy) return;
    if (typeof desktop.checkGodotDesktopTemplates !== "function") {
      shell.showToast(t("export.godotUnsupportedCheck"), 3600);
      return;
    }
    const target = getExportTarget();
    if (!target?.revision || target.engineId !== "godot-4") return;
    const current = beginExportRequest("factory");
    const platform = dom.selGodotDesktopPlatform.value as GodotDesktopPlatform;
    const arch = dom.selGodotDesktopArch.value as GodotDesktopArch;
    dom.godotDesktopTplStatus.replaceChildren(createCheckRow("warn", "CHECK", "", { key: "export.godotChecking", params: { platform, arch } }));
    try {
      const res = await desktop.checkGodotDesktopTemplates({ ...target.scope, platform, arch });
      if (!current()) return;
      const rows: HTMLElement[] = [
        createCheckRow(
          res.ok ? "pass" : "fail",
          res.ok ? "READY" : "MISSING",
          "",
          {
            key: res.ok ? "export.godotTemplatesReady" : "export.godotTemplatesMissing",
            params: { platform: res.platform, arch: res.arch, detail: res.guidance ? ` · ${res.guidance}` : "" },
          },
        ),
      ];
      if (res.missingFiles?.length) {
        rows.push(createCheckRow("warn", "FILES", "", { key: "export.godotMissingFiles", params: { files: res.missingFiles.join(", ") } }));
      }
      if (res.downloadUrl && /^https:\/\//i.test(res.downloadUrl)) {
        const dlUrl = res.downloadUrl;
        const actWrap = document.createElement("div");
        actWrap.className = "export-summary-actions";
        const btnOpen = document.createElement("button");
        btnOpen.type = "button";
        btnOpen.className = "outline-btn";
        localizedText(btnOpen, "export.godotDownload");
        btnOpen.addEventListener("click", () => {
          if (typeof desktop.openExternalUrl === "function") {
            void desktop.openExternalUrl({ url: dlUrl });
          } else {
            void shell.copyTextWithToast(dlUrl, t("export.godotDownload"));
          }
        });
        actWrap.appendChild(btnOpen);
        rows.push(actWrap);
      }
      dom.godotDesktopTplStatus.replaceChildren(...rows);
    } catch (err) {
      if (!current()) return;
      const msg = err instanceof Error ? err.message : String(err);
      dom.godotDesktopTplStatus.replaceChildren(createCheckRow("fail", "ERROR", msg));
    }
  }

  async function handleExportGodotDesktop(): Promise<void> {
    if (exportFactoryBusy) return;
    const target = getExportTarget();
    if (!target?.revision || target.engineId !== "godot-4") {
      shell.showToast(t("export.godotBuiltOnly"));
      return;
    }
    if (typeof desktop.exportGodotDesktop !== "function") {
      shell.showToast(t("export.godotUnsupportedExport"), 3600);
      return;
    }
    const platform = dom.selGodotDesktopPlatform.value as GodotDesktopPlatform;
    const arch = dom.selGodotDesktopArch.value as GodotDesktopArch;
    const platformSlug = platform.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const current = beginExportRequest("factory");
    const appName = dom.inpGodotDesktopAppName.value.trim();
    const bundleIdentifier = dom.inpGodotDesktopBundleId.value.trim();
    exportFactoryBusy = true;
    renderExportFactoryProfileMeta();
    renderGodotDesktopSection();
    dom.godotDesktopTplStatus.replaceChildren(createCheckRow("warn", "EXPORT", "", { key: "export.godotExporting", params: { platform, arch } }));
    try {
      const picked = await desktop.pickExportZipPath(`${target.slug}-v${target.revision}-${platformSlug}-${arch}.zip`);
      if (!current()) return;
      if (picked.canceled) {
        dom.godotDesktopTplStatus.replaceChildren();
        return;
      }
      const res = await desktop.exportGodotDesktop({
        ...target.scope,
        revision: target.revision,
        platform,
        arch,
        outPath: picked.path,
        ...(appName ? { appName } : {}),
        ...(bundleIdentifier ? { bundleIdentifier } : {}),
      });
      if (!current()) return;
      dom.godotDesktopTplStatus.replaceChildren(
        createCheckRow(
          "pass",
          "DONE",
          "",
          { key: "export.godotDone", params: {
            platform: res.platform, arch: res.arch, bytes: formatBytes(res.bytes),
            seconds: (res.durationMs / 1000).toFixed(1), path: res.outPath,
          } },
        ),
      );
      if (projectState.snapshot?.projectSessionId === target.scope.projectSessionId) {
        context.stream.addNote(
          "agent",
          `已导出 Godot 4 原生桌面包（${res.platform} / ${res.arch}，v${target.revision}，${formatBytes(res.bytes)}）。`,
          { subtext: res.outPath },
        );
      }
      shell.showToast(t("export.godotToast", { platform: res.platform }), 3600);
    } catch (err) {
      if (!current()) return;
      const msg = err instanceof Error ? err.message : String(err);
      dom.godotDesktopTplStatus.replaceChildren(createCheckRow("fail", "FAIL", msg));
      shell.showToast(t("export.godotError", { error: msg }), 4200);
    } finally {
      if (current()) {
        exportFactoryBusy = false;
        renderExportFactoryProfileMeta();
        renderGodotDesktopSection();
      }
    }
  }

  function renderCloudPublishForm(): void {
    const creatorMode = isCreatorUiMode();
    syncSelectDevOnlyOptions(dom.selCloudProvider, creatorMode);
    if (creatorMode && dom.selCloudProvider.value === "s3-r2") {
      dom.selCloudProvider.value = "cloudflare-pages";
    }
    const providerId = (dom.selCloudProvider.value || "cloudflare-pages") as CloudProviderId;
    dom.cloudFieldsCloudflare.classList.toggle("hidden", providerId !== "cloudflare-pages");
    dom.cloudFieldsS3.classList.toggle("hidden", providerId !== "s3-r2");
    dom.cloudFieldsGithub.classList.toggle("hidden", providerId !== "github-pages");
    dom.cloudFieldsByo.classList.toggle("hidden", providerId !== "byo-zip");

    const needsSecret = providerId !== "byo-zip";
    dom.cloudSecretSection.classList.toggle("hidden", !needsSecret);
    dom.cloudVerifyLiveRow.classList.toggle("hidden", !needsSecret);

    if (providerId !== "byo-zip") {
      const key = providerId === "cloudflare-pages" ? "cf" : providerId === "s3-r2" ? "s3" : "github";
      localizedText(dom.cloudSecretLabel, `cloud.${key}SecretLabel`);
      localizedText(dom.cloudSecretHint, `cloud.${key}SecretHint`);
      dom.inpCloudSecret.setAttribute("data-i18n-placeholder", `cloud.${key}SecretPlaceholder`);
      dom.inpCloudSecret.placeholder = t(`cloud.${key}SecretPlaceholder`);
    }

    const configured = configuredDeployProviders.has(providerId);
    localizedText(dom.cloudSecretBadge, configured ? "cloud.credentialSaved" : "cloud.notConfigured");
    dom.cloudSecretBadge.classList.toggle("is-ready", configured);
    syncCloudflareTechDetails(false);
    dom.selCloudProvider.disabled = cloudPublishBusy;
    dom.btnCloudDeleteSecret.disabled = !configured || cloudPublishBusy;
    dom.btnCloudSaveSecret.disabled = cloudPublishBusy;
    dom.btnCloudPublishRun.disabled = cloudPublishBusy || !getExportTarget()?.revision;
    localizedText(dom.btnCloudPublishRun, providerId === "byo-zip" ? "cloud.package" :
      dom.chkCloudVerifyLive.checked ? "cloud.publishVerify" : "cloud.publish");
  }

  function syncCloudflareTechDetails(autoToggleOpen: boolean): void {
    const details = document.getElementById("cloud-cf-tech-details") as HTMLDetailsElement | null;
    const badge = document.getElementById("cloud-cf-tech-badge");
    const hasAccountId = Boolean(dom.inpCfAccountId.value.trim());
    const hasToken = configuredDeployProviders.has("cloudflare-pages");
    const cfConfigured = hasAccountId && hasToken;
    if (badge) {
      badge.textContent = cfConfigured ? "已配置" : hasAccountId ? "待保存令牌" : "首次需填写";
      badge.classList.toggle("is-ready", cfConfigured);
    }
    if (details && autoToggleOpen) {
      details.open = !cfConfigured;
    }
  }

  async function refreshCloudConfiguredProviders(): Promise<void> {
    const current = beginExportRequest("cloudSecrets");
    try {
      const list = await desktop.listDeploySecrets();
      if (!current()) return;
      configuredDeployProviders = new Set(list);
      renderCloudPublishForm();
      syncCloudflareTechDetails(true);
    } catch {
      // ignore
    }
  }

  function openCloudPublishModal(options?: OpenCloudPublishModalOptions): void {
    dom.exportPopover.classList.remove("open");
    const target = getExportTarget();
    renderConfirmedTargetMeta(dom.cloudPublishTargetMeta, target, "cloud.noRevision");
    refreshExportShipReadiness(target);
    if (target && !dom.inpCfProjectName.value.trim()) {
      dom.inpCfProjectName.value = target.slug.slice(0, 56);
    }
    dom.inpCloudSecret.value = "";
    const activeSessionId = projectState.snapshot?.projectSessionId;
    const liveUpload = cloudUploadInFlight && cloudUploadInFlight.sessionId === activeSessionId ? cloudUploadInFlight : null;
    if (liveUpload) {
      dom.selCloudProvider.value = liveUpload.providerId;
      cloudPublishBusy = true;
      localizedText(dom.cloudPublishStatus, liveUpload.statusKey);
      if (dom.cloudPublishResult.childElementCount === 0) {
        dom.cloudPublishResult.classList.remove("hidden");
        dom.cloudPublishResult.replaceChildren(
          createCheckRow("warn", "LIVE", "", { key: liveUpload.statusKey }),
        );
      } else {
        dom.cloudPublishResult.classList.remove("hidden");
      }
    } else {
      localizedText(dom.cloudPublishStatus, "app.ready");
      dom.cloudPublishResult.classList.add("hidden");
      dom.cloudPublishResult.replaceChildren();
    }
    renderCloudPublishForm();
    syncCloudflareTechDetails(true);
    dom.cloudPublishModal.classList.add("open");
    dom.cloudPublishModal.setAttribute("aria-hidden", "false");
    const cloudPanel = ensurePressMakeCloudPanel();
    if (cloudPanel) {
      const fromLanQuickLink = options?.source === "lan_qr_quick_link" && !liveUpload;
      cloudPanel.syncTargetAndRefresh({
        defaultMode: liveUpload ? "self-host" : "pressmake-cloud",
        ...(fromLanQuickLink ? { quickPublicLinkFromLan: true } : {}),
        ...(fromLanQuickLink && options?.source === "lan_qr_quick_link"
          ? { expectedHandoff: options.handoff }
          : {}),
      });
    }
    refreshStudioUxPublishSurfaces(target);
    void refreshCloudConfiguredProviders();
  }

  function closeCloudPublishModal(): void {
    requests.cloudSecrets++;
    if (!cloudUploadInFlight) {
      cloudPublishBusy = false;
    }
    dom.cloudPublishModal.classList.remove("open");
    dom.cloudPublishModal.setAttribute("aria-hidden", "true");
    dom.inpCloudSecret.value = "";
    pressmakeCloudPanel?.notifyModalClosed();
  }

  function syncCloudPublishModalWithWorkspace(): void {
    if (!pressmakeCloudPanel || !dom.cloudPublishModal.classList.contains("open")) {
      return;
    }
    pressmakeCloudPanel.notifyWorkspaceChanged();
  }

  async function saveCloudProviderSecretIfEntered(
    providerId: Exclude<CloudProviderId, "byo-zip">,
    current: () => boolean,
  ): Promise<boolean> {
    const secret = dom.inpCloudSecret.value.trim();
    if (!secret || !current()) return false;
    const req = providerId === "s3-r2" ? {
      providerId,
      secret,
      endpoint: dom.inpS3Endpoint.value.trim(),
      accessKeyId: dom.inpS3AccessKeyId.value.trim(),
    } : { providerId, secret };
    if (req.providerId === "s3-r2" && (!req.endpoint || !req.accessKeyId)) {
      throw new Error(context.settings.t("cloud.s3CredentialFields"));
    }
    dom.inpCloudSecret.value = "";
    const res = await desktop.setDeploySecret(req);
    if (!current()) return false;
    configuredDeployProviders = new Set(res.configuredProviders);
    renderCloudPublishForm();
    return true;
  }

  async function handleSaveCloudSecret(): Promise<void> {
    const providerId = dom.selCloudProvider.value as CloudProviderId;
    if (providerId === "byo-zip" || cloudPublishBusy) return;
    if (!dom.inpCloudSecret.value.trim()) {
      shell.showToast(context.settings.t("cloud.enterSecret"));
      dom.inpCloudSecret.focus();
      return;
    }
    const current = beginExportRequest("cloudSecrets");
    cloudPublishBusy = true;
    renderCloudPublishForm();
    try {
      if (await saveCloudProviderSecretIfEntered(providerId, current)) {
        syncCloudflareTechDetails(true);
        shell.showToast(context.settings.t("cloud.savedSecret", { provider: providerId }));
      }
    } catch (err) {
      if (current()) shell.showToast(context.settings.t("cloud.saveError", { error: String(err) }), 4200);
    } finally {
      if (current()) finishCloudOperation();
    }
  }

  async function handleDeleteCloudSecret(): Promise<void> {
    const providerId = dom.selCloudProvider.value as CloudProviderId;
    if (providerId === "byo-zip" || cloudPublishBusy) return;
    const current = beginExportRequest("cloudSecrets");
    cloudPublishBusy = true;
    renderCloudPublishForm();
    try {
      const res = await desktop.deleteDeploySecret({ providerId });
      if (!current()) return;
      configuredDeployProviders = new Set(res.configuredProviders);
      dom.inpCloudSecret.value = "";
      syncCloudflareTechDetails(true);
      shell.showToast(context.settings.t("cloud.deletedSecret", { provider: providerId }));
    } catch (err) {
      if (current()) shell.showToast(context.settings.t("cloud.deleteError", { error: String(err) }), 4200);
    } finally {
      if (current()) finishCloudOperation();
    }
  }

  function finishCloudOperation(): void {
    cloudPublishBusy = false;
    renderCloudPublishForm();
  }

  async function handleCloudPublishRun(): Promise<void> {
    if (cloudPublishBusy) return;
    const target = getExportTarget();
    if (!target?.revision) {
      shell.showToast(t("cloud.noRevision"));
      return;
    }
    if (typeof desktop.publishProjectToCloud !== "function") {
      shell.showToast(t("cloud.notSupported"), 3600);
      return;
    }
    const providerId = (dom.selCloudProvider.value || "cloudflare-pages") as CloudProviderId;
    const config: Record<string, unknown> = {};
    let outZipPath: string | undefined;

    if (providerId === "cloudflare-pages") {
      const accountId = dom.inpCfAccountId.value.trim();
      const projectName = dom.inpCfProjectName.value.trim();
      if (!accountId || !projectName) {
        if (!accountId) {
          const details = document.getElementById("cloud-cf-tech-details") as HTMLDetailsElement | null;
          if (details) details.open = true;
          dom.inpCfAccountId.focus();
        } else {
          dom.inpCfProjectName.focus();
        }
        shell.showToast(t("cloud.cfFields"));
        return;
      }
      config.accountId = accountId;
      config.projectName = projectName;
      if (dom.inpCfBranch.value.trim()) config.branch = dom.inpCfBranch.value.trim();
      if (dom.inpCfCustomUrl.value.trim()) config.customLiveUrl = dom.inpCfCustomUrl.value.trim();
    } else if (providerId === "s3-r2") {
      const bucket = dom.inpS3Bucket.value.trim();
      const region = dom.inpS3Region.value.trim() || "auto";
      const endpoint = dom.inpS3Endpoint.value.trim();
      const publicBaseUrl = dom.inpS3PublicUrl.value.trim();
      if (!bucket || !endpoint || !publicBaseUrl) {
        shell.showToast(t("cloud.s3Fields"));
        return;
      }
      config.bucket = bucket;
      config.region = region;
      config.endpoint = endpoint;
      config.publicBaseUrl = publicBaseUrl;
      if (dom.inpS3Prefix.value.trim()) config.keyPrefix = dom.inpS3Prefix.value.trim();
    } else if (providerId === "github-pages") {
      const owner = dom.inpGhOwner.value.trim();
      const repo = dom.inpGhRepo.value.trim();
      if (!owner || !repo) {
        shell.showToast(t("cloud.githubFields"));
        return;
      }
      config.owner = owner;
      config.repo = repo;
      if (dom.inpGhBranch.value.trim()) config.branch = dom.inpGhBranch.value.trim();
      if (dom.inpGhCname.value.trim()) config.cname = dom.inpGhCname.value.trim();
    } else {
      config.includeDoubleClickLaunchers = dom.chkByoLaunchers.checked;
      if (dom.inpByoPlannedUrl.value.trim()) config.plannedLiveUrl = dom.inpByoPlannedUrl.value.trim();
    }

    const current = beginExportRequest("cloudPublish");
    const verifyLive = providerId !== "byo-zip" && dom.chkCloudVerifyLive.checked;
    const statusKey: I18nKey = providerId === "byo-zip" ? "cloud.packageNow" : verifyLive ? "cloud.verifyNow" : "cloud.uploadNow";
    cloudPublishBusy = true;
    cloudUploadInFlight = {
      sessionId: target.scope.projectSessionId,
      revision: target.revision,
      providerId,
      statusKey,
    };
    localizedText(dom.cloudPublishStatus, statusKey);
    dom.cloudPublishResult.classList.remove("hidden");
    dom.cloudPublishResult.replaceChildren(createCheckRow("warn", "LIVE", "", { key: statusKey }));
    renderCloudPublishForm();
    try {
      if (providerId === "byo-zip") {
        const picked = await desktop.pickExportZipPath(`${target.slug}-v${target.revision}-deploy.zip`);
        if (!current()) return;
        if (picked.canceled) {
          localizedText(dom.cloudPublishStatus, "app.ready");
          dom.cloudPublishResult.classList.add("hidden");
          dom.cloudPublishResult.replaceChildren();
          return;
        }
        outZipPath = picked.path;
      } else {
        await saveCloudProviderSecretIfEntered(providerId, current);
        if (!current()) return;
      }
      const res = await desktop.publishProjectToCloud({
        ...target.scope,
        revision: target.revision,
        providerId,
        config,
        ...(outZipPath ? { outZipPath } : {}),
        verifyLive,
      });
      if (!current()) return;
      const nodes: HTMLElement[] = [];
      const summary = document.createElement("div");
      summary.className = "export-summary-banner";
      const titleEl = document.createElement("strong");
      const resultTitle = res.verifiedLive ? "cloud.verifiedTitle" : res.ok ? "cloud.packagedTitle" : "cloud.pendingTitle";
      localizedText(titleEl, resultTitle, { provider: res.providerId });
      const detailEl = document.createElement("span");
      detailEl.className = "agent-muted";
      localizedText(detailEl, "cloud.fileStats", { count: res.uploadedFiles, bytes: formatBytes(res.totalBytes) });
      summary.append(titleEl, detailEl);
      if (res.deploymentId) {
        const deployment = document.createElement("span");
        deployment.className = "agent-muted";
        localizedText(deployment, "cloud.deployment", { id: res.deploymentId });
        summary.appendChild(deployment);
      }

      if (res.url) {
        const liveUrl = res.url;
        const projectTitle = projectState.snapshot?.project.name ?? target.slug;
        const shareCopy = `我刚用 Press Make 做了可玩游戏「${projectTitle}」，打开链接就能直接玩：${liveUrl}`;

        const shareCard = document.createElement("div");
        shareCard.className = "cloud-share-card";
        shareCard.dataset.shareResultCard = "true";

        const shareHead = document.createElement("div");
        shareHead.className = "cloud-share-head";
        const shareTitle = document.createElement("strong");
        shareTitle.className = "cloud-share-title";
        localizedText(shareTitle, "cloud.shareReadyTitle");
        shareHead.appendChild(shareTitle);
        shareCard.appendChild(shareHead);

        const shareMain = document.createElement("div");
        shareMain.className = "cloud-share-main";
        if (res.qrSvg) {
          const qrImg = document.createElement("img");
          qrImg.className = "cloud-share-qr";
          qrImg.alt = "在线试玩二维码";
          qrImg.src = formatQrSvgDataUrl(res.qrSvg);
          shareMain.appendChild(qrImg);
        }
        const shareInfo = document.createElement("div");
        shareInfo.className = "cloud-share-info";
        const urlCode = document.createElement("code");
        urlCode.className = "cloud-share-url";
        urlCode.textContent = liveUrl;
        shareInfo.appendChild(urlCode);

        const shareActions = document.createElement("div");
        shareActions.className = "cloud-share-actions";
        const btnCopyShareLink = document.createElement("button");
        btnCopyShareLink.type = "button";
        btnCopyShareLink.className = "primary-btn";
        btnCopyShareLink.dataset.shareAction = "copy-link";
        localizedText(btnCopyShareLink, "cloud.copyShareLink");
        btnCopyShareLink.addEventListener("click", () => void shell.copyTextWithToast(liveUrl, t("cloud.link")));
        shareActions.appendChild(btnCopyShareLink);

        const btnCopyShareCopy = document.createElement("button");
        btnCopyShareCopy.type = "button";
        btnCopyShareCopy.className = "outline-btn";
        btnCopyShareCopy.dataset.shareAction = "copy-copy";
        localizedText(btnCopyShareCopy, "cloud.copyShareCopy");
        btnCopyShareCopy.addEventListener("click", () => void shell.copyTextWithToast(shareCopy, t("cloud.shareCopyLabel")));
        shareActions.appendChild(btnCopyShareCopy);

        if (/^https:\/\//i.test(liveUrl)) {
          const btnOpen = document.createElement("button");
          btnOpen.type = "button";
          btnOpen.className = "outline-btn";
          btnOpen.dataset.shareAction = "open-live";
          localizedText(btnOpen, "cloud.openGame");
          btnOpen.addEventListener("click", () => {
            if (typeof desktop.openExternalUrl === "function") {
              void desktop.openExternalUrl({ url: liveUrl });
            } else {
              void shell.copyTextWithToast(liveUrl, t("cloud.link"));
            }
          });
          shareActions.appendChild(btnOpen);
        }
        shareInfo.appendChild(shareActions);
        shareMain.appendChild(shareInfo);
        shareCard.appendChild(shareMain);
        nodes.push(shareCard);
      }
      if (res.outZipPath) {
        const zipEl = document.createElement("span");
        zipEl.className = "agent-muted";
        localizedText(zipEl, "cloud.zipPath", { path: res.outZipPath });
        summary.appendChild(zipEl);
      }
      nodes.push(summary);
      nodes.push(
        createCheckRow(
          res.verifiedLive || (providerId === "byo-zip" && res.ok) ? "pass" : "warn",
          res.verifiedLive ? "LIVE" : res.ok ? "OK" : "VERIFY",
          "",
          { key: res.verifiedLive ? "cloud.verifiedDetail" : res.ok ? "cloud.zipDetail" : "cloud.pendingDetail" },
        ),
      );
      for (const warn of res.warnings) {
        nodes.push(createCheckRow("warn", "WARN", warn));
      }
      dom.cloudPublishResult.classList.remove("hidden");
      dom.cloudPublishResult.replaceChildren(...nodes);
      localizedText(dom.cloudPublishStatus, res.verifiedLive ? "cloud.verified" : res.ok ? "cloud.packagedTitle" : "cloud.pending");
      if (projectState.snapshot?.projectSessionId === target.scope.projectSessionId) {
        const noteSubtext = res.url || res.outZipPath;
        context.stream.addNote(
          "agent",
          t(resultTitle, { provider: res.providerId }),
          noteSubtext ? { subtext: noteSubtext } : undefined,
        );
        void context.projects.refreshSnapshot(target.scope.projectSessionId);
      }
      shell.showToast(t(res.verifiedLive ? "cloud.verified" : res.ok ? "cloud.packagedTitle" : "cloud.pending"), 4000);
    } catch (err) {
      if (!current()) return;
      const msg = err instanceof Error ? err.message : String(err);
      localizedText(dom.cloudPublishStatus, "cloud.error", { error: msg });
      dom.cloudPublishResult.classList.remove("hidden");
      dom.cloudPublishResult.replaceChildren(createCheckRow("fail", "FAIL", msg));
      shell.showToast(t("cloud.error", { error: msg }), 4200);
    } finally {
      if (current()) {
        cloudUploadInFlight = null;
        finishCloudOperation();
      }
    }
  }

  async function handleExportSingleHtml(playableAdMode: PlayableAdMode = "standard"): Promise<void> {
    const isMraid = playableAdMode === "mraid";
    let ctaUrl: string | undefined;
    if (isMraid) {
      const check = validatePlayableCtaUrlInput(dom.exportMraidCtaInput.value);
      if (!check.ok) {
        shell.showToast(check.error, 3600);
        return;
      }
      ctaUrl = check.url;
    }
    dom.exportPopover.classList.remove("open");
    const target = getExportTarget();
    if (!target?.revision) return;
    if (target.engineId === "godot-4") {
      shell.showToast("Godot 4 项目请使用「导出 itch.io HTML5 ZIP」", 3400);
      return;
    }
    if (
      typeof desktop.pickExportHtmlPath !== "function" ||
      typeof desktop.exportSingleFileHtml !== "function"
    ) {
      shell.showToast("当前桌面桥接暂不支持单文件 HTML 导出", 3200);
      return;
    }
    const { scope, revision, slug } = target;
    const defaultName = isMraid ? `${slug}-v${revision}-mraid.html` : `${slug}-v${revision}.html`;
    const current = beginExportRequest("quick");
    try {
      const picked = await desktop.pickExportHtmlPath(defaultName);
      if (!current() || picked.canceled) return;
      const res = await desktop.exportSingleFileHtml({
        ...scope,
        revision,
        outHtmlPath: picked.path,
        playableAdMode,
        ...(ctaUrl ? { ctaUrl } : {}),
      });
      if (!current()) return;
      const budget = formatPlayableAdBudgetBadge(res.htmlBytes, res.gzipBytes, res.budgetTier);
      const modeLabel = res.playableAdMode === "mraid" ? "MRAID 试玩广告单文件 HTML" : "单文件离线 HTML";
      if (projectState.snapshot?.projectSessionId === scope.projectSessionId) {
        context.stream.addNote(
          "agent",
          `已导出${modeLabel}（v${revision}，内嵌 ${res.embeddedAssetCount} 个运行资源）。`,
          { subtext: `${budget.detailZh} · ${budget.labelZh} · ${res.outHtmlPath}` },
        );
      }
      shell.showToast(`已导出${modeLabel}（${budget.detailZh}）`, 4200);
    } catch (err) {
      if (!current()) return;
      shell.showToast(`单文件 HTML 导出失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  }

  function bindEvents(): void {
    dom.btnExportZip.addEventListener("click", (e) => {
      e.stopPropagation();
      context.preview.setStageMoreOpen(false);
      dom.bridgePopover.classList.remove("open");
      renderExportPopover();
      el<HTMLDetailsElement>("export-advanced-details").open = false;
      dom.exportPopover.classList.toggle("open");
    });
    dom.btnExportVerifyTemplate.addEventListener("click", () => {
      const snap = projectState.snapshot;
      if (!snap || dom.btnExportVerifyTemplate.hidden) return;
      dom.exportPopover.classList.remove("open");
      void context.projects.runBackgroundV1Bootstrap(snap);
    });
    dom.btnExportLanShare?.addEventListener("click", () => {
      dom.exportPopover.classList.remove("open");
      openUnifiedLanPreview();
    });
    dom.btnExportItchZip.addEventListener("click", () => {
      dom.exportPopover.classList.remove("open");
      void handleExportZip();
    });
    dom.btnExportSingleHtml.addEventListener("click", () => void handleExportSingleHtml("standard"));
    dom.btnExportMraidHtml.addEventListener("click", () => void handleExportSingleHtml("mraid"));
    dom.exportMraidCtaInput.addEventListener("click", (e) => e.stopPropagation());
    dom.btnExportMenuSourceZip.addEventListener("click", () => {
      dom.exportPopover.classList.remove("open");
      void handleExportSourceZip();
    });
    dom.btnExportSourceZip.addEventListener("click", () => void handleExportSourceZip());
    dom.btnOpenExportFactory.addEventListener("click", () => openExportFactoryModal());
    const shareFeedbackBtn =
      typeof document !== "undefined" ? document.getElementById("btn-open-share-feedback") : null;
    shareFeedbackBtn?.addEventListener("click", () => {
      openExportFactoryModal();
      document.getElementById("studio-share-feedback-panel")?.scrollIntoView?.({
        behavior: "smooth",
        block: "nearest",
      });
    });
    dom.btnOpenCloudPublish.addEventListener("click", () => openCloudPublishModal());

    // Export Factory Modal events
    dom.btnCloseExportFactory.addEventListener("click", () => closeExportFactoryModal());
    dom.btnExportFactoryDone.addEventListener("click", () => closeExportFactoryModal());
    dom.exportFactoryModal.addEventListener("click", (e) => {
      if (e.target === dom.exportFactoryModal) closeExportFactoryModal();
    });
    dom.selExportFactoryTarget.addEventListener("change", () => {
      requests.factory++;
      dom.exportFactoryChecks.replaceChildren();
      localizedText(dom.exportFactoryStatus);
      renderExportFactoryProfileMeta();
    });
    dom.btnExportFactoryRun.addEventListener("click", () => void handleExportFactoryRun());
    dom.selGodotDesktopPlatform.addEventListener("change", () => {
      const platform = dom.selGodotDesktopPlatform.value as GodotDesktopPlatform;
      dom.selGodotDesktopArch.value = platform === "macOS" ? "universal" : "x86_64";
      requests.factory++;
      dom.godotDesktopTplStatus.replaceChildren();
    });
    dom.selGodotDesktopArch.addEventListener("change", () => {
      requests.factory++;
      dom.godotDesktopTplStatus.replaceChildren();
    });
    dom.btnCheckGodotDesktopTpl.addEventListener("click", () => void handleCheckGodotDesktopTemplates());
    dom.btnExportGodotDesktop.addEventListener("click", () => void handleExportGodotDesktop());

    // Cloud Publish Modal events
    dom.btnCloseCloudPublish.addEventListener("click", () => closeCloudPublishModal());
    dom.btnCloudPublishCancel.addEventListener("click", () => closeCloudPublishModal());
    dom.cloudPublishModal.addEventListener("click", (e) => {
      if (e.target === dom.cloudPublishModal) closeCloudPublishModal();
    });
    dom.selCloudProvider.addEventListener("change", () => {
      if (cloudUploadInFlight) return;
      requests.cloudSecrets++;
      dom.inpCloudSecret.value = "";
      dom.cloudPublishResult.classList.add("hidden");
      dom.cloudPublishResult.replaceChildren();
      localizedText(dom.cloudPublishStatus, "app.ready");
      renderCloudPublishForm();
      void refreshCloudConfiguredProviders();
    });
    dom.inpCfAccountId.addEventListener("input", () => syncCloudflareTechDetails(false));
    dom.chkCloudVerifyLive.addEventListener("change", renderCloudPublishForm);
    dom.btnCloudSaveSecret.addEventListener("click", () => void handleSaveCloudSecret());
    dom.btnCloudDeleteSecret.addEventListener("click", () => void handleDeleteCloudSecret());
    dom.btnCloudPublishRun.addEventListener("click", () => void handleCloudPublishRun());
  }

  return {
    bindEvents,
    closeCloudPublishModal,
    closeExportFactoryModal,
    getExportTarget,
    invalidateProjectOperations,
    openCloudPublishModal,
    openExportFactoryModal,
    refreshStudioUxPublishSurfaces,
    renderExportPopover,
    setProjectRemixAttribution,
    syncCloudPublishModalWithWorkspace,
  };
}
