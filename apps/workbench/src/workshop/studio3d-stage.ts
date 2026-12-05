import { AdaptiveGlbViewer, GlbViewerBudgetError } from "../glb-viewer.js";
import { formatBytes, makeTurnToken } from "../state.js";
import type { WorkspaceFileEntry, WorkspaceMediaAssetPreview } from "../types.js";
import {
  PROP_3D_STUDIO_PRESETS,
  buildEquip3dModelPrompt,
  buildUniqueMediaAssetPath,
  extractMediaTaskProgressPct,
  formatStudio3dDisplayName,
  isProceduralStudio3dPath,
  type PersistedMediaTask,
} from "../workshop-helpers.js";
import {
  mediaCacheKey,
  normalizeHexInput,
  type AssetsWorkshopContext,
  type AssetsWorkshopLocalState,
  type Studio3dActiveModel,
} from "./types.js";

export interface Studio3dStageCallbacks {
  isDeveloperMode(): boolean;
  collectExistingWorkspacePaths(): Set<string>;
  insertInstructionIntoComposer(instruction: string, dedupeToken?: string | null): void;
  readProjectMediaTasks(projectId: string): PersistedMediaTask[];
  handleAi3d(resume: boolean, taskLabelOverride?: string): Promise<void>;
  resetWorkspaceMedia(): void;
  renderAssetsPanel(): void;
  refreshWorkspaceMediaSection(): Promise<void>;
}

export function createStudio3dStageController(
  context: AssetsWorkshopContext,
  localState: AssetsWorkshopLocalState,
  callbacks: Studio3dStageCallbacks,
) {
  const { dom, desktop, stage, shell, state } = context;
  const { project: projectState, turn: turnState } = state;

  let inlineGlbViewer: AdaptiveGlbViewer | null = null;
  let inlineGlbResizeObserver: ResizeObserver | null = null;

  function syncInlineGlbCanvasClass(): void {
    const webglCanvas = inlineGlbViewer?.getWebGlCanvas();
    if (webglCanvas) {
      webglCanvas.classList.add("studio3d-inline-canvas");
    }
  }

  function initInlineViewer(): void {
    const inlineCanvas = document.getElementById("studio3d-inline-canvas") as HTMLCanvasElement | null;
    if (!inlineCanvas) return;
    inlineGlbViewer = new AdaptiveGlbViewer(inlineCanvas, {
      onRendererChange: () => {
        syncInlineGlbCanvasClass();
      },
      onSceneLoaded: (scene) => {
        syncInlineGlbCanvasClass();
        const active = localState.studio3dActiveModel;
        const telemetryEl = document.getElementById("studio3d-telemetry");
        const emptyEl = document.getElementById("studio3d-viewport-empty");
        emptyEl?.classList.add("hidden");
        const texPart = scene.textureCount > 0 ? "PBR 贴图" : `${scene.materialCount} 材质`;
        const animPart = scene.animations.length > 0 ? ` · ${scene.animations.length} 动画` : "";
        const sizePart = active?.bytes !== undefined ? ` · ${formatBytes(active.bytes)}` : "";
        const statsLine = `${scene.totalTriangles.toLocaleString("zh-CN")} 面 · ${texPart}${animPart}${sizePart}`;
        if (telemetryEl) {
          telemetryEl.replaceChildren();
          const statsSpan = document.createElement("span");
          statsSpan.textContent = statsLine;
          telemetryEl.appendChild(statsSpan);
          if (scene.totalTriangles > 0) {
            const pill = document.createElement("span");
            pill.className = "studio3d-telemetry-pill";
            pill.textContent = "减面优化";
            pill.title = scene.totalTriangles <= 12000
              ? "面数已处于实时游戏推荐预算内"
              : "面数较高，可在下方调低面数预算优化实时帧率";
            telemetryEl.appendChild(pill);
          }
        }
        syncStudio3dViewportControls();
      },
      onError: (err) => {
        const telemetryEl = document.getElementById("studio3d-telemetry");
        const emptyEl = document.getElementById("studio3d-viewport-empty");
        const emptyTitle = document.getElementById("studio3d-empty-title");
        const emptySub = document.getElementById("studio3d-empty-sub");
        const reason = err instanceof GlbViewerBudgetError ? "模型超出交互预览预算" : "暂时无法渲染 3D 预览";
        if (telemetryEl) telemetryEl.textContent = `${reason}（${err.message}）`;
        if (emptyTitle) emptyTitle.textContent = reason;
        if (emptySub) emptySub.textContent = err.message;
        emptyEl?.classList.remove("hidden");
        inlineCanvas.classList.add("hidden");
        inlineGlbViewer?.getWebGlCanvas()?.classList.add("hidden");
        syncStudio3dViewportControls();
      },
    });
    const wrap = document.getElementById("studio3d-viewport-canvas-wrap");
    if (wrap && typeof ResizeObserver !== "undefined") {
      inlineGlbResizeObserver = new ResizeObserver(() => {
        inlineGlbViewer?.resize();
      });
      inlineGlbResizeObserver.observe(wrap);
    }
  }

  function resizeInlineViewer(): void {
    inlineGlbViewer?.resize();
  }

  function setInlineWireframe(wireframe: boolean): void {
    if (!inlineGlbViewer) return;
    inlineGlbViewer.setWireframe(wireframe);
    syncStudio3dViewportControls();
  }

  function toggleInlineAutoSpin(): void {
    if (!inlineGlbViewer) return;
    inlineGlbViewer.setAutoSpin(!inlineGlbViewer.getAutoSpin());
    syncStudio3dViewportControls();
  }

  function syncStudio3dViewportControls(): void {
    const active = localState.studio3dActiveModel;
    const hasModel = Boolean(active && active.glbDataUrl);
    const btnSolid = document.getElementById("btn-studio3d-solid") as HTMLButtonElement | null;
    const btnWire = document.getElementById("btn-studio3d-wire") as HTMLButtonElement | null;
    const btnSpin = document.getElementById("btn-studio3d-spin") as HTMLButtonElement | null;
    const btnFullscreen = document.getElementById("btn-studio3d-fullscreen") as HTMLButtonElement | null;
    const btnEquip = document.getElementById("btn-studio3d-equip") as HTMLButtonElement | null;
    const btnReplace = document.getElementById("btn-studio3d-replace-local") as HTMLButtonElement | null;
    const snap = projectState.snapshot;
    const isWire = Boolean(inlineGlbViewer?.getWireframe());
    if (btnSolid) {
      btnSolid.disabled = !hasModel;
      btnSolid.classList.toggle("active", !isWire);
      btnSolid.setAttribute("aria-pressed", String(!isWire));
    }
    if (btnWire) {
      btnWire.disabled = !hasModel;
      btnWire.classList.toggle("active", isWire);
      btnWire.setAttribute("aria-pressed", String(isWire));
    }
    if (btnSpin) {
      btnSpin.disabled = !hasModel;
      btnSpin.classList.toggle("active", Boolean(inlineGlbViewer?.getAutoSpin()));
    }
    if (btnFullscreen) btnFullscreen.disabled = !hasModel;
    if (btnEquip) {
      btnEquip.disabled = !hasModel || !snap;
      btnEquip.textContent = "添加到对话";
      btnEquip.title = active?.slotId
        ? `将槽位「${active.title}」的替换说明添加到 AI 对话输入框`
        : "将此 3D 模型路径与说明添加到 AI 对话输入框";
    }
    if (btnReplace) {
      const canShowReplace = Boolean(active?.slotId && desktop.pickLocalAssetFile);
      btnReplace.classList.toggle("hidden", !canShowReplace);
      btnReplace.disabled =
        !canShowReplace ||
        !snap ||
        snap.pointers.previewRev === null ||
        snap.needsRepair ||
        shell.isAnyWriteRunning() ||
        Boolean(stage.getAbState()?.active) ||
        shell.isSyncPendingSnapshot(snap);
    }
  }

  function clearInlineStudio3dViewport(emptyTitle?: string, emptySub?: string): void {
    localState.studio3dLoadSeq++;
    localState.studio3dActiveModel = null;
    inlineGlbViewer?.clear();
    const inlineCanvas = document.getElementById("studio3d-inline-canvas");
    inlineCanvas?.classList.add("hidden");
    inlineGlbViewer?.getWebGlCanvas()?.classList.add("hidden");
    const titleEl = document.getElementById("studio3d-viewport-title");
    const telemetryEl = document.getElementById("studio3d-telemetry");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    const emptyTitleEl = document.getElementById("studio3d-empty-title");
    const emptySubEl = document.getElementById("studio3d-empty-sub");
    if (titleEl) titleEl.textContent = "3D 模型预览台";
    if (telemetryEl) telemetryEl.textContent = "选择左侧模型或在下方生成，即时 360° 预览材质与结构";
    if (emptyTitleEl) emptyTitleEl.textContent = emptyTitle ?? "360° WebGL PBR 实时预览台";
    if (emptySubEl) emptySubEl.textContent = emptySub ?? "点击左侧模型立即旋转检视，或在下方输入描述 / 选择预设生成新 3D 模型";
    emptyEl?.classList.remove("hidden");
    syncStudio3dViewportControls();
  }

  function loadModelIntoInlineViewport(model: Studio3dActiveModel): void {
    localState.studio3dSelectedKey = model.key;
    localState.studio3dActiveModel = model;
    const titleEl = document.getElementById("studio3d-viewport-title");
    const telemetryEl = document.getElementById("studio3d-telemetry");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    const inlineCanvas = document.getElementById("studio3d-inline-canvas");
    if (titleEl) titleEl.textContent = model.title;
    if (telemetryEl) telemetryEl.textContent = model.metaFallback ?? "正在加载 WebGL PBR 预览…";
    emptyEl?.classList.add("hidden");
    inlineCanvas?.classList.remove("hidden");
    renderStudio3dShelf();
    syncStudio3dViewportControls();
    if (inlineGlbViewer) {
      void inlineGlbViewer.loadGlbDataUrl(model.glbDataUrl).then(() => {
        syncInlineGlbCanvasClass();
        inlineGlbViewer?.resize();
      });
    }
  }

  async function selectWorkspaceGlbFile(file: WorkspaceFileEntry): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) return;
    const key = `file:${file.path}`;
    localState.studio3dSelectedKey = key;
    renderStudio3dShelf();

    const slotLabelByPath = new Map(
      (snap.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
    );
    const matchingModels = (snap.assetsManifest?.slots ?? []).filter(
      (s) => s.kind === "model3d" && s.adoptedPath.replace(/^\.?\//, "") === file.path.replace(/^\.?\//, ""),
    );
    const slotId = matchingModels.length === 1 ? matchingModels[0]!.slotId : undefined;
    const fileName = file.path.split("/").pop() ?? file.path;
    const friendlyLabel = slotLabelByPath.get(file.path.replace(/^\.?\//, ""));
    const displayTitle = formatStudio3dDisplayName(file.path, friendlyLabel);

    const titleEl = document.getElementById("studio3d-viewport-title");
    const telemetryEl = document.getElementById("studio3d-telemetry");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    const emptyTitleEl = document.getElementById("studio3d-empty-title");
    const emptySubEl = document.getElementById("studio3d-empty-sub");
    if (titleEl) {
      titleEl.textContent = displayTitle;
      titleEl.title = file.path;
    }
    if (telemetryEl) telemetryEl.textContent = `正在加载 ${file.path}（${formatBytes(file.bytes)}）…`;

    const loadSeq = ++localState.studio3dLoadSeq;
    const cacheKey = mediaCacheKey(snap, file.path);
    const cached = localState.mediaPreviewCache.get(cacheKey);
    const applyPayload = (payload: WorkspaceMediaAssetPreview) => {
      if (loadSeq !== localState.studio3dLoadSeq || !shell.isCurrentWorkspaceRevision(snap)) return;
      if (!payload.dataUrl) {
        if (titleEl) {
          titleEl.textContent = displayTitle;
          titleEl.title = file.path;
        }
        if (telemetryEl) {
          telemetryEl.replaceChildren();
          const metaText = document.createElement("span");
          metaText.textContent = `${formatBytes(file.bytes)} · PBR 贴图`;
          const pill = document.createElement("span");
          pill.className = "studio3d-telemetry-pill";
          pill.textContent = "减面优化";
          telemetryEl.append(metaText, pill);
        }
        if (emptyTitleEl) emptyTitleEl.textContent = displayTitle;
        if (emptySubEl) emptySubEl.textContent = `${formatBytes(file.bytes)} · 360° 实时检视准备中`;
        emptyEl?.classList.remove("hidden");
        localState.studio3dActiveModel = {
          key,
          title: displayTitle,
          relPath: file.path,
          ...(slotId ? { slotId } : {}),
          glbDataUrl: "",
          bytes: file.bytes,
        };
        const btnEquip = document.getElementById("btn-studio3d-equip") as HTMLButtonElement | null;
        if (btnEquip) {
          btnEquip.disabled = false;
          btnEquip.textContent = slotId ? `替换槽位：${friendlyLabel ?? displayTitle}` : "添加到对话";
        }
        return;
      }
      const fallbackParts = [
        payload.glb ? `${payload.glb.triangleCount.toLocaleString("zh-CN")} 面` : null,
        payload.glb ? `${payload.glb.materialCount} 材质` : null,
        formatBytes(payload.bytes),
      ].filter(Boolean);
      loadModelIntoInlineViewport({
        key,
        title: displayTitle,
        relPath: file.path,
        ...(slotId ? { slotId } : {}),
        glbDataUrl: payload.dataUrl,
        bytes: payload.bytes,
        metaFallback: fallbackParts.join(" · "),
      });
    };

    if (cached) {
      applyPayload(cached);
      return;
    }

    if (emptyTitleEl) emptyTitleEl.textContent = `正在加载 ${fileName}…`;
    if (emptySubEl) emptySubEl.textContent = formatBytes(file.bytes);
    emptyEl?.classList.remove("hidden");

    try {
      const payload = await desktop.readWorkspaceMediaAsset({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        relPath: file.path,
      });
      if (loadSeq !== localState.studio3dLoadSeq || !shell.isCurrentWorkspaceRevision(snap)) return;
      localState.mediaPreviewCache.set(cacheKey, payload);
      applyPayload(payload);
    } catch (err) {
      if (loadSeq !== localState.studio3dLoadSeq) return;
      clearInlineStudio3dViewport("加载 3D 模型失败", err instanceof Error ? err.message : String(err));
    }
  }

  function createStudio3dThumbIcon(variant: "mesh" | "procedural" | "pending" | "ready"): HTMLSpanElement {
    const box = document.createElement("span");
    box.className = `studio3d-shelf-thumb${variant === "pending" ? " is-pending" : variant === "ready" ? " is-ready" : variant === "procedural" ? " is-procedural" : ""}`;
    box.setAttribute("aria-hidden", "true");
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", "22");
    svg.setAttribute("height", "22");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    if (variant === "pending") {
      const outer = document.createElementNS(ns, "circle");
      outer.setAttribute("cx", "12");
      outer.setAttribute("cy", "12");
      outer.setAttribute("r", "8.5");
      outer.setAttribute("stroke", "currentColor");
      outer.setAttribute("stroke-opacity", "0.22");
      outer.setAttribute("stroke-width", "1.8");
      const arc = document.createElementNS(ns, "path");
      arc.setAttribute("d", "M12 3.5a8.5 8.5 0 0 1 7.8 5.2");
      arc.setAttribute("stroke", "currentColor");
      arc.setAttribute("stroke-width", "1.8");
      arc.setAttribute("stroke-linecap", "round");
      const cube = document.createElementNS(ns, "path");
      cube.setAttribute("d", "M12 7.8l4 2.2v4.4l-4 2.2-4-2.2V10l4-2.2z");
      cube.setAttribute("stroke", "currentColor");
      cube.setAttribute("stroke-opacity", "0.72");
      cube.setAttribute("stroke-width", "1.3");
      cube.setAttribute("stroke-linejoin", "round");
      svg.append(outer, arc, cube);
    } else if (variant === "procedural") {
      const top = document.createElementNS(ns, "path");
      top.setAttribute("d", "M12 3.2L19.2 7.5 12 11.8 4.8 7.5 12 3.2z");
      top.setAttribute("fill", "currentColor");
      top.setAttribute("fill-opacity", "0.12");
      const body = document.createElementNS(ns, "path");
      body.setAttribute("d", "M12 3.2L19.2 7.5v9L12 20.8l-7.2-4.3v-9L12 3.2z");
      body.setAttribute("stroke", "currentColor");
      body.setAttribute("stroke-opacity", "0.82");
      body.setAttribute("stroke-width", "1.4");
      body.setAttribute("stroke-linejoin", "round");
      const edges = document.createElementNS(ns, "path");
      edges.setAttribute("d", "M12 11.8v9M12 11.8L4.8 7.5M12 11.8l7.2-4.3");
      edges.setAttribute("stroke", "currentColor");
      edges.setAttribute("stroke-width", "1.2");
      edges.setAttribute("stroke-opacity", "0.52");
      svg.append(top, body, edges);
    } else {
      const top = document.createElementNS(ns, "path");
      top.setAttribute("d", "M12 3.4L19.4 7.6 12 11.8 4.6 7.6 12 3.4z");
      top.setAttribute("fill", variant === "ready" ? "rgba(52,211,153,0.22)" : "currentColor");
      if (variant !== "ready") top.setAttribute("fill-opacity", "0.14");
      const left = document.createElementNS(ns, "path");
      left.setAttribute("d", "M4.6 7.6L12 11.8v8.6l-7.4-4.2V7.6z");
      left.setAttribute("fill", variant === "ready" ? "rgba(52,211,153,0.12)" : "currentColor");
      if (variant !== "ready") left.setAttribute("fill-opacity", "0.07");
      const right = document.createElementNS(ns, "path");
      right.setAttribute("d", "M19.4 7.6L12 11.8v8.6l7.4-4.2V7.6z");
      right.setAttribute("fill", "currentColor");
      right.setAttribute("fill-opacity", "0.03");
      const stroke = document.createElementNS(ns, "path");
      stroke.setAttribute("d", "M12 3.4L19.4 7.6v8.6L12 20.4l-7.4-4.2V7.6L12 3.4zM12 11.8v8.6M12 11.8L4.6 7.6M12 11.8l7.4-4.2");
      stroke.setAttribute("stroke", variant === "ready" ? "#34d399" : "currentColor");
      if (variant !== "ready") stroke.setAttribute("stroke-opacity", "0.86");
      stroke.setAttribute("stroke-width", "1.35");
      stroke.setAttribute("stroke-linejoin", "round");
      svg.append(top, left, right, stroke);
    }
    box.appendChild(svg);
    return box;
  }

  function createStudio3dShelfCard(params: {
    title: string;
    subtitle: string;
    tooltip: string;
    active: boolean;
    variant: "mesh" | "procedural" | "pending" | "ready";
    relPath?: string;
    progressPct?: number | null;
    onClick: () => void;
  }): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `studio3d-shelf-item${params.active ? " active" : ""}${params.variant === "pending" ? " is-generating" : ""}`;
    btn.title = params.tooltip;
    if (params.relPath) btn.dataset.relPath = params.relPath;

    const thumb = createStudio3dThumbIcon(params.variant);
    const metaWrap = document.createElement("div");
    metaWrap.className = "studio3d-shelf-meta";
    metaWrap.style.minWidth = "0";
    metaWrap.style.flex = "1";
    metaWrap.style.display = "flex";
    metaWrap.style.flexDirection = "column";
    metaWrap.style.gap = "3px";

    const name = document.createElement("span");
    name.className = "studio3d-shelf-name";
    name.style.overflow = "hidden";
    name.style.textOverflow = "ellipsis";
    name.style.whiteSpace = "nowrap";
    name.textContent = params.title;

    const sub = document.createElement("span");
    sub.className = "studio3d-shelf-sub agent-muted";
    sub.style.overflow = "hidden";
    sub.style.textOverflow = "ellipsis";
    sub.style.whiteSpace = "nowrap";
    sub.style.fontSize = "11.5px";
    sub.textContent = params.subtitle;

    metaWrap.append(name, sub);
    if (params.variant === "pending") {
      const track = document.createElement("div");
      track.className = "studio3d-shelf-progress";
      const hasRealPct = params.progressPct !== null && params.progressPct !== undefined;
      const fill = document.createElement("div");
      fill.className = `studio3d-shelf-progress-fill${hasRealPct ? "" : " is-indeterminate"}`;
      if (hasRealPct) {
        fill.style.width = `${Math.max(4, Math.min(100, params.progressPct!))}%`;
      }
      track.appendChild(fill);
      metaWrap.appendChild(track);
    }
    btn.append(thumb, metaWrap);
    btn.addEventListener("click", params.onClick);
    return btn;
  }

  function renderStudio3dShelf(): void {
    const list = document.getElementById("studio3d-shelf-list");
    const countEl = document.getElementById("studio3d-shelf-count");
    const newBtn = document.getElementById("btn-studio3d-new");
    if (!list) return;
    list.replaceChildren();
    const snap = projectState.snapshot;
    const glbFiles = localState.workspaceGlbFiles;
    const activeTasks = snap
      ? callbacks.readProjectMediaTasks(snap.project.projectId).filter(
          (t) => t.kind === "model3d" && (t.status === "pending" || t.status === "ready"),
        )
      : [];
    const totalCount =
      glbFiles.length +
      activeTasks.length +
      (localState.ai3dLastPreview ? 1 : 0) +
      (localState.prop3dLastPreview ? 1 : 0);
    if (countEl) countEl.textContent = totalCount > 0 ? String(totalCount) : "";
    newBtn?.classList.toggle("active", localState.studio3dSelectedKey === "__new__");

    const slotLabelByPath = new Map(
      (snap?.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
    );

    if (localState.ai3dLastPreview) {
      const preview = localState.ai3dLastPreview;
      const displayName = preview.prompt.slice(0, 18) || "AI 3D 预览";
      const providerTag = preview.providerLabel ? `${preview.providerLabel} · PBR` : `AI 3D · ${formatBytes(preview.bytes)}`;
      list.appendChild(
        createStudio3dShelfCard({
          title: displayName,
          subtitle: providerTag,
          tooltip: `${preview.title} (${formatBytes(preview.bytes)})`,
          active: localState.studio3dSelectedKey === "mem:ai3d",
          variant: "mesh",
          onClick: () => {
            loadModelIntoInlineViewport({
              key: "mem:ai3d",
              title: displayName,
              glbDataUrl: preview.glbDataUrl,
              bytes: preview.bytes,
              promptHint: preview.prompt,
              operationId: preview.operationId,
              metaFallback: preview.meta,
            });
          },
        }),
      );
    }

    if (localState.prop3dLastPreview) {
      const preview = localState.prop3dLastPreview;
      const displayName = preview.title.replace(/^🧊\s*/, "").replace(/\s*\([^)]*\.glb\)$/i, "").trim() || "程序化 3D";
      list.appendChild(
        createStudio3dShelfCard({
          title: displayName,
          subtitle: "内置低模 · 免费",
          tooltip: preview.title,
          active: localState.studio3dSelectedKey === "mem:prop3d",
          variant: "procedural",
          onClick: () => {
            loadModelIntoInlineViewport({
              key: "mem:prop3d",
              title: displayName,
              glbDataUrl: preview.glbDataUrl,
              ...(preview.bytes !== undefined ? { bytes: preview.bytes } : {}),
              metaFallback: preview.meta,
              isUnsavedProcedural: true,
            });
          },
        }),
      );
    }

    for (const file of glbFiles) {
      const key = `file:${file.path}`;
      const friendlyLabel = slotLabelByPath.get(file.path.replace(/^\.?\//, ""));
      const displayName = formatStudio3dDisplayName(file.path, friendlyLabel);
      const isProcedural = isProceduralStudio3dPath(file.path);
      const lowerPath = file.path.toLowerCase();
      const providerTag = lowerPath.includes("voxa")
        ? "Voxa3D · PBR"
        : lowerPath.includes("tripo")
          ? "Tripo 3D · PBR"
          : lowerPath.includes("meshy")
            ? "Meshy 3D · PBR"
            : `PBR 模型 · ${formatBytes(file.bytes)}`;
      const subtitle = isProcedural ? "内置低模 · 免费" : providerTag;
      list.appendChild(
        createStudio3dShelfCard({
          title: displayName,
          subtitle,
          tooltip: file.path,
          active: localState.studio3dSelectedKey === key,
          variant: isProcedural ? "procedural" : "mesh",
          relPath: file.path,
          onClick: () => {
            void selectWorkspaceGlbFile(file);
          },
        }),
      );
    }

    for (const task of activeTasks.slice(0, 4)) {
      const pct = extractMediaTaskProgressPct(task.detail, task.progressPct);
      const isReady = task.status === "ready";
      const subtitle = isReady
        ? "已就绪 · 点击预览"
        : pct !== null
          ? `生成中 ${pct}%`
          : "生成中…";
      list.appendChild(
        createStudio3dShelfCard({
          title: task.label,
          subtitle,
          tooltip: `${task.label} (${task.operationId})`,
          active: false,
          variant: isReady ? "ready" : "pending",
          progressPct: pct,
          onClick: () => {
            if (localState.ai3dBusy) return;
            if (task.assetProfile) dom.ai3dProfileSelect.value = task.assetProfile;
            dom.ai3dOperationId.value = task.operationId;
            void callbacks.handleAi3d(true, task.label);
          },
        }),
      );
    }

    if (totalCount === 0) {
      const empty = document.createElement("div");
      empty.className = "agent-muted";
      empty.style.padding = "10px 8px";
      empty.style.fontSize = "11.5px";
      empty.textContent = snap ? "当前项目暂无 .glb 模型，可在下方生成" : "打开项目后自动扫描 .glb 模型";
      list.appendChild(empty);
    }
  }

  function applyStudio3dDockMode(): void {
    const mode = localState.studio3dMode;
    const tabs = document.getElementById("studio3d-mode-tabs");
    if (tabs) {
      for (const btn of tabs.querySelectorAll<HTMLButtonElement>("[data-studio3d-mode]")) {
        const active = btn.dataset.studio3dMode === mode;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-selected", String(active));
      }
    }
    dom.assetsAi3dSection.classList.toggle("hidden", mode !== "ai");
    dom.assets3dSection.classList.toggle("hidden", mode !== "procedural");
  }

  function populateComposerWith3dModel(params: {
    relPath?: string;
    label?: string;
    promptHint?: string;
    operationId?: string;
  }): void {
    const instruction = buildEquip3dModelPrompt(params);
    callbacks.insertInstructionIntoComposer(instruction, params.relPath);
    const targetName = params.relPath?.split("/").pop() ?? params.label ?? "3D 模型";
    shell.showToast(`已将「${targetName}」添加到对话栏，点击发送即可接入游戏`, 3200);
  }

  function renderProcedural3DStudio(): void {
    dom.prop3dPresetChips.replaceChildren();
    for (const preset of PROP_3D_STUDIO_PRESETS) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `sfx-preset-chip${localState.prop3dPreset === preset.id ? " active" : ""}`;
      chip.dataset.prop3dPreset = preset.id;
      chip.textContent = preset.labelZh;
      chip.addEventListener("click", () => {
        localState.prop3dPreset = preset.id;
        dom.prop3dPrimaryInput.value = preset.defaultPrimaryHex;
        dom.prop3dPrimaryPicker.value = preset.defaultPrimaryHex;
        dom.prop3dAccentInput.value = preset.defaultAccentHex;
        dom.prop3dAccentPicker.value = preset.defaultAccentHex;
        if (!localState.prop3dPathManuallyEdited) {
          dom.prop3dOutputPathInput.placeholder = `自动生成 assets/models/${preset.id}-<id>.glb`;
        }
        renderProcedural3DStudio();
      });
      dom.prop3dPresetChips.appendChild(chip);
    }
    const snap = projectState.snapshot;
    const syncPending = shell.isSyncPendingSnapshot(snap);
    const inAb = Boolean(stage.getAbState()?.active);
    const busy = Boolean(snap && localState.prop3dRequest?.projectSessionId === snap.projectSessionId);
    const canPreview = Boolean(snap && !busy && typeof desktop.generateProcedural3DProp === "function");
    const canAdopt = Boolean(
      canPreview &&
        snap &&
        !shell.isAnyWriteRunning() &&
        !inAb &&
        !syncPending &&
        !snap.needsRepair &&
        (snap.pointers.previewRev !== null || snap.project.skeletonId === "blank"),
    );
    dom.btnProp3dPreview.disabled = !canPreview;
    dom.btnProp3dAdopt.disabled = !canAdopt;
    const activeDesc = PROP_3D_STUDIO_PRESETS.find((p) => p.id === localState.prop3dPreset);
    dom.prop3dStatusHint.textContent = busy
      ? `正在生成 3D 道具「${activeDesc?.labelZh ?? localState.prop3dPreset}」…`
      : "免 API Key 离线生成，点击预览即可在上方 360° 检视；保存时自动生成防覆盖文件名";
  }

  async function handleGenerateProcedural3DProp(adoptIntoProject: boolean): Promise<string | null> {
    const snap = projectState.snapshot;
    if (!snap) {
      shell.showToast("请先打开或创建一个项目");
      return null;
    }
    if (projectState.projectSwitching || localState.prop3dRequest?.projectSessionId === snap.projectSessionId) return null;
    if (typeof desktop.generateProcedural3DProp !== "function") {
      shell.showToast("当前宿主暂不支持程序化 3D 道具生成");
      return null;
    }
    if (adoptIntoProject && shell.isAnyWriteRunning()) {
      shell.showToast("当前有其他写入任务正在运行，请稍候");
      return null;
    }
    const origSessionId = snap.projectSessionId;
    const seq = ++localState.prop3dRequestSeq;
    const isCurrent = () =>
      !projectState.projectSwitching &&
      projectState.snapshot?.projectSessionId === origSessionId &&
      localState.prop3dRequest?.seq === seq;
    const presetDesc = PROP_3D_STUDIO_PRESETS.find((p) => p.id === localState.prop3dPreset);
    const primaryHex = normalizeHexInput(dom.prop3dPrimaryInput.value, presetDesc?.defaultPrimaryHex ?? "#B47B46");
    const accentHex = normalizeHexInput(dom.prop3dAccentInput.value, presetDesc?.defaultAccentHex ?? "#475569");
    dom.prop3dPrimaryInput.value = primaryHex;
    dom.prop3dPrimaryPicker.value = primaryHex;
    dom.prop3dAccentInput.value = accentHex;
    dom.prop3dAccentPicker.value = accentHex;
    const scale = Math.max(0.2, Math.min(10, Number(dom.prop3dScaleInput.value) || 1));
    const seed = Math.max(0, Math.min(1_000_000, Math.round(Number(dom.prop3dSeedInput.value) || 0)));
    const customOut = callbacks.isDeveloperMode() && localState.prop3dPathManuallyEdited ? dom.prop3dOutputPathInput.value.trim() : "";
    const autoOut = buildUniqueMediaAssetPath({
      dir: "assets/models",
      baseName: localState.prop3dPreset,
      ext: "glb",
      existingPaths: callbacks.collectExistingWorkspacePaths(),
    });
    const rawOut = customOut || autoOut;
    const outputPath = rawOut.toLowerCase().endsWith(".glb") ? rawOut : `${rawOut}.glb`;

    const turnToken = adoptIntoProject ? makeTurnToken("prop3d") : undefined;
    localState.prop3dRequest = { projectSessionId: origSessionId, seq };
    if (adoptIntoProject && turnToken) {
      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = turnToken;
      turnState.activeTurnPhase = `保存程序化 3D 模型（${localState.prop3dPreset}）`;
      shell.updateStatusChrome();
    }
    renderProcedural3DStudio();

    try {
      const res = await desktop.generateProcedural3DProp({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        preset: localState.prop3dPreset,
        primaryHex,
        accentHex,
        scale,
        seed,
        ...(adoptIntoProject
          ? {
              outputPath,
              adoptIntoProject: true,
              expectedRevision: snap.pointers.previewRev ?? 0,
              expectedCasVersion: snap.pointers.casVersion,
              ...(turnToken ? { turnToken } : {}),
            }
          : { adoptIntoProject: false }),
      });
      if (!isCurrent()) return null;
      const latest = adoptIntoProject ? await context.projects.refreshSnapshot(origSessionId) : null;
      if (!isCurrent()) return null;
      const syncPending = Boolean(
        adoptIntoProject &&
          res.committed &&
          (res.workspaceSyncPending || res.turnResult?.workspaceSyncPending || shell.isSyncPendingSnapshot(latest)),
      );
      if (syncPending) projectState.workspaceSyncPending = true;

      const savedPath = res.committed && !syncPending ? res.outputPath : undefined;
      const dims = res.report.bounds
        ? ` · 尺寸 ${res.report.bounds.size.map((n) => n.toFixed(1)).join("×")}`
        : "";
      const metaText = `${presetDesc?.labelZh ?? res.preset} · ${res.report.triangleCount} 三角面 · ${res.report.materialCount} 材质${dims} · ${formatBytes(res.bytes)}${savedPath ? ` · ${savedPath}` : "（仅内存预览）"}`;
      dom.prop3dPreviewMeta.textContent = metaText;
      dom.prop3dPreviewBox.classList.toggle("hidden", Boolean(inlineGlbViewer));
      localState.prop3dLastPreview = {
        title: `${presetDesc?.labelZh ?? res.preset} (${res.preset}.glb)`,
        meta: metaText,
        glbDataUrl: res.glbDataUrl,
        bytes: res.bytes,
      };

      if (adoptIntoProject) {
        const finalSavedPath = savedPath ?? res.outputPath ?? outputPath;
        localState.prop3dPathManuallyEdited = false;
        dom.prop3dOutputPathInput.value = "";
        localState.prop3dLastPreview = null;
        localState.studio3dSelectedKey = `file:${finalSavedPath}`;
        callbacks.resetWorkspaceMedia();
        callbacks.renderAssetsPanel();
        context.revisions.renderVersionPopover();
        void callbacks.refreshWorkspaceMediaSection();
        if (res.committed && res.revision) {
          if (syncPending) {
            context.stream.addNote("agent", `3D 道具已随 v${res.revision.revision} 写入账本，重新打开项目可恢复工作区同步。`);
            shell.showToast("3D 模型版本已保存，工作区待恢复同步", 4200);
          } else {
            context.stream.addNote("agent", `已生成程序化 3D 模型并写入 ${finalSavedPath}（保存为 v${res.revision.revision}）。`, {
              subtext: metaText,
            });
            await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
            if (isCurrent()) shell.showToast(`3D 模型已保存为 ${finalSavedPath.split("/").pop()}（v${res.revision.revision}）`);
          }
          return finalSavedPath;
        } else {
          shell.showToast(`3D 模型未通过版本校验：${res.errorMessage ?? "已保留旧版"}`, 4200);
          return null;
        }
      } else {
        loadModelIntoInlineViewport({
          key: "mem:prop3d",
          title: localState.prop3dLastPreview.title,
          glbDataUrl: res.glbDataUrl,
          bytes: res.bytes,
          metaFallback: metaText,
          isUnsavedProcedural: true,
        });
        return null;
      }
    } catch (err) {
      if (isCurrent()) {
        shell.showToast(`程序化 3D 模型生成失败：${err instanceof Error ? err.message : String(err)}`, 4200);
      }
      return null;
    } finally {
      const shouldRender = isCurrent();
      if (localState.prop3dRequest?.seq === seq) localState.prop3dRequest = null;
      if (adoptIntoProject && turnToken && turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
      }
      if (shouldRender) {
        shell.updateStatusChrome();
        renderProcedural3DStudio();
      }
    }
  }

  async function handleEquipSelected3dModel(): Promise<void> {
    const active = localState.studio3dActiveModel;
    if (!active) return;
    if (active.relPath) {
      populateComposerWith3dModel({ relPath: active.relPath, label: active.title });
      return;
    }
    if (active.isUnsavedProcedural) {
      const savedPath = await handleGenerateProcedural3DProp(true);
      if (savedPath) {
        populateComposerWith3dModel({ relPath: savedPath, label: active.title });
      }
      return;
    }
    populateComposerWith3dModel({
      ...(active.promptHint ? { promptHint: active.promptHint } : {}),
      ...(active.operationId ? { operationId: active.operationId } : {}),
      label: active.title,
    });
  }

  return {
    applyStudio3dDockMode,
    clearInlineStudio3dViewport,
    handleEquipSelected3dModel,
    handleGenerateProcedural3DProp,
    initInlineViewer,
    loadModelIntoInlineViewport,
    renderProcedural3DStudio,
    renderStudio3dShelf,
    resizeInlineViewer,
    selectWorkspaceGlbFile,
    setInlineWireframe,
    syncStudio3dViewportControls,
    toggleInlineAutoSpin,
  };
}
