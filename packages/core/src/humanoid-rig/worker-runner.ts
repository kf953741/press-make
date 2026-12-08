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
import { resolveRigBudgets } from "./glb-geometry.js";
import type { RigWorkerRequest, RigWorkerResponse } from "./rig-worker.js";
import {
  CC0_MOTION_PACK_VERSION,
  LOCAL_AUTORIG_ALGORITHM_VERSION,
  LOCAL_RIG_DIAGNOSTIC_DEFORM_FAIL_ZH,
  type LandmarkOverrides,
  type LocalHumanoidRigOptions,
  type LocalHumanoidRigResult,
  type LocalRigReasonCode,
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
  if (explicitPath !== undefined) return existsSync(explicitPath) ? explicitPath : null;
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

const PIN_KEYS = [
  "head", "chin", "neck", "pelvis", "shoulderL", "elbowL", "wristL", "kneeL", "ankleL",
  "shoulderR", "elbowR", "wristR", "kneeR", "ankleR",
] as const;

function copyLandmarkOverrides(value: LandmarkOverrides): LandmarkOverrides {
  const result: Record<string, boolean | number | number[]> = {};
  if (typeof value.symmetric === "boolean") result.symmetric = value.symmetric;
  if (value.facingYawDeg !== undefined) {
    if (!Number.isFinite(value.facingYawDeg)) throw new Error("Landmark facing yaw must be finite");
    result.facingYawDeg = value.facingYawDeg;
  }
  for (const key of PIN_KEYS) {
    const pin = value[key];
    if (pin === undefined) continue;
    if (!Array.isArray(pin) || pin.length !== 3 || ![pin[0], pin[1], pin[2]].every(Number.isFinite)) {
      throw new Error(`Landmark ${key} must have three finite coordinates`);
    }
    result[key] = [pin[0], pin[1], pin[2]];
  }
  return result;
}

/** Execute one bounded rig job off the calling thread. */
export async function runLocalHumanoidAutoRigInWorker(
  inputBytes: Uint8Array,
  options: RunRigInWorkerOptions = {},
): Promise<LocalHumanoidRigResult> {
  const started = performance.now();
  const inputHash = sha256Hex(inputBytes);
  const originalSourceGlbSha256 = options.originalSourceGlbSha256 && /^[a-f0-9]{64}$/.test(options.originalSourceGlbSha256)
    ? options.originalSourceGlbSha256 : inputHash;
  const facingYawDeg = options.landmarkOverrides?.facingYawDeg ?? options.facingYawDeg ?? 0;
  const cancelledMessage = "Local humanoid auto-rigging was cancelled.";
  const failure = (reason: LocalRigReasonCode, message: string): LocalHumanoidRigResult => ({
    status: "failed",
    route: "static-preview",
    reasonCodes: [reason],
    ...(reason === "cancelled" ? {} : { diagnosticZh: LOCAL_RIG_DIAGNOSTIC_DEFORM_FAIL_ZH }),
    warnings: [message],
    originalSourceGlbSha256,
    ...(originalSourceGlbSha256 !== inputHash ? { rigInputGlbSha256: inputHash } : {}),
    algorithmVersion: LOCAL_AUTORIG_ALGORITHM_VERSION,
    motionPackVersion: CC0_MOTION_PACK_VERSION,
    landmarkRevision: sha256Hex(Buffer.from("none", "utf8")),
    facingYawDeg,
    timingsMs: { decodeFlatten: 0, preflightFit: 0, voxelSkin: 0, retargetBake: 0, verify: 0, total: performance.now() - started },
  });

  if (options.signal?.aborted) return failure("cancelled", cancelledMessage);
  const budgets = resolveRigBudgets(options.budgets);
  if (inputBytes.byteLength > budgets.maxFileBytes) return failure("budget_exceeded", "GLB file exceeds the rig worker input budget.");

  const workerEntry = resolveRigWorkerEntryPath(options.workerEntryPath);
  if (!workerEntry) return failure("intake_rejected", "Local auto-rig worker entry is missing.");
  let landmarkOverrides: LandmarkOverrides | undefined;
  try {
    if (options.landmarkOverrides) landmarkOverrides = copyLandmarkOverrides(options.landmarkOverrides);
  } catch (error) {
    return failure("nonfinite_geometry", error instanceof Error ? error.message : String(error));
  }

  const generationId = options.generationId ?? nextGenerationId++;
  const timeoutMs = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
    ? Math.min(120_000, Math.max(1_000, options.timeoutMs)) : 30_000;
  const cancelBuffer = new SharedArrayBuffer(4);
  const cancelFlag = new Int32Array(cancelBuffer);

  // Copy input into an independent transferable ArrayBuffer so the caller's view is never neutered.
  const transferBuf = new ArrayBuffer(inputBytes.byteLength);
  new Uint8Array(transferBuf).set(inputBytes);

  return new Promise<LocalHumanoidRigResult>((resolve) => {
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(workerEntry, {
        env: {},
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: 384 },
      });
    } catch (error) {
      resolve(failure("intake_rejected", error instanceof Error ? error.message : String(error)));
      return;
    }

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (result: LocalHumanoidRigResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate().catch(() => undefined);
      resolve(result);
    };

    const onAbort = () => {
      Atomics.store(cancelFlag, 0, 1);
      finish(failure("cancelled", cancelledMessage));
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      Atomics.store(cancelFlag, 0, 1);
      finish(failure("budget_exceeded", `Local auto-rig worker timed out after ${timeoutMs}ms.`));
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

    worker.on("error", (err) => finish(failure("intake_rejected", err.message)));

    worker.on("exit", (code) => {
      if (!settled) finish(failure("intake_rejected", `Local auto-rig worker exited before returning a result (code=${code}).`));
    });

    const request: RigWorkerRequest = {
      generationId,
      glbBuffer: transferBuf,
      cancelBuffer,
      options: {
        ...(originalSourceGlbSha256 !== inputHash ? { originalSourceGlbSha256 } : {}),
        ...(options.targetHeightMeters !== undefined ? { targetHeightMeters: options.targetHeightMeters } : {}),
        ...(options.facingYawDeg !== undefined ? { facingYawDeg: options.facingYawDeg } : {}),
        ...(landmarkOverrides ? { landmarkOverrides } : {}),
        ...(options.posePreset ? { posePreset: options.posePreset } : {}),
        budgets,
      },
    };
    if (options.signal?.aborted) onAbort();
    else worker.postMessage(request, [transferBuf]);
  });
}
