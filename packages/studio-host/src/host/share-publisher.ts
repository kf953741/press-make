import { renderSVG } from "uqr";
import type { PlaytestEvidence } from "@pressmake/protocol";
import type { DeployProviderId, DeployReceipt } from "../deploy/types.js";
import type { LanPreviewSessionInfo } from "../rpc.js";

export type ShareVerificationStatus =
  | "gameplay_verified"
  | "boot_smoke_only"
  | "failed"
  | "unverified";

export interface RevisionShareReadiness {
  readyForInstantShare: boolean;
  recommendsFullShipCheck: boolean;
  verificationStatus: ShareVerificationStatus;
  status: ShareVerificationStatus;
  reasonZh: string;
}

export interface EvaluateRevisionShareReadinessInput {
  revision?: number | null;
  verificationLevel?: PlaytestEvidence["verificationLevel"] | "full" | string | null;
  promotable?: boolean | null;
  verificationTrack?: "fast_tweak" | "full_gate" | string | null;
  needsFullShipCheck?: boolean | null;
  latestShipVerificationFailed?: boolean | null;
  latestShipVerification?: {
    promotable?: boolean | null;
    verificationLevel?: PlaytestEvidence["verificationLevel"] | "full" | string | null;
    verificationTrack?: "fast_tweak" | "full_gate" | string | null;
  } | null;
  hasSealedArtifact?: boolean;
  isDraftOrSample?: boolean;
}

export interface ShareQrPayload {
  url: string;
  sizeHintPx: number;
  captionZh: string;
  svg?: string;
}

export interface ShareLinkSummary {
  provider: DeployProviderId | "lan-preview" | "pressmake-cloud";
  providerLabelZh: string;
  liveUrl: string;
  normalizedUrl: string;
  projectTitle: string;
  revision: number | null;
  verifiedLive: boolean;
  verified: boolean;
  publishedAt?: string;
  deploymentId?: string;
  shareTextZh: string;
  shareTextEn: string;
  qrPayload: ShareQrPayload;
}

export interface ShareProviderOption {
  id: DeployProviderId;
  labelZh: string;
  descriptionZh: string;
  configured: boolean;
  supportsLiveUrl: boolean;
  isPrimaryCloudHost: boolean;
}

export interface PrimaryShareOption {
  id: "cloud-link" | "lan-qr" | "single-html";
  titleZh: string;
  subtitleZh: string;
  ready: boolean;
  recommended: boolean;
  providerId?: DeployProviderId;
  activeLink?: ShareLinkSummary;
}

export interface ShareOptionsSummary {
  projectTitle: string;
  revision: number | null;
  readiness: RevisionShareReadiness;
  primaryOptions: PrimaryShareOption[];
  deployProviders: ShareProviderOption[];
  recommendedCloudProvider: DeployProviderId;
  configuredCloudProviders: DeployProviderId[];
  hasCloudHostingConfigured: boolean;
  latestPublishedLink?: ShareLinkSummary;
  lanShareLink?: ShareLinkSummary;
  advancedExportAvailable: true;
}

export interface BuildShareLinkSummaryInput {
  provider: DeployProviderId | "lan-preview" | "pressmake-cloud";
  liveUrl: string;
  projectTitle?: string;
  revision?: number | null;
  verifiedLive?: boolean;
  publishedAt?: string;
  deploymentId?: string;
  existingQrSvg?: string;
  includeQrSvg?: boolean;
}

export interface BuildShareOptionsSummaryInput extends EvaluateRevisionShareReadinessInput {
  projectTitle?: string;
  configuredDeployProviders?: readonly string[];
  latestReceipt?: (Pick<DeployReceipt, "provider" | "liveUrl" | "verifiedLive"> &
    Partial<Pick<DeployReceipt, "publishedAt" | "deploymentId" | "qrSvg">>) | null;
  activeLanPreview?: (Partial<Pick<LanPreviewSessionInfo, "url" | "qrSvg" | "revision" | "expiresAt">> & {
    primaryUrl?: string;
  }) | null;
  includeQrSvg?: boolean;
}

const CLOUD_PROVIDER_PRIORITY: readonly DeployProviderId[] = [
  "cloudflare-pages",
  "github-pages",
  "s3-r2",
];

const PROVIDER_LABELS_ZH: Record<DeployProviderId | "lan-preview" | "pressmake-cloud", string> = {
  "cloudflare-pages": "Cloudflare Pages 在线链接",
  "github-pages": "GitHub Pages 在线链接",
  "s3-r2": "S3 / R2 静态托管链接",
  "byo-zip": "通用自托管部署包 (.zip)",
  "lan-preview": "局域网扫码即玩",
  "pressmake-cloud": "Press Make 云端试玩链接",
};

export function normalizeDeployedUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Share URL cannot be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new Error(`Invalid share URL: "${trimmed}"`, { cause: err });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported share URL protocol "${parsed.protocol}"; expected https: or http:`);
  }
  if (!parsed.hostname) {
    throw new Error(`Share URL is missing a hostname: "${trimmed}"`);
  }
  parsed.username = "";
  parsed.password = "";
  // Strip default ports and normalize root trailing slash cleanly while preserving subpaths.
  const normalized = parsed.toString();
  return parsed.pathname === "/" && !parsed.search && !parsed.hash
    ? normalized.replace(/\/$/, "")
    : normalized;
}

export function evaluateRevisionShareReadiness(
  input: EvaluateRevisionShareReadinessInput,
): RevisionShareReadiness {
  if (
    input.isDraftOrSample === true ||
    input.hasSealedArtifact === false ||
    (input.revision !== undefined && input.revision !== null && input.revision <= 0)
  ) {
    return {
      readyForInstantShare: false,
      recommendsFullShipCheck: true,
      verificationStatus: "unverified",
      status: "unverified",
      reasonZh: "当前仍是预览草稿，请先生成并保存一个已封存版本后再对外分享。",
    };
  }

  const rawLevel = input.verificationLevel?.trim().toLowerCase() ?? "";
  const latestShipLevel = input.latestShipVerification?.verificationLevel?.trim().toLowerCase() ?? "";
  const latestShipFailed =
    input.latestShipVerificationFailed === true ||
    (input.latestShipVerification != null &&
      (input.latestShipVerification.promotable === false ||
        latestShipLevel === "failed" ||
        (input.latestShipVerification.verificationTrack === "full_gate" &&
          latestShipLevel !== "gameplay_verified" &&
          latestShipLevel !== "full")));
  const failedFullGateTrack =
    input.verificationTrack === "full_gate" && input.needsFullShipCheck === true;

  if (rawLevel === "failed" || input.promotable === false || latestShipFailed || failedFullGateTrack) {
    return {
      readyForInstantShare: false,
      recommendsFullShipCheck: true,
      verificationStatus: "failed",
      status: "failed",
      reasonZh: "当前版本未通过自动试玩验收，建议先修复并运行完整发布前检查后再分享。",
    };
  }

  if (rawLevel === "boot_smoke_only") {
    return {
      readyForInstantShare: true,
      recommendsFullShipCheck: true,
      verificationStatus: "boot_smoke_only",
      status: "boot_smoke_only",
      reasonZh: "该版本已通过快速微调冒烟验证，可直接分享试玩；公开发布前建议一键执行完整双端验收。",
    };
  }

  if ((rawLevel === "gameplay_verified" || rawLevel === "full") && input.needsFullShipCheck !== true) {
    return {
      readyForInstantShare: true,
      recommendsFullShipCheck: false,
      verificationStatus: "gameplay_verified",
      status: "gameplay_verified",
      reasonZh: "已通过完整试玩与质量门禁验收，可直接一键分享给好友试玩。",
    };
  }

  return {
    readyForInstantShare: false,
    recommendsFullShipCheck: true,
    verificationStatus: "unverified",
    status: "unverified",
    reasonZh: "尚未记录当前版本的试玩验收证据，建议先运行一次完整发布前检查。",
  };
}

export function buildShareLinkSummary(input: BuildShareLinkSummaryInput): ShareLinkSummary {
  const normalizedUrl = normalizeDeployedUrl(input.liveUrl);
  const projectTitle = input.projectTitle?.trim() || "我的小游戏";
  const revision = input.revision ?? null;
  const revSuffixZh = revision !== null && revision > 0 ? `（v${revision}）` : "";
  const revSuffixEn = revision !== null && revision > 0 ? ` (v${revision})` : "";
  const qrSvg =
    input.existingQrSvg ??
    (input.includeQrSvg !== false ? renderSVG(normalizedUrl) : undefined);

  const verifiedLive = Boolean(input.verifiedLive);
  const publishedAt = input.publishedAt?.trim() || undefined;
  const deploymentId = input.deploymentId?.trim() || undefined;

  return {
    provider: input.provider,
    providerLabelZh: PROVIDER_LABELS_ZH[input.provider],
    liveUrl: input.liveUrl.trim(),
    normalizedUrl,
    projectTitle,
    revision,
    verifiedLive,
    verified: verifiedLive,
    ...(publishedAt ? { publishedAt } : {}),
    ...(deploymentId ? { deploymentId } : {}),
    shareTextZh: `来试试我用 Press Make 做的小游戏《${projectTitle}》${revSuffixZh}：${normalizedUrl}`,
    shareTextEn: `Play "${projectTitle}"${revSuffixEn} made with Press Make: ${normalizedUrl}`,
    qrPayload: {
      url: normalizedUrl,
      sizeHintPx: 220,
      captionZh:
        input.provider === "lan-preview"
          ? "手机与电脑连接同一 Wi-Fi，扫码即可立即试玩"
          : "手机扫码或直接点开链接，即可在浏览器中立即试玩",
      ...(qrSvg ? { svg: qrSvg } : {}),
    },
  };
}

function normalizeConfiguredDeployProviders(rawList?: readonly string[]): Set<DeployProviderId> {
  const configured = new Set<DeployProviderId>();
  for (const raw of rawList ?? []) {
    const cleaned = raw.trim().toLowerCase().replace(/^deploy:/, "");
    if (
      cleaned === "cloudflare-pages" ||
      cleaned === "s3-r2" ||
      cleaned === "github-pages" ||
      cleaned === "byo-zip"
    ) {
      configured.add(cleaned);
    }
  }
  return configured;
}

export function buildShareOptionsSummary(
  input: BuildShareOptionsSummaryInput = {},
): ShareOptionsSummary {
  const projectTitle = input.projectTitle?.trim() || "我的小游戏";
  const revision = input.revision ?? input.activeLanPreview?.revision ?? null;
  const readiness = evaluateRevisionShareReadiness({ ...input, revision });
  const configuredSet = normalizeConfiguredDeployProviders(input.configuredDeployProviders);

  const deployProviders: ShareProviderOption[] = [
    {
      id: "cloudflare-pages",
      labelZh: "Cloudflare Pages",
      descriptionZh: "免费全球 CDN 直传托管，几秒生成可公开发布的 HTTPS 试玩链接。",
      configured: configuredSet.has("cloudflare-pages"),
      supportsLiveUrl: true,
      isPrimaryCloudHost: true,
    },
    {
      id: "github-pages",
      labelZh: "GitHub Pages",
      descriptionZh: "直接发布到 GitHub Pages 仓库分支，获得稳定公开链接。",
      configured: configuredSet.has("github-pages"),
      supportsLiveUrl: true,
      isPrimaryCloudHost: true,
    },
    {
      id: "s3-r2",
      labelZh: "S3 / Cloudflare R2",
      descriptionZh: "支持大体积 3D 模型与自定义域名的对象存储托管发布。",
      configured: configuredSet.has("s3-r2"),
      supportsLiveUrl: true,
      isPrimaryCloudHost: true,
    },
    {
      id: "byo-zip",
      labelZh: "自托管部署包 (.zip)",
      descriptionZh: "打包成可直接上传到 itch.io 或任意静态站点的标准 ZIP 包。",
      configured: true,
      supportsLiveUrl: false,
      isPrimaryCloudHost: false,
    },
  ];

  const configuredCloudProviders = CLOUD_PROVIDER_PRIORITY.filter((id) => configuredSet.has(id));
  const hasCloudHostingConfigured = configuredCloudProviders.length > 0;
  const recommendedCloudProvider: DeployProviderId = configuredCloudProviders[0] ?? "cloudflare-pages";

  let latestPublishedLink: ShareLinkSummary | undefined;
  if (input.latestReceipt?.liveUrl) {
    try {
      const realPublishedAt = input.latestReceipt.publishedAt?.trim() || undefined;
      const realDeploymentId = input.latestReceipt.deploymentId?.trim() || undefined;
      const receiptBacked = Boolean(
        input.latestReceipt.verifiedLive === true && realPublishedAt && realDeploymentId,
      );
      latestPublishedLink = buildShareLinkSummary({
        provider: input.latestReceipt.provider,
        liveUrl: input.latestReceipt.liveUrl,
        projectTitle,
        revision,
        verifiedLive: receiptBacked,
        ...(receiptBacked && realPublishedAt ? { publishedAt: realPublishedAt } : {}),
        ...(receiptBacked && realDeploymentId ? { deploymentId: realDeploymentId } : {}),
        ...(input.latestReceipt.qrSvg ? { existingQrSvg: input.latestReceipt.qrSvg } : {}),
        ...(input.includeQrSvg !== undefined ? { includeQrSvg: input.includeQrSvg } : {}),
      });
    } catch {
      latestPublishedLink = undefined;
    }
  }

  let lanShareLink: ShareLinkSummary | undefined;
  const lanUrl = input.activeLanPreview?.url ?? input.activeLanPreview?.primaryUrl;
  if (lanUrl) {
    try {
      lanShareLink = buildShareLinkSummary({
        provider: "lan-preview",
        liveUrl: lanUrl,
        projectTitle,
        revision: input.activeLanPreview?.revision ?? revision,
        verifiedLive: true,
        ...(input.activeLanPreview?.qrSvg ? { existingQrSvg: input.activeLanPreview.qrSvg } : {}),
        ...(input.includeQrSvg !== undefined ? { includeQrSvg: input.includeQrSvg } : {}),
      });
    } catch {
      lanShareLink = undefined;
    }
  }

  const primaryOptions: PrimaryShareOption[] = [
    {
      id: "cloud-link",
      titleZh: "一键发布在线试玩链接",
      subtitleZh: hasCloudHostingConfigured
        ? `使用已配置的 ${PROVIDER_LABELS_ZH[recommendedCloudProvider]}，生成公开链接与二维码`
        : "绑定 Cloudflare Pages / GitHub Pages / R2，即可一键生成公开试玩链接",
      ready: readiness.readyForInstantShare && hasCloudHostingConfigured,
      recommended: true,
      providerId: recommendedCloudProvider,
      ...(latestPublishedLink ? { activeLink: latestPublishedLink } : {}),
    },
    {
      id: "lan-qr",
      titleZh: "手机扫码即玩（局域网）",
      subtitleZh: "免上传零配置，同一 Wi-Fi 下手机扫码立即体验当前版本",
      ready: readiness.readyForInstantShare,
      recommended: !hasCloudHostingConfigured,
      ...(lanShareLink ? { activeLink: lanShareLink } : {}),
    },
    {
      id: "single-html",
      titleZh: "单文件便携分享 (.html)",
      subtitleZh: "打包成单个离线 HTML 文件，发给好友双击就能直接开玩",
      ready: readiness.readyForInstantShare,
      recommended: false,
    },
  ];

  return {
    projectTitle,
    revision,
    readiness,
    primaryOptions,
    deployProviders,
    recommendedCloudProvider,
    configuredCloudProviders,
    hasCloudHostingConfigured,
    ...(latestPublishedLink ? { latestPublishedLink } : {}),
    ...(lanShareLink ? { lanShareLink } : {}),
    advancedExportAvailable: true,
  };
}

export {
  StatefulShareFeedbackService,
  createFixedVersionSharePayload,
  toQualificationDeviceBudgetEvidence,
  type ApplyFeedbackEditRoundOptions,
  type CreateFixedVersionSharePayloadInput,
  type CreateLanQrSharePayloadInput,
  type CreatePublicStaticSharePayloadInput,
  type FeedbackEditRoundResult,
  type FeedbackResolutionReceipt,
  type FeedbackResolutionStatus,
  type ImportedFeedbackContext,
  type PublicStaticDeploymentReceipt,
  type StoredPlaytestShareFeedback,
} from "../share/stateful-share-feedback.js";
export {
  issueLanFeedbackToken,
  verifyLanFeedbackToken,
  startLanFeedbackServer,
  type LanFeedbackClientSubmission,
  type LanFeedbackServerHandle,
  type LanFeedbackTokenClaims,
  type StartLanFeedbackServerOptions,
} from "../share/lan-feedback-server.js";
export {
  startHostLanFeedbackPreview,
  type HostLanFeedbackPreviewContext,
  type StartHostLanFeedbackPreviewInput,
} from "../share/host-lan-feedback-bridge.js";
