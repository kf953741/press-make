import type { AcpModelInfo, AcpPermissionMode } from "@pressmake/protocol";
import type { AcpCapabilities, AcpChoice, AcpChoiceValue, AcpChoices } from "./types.js";

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

const VALID_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@+[\] -]{0,199}$/;
const VALID_EFFORT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/;

function flattenSelectValues(raw: unknown): AcpChoiceValue[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpChoiceValue[] = [];
  for (const entry of raw) {
    const item = asRecord(entry);
    if (!item) continue;
    if (Array.isArray(item.options)) {
      out.push(...flattenSelectValues(item.options));
      continue;
    }
    if (typeof item.value === "string" && item.value.trim()) {
      out.push({
        value: item.value.trim(),
        name:
          typeof item.name === "string" && item.name.trim()
            ? item.name.trim()
            : item.value.trim(),
      });
    }
  }
  return out;
}

function isThoughtConfigOption(option: Record<string, unknown>): boolean {
  if (option.category === "thought_level") return true;
  if (option.category === "thinking" && option.type === "select") return true;
  return (
    option.type === "select" &&
    typeof option.id === "string" &&
    (option.id === "thought_level" ||
      option.id === "reasoning_effort" ||
      option.id === "thinking")
  );
}

/**
 * Parses model, thought_level, and mode choices from an ACP `session/new`, `session/fork`,
 * `session/set_config_option`, or `config_option_update` payload.
 */
export function parseAcpChoices(payload: Record<string, unknown>): AcpChoices {
  const choices: AcpChoices = {};
  const options = Array.isArray(payload.configOptions) ? payload.configOptions : [];
  for (const raw of options) {
    const opt = asRecord(raw);
    if (!opt || opt.type !== "select" || typeof opt.id !== "string") continue;
    const values = flattenSelectValues(opt.options);
    const choice: AcpChoice = {
      configId: opt.id,
      values,
      ...(typeof opt.currentValue === "string" ? { current: opt.currentValue } : {}),
    };
    if (opt.category === "model" || opt.id === "model") {
      choices.model ??= choice;
    } else if (isThoughtConfigOption(opt)) {
      choices.thought ??= choice;
    } else if (opt.category === "mode" || opt.id === "mode") {
      choices.mode ??= choice;
    }
  }

  const models = asRecord(payload.models);
  if (!choices.model && Array.isArray(models?.availableModels)) {
    choices.model = {
      values: models.availableModels.flatMap((raw) => {
        const m = asRecord(raw);
        return typeof m?.modelId === "string" && m.modelId.trim()
          ? [
              {
                value: m.modelId.trim(),
                name:
                  typeof m.name === "string" && m.name.trim()
                    ? m.name.trim()
                    : m.modelId.trim(),
              },
            ]
          : [];
      }),
      ...(typeof models.currentModelId === "string" ? { current: models.currentModelId } : {}),
    };
  }

  const modes = asRecord(payload.modes);
  if (!choices.mode && Array.isArray(modes?.availableModes)) {
    choices.mode = {
      values: modes.availableModes.flatMap((raw) => {
        const m = asRecord(raw);
        return typeof m?.id === "string" && m.id.trim()
          ? [
              {
                value: m.id.trim(),
                name:
                  typeof m.name === "string" && m.name.trim()
                    ? m.name.trim()
                    : m.id.trim(),
              },
            ]
          : [];
      }),
      ...(typeof modes.currentModeId === "string" ? { current: modes.currentModeId } : {}),
    };
  }

  return choices;
}

function extractMetaReasoning(meta: unknown): string[] | null | undefined {
  const rec = asRecord(meta);
  if (!rec) return undefined;
  if (rec.supportsReasoningEffort === false) return null;
  if (!Array.isArray(rec.reasoningEfforts)) return undefined;
  const levels = rec.reasoningEfforts
    .map((item) => (typeof item === "string" ? item : asRecord(item)?.value))
    .filter((v): v is string => typeof v === "string" && VALID_EFFORT_RE.test(v));
  return levels.length ? [...new Set(levels)] : null;
}

/**
 * Extracts normalized models + accurate per-model reasoning levels from ACP `configOptions`
 * and `models.availableModels`. Recognizes `<family>-<effort>` suffix encodings (Antigravity 1.4/1.5+)
 * so models like `gemini-4-neon` (low..xhigh), `claude-opus-5-5` (low..high), and
 * `gemini-pro-orchestrator-*` (none) each advertise their exact valid effort levels.
 */
export function extractAcpModels(sessionPayload: Record<string, unknown>): AcpModelInfo[] {
  const configs = Array.isArray(sessionPayload.configOptions) ? sessionPayload.configOptions : [];
  const modelsRec = asRecord(sessionPayload.models);
  const available = Array.isArray(modelsRec?.availableModels) ? modelsRec.availableModels : [];

  const modelConfig = configs
    .map(asRecord)
    .find(
      (opt) =>
        opt &&
        (opt.category === "model" || opt.id === "model") &&
        Array.isArray(opt.options),
    );
  const configEntries = modelConfig ? flattenSelectValues(modelConfig.options) : [];

  const thoughtConfig = configs.map(asRecord).find((opt) => opt && isThoughtConfigOption(opt));
  const sessionEfforts = [
    ...new Set(
      (thoughtConfig ? flattenSelectValues(thoughtConfig.options) : [])
        .map((o) => o.value)
        .filter((v) => VALID_EFFORT_RE.test(v)),
    ),
  ];

  const availableById = new Map<string, Record<string, unknown>>();
  const availableIds = new Set<string>();
  for (const raw of available) {
    const rec = asRecord(raw);
    const id =
      typeof raw === "string"
        ? raw.trim()
        : typeof rec?.modelId === "string"
          ? rec.modelId.trim()
          : typeof rec?.id === "string"
            ? rec.id.trim()
            : "";
    if (!id) continue;
    availableIds.add(id);
    if (rec) availableById.set(id, rec);
  }

  // Known effort suffixes for suffix-based per-model discovery (even if current model has fewer levels)
  const effortCandidates = [
    ...new Set([...sessionEfforts, "low", "medium", "high", "xhigh", "max"]),
  ];

  const hasSuffixVariants =
    configEntries.length > 0 &&
    configEntries.some((entry) =>
      effortCandidates.some((effort) => availableIds.has(`${entry.value}-${effort}`)),
    );

  const rawEntries: Array<{ id: string; displayName: string; meta?: unknown }> =
    configEntries.length > 0
      ? configEntries.map((entry) => ({
          id: entry.value,
          displayName: entry.name,
          meta: availableById.get(entry.value)?._meta,
        }))
      : available.flatMap((raw) => {
          const rec = asRecord(raw);
          const id =
            typeof raw === "string"
              ? raw.trim()
              : typeof rec?.modelId === "string"
                ? rec.modelId.trim()
                : typeof rec?.id === "string"
                  ? rec.id.trim()
                  : "";
          if (!id) return [];
          const displayName =
            typeof rec?.name === "string" && rec.name.trim()
              ? rec.name.trim()
              : typeof rec?.displayName === "string" && rec.displayName.trim()
                ? rec.displayName.trim()
                : id;
          return [{ id, displayName, meta: rec?._meta }];
        });

  const seen = new Set<string>();
  const out: AcpModelInfo[] = [];
  for (const entry of rawEntries) {
    if (!VALID_MODEL_ID_RE.test(entry.id) || seen.has(entry.id) || entry.id === "default") {
      continue;
    }
    seen.add(entry.id);

    const metaLevels = extractMetaReasoning(entry.meta);
    let reasoningEfforts: string[] = [];
    if (metaLevels === null) {
      reasoningEfforts = [];
    } else if (metaLevels && metaLevels.length > 0) {
      reasoningEfforts = metaLevels;
    } else if (hasSuffixVariants) {
      const matched = effortCandidates.filter((effort) =>
        availableIds.has(`${entry.id}-${effort}`),
      );
      reasoningEfforts = matched;
    } else if (sessionEfforts.length > 0) {
      reasoningEfforts = [...sessionEfforts];
    }

    out.push({
      id: entry.id,
      displayName: entry.displayName,
      reasoningEfforts,
    });
  }
  return out;
}

export function extractAcpCapabilities(initResult: Record<string, unknown>): AcpCapabilities {
  const protocolVersion =
    typeof initResult.protocolVersion === "number" ? initResult.protocolVersion : -1;
  const caps = asRecord(initResult.agentCapabilities) ?? {};
  const sessionCaps =
    asRecord(caps.sessionCapabilities) ?? asRecord(caps.session_capabilities) ?? {};
  const mcpCaps = asRecord(caps.mcpCapabilities) ?? asRecord(caps.mcp_capabilities) ?? {};
  const promptCaps = asRecord(caps.promptCapabilities) ?? asRecord(caps.prompt_capabilities) ?? {};
  const meta = asRecord(caps._meta) ?? asRecord(initResult._meta);
  const agyMeta = asRecord(meta?.antigravity);
  const agySysPrompt = asRecord(agyMeta?.systemPrompt);
  const agentInfo = asRecord(initResult.agentInfo);
  const rawAuthMethods = Array.isArray(initResult.authMethods) ? initResult.authMethods : [];

  return {
    protocolVersion,
    loadSession: caps.loadSession === true || caps.load_session === true || Boolean(asRecord(sessionCaps.load)),
    canResume: Boolean(asRecord(sessionCaps.resume)),
    canFork: Boolean(asRecord(sessionCaps.fork)),
    canClose: Boolean(asRecord(sessionCaps.close)),
    canDelete: Boolean(asRecord(sessionCaps.delete)),
    supportsAdditionalDirectories: Boolean(asRecord(sessionCaps.additionalDirectories)),
    supportsHttpMcp: mcpCaps.http === true,
    supportsImages: promptCaps.image === true,
    supportsEmbeddedContext: promptCaps.embeddedContext === true,
    supportsAntigravitySystemPromptAppend: agySysPrompt?.append === true,
    ...(typeof agentInfo?.name === "string" ? { agentName: agentInfo.name } : {}),
    ...(typeof agentInfo?.version === "string" ? { agentVersion: agentInfo.version } : {}),
    authMethods: rawAuthMethods.flatMap((raw) => {
      const item = asRecord(raw);
      return typeof item?.id === "string"
        ? [
            {
              id: item.id,
              name: typeof item.name === "string" ? item.name : item.id,
              ...(typeof item.description === "string" ? { description: item.description } : {}),
            },
          ]
        : [];
    }),
    raw: caps,
  };
}

export function findAcpPlanningMode(mode: AcpChoice | undefined): string | undefined {
  return mode?.values.find(
    (entry) =>
      /^(?:plan|read-?only)$/i.test(entry.value) || /^(?:plan|read-?only)$/i.test(entry.name),
  )?.value;
}

export function resolveAcpExecuteMode(
  mode: AcpChoice | undefined,
  requested: AcpPermissionMode,
): string | undefined {
  if (!mode?.values.length) return undefined;
  const exact = mode.values.find((entry) => entry.value === requested);
  if (exact) return exact.value;
  if (requested === "accept-edits") {
    const alias = mode.values.find((entry) => /^accept[_-]?edits$/i.test(entry.value));
    if (alias) return alias.value;
  }
  const plan = findAcpPlanningMode(mode);
  if (mode.current && mode.current !== plan) return mode.current;
  return mode.values.find((entry) => entry.value !== plan)?.value;
}
