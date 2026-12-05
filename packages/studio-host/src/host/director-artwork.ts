import type { DesignConstraints } from "@pressmake/protocol";
import { DirectorAsyncMediaBridge } from "../director/director-async-media-bridge.js";
import type { OpenProjectSession, StudioHostOpsContext } from "./types.js";

/**
 * Compatibility facade bridging turn-level director artwork hooks into the unified
 * project-level `DirectorAsyncMediaBridge` (no separate 90-second turn-coupled side-chain).
 */
export function startDirectorArtwork(params: {
  host: StudioHostOpsContext;
  ctx: OpenProjectSession;
  constraints: DesignConstraints;
  turnToken: string | undefined;
  signal: AbortSignal;
}) {
  const { host, ctx, constraints, turnToken } = params;
  if (!host.mediaProviderFactory) return undefined;
  const assetPlan = constraints.directorSpec?.assetPlan ?? [];
  if (assetPlan.length === 0) return undefined;

  const bridge = new DirectorAsyncMediaBridge({
    detachFromTurnCancellation: false,
  });
  const enqueued = bridge.enqueuePlannedArtwork({
    projectId: ctx.project.projectId,
    ledger: ctx.ledger,
    store: ctx.store,
    mediaProviderFactory: host.mediaProviderFactory,
    assetPlan,
    constraints,
    ...(constraints.creatorRequest ? { creatorRequest: constraints.creatorRequest } : {}),
    ...(turnToken ? { turnToken } : {}),
    signal: params.signal,
    maxItems: 1,
  });

  const job = enqueued.jobs[0];
  if (!job) {
    void bridge.close();
    return undefined;
  }

  let closed = false;
  return {
    jobId: job.jobId,
    slotId: job.slotId,
    fallback: job.fallback,
    guidance: enqueued.guidance,
    bridge,
    async apply(workspaceDir: string) {
      if (closed || params.signal.aborted) return;
      const current = bridge.getJob(job.jobId);
      if (!current?.candidate || current.candidate.status !== "ready") return;
      await bridge.adoptReadyCandidate({
        jobId: job.jobId,
        workspaceDir,
        signal: params.signal,
      }).catch(() => {});
    },
    close() {
      closed = true;
      void bridge.close();
    },
  };
}
