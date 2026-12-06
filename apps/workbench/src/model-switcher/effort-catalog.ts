import type {
  AcpDiscoveryStatus,
  AiEngineMode,
  AiSettings,
  ByokApiProtocol,
  ByokPresetId,
  ByokThinkingLevel,
  ClaudeCodeEffort,
  CodexDiscoveryStatus,
} from "@pressmake/protocol";
import type { WorkbenchLocale } from "../i18n.js";
import { FALLBACK_ANTIGRAVITY_MODELS } from "../settings/types.js";
import type { ByokModelCatalogItem, ByokModelDiscoveryResult } from "../types.js";

export interface ModelEffortOption {
  value: string;
  label: string;
}

export interface ResolvedModelEffortSpec {
  supported: boolean;
  levels: string[];
  current: string;
}

const COMPACT_EFFORT_LABELS_ZH: Readonly<Record<string, string>> = {
  off: "关",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "极高",
};

const COMPACT_EFFORT_LABELS_EN: Readonly<Record<string, string>> = {
  off: "Off",
  minimal: "Min",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

const VALID_BYOK_LEVELS = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const VALID_CLAUDE_LEVELS = new Set<string>(["low", "medium", "high", "max"]);

export function formatCompactEffortLabel(effort: string | undefined, locale: WorkbenchLocale): string {
  const key = (effort ?? "").trim().toLowerCase();
  if (!key) return "";
  const map = locale === "en-US" ? COMPACT_EFFORT_LABELS_EN : COMPACT_EFFORT_LABELS_ZH;
  return map[key] ?? effort!.trim();
}

export function sanitizeEffortForModel(
  candidate: string | undefined,
  supportedLevels: readonly string[],
): string | undefined {
  const trimmed = candidate?.trim();
  if (!trimmed || supportedLevels.length === 0) return undefined;
  if (supportedLevels.includes(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  const exactLower = supportedLevels.find((lvl) => lvl.toLowerCase() === lower);
  if (exactLower) return exactLower;
  // Translate between xhigh and max only when the target model explicitly supports the equivalent tier.
  if (lower === "max" && supportedLevels.includes("xhigh")) return "xhigh";
  if (lower === "xhigh" && supportedLevels.includes("max")) return "max";
  return undefined;
}

export function resolveAntigravityModelEfforts(
  modelId: string | undefined,
  antigravityStatus: AcpDiscoveryStatus | null | undefined,
): string[] {
  const targetId = (modelId ?? "").trim();
  const liveModels = antigravityStatus?.models ?? [];
  const liveMatch = liveModels.find((m) => m.id === targetId);
  if (liveMatch && Array.isArray(liveMatch.reasoningEfforts)) {
    return [...new Set(liveMatch.reasoningEfforts.filter(Boolean))];
  }
  const fallbackMatch = FALLBACK_ANTIGRAVITY_MODELS.find((m) => m.id === targetId);
  if (fallbackMatch) {
    return [...fallbackMatch.efforts];
  }
  if (/orchestrator/i.test(targetId)) {
    return [];
  }
  return ["low", "medium", "high", "xhigh"];
}

export function resolveCodexModelEfforts(
  modelId: string | undefined,
  codexStatus: CodexDiscoveryStatus | null | undefined,
): string[] {
  const targetId = (modelId ?? "").trim();
  const liveMatch = codexStatus?.models.find((m) => m.id === targetId);
  if (liveMatch && Array.isArray(liveMatch.reasoningEfforts) && liveMatch.reasoningEfforts.length > 0) {
    return [...new Set(liveMatch.reasoningEfforts.filter(Boolean))];
  }
  if (targetId && /^(?:gpt-4(?:o|\.1)|gpt-3\.5)/i.test(targetId)) {
    return [];
  }
  return ["low", "medium", "high", "xhigh"];
}

export function resolveClaudeCodeModelEfforts(modelId: string | undefined): ClaudeCodeEffort[] {
  const lower = (modelId ?? "").trim().toLowerCase();
  if (/claude-3(?:-|\.)5?-haiku|claude-3-opus|claude-3-sonnet/.test(lower)) {
    return [];
  }
  return ["low", "medium", "high", "max"];
}

/**
 * Resolves valid `ByokThinkingLevel` tiers for a BYOK model, mirroring
 * `packages/agent/src/byok-presets.ts` (`inferFallbackModelCapabilities`) so
 * the switcher never offers unsupported tiers or sends illegal values.
 */
export function resolveByokModelEfforts(
  modelId: string | undefined,
  opts?: {
    protocol?: ByokApiProtocol;
    catalogItem?: Pick<ByokModelCatalogItem, "reasoning"> | null;
  },
): ByokThinkingLevel[] {
  const id = (modelId ?? "").trim().toLowerCase();
  if (!id) return [];
  if (opts?.catalogItem?.reasoning === false) {
    return [];
  }

  const proto = opts?.protocol;
  if (proto === "google-generative-ai" || /gemini|gemma-?4/.test(id)) {
    if (/gemini-(?:[4-9]|[1-9]\d)/.test(id)) {
      return ["low", "medium", "high", "xhigh"];
    }
    if (/gemini-3(?:\.\d+)?-pro/.test(id)) {
      return ["low", "medium", "high"];
    }
    if (
      /gemini-3(?:\.\d+)?-flash/.test(id) ||
      id === "gemini-flash-latest" ||
      id === "gemini-flash-lite-latest"
    ) {
      return ["minimal", "low", "medium", "high"];
    }
    if (/gemma-?4/.test(id)) {
      return ["minimal", "high"];
    }
    if (/gemini-2\.5/.test(id)) {
      return ["off", "low", "medium", "high"];
    }
    if (/thinking|deep-research/.test(id) || opts?.catalogItem?.reasoning === true) {
      return ["low", "medium", "high"];
    }
    return [];
  }

  if (proto === "anthropic-messages" || /claude/.test(id)) {
    if (/claude-(?:[5-9]|(?:opus|sonnet|haiku|fable)-(?:5|4-[6-9]))/.test(id)) {
      return ["low", "medium", "high", "max"];
    }
    if (/claude-(?:3-7|4|opus-4|sonnet-4|haiku-4-5)/.test(id) || opts?.catalogItem?.reasoning === true) {
      return ["low", "medium", "high"];
    }
    return [];
  }

  if (/(?:^|\/)(?:gpt-[5-9]|o[134](?:$|[-.]))/.test(id)) {
    return ["low", "medium", "high", "xhigh"];
  }
  if (/(?:^|\/)deepseek-(?:reasoner|flash|v4|r1)/.test(id)) {
    return ["low", "medium", "high"];
  }
  if (/reasoning|thinking/.test(id) || opts?.catalogItem?.reasoning === true) {
    return ["low", "medium", "high", "xhigh"];
  }
  return [];
}

export function resolveSupportedEffortsForTarget(input: {
  engine: AiEngineMode;
  modelId: string;
  presetId?: ByokPresetId;
  providerId?: string;
  apiProtocol?: ByokApiProtocol;
  codexStatus?: CodexDiscoveryStatus | null;
  antigravityStatus?: AcpDiscoveryStatus | null;
  byokCatalogItem?: Pick<ByokModelCatalogItem, "reasoning"> | null;
}): string[] {
  if (input.engine === "acp-cli") {
    return resolveAntigravityModelEfforts(input.modelId, input.antigravityStatus);
  }
  if (input.engine === "codex-cli") {
    return resolveCodexModelEfforts(input.modelId, input.codexStatus);
  }
  if (input.engine === "claude-code") {
    return resolveClaudeCodeModelEfforts(input.modelId);
  }
  return resolveByokModelEfforts(input.modelId, {
    ...(input.apiProtocol ? { protocol: input.apiProtocol } : {}),
    ...(input.byokCatalogItem !== undefined ? { catalogItem: input.byokCatalogItem } : {}),
  });
}

export function resolveActiveModelEffortSpec(input: {
  aiSettings: AiSettings;
  codexStatus?: CodexDiscoveryStatus | null;
  antigravityStatus?: AcpDiscoveryStatus | null;
  byokModelsByPreset?: ReadonlyMap<ByokPresetId, ByokModelDiscoveryResult>;
  customLlmModelsById?: ReadonlyMap<string, ByokModelDiscoveryResult>;
}): ResolvedModelEffortSpec {
  const { aiSettings } = input;
  const engine = aiSettings.activeEngine;

  if (engine === "acp-cli") {
    const ag = aiSettings.acp?.agents?.antigravity;
    const levels = resolveAntigravityModelEfforts(ag?.modelId ?? "", input.antigravityStatus);
    const current = sanitizeEffortForModel(ag?.effort, levels) ?? "";
    return { supported: levels.length > 0, levels, current };
  }

  if (engine === "codex-cli") {
    const levels = resolveCodexModelEfforts(aiSettings.codex.modelId ?? "", input.codexStatus);
    const current = sanitizeEffortForModel(aiSettings.codex.reasoningEffort, levels) ?? "";
    return { supported: levels.length > 0, levels, current };
  }

  if (engine === "claude-code") {
    const levels = resolveClaudeCodeModelEfforts(aiSettings.claudeCode?.modelId ?? "");
    const raw = aiSettings.claudeCode?.effort;
    const current = raw && VALID_CLAUDE_LEVELS.has(raw) ? (sanitizeEffortForModel(raw, levels) ?? "") : "";
    return { supported: levels.length > 0, levels, current };
  }

  const byok = aiSettings.byok;
  const presetCatalog = input.byokModelsByPreset?.get(byok.presetId);
  const customCatalog = input.customLlmModelsById?.get(byok.providerId);
  const catalogItem =
    presetCatalog?.models.find((m) => m.id === byok.modelId) ??
    customCatalog?.models.find((m) => m.id === byok.modelId) ??
    null;

  const levels = resolveByokModelEfforts(byok.modelId, {
    ...(byok.apiProtocol ? { protocol: byok.apiProtocol } : {}),
    catalogItem,
  });
  const raw = byok.thinkingLevel;
  const current = raw && VALID_BYOK_LEVELS.has(raw) ? (sanitizeEffortForModel(raw, levels) ?? "") : "";
  return { supported: levels.length > 0, levels, current };
}
