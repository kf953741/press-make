import type {
  AcpDiscoveryStatus,
  AcpPermissionMode,
  AiEngineMode,
  ByokApiProtocol,
  ByokPresetId,
  ByokProviderProfile,
  ByokThinkingLevel,
  ClaudeCodeDiscoveryStatus,
  ClaudeCodeEffort,
  ClaudeCodePermissionMode,
  CodexDiscoveryStatus,
} from "@pressmake/protocol";
import type { WorkbenchAppContext } from "../app-context.js";
import type {
  ByokModelDiscoveryResult,
  ByokPresetDefinition,
  GodotTemplateInstallStatus,
  OnboardingCapabilitiesResponse,
} from "../types.js";
import type { UiModeController } from "../ui-mode.js";

export const GODOT_PLUGIN_STORAGE_KEY = "pressmake.plugin.godot-4";

export interface WelcomeOnboardingPillInput {
  aiReady: boolean;
  activeModelSummary?: string;
  capabilities?: OnboardingCapabilitiesResponse | null;
  localCodexSignedIn?: boolean;
  localClaudeSignedIn?: boolean;
  localAntigravitySignedIn?: boolean;
}

export interface WelcomeOnboardingPillDisplay {
  ready: boolean;
  dotClass: "status-dot" | "status-dot amber";
  text: string;
  title: string;
}

export function formatWelcomeOnboardingPill(
  input: WelcomeOnboardingPillInput,
): WelcomeOnboardingPillDisplay {
  const caps = input.capabilities ?? null;
  const ready = Boolean(input.aiReady || caps?.aiReady);
  if (ready) {
    const summary = input.activeModelSummary?.trim();
    return {
      ready: true,
      dotClass: "status-dot",
      text: "AI 已就绪 · 本地 3D 管线开箱即用",
      title: summary
        ? `已连接 ${summary} · 本地 3D 管线开箱即用（点击查看或切换引擎）`
        : "AI 已就绪 · 本地 3D 管线开箱即用（点击查看或切换引擎）",
    };
  }
  const hasLocalOrManaged =
    (caps?.detectedLocalAgents?.length ?? 0) > 0 ||
    Boolean(caps?.managedCloudConfigured) ||
    Boolean(input.localCodexSignedIn) ||
    Boolean(input.localClaudeSignedIn) ||
    Boolean(input.localAntigravitySignedIn);
  if (hasLocalOrManaged) {
    return {
      ready: false,
      dotClass: "status-dot amber",
      text: "⚡ 检测到本机 AI / 云端引擎 · 一键连接",
      title: "检测到可用本机 CLI 或云端引擎，点击一键连接即可开始创作",
    };
  }
  return {
    ready: false,
    dotClass: "status-dot amber",
    text: "🔗 1 步连接 AI 开始创作",
    title: "点击 1 步连接 AI 引擎开始创作游戏",
  };
}

export type SettingsModalTab = "agent" | "providers" | "godot-4" | "mcp" | "diagnostics" | "studio";

export type LegacySettingsModalTarget = SettingsModalTab | AiEngineMode;

export type SettingsModalContext = Pick<
  WorkbenchAppContext,
  "assets" | "desktop" | "dom" | "preview" | "projects" | "shell" | "stage" | "state" | "turns"
> & {
  readonly uiMode?: UiModeController;
};

export interface SettingsLocalState {
  byokPresets: ByokPresetDefinition[];
  byokModelsByPreset: Map<ByokPresetId, ByokModelDiscoveryResult>;
  byokModelsLoadingPreset: ByokPresetId | null;
  byokModelLoadSeq: number;
  byokModelSearch: string;
  byokProfileDrafts: Record<string, ByokProviderProfile>;
  modelSwitcherOpen: boolean;
  modelSwitcherSearch: string;
  configuredProviders: string[];
  codexStatus: CodexDiscoveryStatus | null;
  claudeStatus: ClaudeCodeDiscoveryStatus | null;
  claudeProbeSequence: number;
  claudeModelEdited: boolean;
  claudeEffortDraft: "" | ClaudeCodeEffort;
  antigravityStatus: AcpDiscoveryStatus | null;
  antigravityProbeSequence: number;
  antigravityModelEdited: boolean;
  antigravityEffortDraft: string;
  aiModalTab: SettingsModalTab;
  agentEngineTab: AiEngineMode;
  agentViewMode: "overview" | "detail";
  agentHydrated: boolean;
  agentAutosaveStatus: "idle" | "saving" | "saved" | "error";
  agentAutosaveError: string;
  customLlmModelsById: Map<string, ByokModelDiscoveryResult>;
  aiModalProjectId: string | null;
  codexProbeSequence: number;
  codexModelEdited: boolean;
  godotInstall: GodotTemplateInstallStatus;
  diagnosticsExportBusy: boolean;
  gameServicesBusy: boolean;
  godotPluginBusy: boolean;
  pluginsBusy: boolean;
  updateCheckBusy: boolean;
}

export interface CapturedAgentFormSnapshot {
  presetId: ByokPresetId;
  providerId: string;
  isCustom: boolean;
  chosenModelId: string;
  chosenBaseUrl?: string;
  chosenProtocol?: ByokApiProtocol;
  chosenThinking?: ByokThinkingLevel;
  byokProfileDrafts: Record<string, ByokProviderProfile>;
  projectId: string | null;
  codexNetwork: "disabled" | "project-allowed";
  codexAllowedMcp: string[];
  codexEnabled: boolean;
  codexImage: boolean;
  codexWebSearch: "cached" | "live" | "disabled";
  codexBinary?: string;
  codexModelId?: string;
  codexEffort?: string;
  codexSpeed?: string;
  claudeEnabled: boolean;
  claudePermissionMode: ClaudeCodePermissionMode;
  claudeBinary?: string;
  claudeModelId?: string;
  claudeEffort?: ClaudeCodeEffort;
  agEnabled: boolean;
  agPermissionMode: AcpPermissionMode;
  agSandbox: boolean;
  agBinary?: string;
  agModelId?: string;
  agEffort?: string;
  customInstructions: string;
}

export interface QuotaBarItem {
  groupName: string;
  window: string;
  pct: number;
  resetTime?: string;
}

export interface AgentOverviewRowSpec {
  engine: AiEngineMode;
  brand: "antigravity" | "codex" | "claude" | "byok";
  title: string;
  isDefault: boolean;
  enabled: boolean;
  ready: boolean;
  needsLogin: boolean;
  statusLine: string;
  quotaItems?: QuotaBarItem[];
}

export const THINKING_SHORT_LABELS: Record<string, string> = {
  off: "关闭",
  minimal: "极快",
  low: "快速",
  medium: "均衡",
  high: "深度",
  xhigh: "极限",
  max: "极限",
};

export const EFFORT_TOOLTIPS_ZH: Record<string, string> = {
  "": "自动（按任务复杂度智能匹配思考深度）",
  off: "off · 关闭扩展思考，响应最快",
  minimal: "minimal · 极轻推理，适合微调",
  low: "low · 轻量推理，响应更快",
  medium: "medium · 质量与速度均衡（推荐）",
  high: "high · 深度规划与复杂玩法实现",
  xhigh: "xhigh · 极限推理深度",
  max: "max · 极限推理深度",
};

export const AGENT_ENGINE_TITLES: Record<AiEngineMode, string> = {
  "acp-cli": "Antigravity CLI",
  "codex-cli": "Codex CLI",
  "claude-code": "Claude Code CLI",
  "pi-byok": "自带 API Key",
};

export const BYOK_KEY_GUIDES: Record<string, string> = {
  google: "获取或查看 Gemini API Key：aistudio.google.com/apikey（官方地址已内置，保存后自动拉取全部可用模型）",
  openai: "获取 OpenAI API Key：platform.openai.com/api-keys（官方地址已内置，保存后自动拉取模型列表）",
  anthropic: "获取 Claude API Key：console.anthropic.com/settings/keys（官方地址已内置）",
  deepseek: "获取 DeepSeek API Key：platform.deepseek.com/api_keys（官方地址已内置）",
  openrouter: "获取 OpenRouter API Key：openrouter.ai/keys（一个 Key 调用多家模型）",
  "custom-openai": "兼容中转 / 本地 Ollama / 自建网关：填写下方 Base URL 后可点「刷新模型」自动拉取列表。",
};

export const FALLBACK_CLAUDE_CODE_MODELS = [
  { id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6" },
  { id: "claude-opus-4-6", displayName: "Claude Opus 4.6" },
  { id: "claude-haiku-4-5", displayName: "Claude Haiku 4.5" },
] as const;

export const FALLBACK_ANTIGRAVITY_MODELS = [
  { id: "gemini-4-neon", displayName: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-4-carbon", displayName: "Gemini 4 Carbon", efforts: ["low", "medium", "high"] },
  { id: "claude-opus-5-5", displayName: "Claude Opus 5.5", efforts: ["low", "medium", "high"] },
  { id: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"] },
] as const;
