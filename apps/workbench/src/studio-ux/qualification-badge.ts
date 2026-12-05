import type { TargetDeviceProfileId } from "@pressmake/protocol";
import type {
  CoreWebExportTargetItem,
  ExportTargetsGroupedResponse,
  FourLayerQualificationReportResponse,
  QualificationLayerStatusView,
  QuarantinedExportProfileItem,
  StudioProjectSnapshot,
} from "../types.js";

const DEVICE_PROFILE_LABELS: Readonly<Record<TargetDeviceProfileId, string>> = {
  desktop_baseline: "桌面基线",
  ios_safari_min: "iOS Safari 真机",
  android_chrome_min: "Android Chrome 真机",
};

const COVERAGE_SCOPE_LABELS: Readonly<Record<string, string>> = {
  full_browser_and_simulation: "真实浏览器 + 仿真",
  browser_integration: "浏览器集成试玩",
  boot_smoke_only: "仅启动冒烟（未跑全量交互）",
  simulation_only: "仅确定性仿真（未跑真实浏览器）",
  unverified: "尚未记录运行证据",
};

export interface QualificationLayerBadgeView {
  readonly layerKey:
    | "engineering_runnable"
    | "explicit_requirements"
    | "target_device_budget"
    | "human_preference";
  readonly titleZh: string;
  readonly status: QualificationLayerStatusView;
  readonly statusLabelZh: string;
  readonly tone: "pass" | "warn" | "fail";
  readonly detailZh: string;
}

export function formatQualificationStatusZh(
  layerKey: QualificationLayerBadgeView["layerKey"],
  status: QualificationLayerStatusView,
): { readonly label: string; readonly tone: "pass" | "warn" | "fail" } {
  if (status === "passed") return { label: "已通过", tone: "pass" };
  if (status === "failed") return { label: "有缺陷", tone: "fail" };
  if (status === "unverified_on_target_device") {
    return { label: "待真机验证", tone: "warn" };
  }
  if (layerKey === "target_device_budget") {
    return { label: "待真机验证", tone: "warn" };
  }
  if (layerKey === "human_preference") {
    return { label: "待真人盲评", tone: "warn" };
  }
  return { label: "待验证", tone: "warn" };
}

export function extractQualificationLayerViews(
  report: FourLayerQualificationReportResponse,
): QualificationLayerBadgeView[] {
  const l1 = report.layers.engineering_runnable;
  const l2 = report.layers.explicit_requirements;
  const l3 = report.layers.target_device_budget;
  const l4 = report.layers.human_preference;

  const s1 = formatQualificationStatusZh("engineering_runnable", l1.status);
  const s2 = formatQualificationStatusZh("explicit_requirements", l2.status);
  const s3 = formatQualificationStatusZh("target_device_budget", l3.status);
  const s4 = formatQualificationStatusZh("human_preference", l4.status);

  const l1Detail =
    l1.status === "failed"
      ? `发现 ${l1.hardDefects.length} 项硬缺陷${l1.hardDefects[0] ? `（${l1.hardDefects[0]}）` : ""}`
      : COVERAGE_SCOPE_LABELS[l1.coverageScope] ?? l1.summary;

  const l2Detail =
    l2.requirements.length > 0
      ? `显式需求 ${l2.requirements.filter((r) => r.status === "verified").length}/${l2.requirements.length} 已验 · 节点 ${l2.milestonesCovered.length} 项`
      : l2.milestonesMissing.length > 0
        ? `待补齐 ${l2.milestonesMissing.length} 项关键玩法节点验证`
        : "关键玩法节点已验证";

  const l3Detail =
    l3.status === "passed"
      ? "桌面与移动目标真机预算均已验证通过"
      : l3.unverifiedProfiles.length > 0
        ? `待真机验证：${l3.unverifiedProfiles.map((p) => DEVICE_PROFILE_LABELS[p] ?? p).join("、")}`
        : `目标设备未达标：${l3.failedProfiles.map((p) => DEVICE_PROFILE_LABELS[p] ?? p).join("、")}`;

  const l4Detail =
    l4.status === "passed"
      ? `已完成盲评（${l4.participantCount} 人达到预设门槛）`
      : l4.status === "failed"
        ? `真人盲评未达标（${l4.participantCount} 人）`
        : "尚未录入外部真人盲评（自动化规则不可替代审美判断）";

  return [
    {
      layerKey: "engineering_runnable",
      titleZh: "工程可运行",
      status: l1.status,
      statusLabelZh: s1.label,
      tone: s1.tone,
      detailZh: l1Detail,
    },
    {
      layerKey: "explicit_requirements",
      titleZh: "显式需求",
      status: l2.status,
      statusLabelZh: s2.label,
      tone: s2.tone,
      detailZh: l2Detail,
    },
    {
      layerKey: "target_device_budget",
      titleZh: "目标设备",
      status: l3.status,
      statusLabelZh: s3.label,
      tone: s3.tone,
      detailZh: l3Detail,
    },
    {
      layerKey: "human_preference",
      titleZh: "审美偏好",
      status: l4.status,
      statusLabelZh: s4.label,
      tone: s4.tone,
      detailZh: l4Detail,
    },
  ];
}

/**
 * Honest offline fallback qualification report when desktop IPC is unavailable.
 * Never claims real-device budget or blind human preference passed without real evidence.
 */
export function buildFallbackQualificationReport(
  snap: StudioProjectSnapshot | null,
): FourLayerQualificationReportResponse {
  const rev = snap?.revisions.find((r) => r.revision === snap.pointers.previewRev) ?? null;
  const hasRev = Boolean(rev);
  const fullVerified =
    hasRev && rev?.verificationTrack !== "fast_tweak" && !rev?.needsFullShipCheck;
  const failed = Boolean(snap?.needsRepair);
  const l1Status: "passed" | "failed" | "unverified" = failed
    ? "failed"
    : fullVerified
      ? "passed"
      : "unverified";

  return {
    schemaVersion: 1,
    projectId: snap?.project.projectId ?? "unknown",
    ...(rev ? { checkpointId: `v${rev.revision}` } : {}),
    layers: {
      engineering_runnable: {
        layer: "engineering_runnable",
        status: l1Status,
        coverageScope: fullVerified
          ? "browser_integration"
          : hasRev
            ? "boot_smoke_only"
            : "unverified",
        fullBrowserIntegrationVerified: Boolean(fullVerified),
        buildSucceeded: hasRev,
        assetIntegrityOk: hasRev && !snap?.needsRepair,
        offlineCompliant: hasRev && !failed,
        hardDefects: failed ? ["verification_gate_failed"] : [],
        summary: fullVerified
          ? "已通过浏览器集成可运行检查。"
          : failed
            ? "当前版本存在未修复的验证缺陷。"
            : "尚未完成完整浏览器可运行验证。",
      },
      explicit_requirements: {
        layer: "explicit_requirements",
        status: fullVerified ? "passed" : failed ? "failed" : "unverified",
        requirements: [],
        milestonesCovered: fullVerified ? ["first_impression", "core_action", "restart_continue"] : [],
        milestonesFailed: failed ? ["core_action"] : [],
        milestonesMissing: fullVerified ? [] : ["first_impression", "core_action", "restart_continue"],
        summary: fullVerified ? "核心玩法节点已覆盖。" : "尚有显式需求或关键节点待验证。",
      },
      target_device_budget: {
        layer: "target_device_budget",
        status: "unverified_on_target_device",
        budgetCalibrationStatus: "provisional_pending_device_calibration",
        perDevice: [
          {
            profileId: "desktop_baseline",
            status: "unverified_on_target_device",
            isRealTargetDevice: false,
            captureEnvironment: hasRev ? "desktop_dual_viewport" : "none",
            reasons: ["桌面模拟视口不可替代目标真机持续试玩预算验证。"],
          },
          {
            profileId: "ios_safari_min",
            status: "unverified_on_target_device",
            isRealTargetDevice: false,
            captureEnvironment: "none",
            reasons: ["尚未在真实 iOS Safari 设备采集遥测。"],
          },
          {
            profileId: "android_chrome_min",
            status: "unverified_on_target_device",
            isRealTargetDevice: false,
            captureEnvironment: "none",
            reasons: ["尚未在真实 Android Chrome 设备采集遥测。"],
          },
        ],
        unverifiedProfiles: ["desktop_baseline", "ios_safari_min", "android_chrome_min"],
        failedProfiles: [],
        metricSeparationDisclaimers: [
          "桌面视口模拟不等于手机真机通过；rAF 回调节奏不等同于 GPU 渲染帧率或端到端输入延迟。",
        ],
        summary: "桌面模拟不等同于真机通过，仍需真机扫码实测。",
      },
      human_preference: {
        layer: "human_preference",
        status: "unverified",
        blindProtocolVerified: false,
        participantCount: 0,
        thresholdsMet: false,
        reasons: ["尚未录入真人盲评记录。"],
        summary: "待真人盲评确认，绝不以自动打分冒充审美通过。",
      },
    },
    highQualityBadge: {
      eligible: false,
      label: "not_eligible",
      blockingLayers: [
        ...(l1Status !== "passed" ? ["engineering_runnable"] : []),
        ...(!fullVerified ? ["explicit_requirements"] : []),
        "target_device_budget",
        "human_preference",
      ],
      honestSummary: "四层资格独立展示：高质作品放行需工程、显式需求、目标真机与真人盲评全部通过。",
    },
    generatedAt: new Date().toISOString(),
  };
}

export function renderQualificationBadges(
  container: HTMLElement | null | undefined,
  report: FourLayerQualificationReportResponse,
  options?: { readonly variant?: "compact" | "detailed" },
): void {
  if (!container) return;
  const variant = options?.variant ?? "detailed";
  container.replaceChildren();
  container.classList.remove("hidden");

  const views = extractQualificationLayerViews(report);
  const wrapper = document.createElement("div");
  wrapper.className = `pm-qual-card is-${variant}`;
  wrapper.dataset.highQualityEligible = String(report.highQualityBadge.eligible);

  const head = document.createElement("div");
  head.className = "pm-qual-head";
  const title = document.createElement("strong");
  title.className = "pm-qual-title";
  title.textContent = "四层诚实资格状态";
  const overall = document.createElement("span");
  overall.className = `pm-qual-overall ${report.highQualityBadge.eligible ? "is-pass" : "is-warn"}`;
  overall.textContent = report.highQualityBadge.eligible
    ? "四层全过 · 可标高质作品"
    : `尚有 ${report.highQualityBadge.blockingLayers.length} 层未完成`;
  head.append(title, overall);
  wrapper.appendChild(head);

  const grid = document.createElement("div");
  grid.className = "pm-qual-grid";

  for (const item of views) {
    const cell = document.createElement("div");
    cell.className = `pm-qual-item is-${item.tone}`;
    cell.dataset.qualLayer = item.layerKey;
    cell.dataset.qualStatus = item.status;

    const top = document.createElement("div");
    top.className = "pm-qual-item-top";
    const name = document.createElement("span");
    name.className = "pm-qual-item-name";
    name.textContent = item.titleZh;
    const badge = document.createElement("span");
    badge.className = `pm-qual-status-pill is-${item.tone}`;
    badge.textContent = item.statusLabelZh;
    top.append(name, badge);
    cell.appendChild(top);

    if (variant === "detailed") {
      const detail = document.createElement("div");
      detail.className = "pm-qual-item-detail";
      detail.textContent = item.detailZh;
      cell.appendChild(detail);
    }

    grid.appendChild(cell);
  }
  wrapper.appendChild(grid);

  if (variant === "detailed") {
    // Per-device chips + honest separation notice (never conflate desktop viewport with real mobile!)
    const deviceRow = document.createElement("div");
    deviceRow.className = "pm-qual-devices";
    for (const dev of report.layers.target_device_budget.perDevice) {
      const devStatus = formatQualificationStatusZh("target_device_budget", dev.status);
      const chip = document.createElement("span");
      chip.className = `pm-qual-device-chip is-${devStatus.tone}`;
      chip.dataset.deviceProfile = dev.profileId;
      chip.dataset.realDevice = String(dev.isRealTargetDevice);
      chip.textContent = `${DEVICE_PROFILE_LABELS[dev.profileId] ?? dev.profileId}：${devStatus.label}`;
      deviceRow.appendChild(chip);
    }
    wrapper.appendChild(deviceRow);

    const notice = document.createElement("p");
    notice.className = "pm-qual-disclaimer";
    notice.textContent =
      "诚实说明：四层资格相互独立，绝不换算为“质量 100 分”；桌面视口模拟不代表手机真机通过，rAF 回调节奏不等同于 GPU 渲染帧率。";
    wrapper.appendChild(notice);
  }

  container.appendChild(wrapper);
}

// --- Streamlined Grouped Export Targets (3 Core Web Default + Collapsed Extensions/Scaffolds) ---

const MB = 1024 * 1024;
const WEB_JS_ENGINES: readonly ("phaser-2d" | "three-3d" | "godot-4")[] = ["phaser-2d", "three-3d"];
const ALL_WEB_ENGINES: readonly ("phaser-2d" | "three-3d" | "godot-4")[] = [
  "phaser-2d",
  "three-3d",
  "godot-4",
];

export function buildFallbackExportTargetsGrouped(): ExportTargetsGroupedResponse {
  const coreWeb: CoreWebExportTargetItem[] = [
    {
      id: "fixed-link-qr",
      label: "Fixed-Version Link & QR Code",
      labelZh: "局域网扫码试玩",
      format: "url_qr",
      surfaceTier: "core_web",
      maturity: "production",
      supportedEngines: ALL_WEB_ENGINES,
    },
    {
      id: "itch-zip",
      label: "itch.io / Web Portal HTML5 ZIP",
      labelZh: "标准 HTML5 ZIP",
      format: "zip",
      surfaceTier: "core_web",
      maturity: "production",
      supportedEngines: ALL_WEB_ENGINES,
      profileId: "itch-zip",
    },
    {
      id: "single-file-html",
      label: "Portable Single-File HTML",
      labelZh: "单文件 HTML",
      format: "html",
      surfaceTier: "core_web",
      maturity: "production",
      supportedEngines: WEB_JS_ENGINES,
      unsupportedEngineNotice: "Godot .wasm/.pck 工程不支持单文件 HTML，请改用标准 HTML5 ZIP。",
    },
  ];

  const playableAds: QuarantinedExportProfileItem[] = [
    { id: "mraid", label: "MRAID 3.0 试玩广告", category: "playable-ad", format: "html", surfaceTier: "quarantined_extension", maturity: "production", maxBytes: 5 * MB, supportedEngines: WEB_JS_ENGINES },
    { id: "applovin", label: "AppLovin 试玩广告", category: "playable-ad", format: "html", surfaceTier: "quarantined_extension", maturity: "production", maxBytes: 5 * MB, supportedEngines: WEB_JS_ENGINES },
    { id: "unity-ads", label: "Unity Ads 试玩广告", category: "playable-ad", format: "html", surfaceTier: "quarantined_extension", maturity: "production", maxBytes: 5 * MB, supportedEngines: WEB_JS_ENGINES },
    { id: "google-ads", label: "Google Ads (ExitApi)", category: "playable-ad", format: "zip", surfaceTier: "quarantined_extension", maturity: "production", maxBytes: 5 * MB, supportedEngines: WEB_JS_ENGINES },
    { id: "meta", label: "Meta Playable (2 MB)", category: "playable-ad", format: "html", surfaceTier: "quarantined_extension", maturity: "production", maxBytes: 2 * MB, supportedEngines: WEB_JS_ENGINES },
    { id: "tiktok-pangle", label: "TikTok / Pangle ZIP", category: "playable-ad", format: "zip", surfaceTier: "quarantined_extension", maturity: "production", maxBytes: 5 * MB, supportedEngines: WEB_JS_ENGINES },
    { id: "mintegral", label: "Mintegral 试玩广告", category: "playable-ad", format: "html", surfaceTier: "quarantined_extension", maturity: "production", maxBytes: 5 * MB, supportedEngines: WEB_JS_ENGINES },
    { id: "moloco", label: "Moloco (Strict No-XHR)", category: "playable-ad", format: "html", surfaceTier: "quarantined_extension", maturity: "production", maxBytes: 5 * MB, supportedEngines: WEB_JS_ENGINES },
    { id: "liftoff", label: "Liftoff / Vungle", category: "playable-ad", format: "html", surfaceTier: "quarantined_extension", maturity: "production", maxBytes: 5 * MB, supportedEngines: WEB_JS_ENGINES },
  ];

  const platformScaffolds: QuarantinedExportProfileItem[] = [
    { id: "wechat-minigame", label: "微信小游戏", category: "platform", format: "zip", surfaceTier: "quarantined_extension", maturity: "scaffold", outputKind: "scaffold", maxBytes: 20 * MB, supportedEngines: WEB_JS_ENGINES },
    { id: "douyin-minigame", label: "抖音小游戏", category: "platform", format: "zip", surfaceTier: "quarantined_extension", maturity: "scaffold", outputKind: "scaffold", maxBytes: 20 * MB, supportedEngines: WEB_JS_ENGINES },
    { id: "telegram-miniapp", label: "Telegram Mini App", category: "platform", format: "zip", surfaceTier: "quarantined_extension", maturity: "scaffold", outputKind: "scaffold", maxBytes: 50 * MB, supportedEngines: ALL_WEB_ENGINES },
    { id: "discord-activity", label: "Discord Activity", category: "platform", format: "zip", surfaceTier: "quarantined_extension", maturity: "scaffold", outputKind: "scaffold", maxBytes: 50 * MB, supportedEngines: ALL_WEB_ENGINES },
  ];

  const desktopScaffolds: QuarantinedExportProfileItem[] = [
    { id: "desktop-launcher-zip", label: "桌面双击离线启动包", category: "desktop", format: "zip", surfaceTier: "quarantined_extension", maturity: "scaffold", maxBytes: 500 * MB, supportedEngines: ALL_WEB_ENGINES },
  ];

  return {
    coreWeb,
    advancedExtensions: {
      playableAds,
      platformScaffolds,
      desktopScaffolds,
      all: [...playableAds, ...platformScaffolds, ...desktopScaffolds],
    },
    defaultExpandedGroups: ["core_web"],
    defaultCollapsedGroups: ["advanced_extensions"],
  };
}

const CORE_WEB_COPY: Readonly<
  Record<CoreWebExportTargetItem["id"], { title: string; subtitle: string; cta: string }>
> = {
  "fixed-link-qr": {
    title: "局域网扫码试玩",
    subtitle: "免配置同 Wi-Fi 真机扫码试玩，附带固定版本凭证",
    cta: "扫码试玩",
  },
  "itch-zip": {
    title: "标准 HTML5 ZIP",
    subtitle: "通用离线网页发布包，适合 itch.io / 个人站点",
    cta: "导出 ZIP",
  },
  "single-file-html": {
    title: "单文件 HTML",
    subtitle: "单个 .html 便携分享（仅 JS Web 引擎）",
    cta: "导出 HTML",
  },
};

export interface RenderGroupedExportTargetsOptions {
  readonly engineId?: "phaser-2d" | "three-3d" | "godot-4" | undefined;
  readonly canExportBuilt: boolean;
  readonly selectedExtensionId?: string | null;
  readonly onTriggerCoreTarget: (id: CoreWebExportTargetItem["id"]) => void;
  readonly onSelectExtensionTarget: (profileId: string) => void;
}

export function renderGroupedExportTargets(
  container: HTMLElement | null | undefined,
  grouped: ExportTargetsGroupedResponse,
  options: RenderGroupedExportTargetsOptions,
): void {
  if (!container) return;
  container.replaceChildren();

  const coreSection = document.createElement("div");
  coreSection.className = "pm-export-core-section";
  coreSection.dataset.exportGroup = "core_web";

  const coreHead = document.createElement("div");
  coreHead.className = "pm-ux-card-head";
  const coreTitle = document.createElement("strong");
  coreTitle.textContent = "核心 Web 出口（默认推荐 · 3 项）";
  const coreBadge = document.createElement("span");
  coreBadge.className = "pm-studio-pill is-core";
  coreBadge.textContent = "Web 主线";
  coreHead.append(coreTitle, coreBadge);

  const coreGrid = document.createElement("div");
  coreGrid.className = "pm-export-core-grid";

  for (const item of grouped.coreWeb) {
    const copy = CORE_WEB_COPY[item.id];
    const engineUnsupported = Boolean(
      options.engineId && !item.supportedEngines.includes(options.engineId),
    );
    const card = document.createElement("button");
    card.type = "button";
    card.className = "pm-export-core-card";
    card.dataset.coreExportId = item.id;
    card.disabled =
      engineUnsupported || (item.id !== "fixed-link-qr" && !options.canExportBuilt);

    const cardTop = document.createElement("div");
    cardTop.className = "pm-export-core-top";
    const name = document.createElement("strong");
    name.textContent = copy?.title ?? item.labelZh;
    const fmt = document.createElement("span");
    fmt.className = "pm-studio-pill";
    fmt.textContent = item.format === "url_qr" ? "QR / 链接" : item.format.toUpperCase();
    cardTop.append(name, fmt);

    const desc = document.createElement("span");
    desc.className = "pm-export-core-desc";
    desc.textContent = engineUnsupported
      ? item.unsupportedEngineNotice ?? "当前引擎暂不支持此出口"
      : copy?.subtitle ?? item.label;

    const cta = document.createElement("span");
    cta.className = "pm-export-core-cta";
    cta.textContent = engineUnsupported ? "不适用" : copy?.cta ?? "导出";

    card.append(cardTop, desc, cta);
    card.addEventListener("click", () => options.onTriggerCoreTarget(item.id));
    coreGrid.appendChild(card);
  }

  coreSection.append(coreHead, coreGrid);
  container.appendChild(coreSection);

  // Default COLLAPSED advanced extensions & scaffolds section (ADR-006)
  const details = document.createElement("details");
  details.className = "pm-export-adv-details";
  details.id = "export-extensions-details";
  details.dataset.exportGroup = "advanced_extensions";
  // Explicitly NOT open by default!

  const summary = document.createElement("summary");
  summary.className = "pm-export-adv-summary";
  const sumLabel = document.createElement("span");
  sumLabel.textContent = "高级扩展与脚手架（实验）";
  const sumCount = document.createElement("span");
  sumCount.className = "pm-studio-pill";
  sumCount.textContent = `${grouped.advancedExtensions.playableAds.length} 广告网络 · ${grouped.advancedExtensions.platformScaffolds.length} 平台脚手架`;
  summary.append(sumLabel, sumCount);
  details.appendChild(summary);

  const advBody = document.createElement("div");
  advBody.className = "pm-export-adv-body";

  const renderSubGroup = (
    heading: string,
    items: readonly QuarantinedExportProfileItem[],
    isScaffoldGroup: boolean,
  ) => {
    const groupEl = document.createElement("div");
    groupEl.className = "pm-export-adv-subgroup";
    const h = document.createElement("div");
    h.className = "pm-export-adv-subhead";
    h.textContent = heading;
    groupEl.appendChild(h);

    const list = document.createElement("div");
    list.className = "pm-export-adv-chips";
    for (const prof of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `pm-export-ext-chip${options.selectedExtensionId === prof.id ? " is-selected" : ""}`;
      btn.dataset.extensionTargetId = prof.id;
      btn.dataset.maturity = prof.maturity;
      btn.title = prof.quarantineReason ?? prof.label;

      const labelSpan = document.createElement("span");
      labelSpan.textContent = prof.label;
      btn.appendChild(labelSpan);

      if (isScaffoldGroup || prof.maturity === "scaffold" || prof.outputKind === "scaffold") {
        const tag = document.createElement("span");
        tag.className = "pm-scaffold-tag";
        tag.textContent = "脚手架";
        btn.appendChild(tag);
      }

      btn.addEventListener("click", () => options.onSelectExtensionTarget(prof.id));
      list.appendChild(btn);
    }
    groupEl.appendChild(list);
    advBody.appendChild(groupEl);
  };

  renderSubGroup(
    `试玩广告网络扩展（${grouped.advancedExtensions.playableAds.length} 项）`,
    grouped.advancedExtensions.playableAds,
    false,
  );
  renderSubGroup(
    `小游戏与平台脚手架（${grouped.advancedExtensions.platformScaffolds.length} 项 · 上架前需真机与平台 SDK 适配）`,
    grouped.advancedExtensions.platformScaffolds,
    true,
  );
  if (grouped.advancedExtensions.desktopScaffolds.length > 0) {
    renderSubGroup(
      `桌面离线启动脚手架（${grouped.advancedExtensions.desktopScaffolds.length} 项）`,
      grouped.advancedExtensions.desktopScaffolds,
      true,
    );
  }

  details.appendChild(advBody);
  container.appendChild(details);
}
