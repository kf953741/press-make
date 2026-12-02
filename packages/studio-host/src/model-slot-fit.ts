import type { GlbInspectionReport } from "@pressmake/core";

/** Import preflight, not an in-scene collision or facing-direction guarantee. */
export function assertModelSlotFit(before: GlbInspectionReport, after: GlbInspectionReport): void {
  if (!before.valid || !after.valid || !before.selfContained || !after.selfContained ||
      !before.bounds || !after.bounds || before.triangleCount <= 0 || after.triangleCount <= 0) {
    throw new Error("模型替换需要两个自包含、有可见网格且可测量边界的 GLB 文件");
  }
  if (before.skinCount || before.animationCount || before.jointCount ||
      after.skinCount || after.animationCount || after.jointCount) {
    throw new Error("此槽位或新模型包含骨骼／动画，请走角色模型适配流程，不能直接替换");
  }
  const scale = Math.max(...before.bounds.size);
  if (!Number.isFinite(scale) || scale <= 0) throw new Error("原模型的实际尺寸无法验证");
  const toleranceM = scale * 0.2;
  for (const axis of [0, 1, 2] as const) {
    const beforeSize = before.bounds.size[axis];
    const afterSize = after.bounds.size[axis];
    const expectedCenter = (before.bounds.min[axis] + before.bounds.max[axis]) / 2;
    const newCenter = (after.bounds.min[axis] + after.bounds.max[axis]) / 2;
    if (Math.abs(afterSize - beforeSize) > Math.max(toleranceM * 0.25, beforeSize * 0.25) ||
        Math.abs(newCenter - expectedCenter) > toleranceM) {
      throw new Error("新模型与原模型的尺寸或原点偏移差异过大，可能堵住路径；请先在 3D 工具中校正比例、朝向与原点");
    }
  }
}
