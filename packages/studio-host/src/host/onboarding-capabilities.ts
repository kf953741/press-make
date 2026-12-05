import { DEPLOY_CREDENTIAL_PROVIDER_IDS, isDeployCredentialId, type ProviderCapability } from "@pressmake/protocol";

export type OnboardingRecommendedEngine =
  | "managed-cloud"
  | "codex-cli"
  | "claude-code"
  | "acp-cli"
  | "pi-byok"
  | "none";

export type LocalAgentId = "codex-cli" | "claude-code" | "antigravity-cli";

export interface ManagedPresetCandidate {
  id?: string;
  name?: string;
  baseUrl?: string;
  managed?: boolean;
  enabled?: boolean;
  capabilities?: readonly ProviderCapability[];
}

export interface OnboardingQuickStartStep {
  id: string;
  titleZh: string;
  descriptionZh: string;
  actionId: "configure-ai" | "locate-godot";
  required: boolean;
}

export interface ThreeDAssetPipelineCapability {
  mode: "node-native" | "node-plus-blender";
  ready: true;
  blenderInstalled: boolean;
  needsSetup: false;
  summaryZh: string;
}

export interface OptionalPluginsCapability {
  godotInstalled: boolean;
  godotEnabled: boolean;
  requiredForWebCreation: false;
  summaryZh: string;
}

export interface ShareHostingCapability {
  configuredProviders: string[];
  instantLanReady: true;
  singleHtmlReady: true;
  oneClickCloudReady: boolean;
  summaryZh: string;
}

export interface StudioOnboardingCapabilities {
  aiReady: boolean;
  recommendedEngine: OnboardingRecommendedEngine;
  detectedLocalAgents: LocalAgentId[];
  managedCloudConfigured: boolean;
  summaryZh: string;
  threeDAssetPipeline: ThreeDAssetPipelineCapability;
  optionalPlugins: OptionalPluginsCapability;
  shareHosting: ShareHostingCapability;
  quickStartSteps: OnboardingQuickStartStep[];
}

export interface ComputeOnboardingCapabilitiesInput {
  /** Environment variables map (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Currently selected AI engine preference, if any. */
  activeEngine?: OnboardingRecommendedEngine | string | null;
  /** Explicit override indicating managed cloud gateway is configured. */
  managedCloudConfigured?: boolean;
  /** Optional managed cloud gateway URL from app/runtime configuration. */
  managedGatewayUrl?: string | null;
  /** Optional configured custom provider presets (managed presets count as zero-key cloud). */
  configuredCustomPresets?: readonly ManagedPresetCandidate[];
  /** Configured secret provider IDs (deploy credentials are automatically excluded from AI keys). */
  configuredAiProviders?: readonly string[];
  /** Whether local Codex CLI is installed and ready to use. */
  codexCliDetected?: boolean;
  /** Whether local Claude Code CLI is installed and ready to use. */
  claudeCodeDetected?: boolean;
  /** Whether local Antigravity CLI (ACP) is installed and ready to use. */
  antigravityDetected?: boolean;
  /** Alternative structured local agent detection flags. */
  localAgents?: {
    codexCli?: boolean;
    claudeCode?: boolean;
    antigravity?: boolean;
  };
  /** Whether local Blender 4+ binary is available (strictly optional enhancement). */
  blenderInstalled?: boolean;
  /** Whether local Godot 4 binary is available (strictly optional plugin). */
  godotInstalled?: boolean;
  /** Whether optional Godot 4 engine plugin is enabled. */
  godotEnabled?: boolean;
  /** Optional active project engine ID (only used when user explicitly opens an existing Godot project). */
  activeProjectEngineId?: string | null;
  /** Configured cloud deployment provider IDs or secret store keys (e.g. `cloudflare-pages`, `deploy:s3-r2`). */
  configuredDeployProviders?: readonly string[];
  /** Whether hosted/managed one-click share link publishing is enabled. */
  managedShareHostConfigured?: boolean;
}

const KNOWN_CLOUD_DEPLOY_PROVIDERS = new Set<string>(DEPLOY_CREDENTIAL_PROVIDER_IDS);
const CLOUD_DEPLOY_ORDER: readonly string[] = [
  "pressmake-cloud",
  "cloudflare-pages",
  "github-pages",
  "s3-r2",
];

function isValidGatewayUrl(raw: string | null | undefined): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") return Boolean(parsed.hostname);
    if (parsed.protocol === "http:") {
      return (
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "::1" ||
        parsed.hostname === "[::1]"
      );
    }
    return false;
  } catch {
    return false;
  }
}

function hasManagedPreset(presets?: readonly ManagedPresetCandidate[]): boolean {
  if (!presets?.length) return false;
  return presets.some((preset) => {
    if (preset.enabled === false || preset.capabilities?.includes("llm") === false) return false;
    if (preset.managed === true) {
      return preset.baseUrl === undefined || isValidGatewayUrl(preset.baseUrl);
    }
    const id = preset.id?.trim().toLowerCase() ?? "";
    if (/^pressmake[-_](managed|cloud)/i.test(id)) {
      return isValidGatewayUrl(preset.baseUrl);
    }
    return false;
  });
}

function normalizeDeployProviderId(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const stripped = trimmed.startsWith("deploy:") ? trimmed.slice("deploy:".length) : trimmed;
  if (KNOWN_CLOUD_DEPLOY_PROVIDERS.has(stripped) || stripped === "pressmake-cloud") {
    return stripped;
  }
  return null;
}

const NON_LLM_MEDIA_ONLY_PROVIDER_IDS = new Set([
  "elevenlabs",
  "voxa3d",
  "tripo",
  "meshy",
  "pressmake-procedural",
]);

export function computeOnboardingCapabilities(
  input: ComputeOnboardingCapabilitiesInput = {},
): StudioOnboardingCapabilities {
  const env = input.env ?? process.env;

  const managedCloudConfigured =
    input.managedCloudConfigured === true ||
    isValidGatewayUrl(input.managedGatewayUrl) ||
    isValidGatewayUrl(env.PRESSMAKE_MANAGED_GATEWAY_URL) ||
    isValidGatewayUrl(env.PRESSMAKE_CLOUD_API_URL) ||
    hasManagedPreset(input.configuredCustomPresets);

  const detectedLocalAgents: LocalAgentId[] = [];
  const codexReady = Boolean(input.codexCliDetected ?? input.localAgents?.codexCli);
  const claudeReady = Boolean(input.claudeCodeDetected ?? input.localAgents?.claudeCode);
  const antigravityReady = Boolean(input.antigravityDetected ?? input.localAgents?.antigravity);
  if (codexReady) detectedLocalAgents.push("codex-cli");
  if (claudeReady) detectedLocalAgents.push("claude-code");
  if (antigravityReady) detectedLocalAgents.push("antigravity-cli");

  const byokReady = (input.configuredAiProviders ?? []).some((rawId) => {
    const id = rawId.trim();
    if (!id || isDeployCredentialId(id) || NON_LLM_MEDIA_ONLY_PROVIDER_IDS.has(id.toLowerCase())) return false;
    const preset = input.configuredCustomPresets?.find((entry) => entry.id === id);
    return preset?.enabled !== false && preset?.capabilities?.includes("llm") !== false;
  });

  const isEngineReady = (engine: OnboardingRecommendedEngine): boolean => {
    if (engine === "managed-cloud") return managedCloudConfigured;
    if (engine === "codex-cli") return codexReady;
    if (engine === "claude-code") return claudeReady;
    if (engine === "acp-cli") return antigravityReady;
    if (engine === "pi-byok") return byokReady;
    return false;
  };

  const preferred =
    input.activeEngine === "managed-cloud" ||
    input.activeEngine === "codex-cli" ||
    input.activeEngine === "claude-code" ||
    input.activeEngine === "acp-cli" ||
    input.activeEngine === "pi-byok"
      ? input.activeEngine
      : null;

  let recommendedEngine: OnboardingRecommendedEngine;
  if (preferred && isEngineReady(preferred)) {
    recommendedEngine = preferred;
  } else if (managedCloudConfigured) {
    recommendedEngine = "managed-cloud";
  } else if (codexReady) {
    recommendedEngine = "codex-cli";
  } else if (claudeReady) {
    recommendedEngine = "claude-code";
  } else if (antigravityReady) {
    recommendedEngine = "acp-cli";
  } else if (byokReady) {
    recommendedEngine = "pi-byok";
  } else {
    recommendedEngine = "none";
  }

  const aiReady = recommendedEngine !== "none";

  const blenderInstalled = Boolean(input.blenderInstalled);
  const threeDAssetPipeline: ThreeDAssetPipelineCapability = {
    mode: blenderInstalled ? "node-plus-blender" : "node-native",
    ready: true,
    blenderInstalled,
    needsSetup: false,
    summaryZh: blenderInstalled
      ? "内置 3D 素材引擎已就绪，并已自动联动本机 Blender 处理高阶模型转换。"
      : "内置纯 Node 3D 素材与 GLB 优化引擎开箱即用，无需安装 Blender 即可创作 3D 游戏。",
  };

  const godotInstalled = Boolean(input.godotInstalled);
  const godotEnabled = Boolean(input.godotEnabled);
  const optionalPlugins: OptionalPluginsCapability = {
    godotInstalled,
    godotEnabled,
    requiredForWebCreation: false,
    summaryZh: godotEnabled
      ? godotInstalled
        ? "已启用可选的 Godot 4 插件；日常网页 2D/3D 游戏创作无需依赖它。"
        : "已开启 Godot 4 可选插件（尚未定位本机程序）；网页 2D/3D 创作不受影响。"
      : "网页 2D/3D 创作开箱即用；Godot 4 属于可选扩展插件，按需开启即可。",
  };

  const providerSet = new Set<string>();
  for (const raw of input.configuredDeployProviders ?? []) {
    const normalized = normalizeDeployProviderId(raw);
    if (normalized) providerSet.add(normalized);
  }
  if (
    input.managedShareHostConfigured === true ||
    isValidGatewayUrl(env.PRESSMAKE_MANAGED_SHARE_URL) ||
    isValidGatewayUrl(env.PRESSMAKE_CLOUD_SHARE_URL)
  ) {
    providerSet.add("pressmake-cloud");
  }
  const configuredProviders = [...providerSet].sort((a, b) => {
    const ai = CLOUD_DEPLOY_ORDER.indexOf(a);
    const bi = CLOUD_DEPLOY_ORDER.indexOf(b);
    if (ai >= 0 && bi >= 0) return ai - bi;
    if (ai >= 0) return -1;
    if (bi >= 0) return 1;
    return a.localeCompare(b);
  });
  const oneClickCloudReady = configuredProviders.length > 0;
  const shareHosting: ShareHostingCapability = {
    configuredProviders,
    instantLanReady: true,
    singleHtmlReady: true,
    oneClickCloudReady,
    summaryZh: oneClickCloudReady
      ? "已就绪：可一键发布公开试玩链接，也支持手机扫码试玩与单文件分享。"
      : "已支持手机扫码试玩与单文件 HTML 分享；绑定云托管后即可一键生成公开试玩链接。",
  };

  const quickStartSteps: OnboardingQuickStartStep[] = [];
  if (!aiReady) {
    quickStartSteps.push({
      id: "connect-ai",
      titleZh: "连接一个创作引擎",
      descriptionZh: "自动登录本机 Codex / Claude Code / Antigravity，或粘贴一个常用模型密钥，即可一句话开始创作。",
      actionId: "configure-ai",
      required: true,
    });
  }
  if (input.activeProjectEngineId === "godot-4" && !godotInstalled && quickStartSteps.length < 2) {
    quickStartSteps.push({
      id: "locate-godot",
      titleZh: "定位本机 Godot 4（仅当前 Godot 项目需要）",
      descriptionZh: "当前打开的是 Godot 4 项目；定位本机 Godot 程序即可预览与导出，网页 2D/3D 项目无需配置。",
      actionId: "locate-godot",
      required: true,
    });
  }

  let summaryZh: string;
  if (recommendedEngine === "managed-cloud") {
    summaryZh = "云端创作引擎已就绪，无需配置 API Key，直接描述你想做的游戏即可开始。";
  } else if (recommendedEngine === "codex-cli") {
    summaryZh = "已自动检测到本机 Codex，免填密钥即可直接开始创作 2D / 3D 游戏。";
  } else if (recommendedEngine === "claude-code") {
    summaryZh = "已自动检测到本机 Claude Code，免填密钥即可直接开始创作 2D / 3D 游戏。";
  } else if (recommendedEngine === "acp-cli") {
    summaryZh = "已自动检测到本机 Antigravity CLI，免填密钥即可直接开始创作 2D / 3D 游戏。";
  } else if (recommendedEngine === "pi-byok") {
    summaryZh = "AI 创作引擎已连接，2D / 3D 创作与即时试玩均已就绪。";
  } else {
    summaryZh = "只需完成 1 步连接创作引擎，即可直接用自然语言做出可试玩的 2D / 3D 游戏。";
  }

  return {
    aiReady,
    recommendedEngine,
    detectedLocalAgents,
    managedCloudConfigured,
    summaryZh,
    threeDAssetPipeline,
    optionalPlugins,
    shareHosting,
    quickStartSteps,
  };
}
