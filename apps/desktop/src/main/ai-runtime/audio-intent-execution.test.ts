import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AudioNetworkPreConnectError,
  deriveAudioFallbackSubKey,
  verifyExternalAudioTruth,
} from "@pressmake/agent";
import { MediaJobJournal, synthesizeProceduralWavBuffer } from "@pressmake/core";
import { AiSettingsSchema, type MediaOperationKind } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { InMemorySecretStore, type SecretStore } from "@pressmake/studio-host/main";
import { DesktopAiRuntime } from "../ai-runtime.js";
import {
  AudioIntentNoticeLedger,
  projectAudioIntentNotice,
  projectAudioNoticeToRuntimeEvent,
} from "./audio-intent-notice.js";

vi.mock("electron", () => ({ app: { getPath: () => os.tmpdir() } }));

const CANARIES = [
  "sk_canary_secret_999",
  "canary_key_123",
  "canary_token_456",
  "canary_url_789",
] as const;

const roots: string[] = [];
const runtimes: DesktopAiRuntime[] = [];
const signal = new AbortController().signal;

async function makeFixture(opts?: {
  elevenLabsDefault?: boolean;
  elevenLabsEnabled?: boolean;
  includeKey?: boolean;
  apiKey?: string;
  secretStore?: SecretStore;
}) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "pressmake-audio-intent-"));
  roots.push(root);
  const settingsFilePath = path.join(root, "ai-settings.json");
  const journalPath = path.join(root, "media-jobs.sqlite");
  const noticesPath = path.join(root, "audio-intent-notices.json");

  const settings = AiSettingsSchema.parse({
    providers: {
      elevenlabs: { enabled: opts?.elevenLabsEnabled ?? true },
    },
    mediaDefaults:
      opts?.elevenLabsDefault === false
        ? {}
        : {
            sfx: { providerId: "elevenlabs", modelId: "eleven_text_to_sound_v3" },
            music: { providerId: "elevenlabs", modelId: "music_v2_5" },
          },
  });
  await writeFile(settingsFilePath, JSON.stringify(settings, null, 2), "utf8");

  const secretStore = opts?.secretStore ?? new InMemorySecretStore();
  if (!opts?.secretStore && opts?.includeKey !== false) {
    await secretStore.setSecret("elevenlabs", opts?.apiKey ?? "sk_canary_secret_999");
  }

  const openRuntime = (fetchImpl: typeof fetch, store: SecretStore = secretStore) => {
    const rt = new DesktopAiRuntime(store, { settingsFilePath, fetchImpl });
    runtimes.push(rt);
    return rt;
  };

  const readJob = (projectId: string, kind: MediaOperationKind, operationId: string) => {
    const journal = new MediaJobJournal(journalPath);
    try {
      return journal.getJobByOperationId(projectId, kind, operationId);
    } finally {
      journal.close();
    }
  };

  return { root, settingsFilePath, journalPath, noticesPath, secretStore, openRuntime, readJob };
}

function makeZeroDurationWav(): Buffer {
  // Valid RIFF/WAVE header with 0 audio data bytes (durationSec === 0)
  const buf = Buffer.alloc(44);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(44100, 24);
  buf.writeUInt32LE(88200, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(0, 40);
  return buf;
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((rt) => rt.disposeAll()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Item 68 · Main Desktop Audio Execution, Fault Isolation & Secret Redaction", () => {
  it.each([
    { label: "HTTP 401 auth failure", status: 401, expectedOutcome: "failed", expectedReason: "auth_failed" },
    { label: "HTTP 403 forbidden", status: 403, expectedOutcome: "failed", expectedReason: "auth_failed" },
    { label: "HTTP 429 rate limit", status: 429, expectedOutcome: "failed", expectedReason: "quota_or_rate_limited" },
    { label: "HTTP 400 validation", status: 400, expectedOutcome: "failed", expectedReason: "validation_failed" },
    { label: "HTTP 422 validation", status: 422, expectedOutcome: "failed", expectedReason: "validation_failed" },
    { label: "HTTP 500 server error", status: 500, expectedOutcome: "unknown_outcome", expectedReason: "provider_error" },
  ] as const)(
    "stops cleanly on $label without silent procedural fallback (SFX & BGM)",
    async ({ status, expectedOutcome, expectedReason }) => {
      const { openRuntime } = await makeFixture();
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        new Response(
          JSON.stringify({
            detail: `Reject sk_canary_secret_999 xi-api-key: canary_key_123 Bearer canary_token_456 https://cdn.elevenlabs.io/x.mp3?token=canary_url_789`,
          }),
          { status, headers: { "content-type": "application/json" } },
        ),
      );
      const rt = openRuntime(fetchImpl);

      for (const kind of ["sfx", "music"] as const) {
        const res =
          kind === "sfx"
            ? await rt.generateSfx(
                { projectId: "proj-a", idempotencyKey: `op-${kind}-${status}`, prompt: "metal slash", durationSec: 2 },
                signal,
              )
            : await rt.generateMusic(
                { projectId: "proj-a", idempotencyKey: `op-${kind}-${status}`, prompt: "arena loop", durationSec: 10 },
                signal,
              );

        expect(res.outcome).toBe(expectedOutcome);
        expect(res.provider).not.toBe("pressmake-procedural");
        expect(res.canOfferBuiltinPreview).toBe(true);
        expect(res.reasonCode).toBe(expectedReason);
        expect(res.provenance?.actualSource).toBe("external");
        expect(res.provenance?.actualProvider).not.toBe("pressmake-procedural");
        expect(res.userNotice).toBe(
          expectedOutcome === "unknown_outcome"
            ? "ElevenLabs 任务状态暂无法确认。请先查看原任务结果。"
            : status === 429
              ? `ElevenLabs 暂时限制${kind === "sfx" ? "音效" : "音乐"}请求（HTTP 429），请稍后重试，或选择「试用内置${kind === "sfx" ? "音效" : "音乐"}」。`
              : kind === "sfx"
                ? "ElevenLabs 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。"
                : "ElevenLabs 音乐暂不可用。请检查服务商连接，或选择「试用内置音乐」。",
        );

        const serialized = JSON.stringify(res);
        for (const canary of CANARIES) {
          expect(serialized).not.toContain(canary);
        }
      }
    },
  );

  it("stops cleanly on timeout, network error, bad MIME, 0-byte body, oversized body, corrupt magic bytes, and 0-duration BGM without procedural fallback", async () => {
    const cases: Array<{
      name: string;
      kind: "sfx" | "music";
      fetchImpl: typeof fetch;
      expectedOutcomes: string[];
    }> = [
      {
        name: "timeout",
        kind: "sfx",
        fetchImpl: vi.fn<typeof fetch>(async () => {
          const err = new Error("Request timed out");
          err.name = "TimeoutError";
          throw err;
        }),
        expectedOutcomes: ["unknown_outcome"],
      },
      {
        name: "network_error",
        kind: "music",
        fetchImpl: vi.fn<typeof fetch>(async () => {
          throw new TypeError("fetch failed: ECONNRESET");
        }),
        expectedOutcomes: ["unknown_outcome"],
      },
      {
        name: "bad_mime_html",
        kind: "sfx",
        fetchImpl: vi.fn<typeof fetch>(async () =>
          new Response("<html>502 Bad Gateway</html>", { status: 200, headers: { "content-type": "text/html" } }),
        ),
        expectedOutcomes: ["failed", "unknown_outcome"],
      },
      {
        name: "empty_0_byte",
        kind: "sfx",
        fetchImpl: vi.fn<typeof fetch>(async () =>
          new Response(new Uint8Array(0), { status: 200, headers: { "content-type": "audio/mpeg" } }),
        ),
        expectedOutcomes: ["failed", "unknown_outcome"],
      },
      {
        name: "oversized_payload",
        kind: "music",
        fetchImpl: vi.fn<typeof fetch>(async () =>
          new Response(new Uint8Array(16), {
            status: 200,
            headers: { "content-type": "audio/mpeg", "content-length": String(18 * 1024 * 1024) },
          }),
        ),
        expectedOutcomes: ["failed", "unknown_outcome"],
      },
      {
        name: "corrupt_magic_bytes",
        kind: "sfx",
        fetchImpl: vi.fn<typeof fetch>(async () =>
          new Response(new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03]), {
            status: 200,
            headers: { "content-type": "audio/mpeg" },
          }),
        ),
        expectedOutcomes: ["failed", "unknown_outcome"],
      },
      {
        name: "zero_duration_empty_bgm",
        kind: "music",
        fetchImpl: vi.fn<typeof fetch>(async () =>
          new Response(new Uint8Array(makeZeroDurationWav()), {
            status: 200,
            headers: { "content-type": "audio/wav" },
          }),
        ),
        expectedOutcomes: ["failed", "unknown_outcome"],
      },
    ];

    for (const c of cases) {
      const { openRuntime } = await makeFixture();
      const rt = openRuntime(c.fetchImpl);
      const res =
        c.kind === "sfx"
          ? await rt.generateSfx(
              { projectId: "proj-faults", idempotencyKey: `op-${c.name}`, prompt: "impact", durationSec: 2 },
              signal,
            )
          : await rt.generateMusic(
              { projectId: "proj-faults", idempotencyKey: `op-${c.name}`, prompt: "boss theme", durationSec: 10 },
              signal,
            );
      expect(c.expectedOutcomes).toContain(res.outcome);
      expect(res.provider).not.toBe("pressmake-procedural");
      expect(res.canOfferBuiltinPreview).toBe(true);
    }
  });

  it("handles corrupt/unreadable SecretStore without falling back to procedural or leaking errors", async () => {
    // Case 1: listConfiguredProviders throws (keychain locked/corrupt)
    const brokenListStore: SecretStore = {
      getSecret: async () => {
        throw new Error("Keychain locked sk_canary_secret_999");
      },
      setSecret: async () => {},
      deleteSecret: async () => {},
      listConfiguredProviders: async () => {
        throw new Error("safeStorage decrypt failed");
      },
    };
    const f1 = await makeFixture({ secretStore: brokenListStore });
    const fetch1 = vi.fn<typeof fetch>();
    const rt1 = f1.openRuntime(fetch1, brokenListStore);
    const res1 = await rt1.generateSfx(
      { projectId: "proj-a", idempotencyKey: "op-unreadable-list", prompt: "hit", durationSec: 1 },
      signal,
    );
    expect(res1.outcome).toBe("failed");
    expect(res1.reasonCode).toBe("secret_store_unreadable");
    expect(res1.userNotice).toBe("ElevenLabs 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。");
    expect(fetch1).not.toHaveBeenCalled();

    // Case 2: listConfiguredProviders succeeds, but getSecret throws during execution
    const brokenGetStore: SecretStore = {
      getSecret: async () => {
        throw new Error("safeStorage.decryptString failed");
      },
      setSecret: async () => {},
      deleteSecret: async () => {},
      listConfiguredProviders: async () => ["elevenlabs"],
    };
    const f2 = await makeFixture({ secretStore: brokenGetStore });
    const fetch2 = vi.fn<typeof fetch>();
    const rt2 = f2.openRuntime(fetch2, brokenGetStore);
    const res2 = await rt2.generateMusic(
      { projectId: "proj-a", idempotencyKey: "op-unreadable-get", prompt: "loop", durationSec: 10 },
      signal,
    );
    expect(res2.outcome).toBe("failed");
    expect(res2.reasonCode).toBe("secret_store_unreadable");
    expect(res2.userNotice).toBe("ElevenLabs 音乐暂不可用。请检查服务商连接，或选择「试用内置音乐」。");
    expect(fetch2).not.toHaveBeenCalled();
  });

  it("preserves unknown_outcome across restart, blocks procedural shadowing of the same operationId, and allows separate bound built-in preview", async () => {
    const { openRuntime, readJob } = await makeFixture();
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("upstream 503", { status: 503 }));
    const rt1 = openRuntime(fetchImpl);

    const extOpId = "op-heavy-hit-ext";
    const first = await rt1.generateSfx(
      { projectId: "proj-a", idempotencyKey: extOpId, prompt: "heavy punch", durationSec: 2 },
      signal,
    );
    expect(first.outcome).toBe("unknown_outcome");
    expect(first.userNotice).toBe("ElevenLabs 任务状态暂无法确认。请先查看原任务结果。");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Reopen runtime -> same operationId stays unknown_outcome without duplicate POST
    const rt2 = openRuntime(fetchImpl);
    const retry = await rt2.generateSfx(
      { projectId: "proj-a", idempotencyKey: extOpId, prompt: "heavy punch", durationSec: 2 },
      signal,
    );
    expect(retry.outcome).toBe("unknown_outcome");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Attempting to overwrite the SAME operationId with pressmake-procedural is BLOCKED (never shadows external job)
    const shadowAttempt = await rt2.generateSfx(
      {
        projectId: "proj-a",
        idempotencyKey: extOpId,
        providerId: "pressmake-procedural",
        prompt: "heavy punch",
        durationSec: 2,
      },
      signal,
    );
    expect(shadowAttempt.outcome).not.toBe("completed");
    expect(shadowAttempt.provider).not.toBe("pressmake-procedural");
    expect(readJob("proj-a", "sfx", extOpId)?.providerId).toBe("elevenlabs");

    // Agent attempting pressmake-procedural on a new op WITHOUT user consent is BLOCKED
    const agentBlocked = await rt2.generateSfx(
      {
        projectId: "proj-a",
        sessionId: "sess-1",
        caller: "agent",
        idempotencyKey: "op-agent-sneaky",
        providerId: "pressmake-procedural",
        prompt: "heavy punch",
        durationSec: 1,
      },
      signal,
    );
    expect(agentBlocked.outcome).toBe("failed");
    expect(agentBlocked.reasonCode).toBe("procedural_consent_required");

    // Explicit user-authorized built-in preview on a SEPARATE operationId succeeds & preserves original external job
    const previewOpId = "op-heavy-hit-preview-1";
    const preview = await rt2.generateSfx(
      {
        projectId: "proj-a",
        sessionId: "sess-1",
        caller: "agent",
        idempotencyKey: previewOpId,
        providerId: "pressmake-procedural",
        prompt: "heavy punch",
        durationSec: 1,
        proceduralConsent: {
          projectId: "proj-a",
          sessionId: "sess-1",
          operationId: previewOpId,
          capability: "sfx",
          grantedByUser: true,
          source: "workbench_ui",
          originExternalProvider: "elevenlabs",
          originExternalOperationId: extOpId,
        },
      },
      signal,
    );
    expect(preview.outcome).toBe("completed");
    if (preview.outcome === "completed") {
      expect(preview.provider).toBe("pressmake-procedural");
      expect(preview.provenance).toMatchObject({
        actualSource: "built-in",
        state: "fallback_preview",
        originExternalProvider: "elevenlabs",
        originExternalOperationId: extOpId,
      });
      expect(preview.userNotice).toBe("内置试听 · 原 ElevenLabs 任务未完成");
    }
    // Original external job remains untouched in SQLite journal
    expect(readJob("proj-a", "sfx", extOpId)).toMatchObject({
      providerId: "elevenlabs",
      status: "unknown_outcome",
    });
  });

  it("scrubs all 4 canary secrets from outcomes, SQLite journal, audio-intent-notices.json, RuntimeEvents, and retains deduplicated notices across reopen & project isolation", async () => {
    const { noticesPath, openRuntime, readJob } = await makeFixture({
      apiKey: "sk_canary_secret_999",
    });
    const echoBody = JSON.stringify({
      error: "Auth denied: sk_canary_secret_999 | xi-api-key: canary_key_123 | Bearer canary_token_456 | https://audio.example.test/f.mp3?token=canary_url_789",
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(echoBody, { status: 401 }));
    const rt = openRuntime(fetchImpl);

    const outA = await rt.generateSfx(
      { projectId: "proj-A", sessionId: "sess-A", attemptId: "att-1", idempotencyKey: "op-canary-1", prompt: "slash", durationSec: 1 },
      signal,
    );
    expect(outA.outcome).toBe("failed");

    // 1. SQLite job row contains zero canaries
    const jobRow = readJob("proj-A", "sfx", "op-canary-1");
    expect(jobRow).toBeTruthy();
    const serializedJob = JSON.stringify(jobRow);
    for (const canary of CANARIES) {
      expect(serializedJob).not.toContain(canary);
    }

    // 2. Persisted audio-intent-notices.json contains zero canaries and deduplicates repeated entries
    const noticesRaw = await readFile(noticesPath, "utf8");
    for (const canary of CANARIES) {
      expect(noticesRaw).not.toContain(canary);
    }

    // 3. RuntimeEvent projection contains zero canaries
    const projected = projectAudioIntentNotice({
      receipt: outA.provenance!,
      secrets: CANARIES,
    });
    const event = projectAudioNoticeToRuntimeEvent(projected, "att-1", CANARIES);
    const serializedEvent = JSON.stringify(event);
    for (const canary of CANARIES) {
      expect(serializedEvent).not.toContain(canary);
    }
    expect(event.summary).toBe("ElevenLabs 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。");

    // 4. Ledger deduplication, persistence across reopen, and A/B project isolation
    const ledger1 = new AudioIntentNoticeLedger(noticesPath);
    const firstRec = ledger1.record(projected);
    const secondRec = ledger1.record(projected);
    expect(firstRec.deduplicated).toBe(true); // already written by executor
    expect(secondRec.deduplicated).toBe(true);

    const ledgerReopened = new AudioIntentNoticeLedger(noticesPath);
    expect(ledgerReopened.listForProject("proj-A")).toHaveLength(1);
    expect(ledgerReopened.listForProject("proj-B")).toHaveLength(0);
    expect(ledgerReopened.getLatestForOperation("proj-A", "sfx", "op-canary-1")?.receipt.requestedProvider).toBe("elevenlabs");
  });

  it("persists verified external provenance across reopen with matching SHA-256", async () => {
    const { openRuntime } = await makeFixture();
    const wav = synthesizeProceduralWavBuffer({ preset: "hit", seed: 77 }).wavBuffer;
    const expectedSha = sha256Hex(wav);
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      new Response(new Uint8Array(wav), { status: 200, headers: { "content-type": "audio/wav" } }),
    );
    const rt1 = openRuntime(fetchImpl);
    const created = await rt1.generateSfx(
      { projectId: "proj-v", idempotencyKey: "op-verified-1", prompt: "sword clang", durationSec: 1 },
      signal,
    );
    expect(created.outcome).toBe("completed");
    if (created.outcome === "completed") {
      expect(created.provenance).toMatchObject({
        projectId: "proj-v",
        operationId: "op-verified-1",
        capability: "sfx",
        actualProvider: "elevenlabs",
        actualSource: "external",
        state: "verified",
        artifactSha256: expectedSha,
      });
    }

    // Reopen runtime and resume -> identical provenance retained
    const rt2 = openRuntime(fetchImpl);
    const resumed = await rt2.resumeMediaOperation("proj-v", "sfx", "op-verified-1", signal);
    expect(resumed.kind).toBe("sfx");
    if (resumed.kind === "sfx" && resumed.result.outcome === "completed") {
      expect(resumed.result.provenance).toMatchObject({
        actualProvider: "elevenlabs",
        actualSource: "external",
        state: "verified",
        artifactSha256: expectedSha,
      });
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps a scoped Workbench preview and its pending original recoverable", async () => {
    const { openRuntime, readJob } = await makeFixture();
    let finishExternal!: (response: Response) => void;
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise((resolve) => { finishExternal = resolve; }));
    const runtime = openRuntime(fetchImpl);
    const projectId = "proj-a";
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const origin = "b".repeat(128);
    const originalRequest = { projectId, idempotencyKey: origin, prompt: "guard hit", durationSec: 2 };
    expect(await runtime.generateSfx(originalRequest, signal, { waitBudgetMs: 0 }))
      .toMatchObject({ outcome: "pending", userNotice: "正在请求 ElevenLabs 生成音效。" });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());

    const previewId = `builtin-preview-${sessionId}-${sha256Hex(Buffer.from(origin))}`;
    const previewRequest = {
      ...originalRequest, idempotencyKey: previewId, providerId: "pressmake-procedural", retainForAdoption: true,
    };
    for (const mismatch of [{ projectId: "proj-b" }, { sessionId: "different-session" }, { caller: "agent" as const }]) {
      expect(await runtime.generateSfx({ ...previewRequest, ...mismatch }, signal)).toMatchObject({
        outcome: "failed", reasonCode: "procedural_consent_mismatch",
      });
    }
    const accepted = await runtime.generateSfx(previewRequest, signal);
    expect(accepted).toMatchObject({
      outcome: "completed",
      userNotice: "内置试听 · 原 ElevenLabs 任务未完成",
      provenance: {
        sessionId, operationId: previewId, originExternalOperationId: origin,
        originExternalProvider: "elevenlabs", state: "fallback_preview",
      },
    });
    expect(readJob(projectId, "sfx", origin)).toMatchObject({ providerId: "elevenlabs", status: "claimed" });
    expect(readJob(projectId, "sfx", previewId)).toMatchObject({ providerId: "pressmake-procedural", status: "completed" });

    const wav = synthesizeProceduralWavBuffer({ preset: "hit", seed: 62 }).wavBuffer;
    finishExternal(new Response(new Uint8Array(wav), { headers: { "content-type": "audio/wav" } }));
    await vi.waitFor(() => expect(readJob(projectId, "sfx", origin)?.status).toBe("completed"));
    const restarted = openRuntime(fetchImpl);
    const previewAgain = await restarted.resumeMediaOperation(projectId, "sfx", previewId, signal);
    const originalAgain = await restarted.resumeMediaOperation(projectId, "sfx", origin, signal);
    expect(previewAgain.result).toMatchObject({ provenance: accepted.provenance });
    expect(originalAgain.result).toMatchObject({
      provenance: { state: "verified", actualProvider: "elevenlabs", artifactSha256: sha256Hex(wav) },
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("retains the earlier external request in the agent turn without blocking the other capability", async () => {
    const { openRuntime, readJob } = await makeFixture({ elevenLabsEnabled: false, elevenLabsDefault: false, includeKey: false });
    const fetchImpl = vi.fn<typeof fetch>();
    const runtime = openRuntime(fetchImpl);
    const args = { projectId: "proj-a", caller: "agent" as const, sessionId: "turn-a", prompt: "hit", agentAudioIntents: {} };
    expect(await runtime.generateSfx({ ...args, providerId: "elevenlabs", idempotencyKey: "explicit-ext" }, signal))
      .toMatchObject({ outcome: "failed", reasonCode: "provider_disabled" });
    expect(await runtime.generateSfx({ ...args, providerId: "pressmake-procedural", idempotencyKey: "agent-builtin" }, signal))
      .toMatchObject({ outcome: "failed", reasonCode: "procedural_consent_required" });
    expect(await runtime.generateSfx({ ...args, idempotencyKey: "agent-auto" }, signal))
      .toMatchObject({ outcome: "failed", reasonCode: "procedural_consent_required" });
    expect(await runtime.generateMusic({ ...args, idempotencyKey: "music-auto" }, signal)).toMatchObject({
      outcome: "completed", provider: "pressmake-procedural", userNotice: "内置音频",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(readJob("proj-a", "sfx", "agent-auto")).toBeNull();
  });

  it("isolates out-of-order Main completions for two projects sharing an operation ID", async () => {
    const { openRuntime, readJob } = await makeFixture();
    const projectA = Promise.withResolvers<Response>();
    const projectB = Promise.withResolvers<Response>();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => projectA.promise)
      .mockImplementationOnce(() => projectB.promise);
    const runtime = openRuntime(fetchImpl);
    const idempotencyKey = "shared-sfx-operation";
    for (const projectId of ["proj-a", "proj-b"]) {
      expect(await runtime.generateSfx(
        { projectId, idempotencyKey, prompt: "punch", durationSec: 2 }, signal, { waitBudgetMs: 0 },
      )).toMatchObject({ outcome: "pending" });
    }
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    const wavA = synthesizeProceduralWavBuffer({ preset: "coin", seed: 10 }).wavBuffer;
    const wavB = synthesizeProceduralWavBuffer({ preset: "hit", seed: 20 }).wavBuffer;
    const response = (bytes: Buffer) => new Response(new Uint8Array(bytes), { headers: { "content-type": "audio/wav" } });
    projectB.resolve(response(wavB));
    await vi.waitFor(() => expect(readJob("proj-b", "sfx", idempotencyKey)?.status).toBe("completed"));
    expect(readJob("proj-a", "sfx", idempotencyKey)?.status).toBe("claimed");
    projectA.resolve(response(wavA));
    await vi.waitFor(() => expect(readJob("proj-a", "sfx", idempotencyKey)?.status).toBe("completed"));
    for (const [projectId, bytes] of [["proj-a", wavA], ["proj-b", wavB]] as const) {
      expect((await runtime.resumeMediaOperation(projectId, "sfx", idempotencyKey, signal)).result).toMatchObject({
        outcome: "completed",
        provenance: { projectId, operationId: idempotencyKey, artifactSha256: sha256Hex(bytes) },
      });
    }
  });

  it("makes confirmed pre-connect ElevenLabs failures retryable with an actionable Chinese notice", async () => {
    const { openRuntime, readJob } = await makeFixture();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new AudioNetworkPreConnectError("DNS lookup failed sk_canary_secret_999 canary_key_123");
    });
    const rt = openRuntime(fetchImpl);

    const sfx = await rt.generateSfx(
      { projectId: "proj-preconnect", idempotencyKey: "op-sfx-preconnect", prompt: "sword clash", durationSec: 2 },
      signal,
    );
    expect(sfx.outcome).toBe("failed");
    if (sfx.outcome === "failed") {
      expect(sfx.retryable).toBe(true);
    }
    expect(sfx.reasonCode).toBe("network_error");
    expect(sfx.userNotice).toBe("ElevenLabs 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。");
    expect(readJob("proj-preconnect", "sfx", "op-sfx-preconnect")).toMatchObject({
      status: "failed",
      confirmedNotExecuted: true,
    });

    const bgm = await rt.generateMusic(
      { projectId: "proj-preconnect", idempotencyKey: "op-bgm-preconnect", prompt: "castle theme", durationSec: 10 },
      signal,
    );
    expect(bgm.outcome).toBe("failed");
    if (bgm.outcome === "failed") {
      expect(bgm.retryable).toBe(true);
    }
    expect(bgm.reasonCode).toBe("network_error");
    expect(bgm.userNotice).toBe("ElevenLabs 音乐暂不可用。请检查服务商连接，或选择「试用内置音乐」。");
    expect(readJob("proj-preconnect", "music", "op-bgm-preconnect")).toMatchObject({
      status: "failed",
      confirmedNotExecuted: true,
    });

    const serialized = JSON.stringify({ sfx, bgm });
    for (const canary of CANARIES) {
      expect(serialized).not.toContain(canary);
    }
  });

  it("keeps an ambiguous wrapped error unconfirmed and prevents a duplicate ElevenLabs POST", async () => {
    const { openRuntime, readJob } = await makeFixture();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new TypeError("fetch failed sk_canary_secret_999", {
        cause: Object.assign(new Error("getaddrinfo ENOTFOUND canary_key_123"), { code: "ENOTFOUND" }),
      });
    });
    const rt = openRuntime(fetchImpl);
    const request = { projectId: "proj-ambiguous", idempotencyKey: "op-sfx-ambiguous", prompt: "Clang" };
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await rt.generateSfx(request, signal);
      expect(result.outcome).toBe("unknown_outcome");
      for (const canary of CANARIES) expect(JSON.stringify(result)).not.toContain(canary);
    }
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(readJob(request.projectId, "sfx", request.idempotencyKey)).toMatchObject({
      status: "unknown_outcome",
      confirmedNotExecuted: false,
    });
  });

  it("performs at most one bounded music_v1 fallback with an independent sub-key on confirmed model_access_denied and replays idempotently across relaunch", async () => {
    const { openRuntime, readJob } = await makeFixture();
    const wav = synthesizeProceduralWavBuffer({ preset: "bgm_ambient", durationSec: 2, seed: 91 }).wavBuffer;
    const seenModels: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { model_id?: string };
      seenModels.push(parsed.model_id ?? "");
      if (parsed.model_id === "music_v2_5") {
        return new Response(
          JSON.stringify({
            detail: {
              type: "payment_required",
              code: "model_access_denied",
              message: "music_v2_5 unavailable for alice@corp.test sk_canary_secret_999",
            },
          }),
          { status: 402, headers: { "content-type": "application/json", "request-id": "req_el_m25_denied" } },
        );
      }
      return new Response(new Uint8Array(wav), { status: 200, headers: { "content-type": "audio/wav" } });
    });

    const opId = "op-f1-music-model-fallback";
    const rt1 = openRuntime(fetchImpl);
    const request = { projectId: "proj-f1", idempotencyKey: opId, prompt: "f1 qualifying tension loop", durationSec: 12 };
    const first = await rt1["mediaExecutor"].generateMusic(request, signal, { acceptModelFallback: true });
    expect(first.outcome).toBe("completed");
    expect(seenModels).toEqual(["music_v2_5", "music_v1"]);
    if (first.outcome === "completed") {
      expect(first.model).toBe("music_v1");
      expect(first.provenance).toMatchObject({
        state: "verified",
        reasonCode: "ok_external",
        fallbackKind: "model_fallback",
        requestedModel: "music_v2_5",
        actualModel: "music_v1",
        originExternalProvider: "elevenlabs",
        originExternalOperationId: opId,
        firstFailureCode: "model_access_denied",
        firstFailureHttpStatus: 402,
      });
    }
    const subKey = deriveAudioFallbackSubKey(opId, "model", "music_v1");
    expect(readJob("proj-f1", "music", opId)).toMatchObject({
      model: "music_v2_5",
      status: "failed",
      confirmedNotExecuted: true,
    });
    expect(readJob("proj-f1", "music", subKey)).toMatchObject({
      model: "music_v1",
      status: "completed",
    });

    // Same-key replay and resume after relaunch return identical receipt with ZERO extra HTTP requests
    const rt2 = openRuntime(fetchImpl);
    const replayed = await rt2.generateMusic(
      { projectId: "proj-f1", idempotencyKey: opId, prompt: "f1 qualifying tension loop", durationSec: 12 },
      signal,
    );
    const resumed = await rt2.resumeMediaOperation("proj-f1", "music", opId, signal);
    expect(replayed.outcome).toBe("completed");
    expect(replayed.provenance).toEqual(first.provenance);
    expect(resumed.result.outcome).toBe("completed");
    await expect(rt2.generateMusic({ ...request, prompt: "different music" }, signal))
      .rejects.toThrow(/belongs to a different request/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const canary of CANARIES) {
      expect(JSON.stringify({ first, replayed })).not.toContain(canary);
    }
  });

  it("never cross-tries music_v1 on plan denial, insufficient credits, unknown 402 or default model denial without consent", async () => {
    const cases: Array<{
      name: string;
      explicitModel?: string;
      response: () => Response;
      expectedCode?: string;
      expectedCategory: string;
      acceptModelFallback?: boolean;
    }> = [
      {
        name: "subscription_required",
        response: () =>
          new Response(
            JSON.stringify({ detail: { type: "payment_required", code: "subscription_required", message: "Upgrade sk_canary_secret_999" } }),
            { status: 402, headers: { "content-type": "application/json", "request-id": "req_sub_402" } },
          ),
        expectedCode: "subscription_required",
        expectedCategory: "auth_or_plan",
        acceptModelFallback: true,
      },
      {
        name: "insufficient_credits",
        response: () =>
          new Response(
            JSON.stringify({ detail: { status: "insufficient_credits", message: "0 credits left" } }),
            { status: 402, headers: { "content-type": "application/json" } },
          ),
        expectedCode: "insufficient_credits",
        expectedCategory: "credits_or_quota",
        acceptModelFallback: true,
      },
      {
        name: "unknown_402_html",
        response: () => new Response("<html>402 Payment Required</html>", { status: 402, headers: { "content-type": "text/html" } }),
        expectedCategory: "payment_unknown",
        acceptModelFallback: true,
      },
      {
        name: "oversized_ambiguous_402",
        response: () => new Response(JSON.stringify({ detail: { code: "model_access_denied", message: "x".repeat(9000) } }), {
          status: 402, headers: { "content-type": "application/json" },
        }),
        expectedCategory: "payment_unknown",
        acceptModelFallback: true,
      },
      {
        name: "default_model_denied_without_consent",
        response: () => new Response(JSON.stringify({ detail: { code: "model_access_denied" } }), { status: 402 }),
        expectedCode: "model_access_denied",
        expectedCategory: "model_unavailable",
      },
      {
        name: "explicitly_pinned_model_strict",
        explicitModel: "music_v2_5",
        response: () =>
          new Response(
            JSON.stringify({ detail: { code: "model_access_denied", message: "music_v2_5 denied" } }),
            { status: 402, headers: { "content-type": "application/json" } },
          ),
        expectedCode: "model_access_denied",
        expectedCategory: "model_unavailable",
      },
    ];

    for (const c of cases) {
      const { openRuntime } = await makeFixture();
      const fetchImpl = vi.fn<typeof fetch>(async () => c.response());
      const rt = openRuntime(fetchImpl);
      const request = {
          projectId: "proj-strict",
          idempotencyKey: `op-${c.name}`,
          prompt: "monaco night qualifying",
          ...(c.explicitModel ? { model: c.explicitModel } : {}),
          durationSec: 10,
      };
      const res = c.acceptModelFallback
        ? await rt["mediaExecutor"].generateMusic(request, signal, { acceptModelFallback: true })
        : await rt.generateMusic(request, signal);
      expect(res.outcome).toBe("failed");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(res.provenance?.providerErrorCategory).toBe(c.expectedCategory);
      expect(res.provenance?.httpStatus).toBe(402);
      if (c.expectedCode) {
        expect(res.provenance?.providerErrorCode).toBe(c.expectedCode);
      } else {
        expect(res.provenance?.providerErrorCode).toBeUndefined();
      }
      for (const canary of CANARIES) {
        expect(JSON.stringify(res)).not.toContain(canary);
      }
      expect((await openRuntime(fetchImpl).generateMusic(request, signal)).provenance).toEqual(res.provenance);
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
  });

  it("sends at most one alternate POST even when the alternate returns a retryable 429", async () => {
    const { openRuntime, noticesPath } = await makeFixture();
    const models: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const { model_id: model } = JSON.parse(String(init?.body)) as { model_id: string };
      models.push(model);
      const primary = model === "music_v2_5";
      return new Response(JSON.stringify({ detail: { code: primary ? "model_access_denied" : "rate_limit_exceeded" } }), {
        status: primary ? 403 : 429, headers: { "retry-after": "0" },
      });
    });
    const request = { projectId: "proj-alt-rate", idempotencyKey: "op-alt-rate", prompt: "race bed" };
    const first = await openRuntime(fetchImpl)["mediaExecutor"].generateMusic(request, signal, { acceptModelFallback: true });
    expect(first.outcome).toBe("failed");
    expect(first.provenance).toMatchObject({
      actualModel: "music_v1",
      firstFailureCode: "model_access_denied",
      providerErrorCode: "rate_limit_exceeded",
    });
    // The bounded UI notice history can age out. The operation receipt must survive it.
    await rm(noticesPath);
    expect((await openRuntime(fetchImpl).generateMusic(request, signal)).provenance).toEqual(first.provenance);
    expect(models).toEqual(["music_v2_5", "music_v1"]);
  });

  it("records unknown outcome when a paid response arrives but artifact persistence fails", async () => {
    const { root, openRuntime, readJob } = await makeFixture();
    await writeFile(path.join(root, "media-artifacts"), "blocks directory creation");
    const wav = synthesizeProceduralWavBuffer({ preset: "bgm_ambient", durationSec: 2, seed: 44 }).wavBuffer;
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(wav), {
      headers: { "content-type": "audio/wav" },
    }));
    const request = { projectId: "proj-local-save", idempotencyKey: "op-local-save", prompt: "race bed" };
    const initial = await openRuntime(fetchImpl).generateMusic(request, signal);
    expect(initial.outcome).toBe("unknown_outcome");
    expect(readJob(request.projectId, "music", request.idempotencyKey)).toMatchObject({
      status: "unknown_outcome", confirmedNotExecuted: false,
    });
    expect((await openRuntime(fetchImpl).generateMusic(request, signal)).provenance).toEqual(initial.provenance);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("retries HTTP 429 once on the same model respecting bounded Retry-After and never switches models on excessive Retry-After", async () => {
    const wav = synthesizeProceduralWavBuffer({ preset: "bgm_ambient", durationSec: 2, seed: 33 }).wavBuffer;
    const seenModels: string[] = [];
    let attempt = 0;
    const retryOkFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { model_id?: string };
      seenModels.push(parsed.model_id ?? "");
      attempt += 1;
      if (attempt === 1) {
        return new Response(
          JSON.stringify({ detail: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Slow down" } }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "0.02" } },
        );
      }
      return new Response(new Uint8Array(wav), { status: 200, headers: { "content-type": "audio/wav" } });
    });
    const f1 = await makeFixture();
    const rt1 = f1.openRuntime(retryOkFetch);
    const okRes = await rt1.generateMusic(
      { projectId: "proj-429", idempotencyKey: "op-429-retry-ok", prompt: "grid synth", durationSec: 8 },
      signal,
    );
    expect(okRes.outcome).toBe("completed");
    expect(seenModels).toEqual(["music_v2_5", "music_v2_5"]); // Same model only!

    // Excessive Retry-After (120s) fails immediately without cross-model fallback
    const tooLongFetch = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({ detail: { code: "concurrent_limit_exceeded", message: "busy" } }),
        { status: 429, headers: { "content-type": "application/json", "retry-after": "120" } },
      ),
    );
    const f2 = await makeFixture();
    const rt2 = f2.openRuntime(tooLongFetch);
    const failRes = await rt2.generateMusic(
      { projectId: "proj-429", idempotencyKey: "op-429-too-long", prompt: "grid synth", durationSec: 8 },
      signal,
    );
    expect(failRes.outcome).toBe("failed");
    expect(failRes.provenance?.providerErrorCode).toBe("concurrent_limit_exceeded");
    expect(tooLongFetch).toHaveBeenCalledTimes(1);

    const after429 = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: { code: "rate_limit_exceeded" } }), {
        status: 429, headers: { "retry-after": "0" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: { code: "model_access_denied" } }), { status: 403 }));
    const mixed = await f1.openRuntime(after429)["mediaExecutor"].generateMusic(
      { projectId: "proj-429", idempotencyKey: "op-429-then-denied", prompt: "grid synth" },
      signal,
      { acceptModelFallback: true },
    );
    expect(mixed.provenance).toMatchObject({ actualModel: "music_v2_5", providerErrorCode: "model_access_denied" });
    expect(after429).toHaveBeenCalledTimes(2);
  });

  it("prevents duplicate charges after abort/relaunch during an in-flight music_v1 fallback", async () => {
    const { openRuntime, readJob } = await makeFixture();
    let resolveFallbackStarted!: () => void;
    const fallbackStarted = new Promise<void>((resolve) => { resolveFallbackStarted = resolve; });
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { model_id?: string };
      if (parsed.model_id === "music_v2_5") {
        return new Response(
          JSON.stringify({ detail: { code: "model_access_denied", message: "model denied" } }),
          { status: 402, headers: { "content-type": "application/json" } },
        );
      }
      resolveFallbackStarted();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted in flight");
          err.name = "AbortError";
          reject(err);
        }, { once: true });
      });
    });

    const opId = "op-f1-fallback-abort";
    const rt1 = openRuntime(fetchImpl);
    const pending = rt1["mediaExecutor"].generateMusic(
      { projectId: "proj-abort", idempotencyKey: opId, prompt: "race track", durationSec: 10 },
      signal,
      { waitBudgetMs: 0, acceptModelFallback: true },
    );
    expect((await pending).outcome).toBe("pending");
    await fallbackStarted;
    await rt1.disposeAll();

    const subKey = deriveAudioFallbackSubKey(opId, "model", "music_v1");
    expect(readJob("proj-abort", "music", subKey)?.status).toBe("unknown_outcome");

    // Relaunch -> replay same root operationId stays unknown_outcome with ZERO duplicate POSTs!
    const rt2 = openRuntime(fetchImpl);
    const afterRelaunch = await rt2.generateMusic(
      { projectId: "proj-abort", idempotencyKey: opId, prompt: "race track", durationSec: 10 },
      signal,
    );
    expect(afterRelaunch.outcome).toBe("unknown_outcome");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("supports explicitly consented ElevenLabs /v1/sound-generation + v3 + loop:true ambient loop fallback without masquerading as ElevenLabs Music", async () => {
    const { openRuntime, readJob, noticesPath } = await makeFixture();
    const ambientWav = synthesizeProceduralWavBuffer({ preset: "bgm_ambient", durationSec: 2, seed: 55 }).wavBuffer;
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, body });
      if (url.includes("/music")) {
        return new Response(
          JSON.stringify({ detail: { type: "payment_required", code: "subscription_required", message: "Music plan required" } }),
          { status: 402, headers: { "content-type": "application/json", "request-id": "req_music_402_sub" } },
        );
      }
      if (url.includes("/sound-generation")) {
        return new Response(new Uint8Array(ambientWav), { status: 200, headers: { "content-type": "audio/wav" } });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const rt1 = openRuntime(fetchImpl);
    const projectId = "proj-ambient";
    const sessionId = "22222222-2222-4222-8222-222222222222";
    const originOpId = "op-f1-music-origin";

    // 1. Original Music request fails with 402 subscription_required
    const failedMusic = await rt1.generateMusic(
      { projectId, sessionId, idempotencyKey: originOpId, prompt: "high-speed motorsport bed", durationSec: 20 },
      signal,
    );
    expect(failedMusic.outcome).toBe("failed");
    expect(failedMusic.provenance?.providerErrorCode).toBe("subscription_required");
    expect(failedMusic.userNotice).toContain("连续氛围声");
    expect(calls).toHaveLength(1);

    // 2. Unconsented / wrong-session ambient loop request is REJECTED with zero HTTP calls
    const ambientOpId = `ambient-loop-${sessionId}-${sha256Hex(Buffer.from(originOpId))}`;
    const blockedAgent = await rt1.generateMusic(
      { projectId, sessionId, caller: "agent", idempotencyKey: ambientOpId, prompt: "motorsport paddock ambience", durationSec: 20 },
      signal,
    );
    expect(blockedAgent.outcome).toBe("failed");
    expect(blockedAgent.reasonCode).toBe("procedural_consent_mismatch");
    expect(calls).toHaveLength(1);

    // 3. Explicitly consented Workbench ambient loop executes /v1/sound-generation + v3 + loop:true
    const ambientRequest = {
        projectId,
        sessionId,
        caller: "workbench" as const,
        retainForAdoption: true,
        idempotencyKey: ambientOpId,
        prompt: "seamless motorsport crowd and distant engine paddock bed",
        durationSec: 20,
    };
    const wrongSession = "33333333-3333-4333-8333-333333333333";
    const deniedOtherSession = await rt1.generateMusic({
      ...ambientRequest,
      sessionId: wrongSession,
      idempotencyKey: ambientOpId.replace(sessionId, wrongSession),
    }, signal);
    expect(deniedOtherSession.reasonCode).toBe("procedural_consent_mismatch");
    expect(calls).toHaveLength(1);
    await rm(noticesPath);
    const ambient = await openRuntime(fetchImpl).generateMusic(ambientRequest, signal);
    expect(ambient.outcome).toBe("completed");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url).toContain("/sound-generation");
    expect(calls[1]!.body).toMatchObject({
      model_id: "eleven_text_to_sound_v3",
      loop: true,
      duration_seconds: 20,
    });
    if (ambient.outcome === "completed") {
      expect(ambient.userNotice).toContain("连续氛围声");
      expect(ambient.provenance).toMatchObject({
        state: "fallback_preview",
        reasonCode: "ok_ambient_loop_fallback",
        fallbackKind: "ambient_loop",
        requestedProvider: "elevenlabs",
        requestedModel: "music_v2_5",
        actualProvider: "elevenlabs",
        actualModel: "eleven_text_to_sound_v3",
        originExternalProvider: "elevenlabs",
        originExternalOperationId: originOpId,
        firstFailureCode: "subscription_required",
        firstFailureHttpStatus: 402,
      });
      // Ambient loop MUST NOT pass external verified Music truth check
      const truth = verifyExternalAudioTruth({
        receipt: ambient.provenance,
        bytes: ambientWav,
        expectedProjectId: projectId,
        expectedCapability: "music",
      });
      expect(truth.ok).toBe(false);
    }

    // 4. Original failed Music job stays intact, and relaunch replay returns exact same ambient receipt with zero new HTTP calls
    expect(readJob(projectId, "music", originOpId)).toMatchObject({ status: "failed", model: "music_v2_5" });
    const rt2 = openRuntime(fetchImpl);
    const replayed = await rt2.resumeMediaOperation(projectId, "music", ambientOpId, signal);
    expect((await rt2.generateMusic(ambientRequest, signal)).provenance).toEqual(ambient.provenance);
    expect(rt2["mediaExecutor"].getAudioIntentNoticeForOperation(projectId, "music", ambientOpId)?.badgeLabel)
      .toBe("连续氛围声");
    expect(replayed.result.outcome).toBe("completed");
    expect(replayed.result).toMatchObject({
      provenance: ambient.provenance,
    });
    expect(calls).toHaveLength(2);
  });
});
