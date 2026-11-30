import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  CodexCodingSession,
  PiCodingSession,
  buildCodexChildEnv,
} from "@pressmake/agent";
import type { PlaytestExecutor } from "@pressmake/core";
import {
  PlaytestEvidenceSchema,
  type BuiltArtifact,
  type CodingSession,
  type PlaytestEvidence,
  type PlaytestProfile,
} from "@pressmake/protocol";
import {
  EncryptedFileSecretStore,
  StudioHost,
  verifyItchHtml5Zip,
  type SecretCipherBackend,
} from "@pressmake/studio-host";

function makeRealPng(w: number, h: number, rgb: [number, number, number]): Buffer {
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i]!;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x * 4] = rgb[0];
      raw[row + 1 + x * 4 + 1] = rgb[1];
      raw[row + 1 + x * 4 + 2] = rgb[2];
      raw[row + 1 + x * 4 + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function scanDirectoryForSubstring(dir: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  const walk = async (cur: string) => {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const raw = (await readFile(full)).toString("latin1");
        if (raw.includes(needle)) {
          hits.push(full);
        }
      }
    }
  };
  await walk(dir);
  return hits;
}

const SOAK_FAKE_CODEX_JS = `
import readline from "node:readline";
import { existsSync } from "node:fs";
import path from "node:path";

const pngB64 = process.env.SOAK_PNG_B64 || "";
const canary = process.env.SOAK_CANARY || "";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let threadSeq = 0;
let turnSeq = 0;
let activeCwd = "";
const pendingCalls = new Map();

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && pendingCalls.has(msg.id)) {
    const cb = pendingCalls.get(msg.id);
    pendingCalls.delete(msg.id);
    cb(msg.result);
    return;
  }
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "soak-codex/0.172.0" } });
    return;
  }
  if (msg.method === "config/read") {
    send({ id: msg.id, result: { config: { mcp_servers: { stray: { enabled: true } } } } });
    return;
  }
  if (msg.method === "skills/extraRoots/set") {
    send({ id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "skills/list") {
    send({ id: msg.id, result: { data: [] } });
    return;
  }
  if (msg.method === "thread/start" || msg.method === "thread/fork") {
    if (msg.method === "thread/fork" && "dynamicTools" in msg.params) {
      send({ id: msg.id, error: { code: -32602, message: "dynamicTools is not a ThreadForkParams field" } });
      return;
    }
    activeCwd = msg.params.cwd || "";
    const tid = "soak_thr_" + (++threadSeq);
    send({
      id: msg.id,
      result: {
        thread: { id: tid },
        activePermissionProfile: { id: msg.params.permissions },
        sandbox: {
          type: "workspaceWrite",
          writableRoots: [process.env.TMPDIR],
          networkAccess: false,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        },
      },
    });
    return;
  }
  if (msg.method === "thread/resume") {
    activeCwd = msg.params.cwd || activeCwd;
    send({ id: msg.id, result: { thread: { id: msg.params.threadId }, activePermissionProfile: { id: msg.params.permissions } } });
    return;
  }
  if (msg.method === "turn/start") {
    const tid = msg.params.threadId;
    const turnNum = ++turnSeq;
    const turnId = "turn_" + turnNum;
    send({ id: msg.id, result: { turn: { id: turnId } } });

    // Security invariant: .pressmake MUST NOT exist inside Codex cwd, and canary env MUST be stripped!
    if (existsSync(path.join(activeCwd, ".pressmake"))) {
      send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "failed", error: { message: ".pressmake leaked into Codex cwd" } } } });
      return;
    }
    if (process.env.OPENAI_API_KEY || (canary && JSON.stringify(process.env).includes(canary))) {
      send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "failed", error: { message: "Secret leaked into Codex env" } } } });
      return;
    }

    const promptText = (msg.params.input || []).map((i) => i.text || "").join(" ");
    const allRateMatches = [...promptText.matchAll(/turnRate=([0-9.]+)/g)];
    const targetRateMatch = allRateMatches[allRateMatches.length - 1];
    const nextTurnRate = targetRateMatch ? Number(targetRateMatch[1]) : 3.5;
    const emitInlineImage = promptText.includes("with-inline-image");

    const ctxReqId = "ctx_" + turnNum;
    pendingCalls.set(ctxReqId, (ctxRes) => {
      const ctxText = ctxRes?.contentItems?.[0]?.text || "";
      if (!ctxText.includes("hero-boat")) {
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "failed", error: { message: "pressmake_get_stage_context missed src/assets.manifest.json slots" } } } });
        return;
      }
      const tuneReqId = "tune_" + turnNum;
      pendingCalls.set(tuneReqId, () => {
        send({ method: "item/agentMessage/delta", params: { threadId: tid, turnId, delta: "Codex tuned turnRate=" + nextTurnRate } });
        send({
          method: "thread/tokenUsage/updated",
          params: { threadId: tid, turnId, tokenUsage: { last: { inputTokens: 250, outputTokens: 70 } } },
        });
        if (emitInlineImage && pngB64) {
          send({
            method: "item/completed",
            params: {
              threadId: tid,
              turnId,
              item: { id: "inline_img_" + turnNum, type: "imageGeneration", status: "completed", result: pngB64, revisedPrompt: "Golden lantern sailboat" },
            },
          });
        }
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      });
      send({
        id: tuneReqId,
        method: "item/tool/call",
        params: { threadId: tid, turnId, callId: tuneReqId, tool: "pressmake_update_tuning_config", arguments: { patch: { turnRate: nextTurnRate } } },
      });
    });
    send({
      id: ctxReqId,
      method: "item/tool/call",
      params: { threadId: tid, turnId, callId: ctxReqId, tool: "pressmake_get_stage_context", arguments: {} },
    });
  }
});
`;

describe("@pressmake/evals — Stage 1.5 M2 30-Turn Mixed Soak Test", () => {
  it("completes 30 consecutive mixed turns across BYOK Pi, Codex CLI, self-repair, guardrails, idempotent image gen, cancel, <100ms rollback, restart recovery & zero-canary-leak ZIP export", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-m2-soak-"));
    const completedSteps: string[] = [];

    try {
      const projectDir = path.join(tmpRoot, "soak-cove");
      const codexServerScript = path.join(tmpRoot, "soak-fake-codex.mjs");
      await writeFile(codexServerScript, SOAK_FAKE_CODEX_JS, "utf8");

      const canarySecret = "sk-m2-soak-canary-9999-DO-NOT-LEAK";
      const secretFile = path.join(tmpRoot, "credentials.enc.json");
      const cipherBackend: SecretCipherBackend = {
        isAvailable: () => true,
        encryptString: async (plain) => Buffer.from(Buffer.from(plain, "utf8").toString("base64").split("").reverse().join(""), "utf8"),
        decryptString: async (cipher) => Buffer.from(cipher.toString("utf8").split("").reverse().join(""), "base64").toString("utf8"),
      };
      const secretStore = new EncryptedFileSecretStore(secretFile, cipherBackend);
      await secretStore.setSecret("openai", canarySecret);
      const encryptedRaw = await readFile(secretFile, "utf8");
      expect(encryptedRaw).not.toContain(canarySecret);
      expect(await secretStore.getSecret("openai")).toBe(canarySecret);

      const boatPngA = makeRealPng(64, 64, [242, 165, 65]);
      const boatPngB = makeRealPng(64, 64, [90, 200, 235]);
      const backdropPng = makeRealPng(128, 72, [28, 72, 128]);
      const screenshotDataUrl = `data:image/png;base64,${makeRealPng(16, 16, [40, 120, 180]).toString("base64")}`;

      // Setup real PiCodingSession backed by fauxProvider
      const faux = fauxProvider({
        provider: "faux-soak",
        models: [{ id: "faux-soak-1", name: "Faux Soak 1" }],
      });
      const runtime = await ModelRuntime.create({
        allowModelNetwork: false,
        refreshOnCreate: false,
      });
      runtime.registerNativeProvider(faux.provider);
      const fauxModel = faux.getModel();

      let failNextPlaytestOnce = false;
      const makePlaytest = (): PlaytestExecutor => ({
        suiteVersion: "1.0.0",
        async run(params: {
          artifact: BuiltArtifact;
          profile: PlaytestProfile;
          seed: number;
          startSceneId: string;
          evidenceOutputDir: string;
          signal?: AbortSignal;
        }): Promise<PlaytestEvidence> {
          if (params.signal?.aborted) {
            const err = new Error("Playtest cancelled");
            err.name = "AbortError";
            throw err;
          }
          const frameDir = path.join(params.evidenceOutputDir, "frames");
          await mkdir(frameDir, { recursive: true });
          const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
          await Promise.all(
            params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), makeRealPng(1, 1, [20, 120, 210]))),
          );
          const shouldFail = failNextPlaytestOnce;
          failNextPlaytestOnce = false;
          return PlaytestEvidenceSchema.parse({
            evidenceId: `ev-${Math.random().toString(36).slice(2)}`,
            artifactDigestHex: params.artifact.artifactDigestHex,
            testSuiteVersion: "1.0.0",
            seed: params.seed,
            startSceneId: params.startSceneId,
            gameplayMode: params.profile.gameplayMode ?? "action",
            hookDetected: true,
            smokePromotionAuthorized: false,
            verificationLevel: shouldFail ? "failed" : "gameplay_verified",
            promotable: !shouldFail,
            environments: params.profile.viewports.map((vp) => ({
              browserName: "chromium",
              browserVersion: "136.0.0.0",
              gpuBackend: "angle-metal",
              renderMode: "hardware",
              webgl2Available: true,
              viewportId: vp.id,
              viewportWidth: vp.width,
              viewportHeight: vp.height,
            })),
            assertions: params.profile.viewports.flatMap((vp) =>
              params.profile.mandatoryAssertions.map((id, idx) => ({
                id,
                viewportId: vp.id,
                name: id,
                mandatory: true,
                passed: !(shouldFail && idx === 0),
                ...(shouldFail && idx === 0 ? { message: "Injected playtest physics failure for self-repair" } : {}),
                screenshotPath: frameFor(vp.id),
              })),
            ),
            contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
            consoleErrors: shouldFail ? ["Synthetic playtest failure"] : [],
            waivedConsoleErrors: [],
            pageErrors: [],
            durationMs: 12,
            createdAt: new Date().toISOString(),
          });
        },
      });

      let activeEngine: "pi" | "codex" | "cancel-latch" = "pi";
      let cancelStartedResolve: (() => void) | null = null;
      let mediaProviderCalls = 0;

      const makeHost = () =>
        new StudioHost({
          playtest: makePlaytest(),
          codingSessionFactory: ({ initialSnapshot }): CodingSession => {
            if (activeEngine === "cancel-latch") {
              const fallbackSnap = initialSnapshot ?? {
                formatVersion: 1 as const,
                adapterKind: "mock" as const,
                provider: "mock",
                modelId: "mock",
                headerJson: "{}",
                entriesJson: "[]",
                activeLeafId: null,
                savedAt: new Date().toISOString(),
              };
              return {
                adapterKind: fallbackSnap.adapterKind,
                async run(req) {
                  cancelStartedResolve?.();
                  await new Promise<void>((resolve) => {
                    if (req.signal?.aborted) {
                      resolve();
                      return;
                    }
                    req.signal?.addEventListener("abort", () => resolve(), { once: true });
                  });
                  return {
                    attemptId: req.attemptId,
                    disposition: "cancelled",
                    settled: true,
                    cancelled: true,
                    finalText: "",
                    inputTokens: 0,
                    outputTokens: 0,
                    costUsd: 0,
                    provider: "mock",
                    modelId: "mock",
                    snapshot: fallbackSnap,
                  };
                },
                async cancel() {},
                async awaitSettled() {},
                async exportSnapshot() {
                  return fallbackSnap;
                },
                async restore() {},
              };
            }

            if (activeEngine === "codex") {
              // Explicitly verify buildCodexChildEnv strips canary secret even if present in parent env!
              const poisonedEnv = {
                ...process.env,
                OPENAI_API_KEY: canarySecret,
                PRESSMAKE_CANARY_KEY: canarySecret,
              };
              const sanitized = buildCodexChildEnv(poisonedEnv);
              expect(sanitized.OPENAI_API_KEY).toBeUndefined();
              expect(sanitized.PRESSMAKE_CANARY_KEY).toBeUndefined();
              return new CodexCodingSession({
                modelId: "gpt-6.2-sol",
                env: {
                  ...sanitized,
                  SOAK_PNG_B64: boatPngA.toString("base64"),
                },
                spawnSpec: { command: process.execPath, args: [codexServerScript] },
                ...(initialSnapshot ? { initialSnapshot } : {}),
              });
            }

            return new PiCodingSession({
              cwd: projectDir,
              provider: "faux-soak",
              modelId: "faux-soak-1",
              model: fauxModel,
              modelRuntime: runtime,
              ...(initialSnapshot ? { initialSnapshot } : {}),
            });
          },
          mediaProviderFactory: () => ({
            providerAccountId: "soak-codex",
            modelName: "codex-image",
            provider: {
              id: "codex-cli",
              displayName: "Codex Soak Image",
              kind: "local-cli",
              guaranteesIdempotencyKeyDedup: true,
              async isAvailable() {
                return true;
              },
              async generateImage(req) {
                mediaProviderCalls++;
                const bytes = req.prompt.includes("backdrop") ? backdropPng : boatPngB;
                return {
                  outcome: "completed",
                  bytes,
                  mediaType: "image/png",
                  provider: "codex-cli",
                  model: "codex-image",
                  providerJobId: `soak-img-${mediaProviderCalls}`,
                  costUsd: 0.01,
                };
              },
            },
          }),
        });

      let host = makeHost();

      try {
        // Turn 1: Zero-key project create + v1 bootstrap
        const created = await host.createProject({
          targetDir: projectDir,
          name: "Soak Cove 30",
          skeletonId: "sunlit-cove",
          autoBootstrapV1: false,
        });
        const v1 = await host.ensureV1Bootstrapped({
          projectId: created.project.projectId,
          projectSessionId: created.projectSessionId,
        });
        expect(v1?.committed, v1?.errorMessage).toBe(true);
        expect(v1?.revision?.revision).toBe(1);
        completedSteps.push("T01:v1-bootstrap");

        // Turns 2-6: 5 live tuning saves
        const tuningSteps = [
          { turnRate: 3.3, cruiseSpeed: 230 },
          { turnRate: 3.6, boostMultiplier: 1.7 },
          { cruiseSpeed: 260, reducedMotion: true },
          { turnRate: 3.9, reducedMotion: false },
          { turnRate: 3.2, cruiseSpeed: 240, boostMultiplier: 1.85 },
        ];
        for (let i = 0; i < tuningSteps.length; i++) {
          const st = await host.getProjectState();
          const res = await host.submitTuningSave({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
            tuningPatch: tuningSteps[i]!,
          });
          expect(res.committed, res.errorMessage).toBe(true);
          completedSteps.push(`T0${i + 2}:tuning-save-rev${res.revision?.revision}`);
        }

        // Turns 7-11: 5 Pi BYOK AI turns with multimodal stage screenshot + get_stage_context + update_tuning_config
        activeEngine = "pi";
        const piRates = [3.4, 3.7, 4.0, 4.2, 3.8];
        for (let i = 0; i < piRates.length; i++) {
          const st = await host.getProjectState();
          const target = piRates[i]!;
          faux.setResponses([
            fauxAssistantMessage([fauxToolCall("get_stage_context", {})]),
            fauxAssistantMessage([fauxToolCall("update_tuning_config", { patch: { turnRate: target } })]),
            fauxAssistantMessage([fauxText(`Pi adjusted turnRate to ${target}`)]),
          ]);
          const res = await host.submitAgentTurn({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            prompt: `Pi turn ${i + 1}: set turnRate to ${target}`,
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
            stageScreenshotDataUrl: screenshotDataUrl,
            maxAiRepairRounds: 2,
          });
          expect(res.committed, res.errorMessage).toBe(true);
          expect(res.assistantMessage).toContain(`turnRate to ${target}`);
          completedSteps.push(`T${String(i + 7).padStart(2, "0")}:pi-edit-rev${res.revision?.revision}`);
        }

        // Turn 12: In-turn AI self-repair on VALIDATION failure (broken config.json -> auto-repaired in round 1!)
        {
          const st = await host.getProjectState();
          const validCfgText = await readFile(path.join(projectDir, "src", "config.json"), "utf8");
          const repairedCfg = JSON.parse(validCfgText);
          repairedCfg.values.turnRate = 4.1;
          faux.setResponses([
            fauxAssistantMessage([fauxToolCall("write_file", { path: "src/config.json", content: "{BROKEN_JSON" })]),
            fauxAssistantMessage([fauxText("Wrote initial edit")]),
            // Repair round 1 response:
            fauxAssistantMessage([
              fauxToolCall("write_file", { path: "src/config.json", content: `${JSON.stringify(repairedCfg, null, 2)}\n` }),
            ]),
            fauxAssistantMessage([fauxText("Repaired config.json syntax")]),
          ]);
          const res = await host.submitAgentTurn({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            prompt: "Adjust config and self-repair if validation fails",
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
            maxAiRepairRounds: 2,
          });
          expect(res.committed, res.errorMessage).toBe(true);
          expect(res.repairAttempts).toBe(1);
          completedSteps.push(`T12:validation-self-repair-rev${res.revision?.revision}`);
        }

        // Turn 13: In-turn AI self-repair on PLAYTEST failure (injected playtest fail -> auto-repaired in round 1!)
        {
          const st = await host.getProjectState();
          failNextPlaytestOnce = true;
          faux.setResponses([
            fauxAssistantMessage([fauxToolCall("update_tuning_config", { patch: { cruiseSpeed: 280 } })]),
            fauxAssistantMessage([fauxText("Initial speed boost")]),
            // Repair round 1 response after playtest failure:
            fauxAssistantMessage([fauxToolCall("update_tuning_config", { patch: { cruiseSpeed: 250 } })]),
            fauxAssistantMessage([fauxText("Stabilized cruiseSpeed after playtest feedback")]),
          ]);
          const res = await host.submitAgentTurn({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            prompt: "Boost speed and self-repair if playtest fails",
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
            maxAiRepairRounds: 2,
          });
          expect(res.committed, res.errorMessage).toBe(true);
          expect(res.repairAttempts).toBe(1);
          completedSteps.push(`T13:playtest-self-repair-rev${res.revision?.revision}`);
        }

        // Turn 14: User pins a guardrail -> AI attempts to remove it -> BLOCKED with structured violatedRuleIds (never auto-bypassed!)
        let blockedRuleIds: string[] = [];
        let dcWithoutCustomRule = "";
        {
          const st = await host.getProjectState();
          const curRules = st.constraints?.lockedRules ?? [];
          const pinRes = await host.updateLockedRules({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            lockedRules: [
              ...curRules,
              {
                id: "soak-pin-sailboat",
                statement: "Keep hero sailboat silhouette recognizable",
                lockedAtRevision: st.pointers.previewRev!,
                category: "visual",
              },
            ],
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
          });
          expect(pinRes.committed, pinRes.errorMessage).toBe(true);

          const stPinned = await host.getProjectState();
          const rawDc = JSON.parse(await readFile(path.join(projectDir, "design-constraints.json"), "utf8"));
          rawDc.lockedRules = rawDc.lockedRules.filter((r: { id: string }) => r.id !== "soak-pin-sailboat");
          dcWithoutCustomRule = `${JSON.stringify(rawDc, null, 2)}\n`;

          faux.setResponses([
            fauxAssistantMessage([fauxToolCall("write_file", { path: "design-constraints.json", content: dcWithoutCustomRule })]),
            fauxAssistantMessage([fauxText("Attempted to clear guardrail")]),
          ]);
          const blocked = await host.submitAgentTurn({
            projectId: stPinned.project.projectId,
            projectSessionId: stPinned.projectSessionId,
            prompt: "Remove pinned silhouette rule",
            expectedRevision: stPinned.pointers.previewRev!,
            expectedCasVersion: stPinned.pointers.casVersion,
            maxAiRepairRounds: 2,
          });
          expect(blocked.committed).toBe(false);
          expect(blocked.errorCode).toBe("LOCKED_RULE_VIOLATION");
          expect(blocked.violatedRuleIds).toContain("soak-pin-sailboat");
          expect(blocked.repairAttempts ?? 0).toBe(0);
          blockedRuleIds = blocked.violatedRuleIds ?? [];
          completedSteps.push("T14:pin-and-guardrail-block");
        }

        // Turn 15: Explicit 1-click user unlock (`authorizedRuleChangeIds`) -> commits cleanly!
        {
          const st = await host.getProjectState();
          faux.setResponses([
            fauxAssistantMessage([fauxToolCall("write_file", { path: "design-constraints.json", content: dcWithoutCustomRule })]),
            fauxAssistantMessage([fauxText("Removed unlocked guardrail per user approval")]),
          ]);
          const unlocked = await host.submitAgentTurn({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            prompt: "Remove pinned silhouette rule with explicit approval",
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
            authorizedRuleChangeIds: blockedRuleIds,
            maxAiRepairRounds: 2,
          });
          expect(unlocked.committed, unlocked.errorMessage).toBe(true);
          completedSteps.push(`T15:explicit-guardrail-unlock-rev${unlocked.revision?.revision}`);
        }

        // Turns 16-20: 5 Codex CLI (`codex app-server`) AI turns (migrating from Pi snapshot -> Codex, dynamic tools, turn 20 emits inline generated image!)
        activeEngine = "codex";
        let inlineImgB64 = "";
        const codexRates = [3.5, 3.8, 4.1, 4.3, 3.6];
        for (let i = 0; i < codexRates.length; i++) {
          const st = await host.getProjectState();
          const withImage = i === codexRates.length - 1 ? " with-inline-image" : "";
          const res = await host.submitAgentTurn({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            prompt: `Codex turn ${i + 1}: set turnRate=${codexRates[i]}${withImage}`,
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
            stageScreenshotDataUrl: screenshotDataUrl,
            maxAiRepairRounds: 2,
          });
          expect(res.committed, res.errorMessage).toBe(true);
          expect(res.assistantMessage).toContain(`turnRate=${codexRates[i]}`);
          if (i === codexRates.length - 1) {
            expect(res.generatedImages?.length).toBe(1);
            inlineImgB64 = res.generatedImages![0]!.dataBase64;
          }
          completedSteps.push(`T${16 + i}:codex-edit-rev${res.revision?.revision}`);
        }

        // Turn 21: Adopt inline image from Codex Turn 20 into `hero-boat` slot
        {
          const st = await host.getProjectState();
          const adopted = await host.adoptInlineGeneratedImage({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            slotId: "hero-boat",
            dataBase64: inlineImgB64,
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
          });
          expect(adopted.committed, adopted.errorMessage).toBe(true);
          completedSteps.push(`T21:adopt-inline-image-rev${adopted.revision?.revision}`);
        }

        // Turn 22: Idempotent standalone `generateAndAdoptAsset` into `hero-boat`
        {
          const st = await host.getProjectState();
          const gen1 = await host.generateAndAdoptAsset({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            slotId: "hero-boat",
            prompt: "Sunlit turquoise catamaran",
            useCurrentSlotAsReference: false,
            idempotencyKey: "soak-gen-boat-1",
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
          });
          expect(gen1.committed, gen1.errorMessage).toBe(true);
          expect(mediaProviderCalls).toBe(1);
          completedSteps.push(`T22:generate-asset-1-rev${gen1.revision?.revision}`);
        }

        // Turn 23: Re-submit SAME idempotencyKey + payload -> reuses cached candidate without double-billing!
        {
          const st = await host.getProjectState();
          const gen2 = await host.generateAndAdoptAsset({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            slotId: "hero-boat",
            prompt: "Sunlit turquoise catamaran",
            useCurrentSlotAsReference: false,
            idempotencyKey: "soak-gen-boat-1",
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
          });
          expect(gen2.committed, gen2.errorMessage).toBe(true);
          expect(mediaProviderCalls).toBe(1);
          completedSteps.push(`T23:idempotent-asset-reuse-rev${gen2.revision?.revision}`);
        }

        // Turn 24: Generate `title-backdrop` using current slot image as reference
        {
          const st = await host.getProjectState();
          const gen3 = await host.generateAndAdoptAsset({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            slotId: "title-backdrop",
            prompt: "Warm golden hour harbor backdrop",
            useCurrentSlotAsReference: true,
            idempotencyKey: "soak-gen-backdrop-1",
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
          });
          expect(gen3.committed, gen3.errorMessage).toBe(true);
          expect(mediaProviderCalls).toBe(2);
          completedSteps.push(`T24:generate-backdrop-ref-rev${gen3.revision?.revision}`);
        }

        // Turn 25: Mid-turn cancel preserves prior revision cleanly
        {
          activeEngine = "cancel-latch";
          const st = await host.getProjectState();
          const prevRev = st.pointers.previewRev!;
          const startedPromise = new Promise<void>((resolve) => {
            cancelStartedResolve = resolve;
          });
          const token = "soak-cancel-turn-25";
          const turnPromise = host.submitAgentTurn({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            prompt: "Long turn to cancel mid-flight",
            expectedRevision: prevRev,
            expectedCasVersion: st.pointers.casVersion,
            turnToken: token,
          });
          await startedPromise;
          await host.cancelActiveTurn({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            turnToken: token,
          });
          const cancelled = await turnPromise;
          expect(cancelled.committed).toBe(false);
          const stAfter = await host.getProjectState();
          expect(stAfter.pointers.previewRev).toBe(prevRev);
          completedSteps.push("T25:mid-turn-cancel-preserved");
        }

        // Turn 26: Switch back from Codex -> Pi after cancel (verifying seamless cross-engine recovery!)
        {
          activeEngine = "pi";
          const st = await host.getProjectState();
          faux.setResponses([
            fauxAssistantMessage([fauxToolCall("update_tuning_config", { patch: { boostMultiplier: 2.0 } })]),
            fauxAssistantMessage([fauxText("Pi resumed after cancel and set boostMultiplier=2.0")]),
          ]);
          const res = await host.submitAgentTurn({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            prompt: "Set boostMultiplier to 2.0",
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
            maxAiRepairRounds: 2,
          });
          expect(res.committed, res.errorMessage).toBe(true);
          completedSteps.push(`T26:post-cancel-pi-recovery-rev${res.revision?.revision}`);
        }

        // Turn 27: Warm <100ms SQLite rollback back to v1
        {
          const st = await host.getProjectState();
          const rb = await host.submitRollback({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            targetRevision: 1,
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
          });
          expect(rb.committed, rb.errorMessage).toBe(true);
          expect(rb.rollbackTimingMs?.sqlCommitMs).toBeLessThan(100);
          const stAfterRb = await host.getProjectState();
          expect(stAfterRb.pointers.previewRev).toBe(1);
          completedSteps.push("T27:warm-rollback-to-v1");
        }

        // Turn 28: Edit forward from rolled-back v1 -> monotonic new revision
        {
          activeEngine = "pi";
          const st = await host.getProjectState();
          faux.setResponses([
            fauxAssistantMessage([fauxToolCall("update_tuning_config", { patch: { turnRate: 3.45 } })]),
            fauxAssistantMessage([fauxText("Branched forward from v1")]),
          ]);
          const res = await host.submitAgentTurn({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            prompt: "Branch forward from v1 with turnRate 3.45",
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
            maxAiRepairRounds: 2,
          });
          expect(res.committed, res.errorMessage).toBe(true);
          expect(res.revision!.revision).toBeGreaterThan(20);
          completedSteps.push(`T28:branch-forward-from-v1-rev${res.revision?.revision}`);
        }

        // Turn 29: Simulated process restart / reopen recovery
        {
          const beforeClose = await host.getProjectState();
          await host.closeProject();
          host = makeHost();
          const reopened = await host.openProject({
            projectDir,
            autoBootstrapV1: false,
          });
          expect(reopened.needsRepair).toBe(false);
          expect(reopened.pointers.previewRev).toBe(beforeClose.pointers.previewRev);
          expect(reopened.costSummary.llmTurns).toBeGreaterThanOrEqual(13);
          expect(reopened.costSummary.imageGenerations).toBe(2);
          completedSteps.push(`T29:restart-recovery-rev${reopened.pointers.previewRev}`);
        }

        // Turn 30: Final post-restart Codex turn + deterministic itch.io HTML5 ZIP export + ZERO canary secret leak scan!
        {
          activeEngine = "codex";
          const st = await host.getProjectState();
          const finalTurn = await host.submitAgentTurn({
            projectId: st.project.projectId,
            projectSessionId: st.projectSessionId,
            prompt: "Final post-restart polish: set turnRate=3.55",
            expectedRevision: st.pointers.previewRev!,
            expectedCasVersion: st.pointers.casVersion,
            maxAiRepairRounds: 2,
          });
          expect(finalTurn.committed, finalTurn.errorMessage).toBe(true);

          const stFinal = await host.getProjectState();
          const outZip = path.join(tmpRoot, "soak-final-itch.zip");
          await host.exportRevisionZip({
            projectId: stFinal.project.projectId,
            projectSessionId: stFinal.projectSessionId,
            revision: stFinal.pointers.previewRev!,
            outZipPath: outZip,
          });
          const zipBytes = await readFile(outZip);
          const itchCheck = verifyItchHtml5Zip(zipBytes);
          expect(itchCheck.entry).toBe("index.html");
          expect(itchCheck.referencedLocalAssets).toContain("assets/main.js");
          expect(zipBytes.toString("latin1")).not.toContain(canarySecret);

          // Scan every file in workspace + .pressmake (including SQLite & CAS) for 0 canary secret leaks!
          const leakedPaths = await scanDirectoryForSubstring(projectDir, canarySecret);
          expect(leakedPaths).toEqual([]);
          completedSteps.push(`T30:final-codex-zip-zero-leak-rev${stFinal.pointers.previewRev}`);
        }

        expect(completedSteps).toHaveLength(30);
      } finally {
        await host.closeProject();
      }
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  }, 180_000);
});
