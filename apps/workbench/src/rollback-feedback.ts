import type { PreviewSessionInfo, StageProjectionSnapshot, TurnExecutionResult } from "./types.js";

export async function measureFirstInteractiveMs(
  mount: () => Promise<PreviewSessionInfo | null>,
  // undefined means the preview stopped being eligible, e.g. legacy, hidden, or superseded.
  readProjection: (preview: PreviewSessionInfo) => StageProjectionSnapshot | null | undefined,
): Promise<number | null> {
  const startedAt = performance.now();
  const preview = await mount();
  if (!preview) return null;
  for (let i = 0; i <= 20; i++) {
    const projection = readProjection(preview);
    if (projection === undefined) return null;
    if (
      projection?.sceneId === preview.sceneId &&
      projection.seed === preview.seed &&
      projection.viewport.cssWidth > 0 &&
      projection.viewport.cssHeight > 0 &&
      projection.objects.some((object) => object.screenBounds)
    ) return Math.round(performance.now() - startedAt);
    if (i < 20) await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return null;
}

export function formatRollbackTiming(
  timing: NonNullable<TurnExecutionResult["rollbackTimingMs"]>,
  firstInteractiveMs: number | null,
): string {
  const host = `SQL ${timing.sqlCommitMs}ms · 宿主回退总计 ${timing.totalMs}ms`;
  return firstInteractiveMs === null
    ? `${host}（未收到实时投影，未确认首帧可操作）`
    : `${host} · 首帧可操作 ${firstInteractiveMs}ms`;
}
