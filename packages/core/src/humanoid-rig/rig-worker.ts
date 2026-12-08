/**
 * Isolated Node `worker_threads` entry for local humanoid auto-rigging.
 * Receives detached transferable ArrayBuffers and validated plain options ONLY —
 * zero provider settings, zero secrets, zero Main/session event loop blocking.
 */

import { parentPort } from "node:worker_threads";
import { runLocalHumanoidAutoRig } from "./engine.js";
import type { LocalHumanoidRigBudgets, LocalHumanoidRigResult, LandmarkOverrides } from "./types.js";

export interface RigWorkerRequest {
  readonly generationId: number;
  readonly glbBuffer: ArrayBuffer;
  readonly cancelBuffer: SharedArrayBuffer;
  readonly options: {
    readonly originalSourceGlbSha256?: string;
    readonly targetHeightMeters?: number;
    readonly facingYawDeg?: number;
    readonly landmarkOverrides?: LandmarkOverrides;
    readonly posePreset?: "a-pose" | "t-pose";
    readonly budgets?: LocalHumanoidRigBudgets;
  };
}

export interface RigWorkerResponse {
  readonly generationId: number;
  readonly result: Omit<LocalHumanoidRigResult, "bytes">;
  readonly bytesBuffer?: ArrayBuffer;
}

if (parentPort) {
  const port = parentPort;
  port.once("message", (msg: RigWorkerRequest) => {
    void (async () => {
      const cancelFlag = new Int32Array(msg.cancelBuffer);
      const inputBytes = new Uint8Array(msg.glbBuffer);
      const result = await runLocalHumanoidAutoRig(inputBytes, {
        ...msg.options,
        cancelFlag,
      });
      const { bytes, ...meta } = result;
      if (bytes) {
        // Ensure tight transferable ArrayBuffer copy
        const ab =
          bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer
            ? bytes.buffer
            : bytes.slice().buffer;
        const response: RigWorkerResponse = {
          generationId: msg.generationId,
          result: meta,
          bytesBuffer: ab,
        };
        port.postMessage(response, [ab]);
      } else {
        const response: RigWorkerResponse = {
          generationId: msg.generationId,
          result: meta,
        };
        port.postMessage(response);
      }
    })();
  });
}
