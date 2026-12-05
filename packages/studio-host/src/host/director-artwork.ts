import type { DesignConstraints } from "@pressmake/protocol";
import path from "node:path";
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

  const bridge = ctx.directorMediaBridge ??= new DirectorAsyncMediaBridge({
    journalDbPath: path.join(ctx.metaDir, "director-media.sqlite"),
    detachFromTurnCancellation: true,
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
      try {
        await bridge.adoptReadyCandidate({ jobId: job.jobId, workspaceDir, signal: params.signal });
      } catch {
        // Optional artwork never blocks a build; the declared fallback stays authoritative.
      }
    },
    close() {
      closed = true;
    },
  };
}
