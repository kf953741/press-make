import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { synthesizeProceduralWavBuffer } from "@pressmake/core";
import { AiSettingsSchema, type AiSettings } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  AudioIntentPolicyError,
  BUILTIN_AUDIO_LABEL_ZH,
  PROCEDURAL_AUDIO_PROVIDER_ID,
  assertAmbientLoopFallbackAuthorized,
  assertProceduralAudioAuthorized,
  classifyAudioHttpStatus,
  classifyAudioProviderError,
  deriveAudioFallbackSubKey,
  formatAmbientLoopFallbackBadge,
  formatAudioExternalPendingNotice,
  formatAudioPlaybackFallbackWarning,
  formatAudioProviderDetailedUnavailableNotice,
  formatAudioProviderUnavailableNotice,
  formatAudioUnknownOutcomeNotice,
  formatBuiltinPreviewCompletedBadge,
  formatBuiltinPreviewPendingNotice,
  formatExternalAudioVerifiedBadge,
  parseRetryAfterHeaderMs,
  redactAudioDiagnostics,
  resolveAudioIntentPolicy,
  resolveMusicFailureRecoveryPlan,
  sanitizeAudioProviderDiagnosticText,
  sanitizeAudioReceipt,
  sanitizeProviderRequestId,
  sanitizeRemoteJobId,
  verifyExternalAudioTruth,
  type AudioProvenanceReceipt,
  type ProceduralAudioConsent,
} from "./audio-intent-policy.js";
import { resolveMediaCapabilitiesStatus } from "./provider-registry.js";

const CANARIES = [
  "sk_canary_secret_999",
  "canary_key_123",
  "canary_token_456",
  "canary_url_789",
] as const;

function makeSettings(overrides?: Partial<AiSettings>): AiSettings {
  return {
    ...AiSettingsSchema.parse({}),
    ...overrides,
  };
}

function withElevenLabsConfigured(opts?: {
  enabled?: boolean;
  defaultSfx?: boolean;
  defaultMusic?: boolean;
  sfxModel?: string;
  musicModel?: string;
}): AiSettings {
  const enabled = opts?.enabled ?? true;
  return AiSettingsSchema.parse({
    providers: {
      elevenlabs: { enabled },
    },
    mediaDefaults: {
      ...(opts?.defaultSfx
        ? {
            sfx: {
              providerId: "elevenlabs",
              modelId: opts.sfxModel ?? "eleven_text_to_sound_v3",
            },
          }
        : {}),
      ...(opts?.defaultMusic
        ? {
            music: {
              providerId: "elevenlabs",
              modelId: opts.musicModel ?? "music_v2_5",
            },
          }
        : {}),
    },
  });
}

describe("Item 68 · Explicit Audio Intent Policy & Zero Silent Procedural Fallback", () => {
  describe("independent SFX & BGM intent precedence and zero silent degradation", () => {
    it("resolves explicit external default when credentials are present and keeps SFX/BGM independent", () => {
      const settings = withElevenLabsConfigured({ defaultSfx: true, defaultMusic: false });
      const caps = resolveMediaCapabilitiesStatus({
        settings,
        configuredProviders: ["elevenlabs"],
      });

      const sfx = resolveAudioIntentPolicy({
        capability: "sfx",
        settings,
        capabilities: caps,
        caller: "workbench",
      });
      expect(sfx.allowed).toBe(true);
      if (sfx.allowed) {
        expect(sfx.provider.id).toBe("elevenlabs");
        expect(sfx.source).toBe("external");
        expect(sfx.mode).toBe("configured_default");
        expect(sfx.modelId).toBe("eleven_text_to_sound_v3");
      }

      // Music in Auto mode prefers usable external ElevenLabs too
      const music = resolveAudioIntentPolicy({
        capability: "music",
        settings,
        capabilities: caps,
        caller: "workbench",
      });
      expect(music.allowed).toBe(true);
      if (music.allowed) {
        expect(music.provider.id).toBe("elevenlabs");
        expect(music.source).toBe("external");
        expect(music.mode).toBe("auto");
      }
    });

    it("retains configured external default and NEVER falls back to procedural when credentials are missing, unreadable, disabled, or model is stale", () => {
      // 1. Missing credentials
      const settings = withElevenLabsConfigured({ defaultSfx: true, defaultMusic: true });
      const missingCaps = resolveMediaCapabilitiesStatus({
        settings,
        configuredProviders: [],
      });
      expect(missingCaps.configuredDefaults.sfx?.providerId).toBe("elevenlabs");
      expect(missingCaps.configuredDefaults.music?.providerId).toBe("elevenlabs");
      // Critical regression check for provider-registry.ts:847-920: MUST NOT fall through to pressmake-procedural!
      expect(missingCaps.resolvedDefaults.sfx).toBeNull();
      expect(missingCaps.resolvedDefaults.music).toBeNull();

      for (const capability of ["sfx", "music"] as const) {
        const decision = resolveAudioIntentPolicy({
          capability,
          settings,
          capabilities: missingCaps,
          caller: "workbench",
        });
        expect(decision.allowed).toBe(false);
        if (!decision.allowed) {
          expect(decision.reasonCode).toBe("credentials_missing");
          expect(decision.requestedProvider).toBe("elevenlabs");
          expect(decision.canOfferBuiltinPreview).toBe(true);
          expect(decision.userNotice).toBe(
            capability === "sfx"
              ? "ElevenLabs 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。"
              : "ElevenLabs 音乐暂不可用。请检查服务商连接，或选择「试用内置音乐」。",
          );
        }
      }

      // 2. Unreadable SecretStore / Keychain failure
      const unreadableCaps = resolveMediaCapabilitiesStatus({
        settings,
        configuredProviders: [],
        credentialsUnreadable: true,
      });
      expect(unreadableCaps.resolvedDefaults.sfx).toBeNull();
      const unreadableDecision = resolveAudioIntentPolicy({
        capability: "sfx",
        settings,
        capabilities: unreadableCaps,
        credentialsUnreadable: true,
        caller: "agent",
      });
      expect(unreadableDecision.allowed).toBe(false);
      if (!unreadableDecision.allowed) {
        expect(unreadableDecision.reasonCode).toBe("secret_store_unreadable");
        expect(unreadableDecision.userNotice).toBe(
          "ElevenLabs 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。",
        );
      }

      // 3. Disabled provider configured as default
      const disabledSettings = withElevenLabsConfigured({ enabled: false, defaultSfx: true });
      const disabledCaps = resolveMediaCapabilitiesStatus({
        settings: disabledSettings,
        configuredProviders: ["elevenlabs"],
      });
      expect(disabledCaps.resolvedDefaults.sfx).toBeNull();
      const disabledDecision = resolveAudioIntentPolicy({
        capability: "sfx",
        settings: disabledSettings,
        capabilities: disabledCaps,
        caller: "workbench",
      });
      expect(disabledDecision.allowed).toBe(false);
      if (!disabledDecision.allowed) {
        expect(disabledDecision.reasonCode).toBe("provider_disabled");
      }

      // The configured value remains visible even when the model is no longer in the catalog.
      const staleSettings = withElevenLabsConfigured({
        defaultSfx: true,
        sfxModel: "eleven_deprecated_model_v0",
      });
      const staleCaps = resolveMediaCapabilitiesStatus({
        settings: staleSettings,
        configuredProviders: ["elevenlabs"],
      });
      expect(staleCaps.configuredDefaults.sfx?.modelId).toBe("eleven_deprecated_model_v0");
      expect(staleCaps.resolvedDefaults.sfx).toBeNull();
      const staleDecision = resolveAudioIntentPolicy({
        capability: "sfx",
        settings: staleSettings,
        capabilities: staleCaps,
        caller: "workbench",
      });
      expect(staleDecision).toMatchObject({
        allowed: false,
        requestedProvider: "elevenlabs",
        requestedModel: "eleven_deprecated_model_v0",
        reasonCode: "model_invalid",
      });

      // Disconnected + stale model still retains configuredDefaults and blocks (never procedural)
      const staleDisconnectedCaps = resolveMediaCapabilitiesStatus({
        settings: staleSettings,
        configuredProviders: [],
      });
      expect(staleDisconnectedCaps.configuredDefaults.sfx?.modelId).toBe("eleven_deprecated_model_v0");
      expect(staleDisconnectedCaps.resolvedDefaults.sfx).toBeNull();
      const staleBlocked = resolveAudioIntentPolicy({
        capability: "sfx",
        settings: staleSettings,
        capabilities: staleDisconnectedCaps,
        caller: "workbench",
      });
      expect(staleBlocked.allowed).toBe(false);
      if (!staleBlocked.allowed) {
        expect(staleBlocked.requestedProvider).toBe("elevenlabs");
        expect(staleBlocked.requestedModel).toBe("eleven_deprecated_model_v0");
      }
    });

    it("keeps Auto mode truthful: stops on broken enabled external provider, excludes knowingly disabled unused provider, labels offline Auto as 内置音频", () => {
      // Auto with NO external provider configured -> visibly labeled 内置音频
      const base = makeSettings();
      const baseCaps = resolveMediaCapabilitiesStatus({ settings: base, configuredProviders: [] });
      const offlineAuto = resolveAudioIntentPolicy({
        capability: "sfx",
        settings: base,
        capabilities: baseCaps,
        caller: "workbench",
      });
      expect(offlineAuto.allowed).toBe(true);
      if (offlineAuto.allowed) {
        expect(offlineAuto.provider.id).toBe(PROCEDURAL_AUDIO_PROVIDER_ID);
        expect(offlineAuto.source).toBe("built-in");
        expect(offlineAuto.badgeLabel).toBe(BUILTIN_AUDIO_LABEL_ZH);
      }

      // Auto with an unused provider that the user knowingly disabled -> stays out of Auto
      const disabledUnused = withElevenLabsConfigured({ enabled: false, defaultSfx: false });
      const disabledUnusedCaps = resolveMediaCapabilitiesStatus({
        settings: disabledUnused,
        configuredProviders: ["elevenlabs"],
      });
      expect(disabledUnusedCaps.resolvedDefaults.sfx?.providerId).toBe(PROCEDURAL_AUDIO_PROVIDER_ID);
      const autoSkippingDisabled = resolveAudioIntentPolicy({
        capability: "sfx",
        settings: disabledUnused,
        capabilities: disabledUnusedCaps,
        caller: "workbench",
      });
      expect(autoSkippingDisabled.allowed).toBe(true);
      if (autoSkippingDisabled.allowed) {
        expect(autoSkippingDisabled.provider.id).toBe(PROCEDURAL_AUDIO_PROVIDER_ID);
        expect(autoSkippingDisabled.badgeLabel).toBe("内置音频");
      }

      // Explicit per-request selection of that same disabled provider -> MUST STOP with error
      const explicitDisabled = resolveAudioIntentPolicy({
        capability: "sfx",
        settings: disabledUnused,
        capabilities: disabledUnusedCaps,
        requestedProviderId: "elevenlabs",
        caller: "workbench",
      });
      expect(explicitDisabled.allowed).toBe(false);
      if (!explicitDisabled.allowed) {
        expect(explicitDisabled.reasonCode).toBe("provider_disabled");
      }

      // Auto when an enabled external provider was configured in settings (e.g. missing key) -> MUST STOP, never silent fallback
      const brokenEnabled = withElevenLabsConfigured({ enabled: true, defaultSfx: false });
      const brokenCaps = resolveMediaCapabilitiesStatus({
        settings: brokenEnabled,
        configuredProviders: [],
      });
      expect(brokenCaps.resolvedDefaults.sfx).toBeNull();
      const autoBroken = resolveAudioIntentPolicy({
        capability: "sfx",
        settings: brokenEnabled,
        capabilities: brokenCaps,
        caller: "agent",
      });
      expect(autoBroken.allowed).toBe(false);
      if (!autoBroken.allowed) {
        expect(autoBroken.requestedProvider).toBe("elevenlabs");
        expect(autoBroken.reasonCode).toBe("credentials_missing");
      }
    });

    it("isolates SFX and BGM capabilities when provider only supports one capability", () => {
      const sfxOnlySettings = AiSettingsSchema.parse({
        customProviders: [
          {
            id: "sfx-only-cloud",
            displayName: "SFX Only Cloud",
            enabled: true,
            baseUrl: "https://sfx.example.test/v1",
            capabilities: ["sfx"],
            sfxProtocol: "elevenlabs-sfx",
            llmModels: [],
            imageModels: [],
            speechModels: [],
            sfxModels: ["sfx-v1"],
            musicModels: [],
            model3dModels: [],
          },
        ],
        mediaDefaults: {
          sfx: { providerId: "sfx-only-cloud", modelId: "sfx-v1" },
          music: { providerId: "sfx-only-cloud", modelId: "music_v2_5" },
        },
      });
      const caps = resolveMediaCapabilitiesStatus({
        settings: sfxOnlySettings,
        configuredProviders: ["sfx-only-cloud"],
      });

      const sfxDecision = resolveAudioIntentPolicy({
        capability: "sfx",
        settings: sfxOnlySettings,
        capabilities: caps,
        caller: "workbench",
      });
      expect(sfxDecision.allowed).toBe(true);

      const musicDecision = resolveAudioIntentPolicy({
        capability: "music",
        settings: sfxOnlySettings,
        capabilities: caps,
        caller: "workbench",
      });
      expect(musicDecision.allowed).toBe(false);
      if (!musicDecision.allowed) {
        expect(musicDecision.reasonCode).toBe("capability_unsupported");
        expect(musicDecision.userNotice).toBe(
          "SFX Only Cloud 音乐暂不可用。请检查服务商连接，或选择「试用内置音乐」。",
        );
      }
    });

    it("allows deliberate explicit built-in selection by workbench user and labels it 内置音频", () => {
      const settings = withElevenLabsConfigured({ defaultSfx: true });
      const caps = resolveMediaCapabilitiesStatus({
        settings,
        configuredProviders: ["elevenlabs"],
      });

      const decision = resolveAudioIntentPolicy({
        capability: "sfx",
        settings,
        capabilities: caps,
        requestedProviderId: PROCEDURAL_AUDIO_PROVIDER_ID,
        caller: "workbench",
      });
      expect(decision.allowed).toBe(true);
      if (decision.allowed) {
        expect(decision.provider.id).toBe(PROCEDURAL_AUDIO_PROVIDER_ID);
        expect(decision.source).toBe("built-in");
        expect(decision.badgeLabel).toBe("内置音频");
      }
    });
  });

  describe("consent spoofing & direct procedural bypass protection", () => {
    const settings = withElevenLabsConfigured({ defaultSfx: true, defaultMusic: true });
    const caps = resolveMediaCapabilitiesStatus({
      settings,
      configuredProviders: ["elevenlabs"],
    });

    it("blocks agent passing providerId='pressmake-procedural' without explicit bound user consent", () => {
      const decision = resolveAudioIntentPolicy({
        capability: "sfx",
        settings,
        capabilities: caps,
        requestedProviderId: PROCEDURAL_AUDIO_PROVIDER_ID,
        caller: "agent",
        scope: { projectId: "proj-a", sessionId: "sess-1", operationId: "op-hit-1" },
      });
      expect(decision.allowed).toBe(false);
      if (!decision.allowed) {
        expect(decision.reasonCode).toBe("procedural_consent_required");
        expect(decision.requestedProvider).toBe("elevenlabs");
        expect(decision.userNotice).toBe(
          "ElevenLabs 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。",
        );
      }
    });

    it("blocks direct audio.procedural calls via assertProceduralAudioAuthorized unless exact bound user consent is present", () => {
      // No consent
      expect(() =>
        assertProceduralAudioAuthorized({
          capability: "sfx",
          settings,
          capabilities: caps,
          caller: "agent",
          projectId: "proj-a",
          sessionId: "sess-1",
          operationId: "op-sword-slash",
        }),
      ).toThrowError(AudioIntentPolicyError);

      // Forged consent (grantedByUser: false)
      expect(() =>
        assertProceduralAudioAuthorized({
          capability: "sfx",
          settings,
          capabilities: caps,
          caller: "agent",
          projectId: "proj-a",
          sessionId: "sess-1",
          operationId: "op-sword-slash",
          consent: {
            projectId: "proj-a",
            sessionId: "sess-1",
            operationId: "op-sword-slash",
            capability: "sfx",
            grantedByUser: false as unknown as true,
            source: "user_turn_confirmation",
          },
        }),
      ).toThrowError(/procedural_consent_required|暂不可用/);

      // Replayed consent across wrong project / session / operation / capability (NO durable implicit opt-in!)
      const validForHit: ProceduralAudioConsent = {
        projectId: "proj-a",
        sessionId: "sess-1",
        operationId: "op-sword-slash",
        capability: "sfx",
        grantedByUser: true,
        source: "workbench_ui",
        originExternalProvider: "elevenlabs",
        originExternalOperationId: "op-ext-1",
      };

      const mismatchedCases = [
        { projectId: "proj-b", sessionId: "sess-1", operationId: "op-sword-slash", capability: "sfx" as const },
        { projectId: "proj-a", sessionId: "sess-2", operationId: "op-sword-slash", capability: "sfx" as const },
        { projectId: "proj-a", sessionId: "sess-1", operationId: "op-other-op", capability: "sfx" as const },
        { projectId: "proj-a", sessionId: "sess-1", operationId: "op-sword-slash", capability: "music" as const },
      ];
      for (const scope of mismatchedCases) {
        let caught: unknown;
        try {
          assertProceduralAudioAuthorized({
            ...scope,
            settings,
            capabilities: caps,
            caller: "agent",
            consent: validForHit,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(AudioIntentPolicyError);
        expect((caught as AudioIntentPolicyError).reasonCode).toBe("procedural_consent_mismatch");
      }

      // Exact bound consent succeeds and carries fallback preview provenance badge
      const authorized = assertProceduralAudioAuthorized({
        capability: "sfx",
        settings,
        capabilities: caps,
        caller: "agent",
        projectId: "proj-a",
        sessionId: "sess-1",
        operationId: "op-sword-slash",
        consent: validForHit,
      });
      expect(authorized).toMatchObject({
        authorized: true,
        source: "built-in",
        reasonCode: "ok_builtin_preview",
        badgeLabel: "内置试听 · 原 ElevenLabs 任务未完成",
        originExternalProvider: "elevenlabs",
        originExternalOperationId: "op-ext-1",
      });
    });

    it("supports host-tools delegate pattern with precomputed intendedExternalProviders", () => {
      expect(() =>
        assertProceduralAudioAuthorized({
          capability: "music",
          caller: "agent",
          projectId: "proj-a",
          sessionId: "sess-1",
          operationId: "assets/audio/bgm.wav",
          intendedExternalProviders: {
            music: { providerId: "elevenlabs", providerName: "ElevenLabs" },
          },
        }),
      ).toThrowError(AudioIntentPolicyError);

      // When no external provider is intended for music, local procedural stays authorized
      const ok = assertProceduralAudioAuthorized({
        capability: "music",
        caller: "agent",
        projectId: "proj-a",
        sessionId: "sess-1",
        operationId: "assets/audio/bgm.wav",
        intendedExternalProviders: { music: null },
      });
      expect(ok).toMatchObject({ authorized: true, source: "built-in", badgeLabel: "内置音频" });
    });
  });

  describe("plain-Chinese copy table & strict canary secret redaction", () => {
    it("matches every required Item 68 plain-Chinese copy template verbatim", () => {
      expect(formatAudioProviderUnavailableNotice("ElevenLabs", "sfx")).toBe(
        "ElevenLabs 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。",
      );
      expect(formatAudioProviderUnavailableNotice("ElevenLabs", "music")).toBe(
        "ElevenLabs 音乐暂不可用。请检查服务商连接，或选择「试用内置音乐」。",
      );
      expect(formatAudioExternalPendingNotice("ElevenLabs")).toBe(
        "ElevenLabs 已收到请求。可在音频任务中查看进度。",
      );
      expect(formatAudioUnknownOutcomeNotice("ElevenLabs")).toBe(
        "ElevenLabs 任务状态暂无法确认。请先查看原任务结果。",
      );
      expect(formatBuiltinPreviewPendingNotice("sfx")).toBe("正在生成内置试听音效。");
      expect(formatBuiltinPreviewPendingNotice("music")).toBe("正在生成内置试听音乐。");
      expect(formatBuiltinPreviewCompletedBadge("ElevenLabs")).toBe("内置试听 · 原 ElevenLabs 任务未完成");
      expect(formatBuiltinPreviewCompletedBadge()).toBe("内置音频");
      expect(formatExternalAudioVerifiedBadge("ElevenLabs")).toBe("ElevenLabs · 已生成");
      expect(formatAudioPlaybackFallbackWarning("重击")).toBe("本局的「重击」音效读取失败，暂用内置音效。");
    });

    it("strips all canary secrets from diagnostics, receipts, remote job IDs, and error classifications", () => {
      const poisoned =
        "Upstream failed: sk_canary_secret_999; headers xi-api-key: canary_key_123, Authorization: Bearer canary_token_456; url https://cdn.elevenlabs.io/audio.mp3?token=canary_url_789&sig=abc123";
      const redacted = redactAudioDiagnostics(poisoned, CANARIES);
      for (const canary of CANARIES) {
        expect(redacted).not.toContain(canary);
      }
      expect(redacted).toContain("[REDACTED_SECRET]");

      // Static header name without value remains readable
      expect(redactAudioDiagnostics("ElevenLabs API key (xi-api-key) is required")).toContain("xi-api-key");

      // Remote job IDs carrying secrets or signed URLs are dropped
      expect(sanitizeRemoteJobId("job_valid-123")).toBe("job_valid-123");
      expect(sanitizeRemoteJobId("sk_canary_secret_999", CANARIES)).toBeUndefined();
      expect(sanitizeRemoteJobId("https://cdn.example.test/job?token=canary_url_789", CANARIES)).toBeUndefined();

      // Sanitized AudioProvenanceReceipt leaks zero canaries
      const dirtyReceipt: AudioProvenanceReceipt = {
        projectId: "proj-a",
        sessionId: "sess-1",
        attemptId: "att-1",
        operationId: "op-1",
        capability: "sfx",
        requestedProvider: "elevenlabs",
        requestedModel: "eleven_text_to_sound_v3",
        actualProvider: "elevenlabs",
        actualSource: "external",
        state: "failed",
        reasonCode: "auth_failed",
        sanitizedRemoteJobId: "sk_canary_secret_999",
        userNotice: `ElevenLabs error ${poisoned}`,
      };
      const cleanReceipt = sanitizeAudioReceipt(dirtyReceipt, CANARIES);
      const serialized = JSON.stringify(cleanReceipt);
      for (const canary of CANARIES) {
        expect(serialized).not.toContain(canary);
      }
      expect(cleanReceipt.sanitizedRemoteJobId).toBeUndefined();

      // Error classification covers 401/403/402/429/400/422/5xx/timeout/network/invalid_payload
      expect(classifyAudioHttpStatus(401).reasonCode).toBe("auth_failed");
      expect(classifyAudioHttpStatus(403).reasonCode).toBe("auth_failed");
      expect(classifyAudioHttpStatus(402).reasonCode).toBe("quota_or_rate_limited");
      expect(classifyAudioHttpStatus(429).reasonCode).toBe("quota_or_rate_limited");
      expect(classifyAudioHttpStatus(400).reasonCode).toBe("validation_failed");
      expect(classifyAudioHttpStatus(422).reasonCode).toBe("validation_failed");
      expect(classifyAudioHttpStatus(503).reasonCode).toBe("provider_error");
      expect(classifyAudioProviderError(new Error(`AbortError timed out ${poisoned}`)).reasonCode).toBe("timeout");
      expect(classifyAudioProviderError(new Error("fetch failed ECONNREFUSED")).reasonCode).toBe("network_error");
      expect(classifyAudioProviderError(new Error("invalid binary audio payload")).reasonCode).toBe("invalid_payload");
    });
  });

  describe("end-to-end external audio truth verification (anti-spoofing)", () => {
    it("accepts verified external bytes matching receipt SHA-256 + playback source='asset' and rejects forged procedural WAVs, wrong project, or fallback/muted/blocked playback", () => {
      const realExternalBytes = synthesizeProceduralWavBuffer({ preset: "hit", seed: 101 }).wavBuffer;
      const disguisedProceduralBytes = synthesizeProceduralWavBuffer({ preset: "coin", seed: 202 }).wavBuffer;
      const realSha = sha256Hex(realExternalBytes);

      const validReceipt: AudioProvenanceReceipt = {
        projectId: "proj-a",
        operationId: "sfx-heavy-hit",
        capability: "sfx",
        requestedProvider: "elevenlabs",
        requestedModel: "eleven_text_to_sound_v3",
        actualProvider: "elevenlabs",
        actualModel: "eleven_text_to_sound_v3",
        actualSource: "external",
        state: "verified",
        reasonCode: "ok_external",
        artifactSha256: realSha,
        format: "audio/wav",
        durationSec: 0.4,
      };

      // Valid external truth passes
      expect(
        verifyExternalAudioTruth({
          receipt: validReceipt,
          bytes: realExternalBytes,
          expectedProjectId: "proj-a",
          expectedCapability: "sfx",
          expectedAssetPath: "assets/audio/heavy-hit.wav",
          playbackCue: {
            source: "asset", assetSha256: realSha, assetPath: "assets/audio/heavy-hit.wav",
            loaded: true, unlocked: true, assetPlayCount: 1,
          },
        }),
      ).toEqual({ ok: true, actualSha256: realSha, reasons: [] });

      const wrongPlayback = verifyExternalAudioTruth({
        receipt: validReceipt,
        bytes: realExternalBytes,
        expectedOperationId: "a-different-revision-operation",
        expectedAssetPath: "assets/audio/heavy-hit.wav",
        playbackCue: {
          source: "asset", assetPath: "assets/audio/procedural-heavy-hit.wav",
          loaded: true, unlocked: true, assetPlayCount: 0, fallbackPlayCount: 1,
        },
      });
      expect(wrongPlayback.reasons).toEqual(expect.arrayContaining([
        "operation_mismatch", "playback_sha256_mismatch", "playback_path_mismatch",
        "playback_not_observed", "playback_used_fallback",
      ]));

      // Procedural WAV disguised with external filename/title fails digest & provenance
      const disguisedCheck = verifyExternalAudioTruth({
        receipt: validReceipt,
        bytes: disguisedProceduralBytes,
        expectedProjectId: "proj-a",
        expectedCapability: "sfx",
        playbackCue: { source: "asset", assetSha256: sha256Hex(disguisedProceduralBytes) },
      });
      expect(disguisedCheck.ok).toBe(false);
      expect(disguisedCheck.reasons).toContain("artifact_sha256_mismatch");

      // Built-in receipt cannot pass external truth even when bytes match
      const builtinReceipt: AudioProvenanceReceipt = {
        ...validReceipt,
        actualProvider: PROCEDURAL_AUDIO_PROVIDER_ID,
        actualSource: "built-in",
        state: "fallback_preview",
      };
      const builtinCheck = verifyExternalAudioTruth({
        receipt: builtinReceipt,
        bytes: realExternalBytes,
        expectedProjectId: "proj-a",
        expectedCapability: "sfx",
      });
      expect(builtinCheck.ok).toBe(false);
      expect(builtinCheck.reasons).toContain("not_external_provider");
      expect(builtinCheck.reasons).toContain("receipt_state_fallback_preview");

      // Wrong project / capability fails
      const wrongScope = verifyExternalAudioTruth({
        receipt: validReceipt,
        bytes: realExternalBytes,
        expectedProjectId: "proj-b",
        expectedCapability: "music",
      });
      expect(wrongScope.ok).toBe(false);
      expect(wrongScope.reasons).toEqual(expect.arrayContaining(["project_mismatch", "capability_mismatch"]));

      // Corrupt / 0-byte audio fails
      const corruptCheck = verifyExternalAudioTruth({
        receipt: { ...validReceipt, artifactSha256: sha256Hex(Buffer.alloc(0)) },
        bytes: Buffer.alloc(0),
      });
      expect(corruptCheck.ok).toBe(false);
      expect(corruptCheck.reasons).toContain("invalid_or_empty_audio_bytes");

      // Playback fallback / muted / blocked each fail external playback condition
      for (const badSource of ["fallback", "muted", "blocked"] as const) {
        const res = verifyExternalAudioTruth({
          receipt: validReceipt,
          bytes: realExternalBytes,
          expectedProjectId: "proj-a",
          expectedCapability: "sfx",
          playbackCue: { source: badSource },
        });
        expect(res.ok).toBe(false);
        expect(res.reasons).toContain(`playback_source_${badSource}`);
      }
    });
  });

  describe("dependency boundary guard", () => {
    it("keeps playwright-core completely out of @pressmake/agent package dependencies and audio modules", async () => {
      const pkgRoot = path.resolve(import.meta.dirname, "..");
      const pkgJson = JSON.parse(await readFile(path.join(pkgRoot, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      };
      expect(pkgJson.dependencies?.["playwright-core"]).toBeUndefined();
      expect(pkgJson.devDependencies?.["playwright-core"]).toBeUndefined();
      expect(pkgJson.peerDependencies?.["playwright-core"]).toBeUndefined();

      for (const rel of [
        "src/audio-intent-policy.ts",
        "src/audio-providers.ts",
        "src/elevenlabs-audio.ts",
        "src/provider-registry.ts",
      ]) {
        const src = await readFile(path.join(pkgRoot, rel), "utf8");
        expect(src).not.toMatch(/playwright-core/);
      }
    });
  });

  describe("Item 99 · Music 402/429 recovery policy, ambient loop consent & anti-spoofing", () => {
    it("allows at most one model fallback with a distinct sub-key ONLY on confirmed model_access_denied when accepted", () => {
      const base = {
        capability: "music" as const,
        protocol: "elevenlabs-music" as const,
        providerId: "elevenlabs",
        operationId: "op-f1-race-bgm",
        requestedModel: "music_v2_5",
        availableModels: ["music_v2_5", "music_v1"],
        supportsAmbientLoopAlternative: true,
        acceptModelFallback: true,
      };

      // Allowed: explicit model_access_denied + confirmedNotExecuted + accepted + not strictly pinned
      const allowed = resolveMusicFailureRecoveryPlan({
        ...base,
        classification: {
          reasonCode: "model_invalid",
          httpStatus: 402,
          confirmedNotExecuted: true,
          providerErrorCode: "model_access_denied",
          providerErrorCategory: "model_unavailable",
          safeDiagnostic: "requested model is not available [model_access_denied] (HTTP 402)",
        },
      });
      expect(allowed.action).toBe("retry_alternate_model");
      if (allowed.action === "retry_alternate_model") {
        expect(allowed.fallbackModelId).toBe("music_v1");
        expect(allowed.maxAttempts).toBe(1);
        expect(allowed.fallbackIdempotencyKey).not.toBe(base.operationId);
        expect(allowed.fallbackIdempotencyKey).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
        expect(allowed.fallbackIdempotencyKey).toBe(deriveAudioFallbackSubKey(base.operationId, "model", "music_v1"));
      }

      // Blocked when budget already spent (priorModelFallbackCount >= 1)
      const exhausted = resolveMusicFailureRecoveryPlan({
        ...base,
        priorModelFallbackCount: 1,
        classification: {
          reasonCode: "model_invalid",
          httpStatus: 402,
          confirmedNotExecuted: true,
          providerErrorCode: "model_access_denied",
          providerErrorCategory: "model_unavailable",
          safeDiagnostic: "model_access_denied",
        },
      });
      expect(exhausted).toMatchObject({ action: "fail", reason: "fallback_budget_exhausted" });

      // Blocked when user strictly pinned model or did not accept model fallback
      expect(
        resolveMusicFailureRecoveryPlan({
          ...base,
          strictModelRequired: true,
          classification: {
            reasonCode: "model_invalid",
            httpStatus: 402,
            confirmedNotExecuted: true,
            providerErrorCode: "model_access_denied",
            providerErrorCategory: "model_unavailable",
            safeDiagnostic: "model_access_denied",
          },
        }),
      ).toMatchObject({ action: "fail", reason: "strict_model_pinned", canOfferAmbientLoopFallback: true });

      expect(
        resolveMusicFailureRecoveryPlan({
          ...base,
          acceptModelFallback: false,
          classification: {
            reasonCode: "model_invalid",
            httpStatus: 402,
            confirmedNotExecuted: true,
            providerErrorCode: "model_access_denied",
            providerErrorCategory: "model_unavailable",
            safeDiagnostic: "model_access_denied",
          },
        }),
      ).toMatchObject({ action: "fail", reason: "fallback_not_accepted" });

      // Blocked on endpoint/plan denial, credits/quota exhaustion, unknown 402, and unconfirmed 5xx/network
      const forbiddenCases = [
        { code: "subscription_required" as const, cat: "auth_or_plan" as const, status: 402, confirmed: true, reason: "endpoint_or_plan_denied", ambient: true },
        { code: "feature_not_available" as const, cat: "auth_or_plan" as const, status: 402, confirmed: true, reason: "endpoint_or_plan_denied", ambient: true },
        { code: "insufficient_credits" as const, cat: "credits_or_quota" as const, status: 402, confirmed: true, reason: "credits_or_quota_exhausted", ambient: false },
        { code: "quota_exceeded" as const, cat: "credits_or_quota" as const, status: 402, confirmed: true, reason: "credits_or_quota_exhausted", ambient: false },
        { code: undefined, cat: "payment_unknown" as const, status: 402, confirmed: true, reason: "unconfirmed_or_unknown_state", ambient: true },
        { code: "model_access_denied" as const, cat: "model_unavailable" as const, status: 500, confirmed: false, reason: "unconfirmed_or_unknown_state", ambient: false },
      ];
      for (const c of forbiddenCases) {
        const res = resolveMusicFailureRecoveryPlan({
          ...base,
          classification: {
            reasonCode: "quota_or_rate_limited",
            httpStatus: c.status,
            confirmedNotExecuted: c.confirmed,
            ...(c.code ? { providerErrorCode: c.code } : {}),
            providerErrorCategory: c.cat,
            safeDiagnostic: "diagnostic",
          },
        });
        expect(res).toMatchObject({
          action: "fail",
          reason: c.reason,
          canOfferAmbientLoopFallback: c.ambient,
        });
      }
    });

    it("handles HTTP 429 strictly via bounded Retry-After on the same model and never switches models", () => {
      const retry = resolveMusicFailureRecoveryPlan({
        capability: "music",
        protocol: "elevenlabs-music",
        providerId: "elevenlabs",
        operationId: "op-429-test",
        requestedModel: "music_v2_5",
        availableModels: ["music_v2_5", "music_v1"],
        acceptModelFallback: true,
        classification: {
          reasonCode: "quota_or_rate_limited",
          httpStatus: 429,
          confirmedNotExecuted: true,
          providerErrorCode: "rate_limit_exceeded",
          providerErrorCategory: "rate_or_concurrency",
          retryAfterMs: 1200,
          safeDiagnostic: "rate limit exceeded",
        },
      });
      expect(retry).toEqual({
        action: "retry_same_request_after_delay",
        delayMs: 1200,
        attemptIndex: 1,
      });

      // Excessive Retry-After or already retried fails cleanly without switching to music_v1
      const tooLong = resolveMusicFailureRecoveryPlan({
        capability: "music",
        protocol: "elevenlabs-music",
        providerId: "elevenlabs",
        operationId: "op-429-test",
        requestedModel: "music_v2_5",
        availableModels: ["music_v2_5", "music_v1"],
        acceptModelFallback: true,
        classification: {
          reasonCode: "quota_or_rate_limited",
          httpStatus: 429,
          confirmedNotExecuted: true,
          providerErrorCode: "concurrent_limit_exceeded",
          providerErrorCategory: "rate_or_concurrency",
          retryAfterMs: 60_000,
          safeDiagnostic: "concurrent limit",
        },
      });
      expect(tooLong).toMatchObject({ action: "fail", reason: "rate_limit_exhausted" });

      for (const providerErrorCode of ["insufficient_credits", "model_access_denied"] as const) {
        const conflicting = resolveMusicFailureRecoveryPlan({
          capability: "music",
          protocol: "elevenlabs-music",
          providerId: "elevenlabs",
          operationId: "op-429-conflict",
          requestedModel: "music_v2_5",
          availableModels: ["music_v2_5", "music_v1"],
          acceptModelFallback: true,
          classification: {
            reasonCode: "quota_or_rate_limited",
            httpStatus: 429,
            confirmedNotExecuted: true,
            providerErrorCode,
            providerErrorCategory: providerErrorCode === "insufficient_credits" ? "credits_or_quota" : "model_unavailable",
            retryAfterMs: 0,
            safeDiagnostic: "provider response",
          },
        });
        expect(conflicting).toMatchObject({ action: "fail", canOfferAmbientLoopFallback: false });
      }
    });

    it("enforces explicit scope-bound consent for ambient loop replacement and prevents it from spoofing Music verification", () => {
      const validConsent: ProceduralAudioConsent = {
        grantedByUser: true,
        source: "workbench_ui",
        projectId: "proj-f1",
        sessionId: "sess-f1",
        operationId: "op-f1-ambient-1",
        capability: "music",
        alternativeKind: "ambient_loop",
        originExternalProvider: "elevenlabs",
        originExternalOperationId: "op-f1-music-origin",
      };

      const auth = assertAmbientLoopFallbackAuthorized({
        capability: "music",
        projectId: "proj-f1",
        sessionId: "sess-f1",
        operationId: "op-f1-ambient-1",
        consent: validConsent,
      });
      expect(auth).toMatchObject({
        authorized: true,
        alternativeKind: "ambient_loop",
        reasonCode: "ok_ambient_loop_fallback",
        originExternalProvider: "elevenlabs",
        originExternalOperationId: "op-f1-music-origin",
      });
      expect(auth.badgeLabel).toContain("连续氛围声");
      expect(formatAmbientLoopFallbackBadge("ElevenLabs")).toContain("连续氛围声");

      // Missing consent, wrong alternativeKind, or shadowing same operationId must throw
      expect(() =>
        assertAmbientLoopFallbackAuthorized({
          capability: "music",
          projectId: "proj-f1",
          sessionId: "sess-f1",
          operationId: "op-f1-ambient-1",
        }),
      ).toThrowError(AudioIntentPolicyError);
      expect(() =>
        assertAmbientLoopFallbackAuthorized({
          capability: "music",
          projectId: "proj-f1",
          sessionId: "sess-f1",
          operationId: "op-f1-music-origin",
          consent: { ...validConsent, operationId: "op-f1-music-origin" },
        }),
      ).toThrowError(AudioIntentPolicyError);

      // Ambient loop receipt MUST NEVER pass verifyExternalAudioTruth as verified Music
      const wav = synthesizeProceduralWavBuffer({ preset: "bgm_ambient", seed: 7 }).wavBuffer;
      const ambientReceipt: AudioProvenanceReceipt = {
        projectId: "proj-f1",
        operationId: "op-f1-ambient-1",
        capability: "music",
        requestedProvider: "elevenlabs",
        requestedModel: "music_v2_5",
        actualProvider: "elevenlabs",
        actualModel: "eleven_text_to_sound_v3",
        actualSource: "external",
        state: "fallback_preview",
        reasonCode: "ok_ambient_loop_fallback",
        fallbackKind: "ambient_loop",
        artifactSha256: sha256Hex(wav),
        format: "audio/wav",
        durationSec: 2,
        originExternalProvider: "elevenlabs",
        originExternalOperationId: "op-f1-music-origin",
        firstFailureCode: "subscription_required",
        firstFailureHttpStatus: 402,
        firstFailureDiagnostic: "subscription upgrade required [subscription_required] (HTTP 402)",
      };
      const truth = verifyExternalAudioTruth({
        receipt: ambientReceipt,
        bytes: wav,
        expectedProjectId: "proj-f1",
        expectedCapability: "music",
      });
      expect(truth.ok).toBe(false);
      expect(truth.reasons).toEqual(expect.arrayContaining([
        "not_external_provider",
        "ambient_loop_fallback_not_music",
        "receipt_state_fallback_preview",
      ]));
    });

    it("scrubs accounts, paths, HTML, and secrets in diagnostic sanitizer and parses Retry-After headers", () => {
      const dirty = "<b>Failed</b> for alice@corp.test account_id=acc_123 at /Users/alice/dev/key.txt and C:\\Users\\dev\\k.txt sk_canary_secret_999";
      const clean = sanitizeAudioProviderDiagnosticText(dirty, CANARIES, 120);
      expect(clean).not.toMatch(/alice@corp\.test|acc_123|\/Users\/alice|C:\\Users|sk_canary_secret_999|<b>/i);
      expect(clean.length).toBeLessThanOrEqual(120);
      expect(sanitizeProviderRequestId("req_abc-123.45", CANARIES)).toBe("req_abc-123.45");
      expect(sanitizeProviderRequestId("sk_canary_secret_999", CANARIES)).toBeUndefined();
      expect(sanitizeProviderRequestId("alice@corp.test", CANARIES)).toBeUndefined();
      expect(parseRetryAfterHeaderMs("2.5")).toBe(2500);
      expect(parseRetryAfterHeaderMs("Thu, 09 Dec 2026 12:00:05 GMT", Date.parse("Thu, 09 Dec 2026 12:00:00 GMT"))).toBe(5000);
      expect(parseRetryAfterHeaderMs("not-a-date")).toBeUndefined();

      const unknown402Notice = formatAudioProviderDetailedUnavailableNotice({
        providerName: "ElevenLabs",
        capability: "music",
        classification: {
          reasonCode: "quota_or_rate_limited",
          httpStatus: 402,
          confirmedNotExecuted: true,
          providerErrorCategory: "payment_unknown",
          safeDiagnostic: "payment rejected (HTTP 402)",
        },
        canOfferAmbientLoop: true,
      });
      expect(unknown402Notice).toContain("HTTP 402");
      expect(unknown402Notice).toContain("未提供具体原因");
      expect(unknown402Notice).toContain("连续氛围声");
    });
  });
});
