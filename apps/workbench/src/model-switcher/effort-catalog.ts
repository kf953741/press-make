import {
  ByokThinkingLevelSchema,
  ClaudeCodeEffortSchema,
  type AcpDiscoveryStatus,
  type AiEngineMode,
  type AiSettings,
  type ByokApiProtocol,
  type ByokPresetId,
  type ByokThinkingLevel,
  type ClaudeCodeEffort,
  type CodexDiscoveryStatus,
} from "@pressmake/protocol";
import type { WorkbenchLocale } from "../i18n.js";
import { FALLBACK_ANTIGRAVITY_MODELS } from "../settings/types.js";
import type { ByokModelCatalogItem, ByokModelDiscoveryResult } from "../types.js";

export interface ResolvedModelEffortSpec {
  supported: boolean;
  levels: string[];
  current: string;
}

const COMPACT_EFFORT_LABELS_ZH: Readonly<Record<string, string>> = {
  off: "关",
  none: "关",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "极高",
  ultra: "超高",
};

const COMPACT_EFFORT_LABELS_EN: Readonly<Record<string, string>> = {
  off: "Off",
  none: "Off",
  minimal: "Min",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  ultra: "Ultra",
};

const CODEX_FALLBACK_MODEL = "gpt-6.2-sol";
const CODEX_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

function discoveredEfforts(levels: readonly string[]): string[] {
  return [...new Set(levels.filter((level) => level.trim() === level && level.length > 0))];
}

export function formatCompactEffortLabel(effort: string | undefined, locale: WorkbenchLocale): string {
  const key = (effort ?? "").trim().toLowerCase();
  if (!key) return "";
  const map = locale === "en-US" ? COMPACT_EFFORT_LABELS_EN : COMPACT_EFFORT_LABELS_ZH;
  return Object.hasOwn(map, key) ? map[key]! : effort!.trim();
}

export function sanitizeEffortForModel<T extends string>(
  candidate: string | undefined,
  supportedLevels: readonly T[],
): T | undefined {
  const trimmed = candidate?.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  return supportedLevels.find((level) => level.toLowerCase() === lower) ??
    supportedLevels.find((level) => (lower === "max" && level === "xhigh") || (lower === "xhigh" && level === "max"));
}

export function resolveAntigravityModelEfforts(
  modelId: string | undefined,
  antigravityStatus: AcpDiscoveryStatus | null | undefined,
): string[] {
  const targetId = (modelId ?? "").trim();
  const liveModels = antigravityStatus?.models ?? [];
  const liveMatch = liveModels.find((m) => m.id === targetId);
  if (liveMatch) return discoveredEfforts(liveMatch.reasoningEfforts);
  if (liveModels.length) return [];
  const fallbackMatch = FALLBACK_ANTIGRAVITY_MODELS.find((m) => m.id === targetId);
  return fallbackMatch ? [...fallbackMatch.efforts] : [];
}

export function resolveCodexModelEfforts(
  modelId: string | undefined,
  codexStatus: CodexDiscoveryStatus | null | undefined,
): string[] {
  const targetId = (modelId ?? "").trim();
  const liveMatch = codexStatus?.models.find((m) => m.id === targetId);
  if (liveMatch) return discoveredEfforts(liveMatch.reasoningEfforts).filter((level) => CODEX_EFFORTS.has(level));
  if (codexStatus?.models.length) return [];
  return targetId === CODEX_FALLBACK_MODEL ? ["low", "medium", "high", "xhigh"] : [];
}

export function resolveClaudeCodeModelEfforts(modelId: string | undefined): ClaudeCodeEffort[] {
  const id = (modelId ?? "").trim().toLowerCase();
  const supportsEffort = /^(?:opus|sonnet)(?:\[1m\])?$/.test(id) ||
    /claude-(?:(?:opus|sonnet)-4[-.]6|opus-4[-.][78]|(?:opus|sonnet|fable)-5|haiku-5[-.]5)(?=[-.:@\[]|$)/.test(id);
  return supportsEffort ? [...ClaudeCodeEffortSchema.options] : [];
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
    catalogItem?: Pick<ByokModelCatalogItem, "reasoning" | "thinkingLevels"> | null;
  },
): ByokThinkingLevel[] {
  const id = (modelId ?? "").trim().toLowerCase();
  if (!id) return [];
  if (opts?.catalogItem?.reasoning === false) {
    return [];
  }
  const advertised = opts?.catalogItem?.thinkingLevels;
  if (advertised) return ByokThinkingLevelSchema.options.filter((level) => advertised.includes(level));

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
    if (/claude-(?:opus-4[-.][78]|(?:opus|sonnet|fable|mythos)-5|haiku-5[-.]5)(?=[-.:@\[]|$)/.test(id)) {
      return ["low", "medium", "high", "xhigh", "max"];
    }
    if (/claude-(?:opus|sonnet)-4[-.]6/.test(id)) return ["low", "medium", "high", "max"];
    if (/claude-opus-4[-.]5/.test(id) || (!/claude/.test(id) && opts?.catalogItem?.reasoning === true)) {
      return ["low", "medium", "high"];
    }
    return [];
  }

  if (/(?:^|\/)gpt-[5-9](?:\.\d+)?-chat(?:-|$)/.test(id)) return [];
  if (/(?:^|\/)(?:gpt-5-pro|o1-pro)(?:-|$)/.test(id)) return ["high"];
  if (/(?:^|\/)(?:gpt-[5-9]|o[134](?:$|[-.]))/.test(id)) {
    return ["low", "medium", "high", "xhigh"];
  }
  if (/(?:^|\/)deepseek-(?:reasoner|flash|v4|r1)/.test(id)) {
    return ["low", "medium", "high"];
  }
  if (/reasoning|thinking/.test(id) || opts?.catalogItem?.reasoning === true) {
    return ["low", "medium", "high"];
  }
  return [];
}

export function resolveSupportedEffortsForTarget(input: {
  engine: AiEngineMode;
  modelId: string;
  apiProtocol?: ByokApiProtocol;
  codexStatus?: CodexDiscoveryStatus | null;
  antigravityStatus?: AcpDiscoveryStatus | null;
  byokCatalogItem?: Pick<ByokModelCatalogItem, "reasoning" | "thinkingLevels"> | null;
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

export function resolveByokEffortsForSettings(
  byok: Pick<AiSettings["byok"], "presetId" | "providerId" | "modelId" | "apiProtocol">,
  catalogs: {
    byokModelsByPreset?: ReadonlyMap<ByokPresetId, ByokModelDiscoveryResult>;
    customLlmModelsById?: ReadonlyMap<string, ByokModelDiscoveryResult>;
  },
): ByokThinkingLevel[] {
  const catalog = byok.presetId === "custom-openai" && byok.providerId !== byok.presetId
    ? catalogs.customLlmModelsById?.get(byok.providerId)
    : catalogs.byokModelsByPreset?.get(byok.presetId);
  const catalogItem = catalog && catalog.providerId === byok.providerId
    ? catalog.models.find((model) => model.id === byok.modelId)
    : undefined;
  return resolveByokModelEfforts(byok.modelId, {
    ...(byok.apiProtocol ? { protocol: byok.apiProtocol } : {}),
    catalogItem: catalogItem ?? null,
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
    if (aiSettings.acp?.activeAgentId && aiSettings.acp.activeAgentId !== "antigravity") {
      return { supported: false, levels: [], current: "" };
    }
    const ag = aiSettings.acp?.agents?.antigravity;
    const levels = resolveAntigravityModelEfforts(ag?.modelId ?? "", input.antigravityStatus);
    const current = ag?.effort && levels.includes(ag.effort) ? ag.effort : "";
    return { supported: levels.length > 0, levels, current };
  }

  if (engine === "codex-cli") {
    const levels = resolveCodexModelEfforts(aiSettings.codex.modelId ?? "", input.codexStatus);
    const effort = aiSettings.codex.reasoningEffort;
    const current = effort && levels.includes(effort) ? effort : "";
    return { supported: levels.length > 0, levels, current };
  }

  if (engine === "claude-code") {
    const levels = resolveClaudeCodeModelEfforts(aiSettings.claudeCode?.modelId ?? "");
    const raw = aiSettings.claudeCode?.effort;
    const current = raw && levels.includes(raw) ? raw : "";
    return { supported: levels.length > 0, levels, current };
  }

  const byok = aiSettings.byok;
  const levels = resolveByokEffortsForSettings(byok, input);
  const raw = byok.thinkingLevel;
  const current = raw && levels.includes(raw) ? raw : "";
  return { supported: levels.length > 0, levels, current };
}
