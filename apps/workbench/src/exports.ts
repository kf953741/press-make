import type { PlayableAdMode } from "@pressmake/protocol";
import type { WorkbenchAppContext } from "./app-context.js";
import { el } from "./dom.js";
import { formatPlayableAdBudgetBadge, validatePlayableCtaUrlInput } from "./workshop-helpers.js";

type ExportPopoverContext = Pick<WorkbenchAppContext,
  "desktop" | "dom" | "preview" | "shell" | "stage" | "state" | "stream"
>;

export function createExportPopover(context: ExportPopoverContext) {
  const { dom, desktop, stage, shell, state } = context;

  const { project: projectState } = state;

  async function handleExportSourceZip(): Promise<void> {
    const target = getExportTarget();
    if (!target) return;
    const { scope, slug, revision, casVersion } = target;
    const revLabel = revision > 0 ? `-v${revision}` : "";
    const picked = await desktop.pickExportZipPath(`${slug}${revLabel}-source.zip`);
    if (picked.canceled) return;
    try {
      const res = await desktop.exportSourceZip({
        ...scope,
        revision,
        ...(revision === 0 ? { expectedCasVersion: casVersion } : {}),
        outZipPath: picked.path,
      });
      context.stream.addNote(
        "agent",
        `已导出纯净独立源码 ZIP（${target.label}，${res.fileCount} 个源码与资源文件，${Math.round(res.zipBytes / 1024)} KB）。`,
        { subtext: res.outZipPath },
      );
      shell.showToast(`纯净源码 ZIP 导出成功（${res.fileCount} 个文件）`, 3600);
    } catch (err) {
      shell.showToast(`导出源码 ZIP 失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  }

  function getExportTarget() {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || shell.isAnyWriteRunning() || shell.isSyncPendingSnapshot(snap) || snap.needsRepair) return null;
    const ab = stage.getAbState();
    const preview = stage.getCurrentPreview();
    const mountedRev = preview?.projectSessionId === snap.projectSessionId ? preview.revision : null;
    const revision = ab?.active
      ? (ab.showing === "A" ? ab.revA : ab.revB)
      : mountedRev ?? snap.pointers.previewRev ?? 0;
    const label = ab?.active ? `${ab.showing} 侧 · v${revision}` : revision ? `v${revision}` : "未发布的项目源码";
    return {
      scope: { projectId: snap.project.projectId, projectSessionId: snap.projectSessionId },
      revision,
      casVersion: snap.pointers.casVersion,
      label,
      engineId: snap.project.engineId,
      slug: snap.project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "pressmake-project",
    };
  }

  async function handleExportZip(): Promise<void> {
    const target = getExportTarget();
    if (!target?.revision) return;
    const { scope, revision, slug } = target;
    const picked = await desktop.pickExportZipPath(`${slug}-v${revision}-itch.zip`);
    if (picked.canceled) return;

    try {
      const res = await desktop.exportRevisionZip({
        ...scope,
        revision,
        outZipPath: picked.path,
      });
      context.stream.addNote(
        "agent",
        `已导出 itch.io HTML5 ZIP（v${revision}，${res.fileCount} 个文件，${Math.round(res.zipBytes / 1024)} KB），并通过相对路径与离线完整性校验。`,
        { subtext: res.outZipPath },
      );
      shell.showToast(`导出成功并通过 itch.io 校验（${res.fileCount} 个文件）`, 3600);
    } catch (err) {
      shell.showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  }

  function renderExportPopover(): void {
    const target = getExportTarget();
    const canExportBuilt = Boolean(target?.revision);
    const isGodot = projectState.snapshot?.project.engineId === "godot-4";

    dom.exportTargetLabel.textContent = target ? `导出目标：${target.label}` : "当前无法导出";
    dom.btnExportItchZip.disabled = !canExportBuilt;
    dom.btnExportSingleHtml.disabled = !canExportBuilt || isGodot;
    dom.exportSingleHtmlSub.textContent = isGodot
      ? "Godot 4 项目请使用上方 itch.io ZIP"
      : "双击离线可玩单文件 .html（Phaser / Three.js）";
    dom.btnExportMraidHtml.disabled = !canExportBuilt || isGodot;
    dom.exportMraidCtaInput.disabled = !canExportBuilt || isGodot;
    dom.exportMraidHtmlSub.textContent = isGodot
      ? "Godot 4 项目暂不支持单文件 MRAID 导出"
      : "内置试玩 CTA · 显示原始 HTML 体积与 2/5 MiB gzip 估算档位";
    dom.btnExportMenuSourceZip.disabled = !target;
  }

  async function handleExportSingleHtml(playableAdMode: PlayableAdMode = "standard"): Promise<void> {
    const isMraid = playableAdMode === "mraid";
    let ctaUrl: string | undefined;
    if (isMraid) {
      const check = validatePlayableCtaUrlInput(dom.exportMraidCtaInput.value);
      if (!check.ok) {
        shell.showToast(check.error, 3600);
        return;
      }
      ctaUrl = check.url;
    }
    dom.exportPopover.classList.remove("open");
    const target = getExportTarget();
    if (!target?.revision) return;
    if (target.engineId === "godot-4") {
      shell.showToast("Godot 4 项目请使用「导出 itch.io HTML5 ZIP」", 3400);
      return;
    }
    if (
      typeof desktop.pickExportHtmlPath !== "function" ||
      typeof desktop.exportSingleFileHtml !== "function"
    ) {
      shell.showToast("当前桌面桥接暂不支持单文件 HTML 导出", 3200);
      return;
    }
    const { scope, revision, slug } = target;
    const defaultName = isMraid ? `${slug}-v${revision}-mraid.html` : `${slug}-v${revision}.html`;
    const picked = await desktop.pickExportHtmlPath(defaultName);
    if (picked.canceled) return;

    try {
      const res = await desktop.exportSingleFileHtml({
        ...scope,
        revision,
        outHtmlPath: picked.path,
        playableAdMode,
        ...(ctaUrl ? { ctaUrl } : {}),
      });
      const budget = formatPlayableAdBudgetBadge(res.htmlBytes, res.gzipBytes, res.budgetTier);
      const modeLabel = res.playableAdMode === "mraid" ? "MRAID 试玩广告单文件 HTML" : "单文件离线 HTML";
      if (projectState.snapshot?.projectSessionId === scope.projectSessionId) {
        context.stream.addNote(
          "agent",
          `已导出${modeLabel}（v${revision}，内嵌 ${res.embeddedAssetCount} 个运行资源）。`,
          { subtext: `${budget.detailZh} · ${budget.labelZh} · ${res.outHtmlPath}` },
        );
      }
      shell.showToast(`已导出${modeLabel}（${budget.detailZh}）`, 4200);
    } catch (err) {
      shell.showToast(`单文件 HTML 导出失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  }

  function bindEvents(): void {
    dom.btnExportZip.addEventListener("click", (e) => {
      e.stopPropagation();
      context.preview.setStageMoreOpen(false);
      dom.verPopover.classList.remove("open");
      dom.bridgePopover.classList.remove("open");
      renderExportPopover();
      el<HTMLDetailsElement>("export-advanced-details").open = false;
      dom.exportPopover.classList.toggle("open");
    });
    dom.btnExportItchZip.addEventListener("click", () => {
      dom.exportPopover.classList.remove("open");
      void handleExportZip();
    });
    dom.btnExportSingleHtml.addEventListener("click", () => void handleExportSingleHtml("standard"));
    dom.btnExportMraidHtml.addEventListener("click", () => void handleExportSingleHtml("mraid"));
    dom.exportMraidCtaInput.addEventListener("click", (e) => e.stopPropagation());
    dom.btnExportMenuSourceZip.addEventListener("click", () => {
      dom.exportPopover.classList.remove("open");
      void handleExportSourceZip();
    });
    dom.btnExportSourceZip.addEventListener("click", () => void handleExportSourceZip());
  }

  return {
    bindEvents,
    getExportTarget,
    renderExportPopover,
  };
}
