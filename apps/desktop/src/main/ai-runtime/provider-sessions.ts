import path from "node:path";
import { app } from "electron";
import {
  AcpCodingSession,
  ClaudeCodeCodingSession,
  CodexCodingSession,
  PiCodingSession,
  StreamingSecretRedactor,
  assertProceduralAudioAuthorized,
  summarizeIntendedExternalAudioProvider,
  type AudioCapability,
  codexProjectPoolKey,
  formatUnifiedToolGuidance,
  getAcpAgentProfile,
  isLoopbackBaseUrl,
  redactAudioDiagnostics,
  redactSecrets,
  redactSessionSnapshot,
  resolveAudioIntentPolicy,
  resolveMediaCapabilitiesStatus,
  type AudioIntentDecision,
  type UnifiedAudioProviderInfo,
  type UnifiedHostToolCallbacks,
} from "@pressmake/agent";
import {
  CodexProjectPermissionsSchema,
  DEFAULT_ACP_AGENT_SETTINGS,
  DEFAULT_ACP_SETTINGS,
  DEFAULT_CLAUDE_CODE_SETTINGS,
  type AcpAgentSettings,
  type AiSettings,
  type CodingRunResult,
  type RuntimeEvent,
} from "@pressmake/protocol";
import type { DesktopMediaExecutor } from "./media-execution.js";
import {
  projectAudioIntentNotice,
  projectAudioNoticeToRuntimeEvent,
} from "./audio-intent-notice.js";
import {
  detectManagedCloudGateway,
  findCachedByokModelMetadata,
  normalizeManagedGatewayUrl,
  redactRuntimeEvent,
  redactStructuredStrings,
  resolveDesktopToolSurface,
} from "./probe-and-diagnostics.js";
import { findCustomProvider, resolveLlmEndpoint } from "./settings-store.js";
import type {
  AgentAudioIntents,
  MainAgentTurnRequest,
  ProviderSessionHost,
  ResolvedDesktopLlmEndpoint,
} from "./types.js";

const isAudioTool = (name: string): boolean => name === "pressmake_audio" ||
  name === "pressmake_generate_sfx" || name === "pressmake_generate_music" || name === "pressmake_generate_audio";

export async function runDesktopAgentTurn(
  host: ProviderSessionHost,
  mediaExecutor: DesktopMediaExecutor,
  params: MainAgentTurnRequest,
  onEvent: (event: RuntimeEvent) => void,
  signal: AbortSignal,
  playSession?: UnifiedHostToolCallbacks["playSession"],
  playtestCandidate?: UnifiedHostToolCallbacks["playtestCandidate"],
): Promise<CodingRunResult> {
  const projectKey = codexProjectPoolKey(params.project.projectId, params.workspaceDir ?? params.request.workspaceDir);
  const token = params.turnToken;
  const pinned = token ? host.pinnedTurnSettings.get(token) : undefined;
  const settings = pinned?.projectKey === projectKey ? pinned.settings : await host.getSettings();
  const toolSurface = pinned?.projectKey === projectKey ? pinned.toolSurface :
    params.toolSurface ?? resolveDesktopToolSurface(process.env);
  if (token && pinned?.projectKey !== projectKey) {
    host.pinnedTurnSettings.set(token, { projectKey, settings, toolSurface });
  }

  const allSecrets = await host.collectAllStoredSecrets();
  let byokEffective: ResolvedDesktopLlmEndpoint | null = null;
  let byokApiKey = "";
  if (settings.activeEngine === "pi-byok") {
    byokEffective = resolveLlmEndpoint(settings);
    const customProvider = findCustomProvider(settings, byokEffective.providerId);
    const isDisabledCustom = Boolean(customProvider && customProvider.enabled === false);
    const isDisabledBuiltin = settings.providers?.[byokEffective.providerId]?.enabled === false;
    if (isDisabledCustom || isDisabledBuiltin) {
      throw new Error("服务商已停用，请在「设置 → 服务商」中启用后再使用。");
    }
    byokApiKey = (await host.getAiSecret(byokEffective.providerId))?.trim() || "";
    const managedGateway = detectManagedCloudGateway(settings);
    const matchesManagedGateway = Boolean(
      managedGateway.configured &&
        managedGateway.gatewayUrl &&
        byokEffective.baseUrl &&
        normalizeManagedGatewayUrl(byokEffective.baseUrl) === managedGateway.gatewayUrl,
    );
    const keylessAllowed =
      Boolean(byokEffective.baseUrl && isLoopbackBaseUrl(byokEffective.baseUrl)) ||
      matchesManagedGateway;
    if (!byokApiKey && !keylessAllowed) {
      throw new Error(
        `尚未配置 "${byokEffective.providerId}" 的 API Key：请打开「设置 → 服务商」填入 Key，或切换到本机 Codex / Claude Code / Antigravity / 本地免 Key 服务商。`,
      );
    }
    if (byokApiKey && !allSecrets.includes(byokApiKey)) allSecrets.push(byokApiKey);
  }

  const streamRedactor = new StreamingSecretRedactor(allSecrets);
  let lastDeltaAttemptId = params.request.attemptId;
  const flushStreamRedactor = () => {
    const tail = streamRedactor.flush();
    if (tail) {
      onEvent({
        type: "assistant_delta",
        attemptId: lastDeltaAttemptId,
        timestamp: new Date().toISOString(),
        text: tail,
      });
    }
  };
  const emittedAudioNoticeKeys = new Set<string>();
  const audioIntents: AgentAudioIntents = {};
  if (token) {
    for (const notice of mediaExecutor.getAudioIntentNotices(params.project.projectId)) {
      if (notice.sessionId === token && notice.actualSource === "external") {
        audioIntents[notice.capability] = { providerId: notice.requestedProvider, providerName: notice.badgeLabel };
      }
    }
  }
  const projectAudioOutcomeToTurn = (
    outcome: Awaited<ReturnType<DesktopMediaExecutor["generateAudioWithSettings"]>>,
  ) => {
    if (!outcome.provenance || outcome.provenance.projectId !== params.project.projectId) return;
    const notice = projectAudioIntentNotice({
      receipt: outcome.provenance,
      ...(outcome.canOfferBuiltinPreview !== undefined
        ? { canOfferBuiltinPreview: outcome.canOfferBuiltinPreview }
        : {}),
      secrets: allSecrets,
    });
    const key = JSON.stringify([notice.dedupeKey, notice.state]);
    if (emittedAudioNoticeKeys.has(key)) return;
    emittedAudioNoticeKeys.add(key);
    onEvent(projectAudioNoticeToRuntimeEvent(notice, params.request.attemptId, allSecrets));
  };

  const safeOnEvent = (ev: RuntimeEvent) => {
    if (ev.type === "tool_finished" && ev.callId.startsWith("audio-notice:")) return;
    if (ev.type === "assistant_delta") {
      lastDeltaAttemptId = ev.attemptId;
      const safeText = streamRedactor.push(ev.text);
      if (safeText) {
        onEvent({ ...ev, text: safeText });
      }
      return;
    }
    let nextEvent = redactRuntimeEvent(ev, allSecrets);
    if (nextEvent.type === "tool_started" && nextEvent.target && isAudioTool(nextEvent.toolName)) {
      nextEvent = { ...nextEvent, target: redactAudioDiagnostics(nextEvent.target, allSecrets) };
    }
    if (nextEvent.type === "tool_finished" && isAudioTool(nextEvent.toolName)) {
      nextEvent = {
        ...nextEvent,
        ...(nextEvent.summary ? { summary: redactAudioDiagnostics(nextEvent.summary, allSecrets).slice(0, 240) } : {}),
        ...(nextEvent.errorMessage ? { errorMessage: redactAudioDiagnostics(nextEvent.errorMessage, allSecrets).slice(0, 240) } : {}),
      };
    }
    // Tool events can occur between two fragments of the same assistant credential.
    onEvent(nextEvent);
  };

  try {
    let configuredProviders: string[] = [];
    let credentialsUnreadable = false;
    try {
      configuredProviders = await host.listAiCredentialIds();
    } catch {
      credentialsUnreadable = true;
      configuredProviders = [];
    }
    const mediaCaps = resolveMediaCapabilitiesStatus({ settings, configuredProviders, credentialsUnreadable });
    const sfxIntent = resolveAudioIntentPolicy({
      capability: "sfx",
      settings,
      capabilities: mediaCaps,
      credentialsUnreadable,
      caller: "agent",
      scope: { projectId: params.project.projectId, ...(token ? { sessionId: token } : {}) },
    });
    const musicIntent = resolveAudioIntentPolicy({
      capability: "music",
      settings,
      capabilities: mediaCaps,
      credentialsUnreadable,
      caller: "agent",
      scope: { projectId: params.project.projectId, ...(token ? { sessionId: token } : {}) },
    });
    const toUnifiedAudioInfo = (decision: AudioIntentDecision): UnifiedAudioProviderInfo =>
      decision.allowed
        ? {
            providerId: decision.provider.id,
            providerName: decision.provider.displayName,
            protocol: decision.protocol,
            intentState: decision.source === "external" ? "usable" : "built-in",
          }
        : {
            providerId: decision.requestedProvider,
            providerName: decision.requestedProviderName,
            intentState: "unavailable",
            reasonCode: decision.reasonCode,
            userNotice: decision.userNotice,
          };
    // Keep SFX/Music callbacks wired whenever usable OR an external intent is retained/unavailable
    // so capability filtering never drops audio status or forces silent procedural fallback.
    const wireSfxCallback = mediaCaps.sfxAvailable || !sfxIntent.allowed;
    const wireMusicCallback = mediaCaps.musicAvailable || !musicIntent.allowed;

    const noticeScope = params.request.attemptId;
    const hostToolCallbacks: UnifiedHostToolCallbacks & { authorizeProceduralAudio: (kind: AudioCapability) => void } = {
      authorizeProceduralAudio: (kind) => {
        const intent = audioIntents[kind] ?? summarizeIntendedExternalAudioProvider({
          capability: kind, settings, capabilities: mediaCaps, credentialsUnreadable,
        });
        assertProceduralAudioAuthorized({
          caller: "agent",
          capability: kind,
          intendedExternalProviders: intent ? {
            [kind]: {
              providerId: redactAudioDiagnostics(intent.providerId, allSecrets),
              providerName: redactAudioDiagnostics(intent.providerName, allSecrets),
            },
          } : {},
        });
      },
      toolSurface,
      libraryRoots: host.libraryRoots,
      mediaOperationScope: token ?? params.request.attemptId,
      getMediaCollectionOptions: (kind, operationId) =>
        host.getOrOpenMediaJobJournal().getJobByOperationId(params.project.projectId, kind, operationId)?.collectionOptions ?? null,
      drainMediaReadyNotices: () =>
        host.backgroundMediaJobs.drainNotices({
          projectId: params.project.projectId,
        }),
      resumeMediaOperation: async (kind, operationId, resumeSignal, opts) => {
        if (kind === "sfx" || kind === "music") {
          mediaExecutor.assertAgentCanResumeAudioOperation(params.project.projectId, kind, operationId);
        }
        return mediaExecutor.resumeMediaOperation(params.project.projectId, kind, operationId, resumeSignal ?? signal, {
          ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
          noticeScope,
        });
      },
      ...(params.project.engineId === "godot-4" && host.godotToolsProvider
        ? { godot: host.godotToolsProvider(params.request.workspaceDir, signal) }
        : {}),
      ...(playtestCandidate ? { playtestCandidate } : {}),
      ...(playSession ? { playSession } : {}),
      ...(mediaCaps.imageAvailable
        ? {
            generateImage: (args) =>
              mediaExecutor.generateImageOperationWithSettings(
                settings,
                {
                  projectId: params.project.projectId,
                  ...(args.operationId ? { idempotencyKey: args.operationId } : {}),
                  prompt: args.prompt,
                  ...(args.providerId ? { providerId: args.providerId } : {}),
                  ...(args.modelId ? { modelId: args.modelId } : {}),
                  ...(args.aspectRatio ? { aspectRatio: args.aspectRatio } : {}),
                  ...(args.transparentBackground !== undefined
                    ? { transparentBackground: args.transparentBackground }
                    : {}),
                  ...(args.referenceImages ? { referenceImages: args.referenceImages } : {}),
                  ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                },
                args.signal ?? signal,
                {
                  ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                  noticeScope,
                },
              ),
          }
        : {}),
      ...(mediaCaps.speechAvailable
        ? {
            generateTts: (args) =>
              mediaExecutor.generateTtsOperationWithSettings(
                settings,
                {
                  projectId: params.project.projectId,
                  ...(args.operationId ? { idempotencyKey: args.operationId } : {}),
                  text: args.text,
                  ...(args.providerId ? { providerId: args.providerId } : {}),
                  ...(args.voice ? { voice: args.voice } : {}),
                  ...(args.stylePrompt ? { stylePrompt: args.stylePrompt } : {}),
                  ...(args.model ? { model: args.model } : {}),
                  ...(args.speakers ? { speakers: args.speakers } : {}),
                  ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                },
                args.signal ?? signal,
                {
                  ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                  noticeScope,
                },
              ),
          }
        : {}),
      ...(wireSfxCallback
        ? {
            generateSfx: async (args) => {
              const outcome = await mediaExecutor.generateAudioWithSettings(
                "sfx",
                settings,
                {
                  projectId: params.project.projectId,
                  prompt: args.prompt,
                  idempotencyKey: args.operationId,
                  caller: "agent",
                  agentAudioIntents: audioIntents,
                  ...(token ? { sessionId: token } : {}),
                  attemptId: params.request.attemptId,
                  ...(args.providerId ? { providerId: args.providerId } : {}),
                  ...(args.model ? { model: args.model } : {}),
                  ...(args.durationSec !== undefined ? { durationSec: args.durationSec } : {}),
                  ...(args.promptInfluence !== undefined ? { promptInfluence: args.promptInfluence } : {}),
                  ...(args.loop !== undefined ? { loop: args.loop } : {}),
                  ...(args.preset ? { preset: args.preset } : {}),
                  ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                },
                args.signal ?? signal,
                {
                  ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                  noticeScope,
                },
              );
              projectAudioOutcomeToTurn(outcome);
              return outcome;
            },
          }
        : {}),
      ...(wireMusicCallback
        ? {
            generateMusic: async (args) => {
              const outcome = await mediaExecutor.generateAudioWithSettings(
                "music",
                settings,
                {
                  projectId: params.project.projectId,
                  prompt: args.prompt,
                  idempotencyKey: args.operationId,
                  caller: "agent",
                  agentAudioIntents: audioIntents,
                  ...(token ? { sessionId: token } : {}),
                  attemptId: params.request.attemptId,
                  ...(args.providerId ? { providerId: args.providerId } : {}),
                  ...(args.model ? { model: args.model } : {}),
                  ...(args.durationSec !== undefined ? { durationSec: args.durationSec } : {}),
                  ...(args.instrumental !== undefined ? { instrumental: args.instrumental } : {}),
                  ...(args.loop !== undefined ? { loop: args.loop } : {}),
                  ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                },
                args.signal ?? signal,
                {
                  ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                  noticeScope,
                },
              );
              projectAudioOutcomeToTurn(outcome);
              return outcome;
            },
          }
        : {}),
      ...(mediaCaps.model3dAvailable
        ? {
            generateModel3d: (args) =>
              mediaExecutor.generateModel3dWithSettings(
                settings,
                {
                  projectId: params.project.projectId,
                  prompt: args.prompt,
                  idempotencyKey: args.operationId,
                  ...(args.providerId ? { providerId: args.providerId } : {}),
                  ...(args.modelId ? { modelId: args.modelId } : {}),
                  ...(args.mode ? { mode: args.mode } : {}),
                  ...(args.referenceImage ? { referenceImage: args.referenceImage } : {}),
                  ...(args.targetPolycount !== undefined ? { targetPolycount: args.targetPolycount } : {}),
                  ...(args.assetProfile !== undefined ? { assetProfile: args.assetProfile } : {}),
                  ...(args.posePreset !== undefined ? { posePreset: args.posePreset } : {}),
                  ...(args.texture !== undefined ? { texture: args.texture } : {}),
                  ...(args.pbr !== undefined ? { pbr: args.pbr } : {}),
                  ...(args.rig !== undefined ? { rig: args.rig } : {}),
                  ...(args.animationPreset !== undefined ? { animationPreset: args.animationPreset } : {}),
                  ...(args.animationPresets !== undefined ? { animationPresets: args.animationPresets } : {}),
                  ...(args.animationActions !== undefined ? { animationActions: args.animationActions } : {}),
                  ...(args.animationPrompts !== undefined ? { animationPrompts: args.animationPrompts } : {}),
                  ...(args.animationInPlace !== undefined ? { animationInPlace: args.animationInPlace } : {}),
                  ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                },
                args.signal ?? signal,
                {
                  ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                  noticeScope,
                },
              ),
          }
        : {}),
    };

    const turnMode = params.request.mode ?? "execute";
    const isExecuteMode = turnMode === "execute";
    const effectiveHostToolCallbacks = turnMode === "text" ? undefined : hostToolCallbacks;
    const unifiedToolGuidance =
      toolSurface === "unified" && turnMode !== "text"
        ? formatUnifiedToolGuidance({
            mode: turnMode,
            engineId: params.project.engineId,
            toolSurface,
            audioProviders: {
              sfx: toUnifiedAudioInfo(sfxIntent),
              music: toUnifiedAudioInfo(musicIntent),
            },
            callbacks: effectiveHostToolCallbacks,
          })
        : "";
    const pendingMediaContext = isExecuteMode
      ? redactAudioDiagnostics(mediaExecutor.formatCrossTurnMediaReceipts(params.project.projectId, toolSurface), allSecrets)
      : "";
    const globalInstructions = settings.customInstructions?.trim();
    const effectiveSystemPrompt = [
      params.request.systemPrompt,
      unifiedToolGuidance,
      isExecuteMode && toolSurface === "legacy"
        ? "外部音频不可用或任务未完成时，保留原任务并报告状态。内置试听须由用户在音频工坊明确操作。"
        : "",
      pendingMediaContext,
      globalInstructions ? `[Global Creator Custom Instructions]\n${globalInstructions}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const effectiveRequest = {
      ...params.request,
      systemPrompt: effectiveSystemPrompt,
      signal,
    };

    let result: CodingRunResult;
    if (settings.activeEngine === "codex-cli") {
      if (!settings.codex.enabled) {
        throw new Error("本机 Codex CLI 尚未启用，请在「设置 → 对话大脑」中先开启连接。");
      }
      const sandboxBaseDir = path.join(app.getPath("userData"), "codex-work");
      const allPermissions = settings.codex.projectPermissions;
      const permissions = CodexProjectPermissionsSchema.parse(
        isExecuteMode && Object.hasOwn(allPermissions, params.project.projectId)
          ? allPermissions[params.project.projectId]
          : {},
      );
      const attemptKey = JSON.stringify([projectKey, params.request.attemptId]);
      const previousAttempt = host.codexAttempts.get(attemptKey);
      const session = params.request.repairFeedback && previousAttempt?.turnToken === token
        ? previousAttempt?.session
        : undefined;
      const activeSession = session ?? new CodexCodingSession({
        ...(settings.codex.binaryPath ? { binaryPath: settings.codex.binaryPath } : {}),
        ...(settings.codex.modelId ? { modelId: settings.codex.modelId } : {}),
        ...(settings.codex.reasoningEffort ? { reasoningEffort: settings.codex.reasoningEffort } : {}),
        ...(settings.codex.serviceTier ? { serviceTier: settings.codex.serviceTier } : {}),
        imageGenerationEnabled: settings.codex.imageGenerationEnabled,
        webSearchMode: settings.codex.webSearchMode,
        shellNetworkMode: permissions.shellNetworkMode,
        allowedMcpServers: permissions.allowedMcpServers,
        serverPool: host.codexPool,
        projectKey: params.project.projectId,
        engineId: params.project.engineId,
        toolSurface,
        sandboxBaseDir,
        ...(params.workspaceDir ? { projectDir: params.workspaceDir } : {}),
        ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
      });
      if (isExecuteMode) {
        host.codexAttempts.delete(attemptKey);
        host.codexAttempts.set(attemptKey, { session: activeSession, ...(token ? { turnToken: token } : {}) });
        if (host.codexAttempts.size > 32) {
          const oldest = host.codexAttempts.keys().next().value;
          if (oldest) host.codexAttempts.delete(oldest);
        }
      }
      result = await activeSession.run(effectiveRequest, safeOnEvent, effectiveHostToolCallbacks, {
        toolSurface,
      });
    } else if (settings.activeEngine === "claude-code") {
      const claudeCfg: NonNullable<AiSettings["claudeCode"]> = {
        ...DEFAULT_CLAUDE_CODE_SETTINGS,
        ...(settings.claudeCode ?? {}),
      };
      if (!claudeCfg.enabled) {
        throw new Error("本机 Claude Code CLI 尚未启用，请在「设置 → 对话大脑」中先开启连接。");
      }
      const session = new ClaudeCodeCodingSession({
        ...(claudeCfg.binaryPath ? { binaryPath: claudeCfg.binaryPath } : {}),
        ...(claudeCfg.modelId ? { modelId: claudeCfg.modelId } : {}),
        ...(claudeCfg.effort ? { effort: claudeCfg.effort } : {}),
        permissionMode: claudeCfg.permissionMode,
        engineId: params.project.engineId,
        ...(effectiveHostToolCallbacks ? { hostToolCallbacks: effectiveHostToolCallbacks } : {}),
        ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
      });
      result = await session.run(effectiveRequest, safeOnEvent, effectiveHostToolCallbacks);
    } else if (settings.activeEngine === "acp-cli") {
      const acpSettings = settings.acp ?? DEFAULT_ACP_SETTINGS;
      const agentId = acpSettings.activeAgentId || "antigravity";
      const profile = getAcpAgentProfile(agentId);
      if (!profile) {
        throw new Error(`未找到 ACP 编程代理配置 "${agentId}"。`);
      }
      const agentCfg: AcpAgentSettings = {
        ...DEFAULT_ACP_AGENT_SETTINGS,
        ...(acpSettings.agents?.[agentId] ?? {}),
      };
      if (!agentCfg.enabled) {
        throw new Error(
          `本机 ${profile.displayName} 尚未启用，请在「设置 → 对话大脑」中先开启连接。`,
        );
      }
      const runtimeStateDir = path.join(path.dirname(host.settingsPath), "acp-runtime");
      const session = new AcpCodingSession({
        agentId: profile.id,
        ...(agentCfg.binaryPath ? { binaryPath: agentCfg.binaryPath } : {}),
        ...(agentCfg.modelId ? { modelId: agentCfg.modelId } : {}),
        ...(agentCfg.effort ? { effort: agentCfg.effort } : {}),
        permissionMode: agentCfg.permissionMode,
        sandbox: agentCfg.sandbox,
        engineId: params.project.engineId,
        toolSurface,
        runtimeStateDir,
        projectId: params.project.projectId,
        ...(effectiveHostToolCallbacks ? { hostToolCallbacks: effectiveHostToolCallbacks } : {}),
        ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
      });
      result = await session.run(effectiveRequest, safeOnEvent, effectiveHostToolCallbacks);
    } else {
      const cachedMeta = findCachedByokModelMetadata(
        host.byokModelsCache,
        byokEffective!.presetId,
        byokEffective!.providerId,
        byokEffective!.modelId,
      );
      // Omit presetId when using a custom provider or explicit built-in baseUrl override so PiCodingSession honors baseUrl directly.
      const useDirectEndpoint =
        byokEffective!.isCustomProvider ||
        (byokEffective!.allowBaseUrlOverride && Boolean(byokEffective!.baseUrl));
      const session = new PiCodingSession({
        cwd: params.request.workspaceDir,
        ...(useDirectEndpoint ? {} : { presetId: byokEffective!.presetId }),
        provider: byokEffective!.providerId,
        modelId: byokEffective!.modelId,
        ...(byokEffective!.baseUrl ? { baseUrl: byokEffective!.baseUrl } : {}),
        apiProtocol: byokEffective!.apiProtocol,
        ...(settings.byok.thinkingLevel ? { thinkingLevel: settings.byok.thinkingLevel } : {}),
        ...(cachedMeta ? { modelMetadata: cachedMeta } : {}),
        ...(byokApiKey ? { apiKey: byokApiKey } : {}),
        engineId: params.project.engineId,
        ...(effectiveHostToolCallbacks ? { hostToolCallbacks: effectiveHostToolCallbacks } : {}),
        ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
      });
      result = await session.run(effectiveRequest, safeOnEvent);
    }

    flushStreamRedactor();
    return {
      ...result,
      finalText: redactSecrets(result.finalText, allSecrets),
      snapshot: redactSessionSnapshot(result.snapshot, allSecrets),
      ...(result.plan ? { plan: redactStructuredStrings(result.plan, allSecrets) } : {}),
      ...(result.questionnaire ? { questionnaire: redactStructuredStrings(result.questionnaire, allSecrets) } : {}),
      ...(result.errorMessage
        ? { errorMessage: redactSecrets(result.errorMessage, allSecrets) }
        : {}),
    };
  } catch (err) {
    flushStreamRedactor();
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), allSecrets);
    const sanitized = new Error(msg);
    if (err instanceof Error && err.name) sanitized.name = err.name;
    throw sanitized;
  }
}
