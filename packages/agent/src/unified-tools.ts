import type {
  CodexDynamicToolSpec,
  UnifiedHostToolCallbacks,
  UnifiedHostToolContext,
} from "./host-tools.js";
import {
  DEFAULT_TOOL_SURFACE,
  LEGACY_TO_UNIFIED_TOOL_MAP,
  QUARANTINED_UNIFIED_TOOL_NAMES,
  resolveToolSurface,
  type HostToolSurface,
} from "./legacy-compat-quarantine.js";
import { DEFAULT_OPERATION_REGISTRY } from "./operation-registry.js";
import { getBuiltinProviderDefinition } from "./provider-registry.js";
import type { AudioIntentReasonCode } from "./audio-intent-policy.js";

export { DEFAULT_TOOL_SURFACE, LEGACY_TO_UNIFIED_TOOL_MAP, resolveToolSurface, type HostToolSurface };

export const UNIFIED_TOOL_NAMES = QUARANTINED_UNIFIED_TOOL_NAMES;

export type UnifiedToolName = (typeof UNIFIED_TOOL_NAMES)[number];

export type ContextToolAction = "stage_context" | "blender_status" | "art_kit_list";

export type AssetReadOnlyAction = "library_search" | "check_pixel_art" | "inspect_glb";
export type AssetWriteAction =
  | "library_use"
  | "library_import"
  | "generate_image"
  | "process_image"
  | "generate_3d_model"
  | "generate_3d_prop"
  | "generate_kitbash"
  | "materialize_art_kit"
  | "process_3d_actor"
  | "blend_to_glb"
  | "create_vfx_recipe"
  | "resume_media";
export type AssetToolAction = AssetReadOnlyAction | AssetWriteAction;

export type AudioToolAction = "procedural" | "sfx" | "music" | "tts";
export type VerifyToolAction = "playtest_candidate" | "play_session" | "simulate";
export type PlanToolAction = "ask_questionnaire" | "submit_plan";
export type GodotToolAction = "status" | "run_headless" | "export_web";

export const CONTEXT_TOOL_ACTIONS: readonly ContextToolAction[] = [
  "stage_context",
  "blender_status",
  "art_kit_list",
];

export const ASSET_READ_ONLY_ACTIONS: readonly AssetReadOnlyAction[] = [
  "library_search",
  "check_pixel_art",
  "inspect_glb",
];

export const ASSET_CORE_WRITE_ACTIONS: readonly AssetWriteAction[] = [
  "library_use",
  "library_import",
  "process_image",
  "generate_3d_prop",
  "generate_kitbash",
  "materialize_art_kit",
  "process_3d_actor",
  "blend_to_glb",
  "create_vfx_recipe",
];

export const UNIFIED_READ_ONLY_TOOLS: ReadonlySet<string> = new Set<UnifiedToolName>([
  "pressmake_context",
  "pressmake_asset",
  "pressmake_plan",
  "pressmake_godot",
]);

export const UNIFIED_WRITE_ONLY_TOOLS: ReadonlySet<string> = new Set<UnifiedToolName>([
  "pressmake_audio",
  "pressmake_tuning",
  "pressmake_verify",
]);

const UNIFIED_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(UNIFIED_TOOL_NAMES);

export type UnifiedAudioProviderInfo = {
  providerId?: string | undefined;
  providerName?: string | undefined;
  protocol?: string | undefined;
  intentState?: "usable" | "unavailable" | "built-in" | undefined;
  reasonCode?: AudioIntentReasonCode | undefined;
  userNotice?: string | undefined;
};

export type UnifiedToolAvailability = {
  mode: UnifiedHostToolContext["mode"];
  engineId?: string | undefined;
  toolSurface?: HostToolSurface | undefined;
  audioProviders?:
    | {
        sfx?: UnifiedAudioProviderInfo | null | undefined;
        music?: UnifiedAudioProviderInfo | null | undefined;
      }
    | undefined;
  callbacks?:
    | (Partial<Record<keyof UnifiedHostToolCallbacks, unknown>> & {
        godot?: { probeStatus?: unknown; runHeadless?: unknown; exportWeb?: unknown } | undefined;
        toolSurface?: HostToolSurface | undefined;
      })
    | undefined;
};

export interface ResolvedHostToolDispatch {
  unifiedToolName: UnifiedToolName;
  action?: string;
  legacyToolName: string;
  legacyArgs: Record<string, unknown>;
  readOnly: boolean;
}

export function isUnifiedToolName(name: string): name is UnifiedToolName {
  return UNIFIED_TOOL_NAME_SET.has(name);
}

export function listUnifiedHostToolNames(): string[] {
  return [...UNIFIED_TOOL_NAMES];
}

/**
 * Godot 4 is an optional engine plugin. Expose Godot tools ONLY for godot-4 projects
 * (or when Godot callbacks are explicitly wired without a non-Godot web engineId).
 */
export function isGodotToolEnabled(ctx: Pick<UnifiedToolAvailability, "engineId" | "callbacks">): boolean {
  if (ctx.engineId !== undefined) {
    return ctx.engineId === "godot-4";
  }
  return Boolean(ctx.callbacks?.godot);
}

/**
 * Projects the high-cohesion unified intent-level tool catalog directly from the
 * single authoritative `DEFAULT_OPERATION_REGISTRY` (zero duplicate schema catalogs!).
 */
export function buildUnifiedHostTools<T extends UnifiedToolAvailability>(ctx: T): CodexDynamicToolSpec[] {
  const specs = DEFAULT_OPERATION_REGISTRY.buildUnifiedToolSpecs(ctx);
  return specs.map((spec) => {
    if (spec.name !== "pressmake_audio") return spec;
    const actions = extractRegisteredActionEnum(spec);
    if (!actions.includes("sfx") && !actions.includes("music")) return spec;
    const props = (spec.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const updatedProps = { ...props };
    if (updatedProps.providerId) {
      updatedProps.providerId = {
        ...updatedProps.providerId,
        description:
          "Optional explicit audio provider ID. Do NOT pass \"pressmake-procedural\" to bypass a configured or unavailable external audio provider; built-in fallback requires explicit user confirmation.",
      };
    }
    return {
      ...spec,
      description:
        `${spec.description} Policy: never silently downgrade to procedural audio when an external audio provider is configured or fails/times out/is pending; report the failure or pending status to the user instead.`,
      inputSchema: {
        ...spec.inputSchema,
        properties: updatedProps,
      },
    };
  });
}

function isProceduralAudioProvider(info: UnifiedAudioProviderInfo | null | undefined): boolean {
  return info?.protocol === "procedural-wav" || info?.providerId === "pressmake-procedural";
}

function extractRegisteredActionEnum(spec: CodexDynamicToolSpec): string[] {
  const props = spec.inputSchema.properties as Record<string, { enum?: unknown }> | undefined;
  const rawEnum = props?.action?.enum;
  if (!Array.isArray(rawEnum)) return [];
  return rawEnum.filter((item): item is string => typeof item === "string" && item.length > 0);
}

/**
 * Formats concise, dynamic system prompt guidance listing ONLY the unified host tools
 * and `action` values actually registered for this turn's mode, engine, and wired callbacks.
 */
export function formatUnifiedToolGuidance<T extends UnifiedToolAvailability>(ctx: T): string {
  if (ctx.mode === "text" || resolveToolSurface(ctx.toolSurface ?? ctx.callbacks?.toolSurface) !== "unified") {
    return "";
  }
  const specs = buildUnifiedHostTools(ctx);
  if (specs.length === 0) {
    return "";
  }
  const lines: string[] = [
    `[Registered Press Make Unified Tools (${ctx.mode === "plan" ? "Plan Mode — Read-Only" : "Execute Mode"})]`,
    "Call ONLY these registered host tools with an exact listed `action` value (do not call undeclared legacy tool names):",
  ];
  for (const spec of specs) {
    const actions = extractRegisteredActionEnum(spec);
    if (spec.name === "pressmake_tuning") {
      lines.push("- `pressmake_tuning`: atomically update `src/config.json` via `{ patch }`.");
      continue;
    }
    const actionList = actions.map((action) => `"${action}"`).join(", ");
    if (spec.name === "pressmake_verify" && actions.includes("play_session")) {
      lines.push(
        `- \`pressmake_verify\`: actions = ${actionList} (for "play_session", also pass \`sessionAction: "open"|"act"|"inspect"|"capture"|"close"\`).`,
      );
      continue;
    }
    if (spec.name === "pressmake_audio") {
      lines.push(`- \`pressmake_audio\`: actions = ${actionList} (requires \`outputPath\`).`);
      const hasSfx = actions.includes("sfx");
      const hasMusic = actions.includes("music");
      const sfxInfo = ctx.audioProviders?.sfx;
      const musicInfo = ctx.audioProviders?.music;
      const sfxUnavailable = sfxInfo?.intentState === "unavailable";
      const musicUnavailable = musicInfo?.intentState === "unavailable";
      const hasExternalSfx =
        hasSfx &&
        !sfxUnavailable &&
        (ctx.audioProviders === undefined
          ? true
          : Boolean(sfxInfo) && !isProceduralAudioProvider(sfxInfo));
      const hasExternalMusic =
        hasMusic &&
        !musicUnavailable &&
        (ctx.audioProviders === undefined
          ? true
          : Boolean(musicInfo) && !isProceduralAudioProvider(musicInfo));
      if (hasExternalSfx || hasExternalMusic) {
        const activeAudioActions = [
          ...(hasExternalMusic ? ["`music`"] : []),
          ...(hasExternalSfx ? ["`sfx`"] : []),
        ].join(" + ");
        const providerNames = Array.from(
          new Set(
            [
              hasExternalMusic
                ? (musicInfo?.providerName ?? getBuiltinProviderDefinition(musicInfo?.providerId ?? "")?.displayName)
                : undefined,
              hasExternalSfx
                ? (sfxInfo?.providerName ?? getBuiltinProviderDefinition(sfxInfo?.providerId ?? "")?.displayName)
                : undefined,
            ].filter((name): name is string => Boolean(name)),
          ),
        );
        const providerNote = providerNames.length > 0 ? `（${providerNames.join(" / ")}）` : "";
        const assetPlan =
          hasExternalMusic && hasExternalSfx
            ? "生成 1 首循环 BGM 与 3–5 个核心交互/战斗音效"
            : hasExternalMusic
              ? "生成 1 首循环 BGM"
              : "生成 3–5 个核心交互/战斗音效";
        const threeBridgeHint =
          ctx.engineId === "three-3d"
            ? "，并通过 `@pressmake/three-runtime` 的 `createThreeAudioBridge`（搭配 `fallbackSynth` 与 `getAudioTelemetry()`）统一接入"
            : "";
        lines.push(
          `  - 当前已接入外部音效/音乐生成服务${providerNote}。开发游戏时使用 \`pressmake_audio\`（${activeAudioActions}）${assetPlan}，按返回格式保存至 \`assets/audio/\`${threeBridgeHint}。`,
        );
        lines.push(
          "  - 严禁静默降级：若外部音频生成失败、超时或处于等待/待确认状态，禁止自行改用 `procedural` 或 `providerId=\"pressmake-procedural\"` 替代；必须如实回报状态，等待用户检查服务商连接或明确选择「试用内置音效/音乐」。",
        );
      }
      if (sfxUnavailable || musicUnavailable) {
        const unavailableParts = [
          ...(sfxUnavailable
            ? [sfxInfo?.userNotice || `${sfxInfo?.providerName ?? sfxInfo?.providerId ?? "外部音频服务商"} 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。`]
            : []),
          ...(musicUnavailable
            ? [musicInfo?.userNotice || `${musicInfo?.providerName ?? musicInfo?.providerId ?? "外部音频服务商"} 音乐暂不可用。请检查服务商连接，或选择「试用内置音乐」。`]
            : []),
        ];
        lines.push(
          `  - 外部音频配置当前不可用：${unavailableParts.join(" ")} 严禁擅自调用 \`procedural\` 或 \`providerId="pressmake-procedural"\` 静默替代，必须停止并如实告知用户。`,
        );
      } else if (!hasExternalSfx && !hasExternalMusic) {
        const threeFallbackHint =
          ctx.engineId === "three-3d"
            ? "（或通过 `createThreeAudioBridge` + `combatJuice` 内置程序化合成）"
            : "";
        lines.push(
          `  - 当前未接入外部音频生成服务，请使用 \`procedural\` 动作（\`.wav\` 输出）或 Web Audio${threeFallbackHint}合成基础音效与循环配乐。`,
        );
      }
      continue;
    }
    if (spec.name === "pressmake_plan") {
      lines.push(`- \`pressmake_plan\`: actions = ${actionList} (read-only planning workflow).`);
      continue;
    }
    lines.push(`- \`${spec.name}\`: actions = ${actionList}.`);
  }
  if (ctx.mode === "execute") {
    const godot = ctx.engineId === "godot-4";
    const grayboxTarget = godot ? "a runnable playable scene" : "a compiling, playable graybox (`src/main.ts`)";
    const keepCompilingTarget = godot ? "Keep the project runnable" : "Keep `src/main.ts` compiling";
    lines.push(
      "",
      "[Progressive Live-Growth Workflow (60-Second First Playable)]",
      `- Aim for ${grayboxTarget} in the first few edits (~60s). Start with the genre's main action, a readable outcome, and restart. When a playable template exists, evolve it in place.`,
      `- ${keepCompilingTarget} between coherent edit batches, and hot-swap async generated assets one-by-one with a fallback.`,
    );
    if (!godot) {
      lines.push("- A ready candidate can fill an empty Game stage. An occupied stage offers the next candidate for the player to switch to. Media progress and visual readiness are separate from verified input and restart.");
      if (specs.some((spec) => spec.name === "pressmake_verify" && extractRegisteredActionEnum(spec).includes("play_session"))) {
        lines.push("- After a coherent shell-written batch, use `pressmake_verify` with `action: \"play_session\"` and `sessionAction: \"open\"` to offer an explicit preview. Exercise the main action and restart, then finish the normal verification before sealing.");
      }
    }
  }
  return lines.join("\n");
}

/**
 * Resolves a unified intent tool invocation directly through the canonical `OperationRegistry`,
 * returning its underlying handler name, normalized arguments, and read-only boundary classification.
 * Returns `null` when `toolName` is not one of the unified intent tools (allowing quarantined legacy compat).
 */
export function resolveUnifiedToolDispatch(
  toolName: string,
  rawArgs: Record<string, unknown>,
): ResolvedHostToolDispatch | null {
  const resolved = DEFAULT_OPERATION_REGISTRY.resolveUnifiedInvocation(toolName, rawArgs);
  if (!resolved || !resolved.legacyToolName) {
    return null;
  }
  return {
    unifiedToolName: resolved.unifiedToolName,
    ...(resolved.action !== undefined ? { action: resolved.action } : {}),
    legacyToolName: resolved.legacyToolName,
    legacyArgs: resolved.normalizedArgs,
    readOnly: resolved.readOnly,
  };
}
