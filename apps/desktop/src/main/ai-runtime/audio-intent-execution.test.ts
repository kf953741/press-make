import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AudioNetworkPreConnectError } from "@pressmake/agent";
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
});
