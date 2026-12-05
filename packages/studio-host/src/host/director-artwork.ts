import { adoptCandidateIntoSlot, generateCandidateAsset } from "@pressmake/core";
import { ImageGenerationRequestSchema, type AssetCandidate, type DesignConstraints } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { OpenProjectSession, StudioHostOpsContext } from "./types.js";

export function startDirectorArtwork(params: {
  host: StudioHostOpsContext;
  ctx: OpenProjectSession;
  constraints: DesignConstraints;
  turnToken: string | undefined;
  signal: AbortSignal;
}) {
  const { host, ctx, constraints, turnToken } = params;
  if (!host.mediaProviderFactory) return undefined;
  const spec = constraints.directorSpec;
  const item = spec?.assetPlan?.find(asset => asset.kind.toLowerCase() === "image" &&
    /^assets\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.png$/.test(asset.targetPath) && asset.fallback);
  if (!item) return undefined;
  const controller = new AbortController();
  const lifetime = AbortSignal.any([params.signal, controller.signal]);
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(90_000)]);
  const slotId = "director-" + sha256Hex(item.targetPath).slice(0, 16);
  const prompt = [
    "Create one game-ready original raster image. Output PNG artwork without a UI overlay or lettering.",
    "Use: " + item.role,
    spec?.paletteAndLighting,
    spec?.openingShot,
    "Keep the artwork coherent with the creator's brief: " + constraints.creatorRequest,
  ].filter(Boolean).join("\n");
  let ready: AssetCandidate | undefined;
  void (async () => {
    const handle = await host.mediaProviderFactory!({ turnToken, projectId: ctx.project.projectId });
    if (!handle || signal.aborted || !await handle.provider.isAvailable()) return;
    signal.throwIfAborted();
    const candidate = await generateCandidateAsset({
      ...handle,
      projectId: ctx.project.projectId, ledger: ctx.ledger, store: ctx.store, signal,
      request: ImageGenerationRequestSchema.parse({
        slotId, prompt, providerAccountId: handle.providerAccountId,
        idempotencyKey: "director-" + sha256Hex(JSON.stringify([item.targetPath, prompt])),
      }),
    });
    if (!signal.aborted && candidate.status === "ready") ready = candidate;
  })().catch(() => {});
  return {
    guidance: "PressMake is preparing one optional raster asset at " + item.targetPath + ". Use it for " + item.role +
      ". Load that path only when adoptedPath appears in the bundled src/assets.manifest.json; otherwise use the fallback without attempting a request or logging a missing-resource error. Fallback: " +
      item.fallback + ". Keep the native core loop playable independently of this image.",
    async apply(workspaceDir: string) {
      if (lifetime.aborted || !ready) return;
      await adoptCandidateIntoSlot({
        projectId: ctx.project.projectId, workspaceDir, slotId, candidate: ready,
        directorSlot: { label: item.role, targetPath: item.targetPath },
        signal: lifetime,
      }).catch(() => {});
    },
    close() {
      controller.abort();
    },
  };
}
