/**
 * Bounded single-job Node worker-thread runner for local humanoid auto-rigging.
 * - Isolates CPU-heavy voxelization & baking off Main/session event loops
 * - Transfers detached ArrayBuffers zero-copy
 * - Cooperatively cancels via SharedArrayBuffer atomic flag checked across phases & batches
 * - Discards stale generations and keeps provider settings/credentials outside the worker
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { sha256Hex } from "@pressmake/protocol/node";
import { runLocalHumanoidAutoRig } from "./engine.js";
import type { RigWorkerRequest, RigWorkerResponse } from "./rig-worker.js";
import {
  CC0_MOTION_PACK_VERSION,
  LOCAL_AUTORIG_ALGORITHM_VERSION,
  type LocalHumanoidRigOptions,
  type LocalHumanoidRigResult,
} from "./types.js";

export interface RunRigInWorkerOptions extends Omit<LocalHumanoidRigOptions, "cancelFlag" | "onPhase"> {
  /** Optional explicit compiled worker script path (for packaged desktop or tests). */
  readonly workerEntryPath?: string;
  /** Optional timeout in milliseconds (default 30_000 ms). */
  readonly timeoutMs?: number;
  /** Optional generation tag for stale-job discarding. */
  readonly generationId?: number;
}

let nextGenerationId = 1;

/** Resolve the compiled ESM worker entry across dev `dist/` and packaged Desktop `extra-runtime/worker/`. */
export function resolveRigWorkerEntryPath(explicitPath?: string): string | null {
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [
    ...(resourcesPath ? [path.join(resourcesPath, "pressmake-runtime", "worker", "rig-worker.mjs")] : []),
    path.join(here, "rig-worker.js"),
    path.join(here, "rig-worker.mjs"),
    path.resolve(here, "../worker/rig-worker.mjs"),
    path.resolve(here, "../../dist/humanoid-rig/rig-worker.js"),
    path.resolve(here, "../extra-runtime/worker/rig-worker.mjs"),
  ];
  for (const cand of candidates) {
    if (existsSync(cand) && !cand.endsWith(".ts")) {
      return cand;
    }
  }
  return null;
}

/**
 * Execute local humanoid auto-rigging in an isolated bounded Node `worker_threads.Worker`.
 * Falls back transparently to in-process async execution only when no compiled JS worker entry exists
 * (e.g., raw unbuilt TypeScript dev runs without `dist/`).
 */
export async function runLocalHumanoidAutoRigInWorker(
  inputBytes: Uint8Array,
  options: RunRigInWorkerOptions = {},
): Promise<LocalHumanoidRigResult> {
  const originalSourceGlbSha256 = sha256Hex(inputBytes);
  const facingYawDeg = options.landmarkOverrides?.facingYawDeg ?? options.facingYawDeg ?? 0;

  if (options.signal?.aborted) {
    return {
      status: "failed",
      route: "static-preview",
      reasonCodes: ["cancelled"],
      warnings: ["Local humanoid auto-rigging was cancelled before worker launch."],
      originalSourceGlbSha256,
      algorithmVersion: LOCAL_AUTORIG_ALGORITHM_VERSION,
      motionPackVersion: CC0_MOTION_PACK_VERSION,
      landmarkRevision: sha256Hex(Buffer.from("none", "utf8")),
      facingYawDeg,
      timingsMs: { decodeFlatten: 0, preflightFit: 0, voxelSkin: 0, retargetBake: 0, verify: 0, total: 0 },
    };
  }

  const workerEntry = resolveRigWorkerEntryPath(options.workerEntryPath);
  if (!workerEntry) {
    return runLocalHumanoidAutoRig(inputBytes, options);
  }

  const generationId = options.generationId ?? nextGenerationId++;
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? 30_000);
  const cancelBuffer = new SharedArrayBuffer(4);
  const cancelFlag = new Int32Array(cancelBuffer);

  // Copy input into an independent transferable ArrayBuffer so the caller's view is never neutered.
  const transferBuf = new ArrayBuffer(inputBytes.byteLength);
  new Uint8Array(transferBuf).set(inputBytes);

  return new Promise<LocalHumanoidRigResult>((resolve) => {
    let settled = false;
    // Sanitized empty env ensures ZERO API keys, tokens, or provider credentials leak into the worker!
    const worker = new Worker(workerEntry, {
      env: {},
      execArgv: [],
    });

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (result: LocalHumanoidRigResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate();
      resolve(result);
    };

    const onAbort = () => {
      Atomics.store(cancelFlag, 0, 1);
      finish({
        status: "failed",
        route: "static-preview",
        reasonCodes: ["cancelled"],
        warnings: ["Local humanoid auto-rigging was cancelled."],
        originalSourceGlbSha256,
        algorithmVersion: LOCAL_AUTORIG_ALGORITHM_VERSION,
        motionPackVersion: CC0_MOTION_PACK_VERSION,
        landmarkRevision: sha256Hex(Buffer.from("none", "utf8")),
        facingYawDeg,
        timingsMs: { decodeFlatten: 0, preflightFit: 0, voxelSkin: 0, retargetBake: 0, verify: 0, total: 0 },
      });
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      Atomics.store(cancelFlag, 0, 1);
      finish({
        status: "failed",
        route: "static-preview",
        reasonCodes: ["budget_exceeded"],
        diagnosticZh: "绑骨未通过变形检查，已保留原模型",
        warnings: [`Local auto-rig worker timed out after ${timeoutMs}ms.`],
        originalSourceGlbSha256,
        algorithmVersion: LOCAL_AUTORIG_ALGORITHM_VERSION,
        motionPackVersion: CC0_MOTION_PACK_VERSION,
        landmarkRevision: sha256Hex(Buffer.from("none", "utf8")),
        facingYawDeg,
        timingsMs: { decodeFlatten: 0, preflightFit: 0, voxelSkin: 0, retargetBake: 0, verify: 0, total: timeoutMs },
      });
    }, timeoutMs);

    worker.on("message", (msg: RigWorkerResponse) => {
      if (msg.generationId !== generationId) {
        // Discard stale generation output cleanly
        return;
      }
      const bytes = msg.bytesBuffer ? new Uint8Array(msg.bytesBuffer) : undefined;
      finish({
        ...msg.result,
        ...(bytes ? { bytes } : {}),
      });
    });

    worker.on("error", (err) => {
      finish({
        status: "failed",
        route: "static-preview",
        reasonCodes: ["malformed_glb"],
        diagnosticZh: "绑骨未通过变形检查，已保留原模型",
        warnings: [err instanceof Error ? err.message : String(err)],
        originalSourceGlbSha256,
        algorithmVersion: LOCAL_AUTORIG_ALGORITHM_VERSION,
        motionPackVersion: CC0_MOTION_PACK_VERSION,
        landmarkRevision: sha256Hex(Buffer.from("none", "utf8")),
        facingYawDeg,
        timingsMs: { decodeFlatten: 0, preflightFit: 0, voxelSkin: 0, retargetBake: 0, verify: 0, total: 0 },
      });
    });

    worker.on("exit", (code) => {
      if (!settled) {
        finish({
          status: "failed",
          route: "static-preview",
          reasonCodes: code === 0 ? ["cancelled"] : ["malformed_glb"],
          ...(code !== 0 ? { diagnosticZh: "绑骨未通过变形检查，已保留原模型" } : {}),
          warnings: [`Local auto-rig worker exited unexpectedly (code=${code}).`],
          originalSourceGlbSha256,
          algorithmVersion: LOCAL_AUTORIG_ALGORITHM_VERSION,
          motionPackVersion: CC0_MOTION_PACK_VERSION,
          landmarkRevision: sha256Hex(Buffer.from("none", "utf8")),
          facingYawDeg,
          timingsMs: { decodeFlatten: 0, preflightFit: 0, voxelSkin: 0, retargetBake: 0, verify: 0, total: 0 },
        });
      }
    });

    const request: RigWorkerRequest = {
      generationId,
      glbBuffer: transferBuf,
      cancelBuffer,
      options: {
        ...(options.targetHeightMeters !== undefined ? { targetHeightMeters: options.targetHeightMeters } : {}),
        ...(options.facingYawDeg !== undefined ? { facingYawDeg: options.facingYawDeg } : {}),
        ...(options.landmarkOverrides ? { landmarkOverrides: options.landmarkOverrides } : {}),
        ...(options.posePreset ? { posePreset: options.posePreset } : {}),
        ...(options.budgets ? { budgets: options.budgets } : {}),
      },
    };
    worker.postMessage(request, [transferBuf]);
  });
}
