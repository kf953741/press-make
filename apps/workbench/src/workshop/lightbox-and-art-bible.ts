import { ART_DIRECTION_PRESETS, type ArtDirection } from "@pressmake/protocol";
import { AdaptiveGlbViewer, GlbViewerBudgetError } from "../glb-viewer.js";
import { SpriteSheetPlayer } from "../sprite-animator.js";
import { makeTurnToken } from "../state.js";
import type { PressMakeDesktopBridge, StudioProjectSnapshot } from "../types.js";
import {
  parseAvoidListInput,
  parseHexPaletteInput,
  refreshArtBibleDraft,
  type ArtBibleDraft,
} from "../workshop-helpers.js";
import type { AssetsWorkshopContext, AssetsWorkshopLocalState } from "./types.js";

export interface LightboxAndArtBibleCallbacks {
  resetWorkspaceMedia(): void;
  renderAssetsPanel(): void;
  refreshWorkspaceMediaSection(): Promise<void>;
}

export function createLightboxAndArtBibleController(
  context: AssetsWorkshopContext,
  localState: AssetsWorkshopLocalState,
  callbacks: LightboxAndArtBibleCallbacks,
) {
  const { dom, desktop, stage, shell, state } = context;
  const { project: projectState, turn: turnState } = state;

  let spritePlayer: SpriteSheetPlayer | null = null;
  let glbViewer: AdaptiveGlbViewer | null = null;
  let lightboxImageLoad: AbortController | null = null;
  let inspectionTrigger: HTMLElement | null = null;

  function setLightboxFrameStatus(status: string, hasFrame = false): void {
    dom.lightboxFrameStatus.textContent = status;
    dom.btnLightboxPlayToggle.disabled = !hasFrame;
    dom.btnLightboxPrevFrame.disabled = !hasFrame;
    dom.btnLightboxNextFrame.disabled = !hasFrame;
  }

  function initLightboxViewers(): void {
    spritePlayer = new SpriteSheetPlayer(dom.lightboxSpriteCanvas, {
      onFrameRendered: (rect) => {
        setLightboxFrameStatus(`帧 ${rect.index + 1} / ${rect.totalFrames} (${rect.sw}×${rect.sh})`, true);
      },
      onInvalidGrid: ({ imageWidth, imageHeight, cols, rows }) => {
        setLightboxFrameStatus(`图片 ${imageWidth}×${imageHeight} 无法按 ${cols}×${rows} 等分，请调整行列。`);
      },
      onPlayStateChange: (playing) => {
        dom.btnLightboxPlayToggle.textContent = playing ? "暂停" : "播放";
      },
    });
    glbViewer = new AdaptiveGlbViewer(dom.lightboxGlbCanvas, {
      onSceneLoaded: (scene) => {
        const dims = scene.bounds.size.map((n) => n.toFixed(1)).join("×");
        const modeTag = scene.renderer === "webgl" ? "WebGL PBR" : "Canvas2D";
        const texPart = scene.textureCount > 0 ? ` · ${scene.textureCount} 贴图` : "";
        const animPart = scene.animations.length > 0 ? ` · ${scene.animations.length} 动画` : "";
        dom.lightboxGlbStats.textContent = `${modeTag} · ${scene.totalTriangles.toLocaleString()} 三角面${scene.truncated ? "（已抽稀显示）" : ""} · ${scene.materialCount} 材质${texPart}${animPart} · 包围盒 ${dims}`;
        if (scene.animations.length > 0) {
          dom.lightboxGlbClipSelect.replaceChildren();
          for (const clip of scene.animations) {
            const opt = document.createElement("option");
            opt.value = String(clip.index);
            opt.textContent = `${clip.name} (${clip.durationSec.toFixed(1)}s)`;
            dom.lightboxGlbClipSelect.appendChild(opt);
          }
          dom.lightboxGlbAnimControls.classList.remove("hidden");
          dom.btnLightboxGlbAnimToggle.textContent = "暂停动画";
          localState.glbAnimPlaying = true;
        } else {
          dom.lightboxGlbAnimControls.classList.add("hidden");
        }
      },
      onError: (err) => {
        dom.lightboxGlbCanvas.classList.add("hidden");
        dom.lightboxGlbButtons.classList.add("hidden");
        dom.lightboxGlbAnimControls.classList.add("hidden");
        const reason = err instanceof GlbViewerBudgetError ? "模型超出交互预览预算" : "无法显示交互预览";
        dom.lightboxGlbStats.textContent = `${reason} · 已显示模型体检信息（${err.message}）`;
      },
    });
  }

  function setLightboxMode(mode: "static" | "anim"): void {
    lightboxImageLoad?.abort();
    lightboxImageLoad = null;
    localState.lightboxMode = mode;
    const isAnim = mode === "anim";
    dom.btnLightboxModeStatic.classList.toggle("active", !isAnim);
    dom.btnLightboxModeStatic.setAttribute("aria-selected", String(!isAnim));
    dom.btnLightboxModeAnim.classList.toggle("active", isAnim);
    dom.btnLightboxModeAnim.setAttribute("aria-selected", String(isAnim));
    dom.lightboxImg.classList.toggle("hidden", isAnim);
    dom.lightboxAnimWrap.classList.toggle("hidden", !isAnim);

    if (isAnim && spritePlayer) {
      const img = dom.lightboxImg;
      const applyFromLoadedImage = () => {
        if (!spritePlayer) return;
        const guessed = spritePlayer.setImage(img, true);
        dom.lightboxColsInput.value = String(guessed.cols);
        dom.lightboxRowsInput.value = String(guessed.rows);
        const fps = Number(dom.lightboxFpsInput.value) || 8;
        spritePlayer.setFps(fps);
        if (guessed.cols * guessed.rows > 1) {
          spritePlayer.play();
        }
      };
      const showLoadError = () => {
        spritePlayer?.dispose();
        setLightboxFrameStatus("无法加载雪碧图");
      };
      if (img.complete) {
        if (img.naturalWidth > 0) applyFromLoadedImage();
        else showLoadError();
      } else {
        setLightboxFrameStatus("正在加载雪碧图…");
        const loading = new AbortController();
        lightboxImageLoad = loading;
        const complete = (apply: () => void) => () => {
          loading.abort();
          lightboxImageLoad = null;
          apply();
        };
        img.addEventListener("load", complete(applyFromLoadedImage), { signal: loading.signal });
        img.addEventListener("error", complete(showLoadError), { signal: loading.signal });
      }
    } else {
      spritePlayer?.dispose();
      setLightboxFrameStatus("");
      dom.btnLightboxPlayToggle.textContent = "播放";
    }
  }

  function setInspectionFeedback(action?: () => void): void {
    dom.btnLightboxFeedback.classList.toggle("hidden", !action);
    dom.btnLightboxFeedback.onclick = action ?? null;
  }

  function openAssetLightbox(title: string, meta: string, dataUrl: string): void {
    setInspectionFeedback();
    glbViewer?.clear();
    dom.lightboxGlbWrap.classList.add("hidden");
    dom.lightboxModeRow.classList.remove("hidden");
    dom.lightboxTitle.textContent = title;
    dom.lightboxMeta.textContent = meta;
    dom.lightboxImg.alt = title;
    setLightboxMode("static");
    dom.lightboxImg.src = dataUrl;
    dom.assetLightboxModal.classList.add("open");
    dom.assetLightboxModal.setAttribute("aria-hidden", "false");
  }

  function openInspectionLightbox(title: string, meta: string, dataUrl: string, trigger: HTMLElement, feedback?: () => void): void {
    openAssetLightbox(title, meta, dataUrl);
    inspectionTrigger = trigger;
    dom.lightboxModeRow.classList.add("hidden");
    setInspectionFeedback(feedback);
    dom.btnCloseLightbox.focus();
  }

  function openGlbLightbox(title: string, meta: string, glbDataUrl: string): void {
    setInspectionFeedback();
    lightboxImageLoad?.abort();
    lightboxImageLoad = null;
    spritePlayer?.dispose();
    localState.lightboxMode = "glb";
    dom.lightboxTitle.textContent = title;
    dom.lightboxMeta.textContent = meta;
    dom.lightboxModeRow.classList.add("hidden");
    dom.lightboxImg.classList.add("hidden");
    dom.lightboxImg.removeAttribute("src");
    dom.lightboxAnimWrap.classList.add("hidden");
    dom.lightboxGlbWrap.classList.remove("hidden");
    dom.lightboxGlbCanvas.classList.remove("hidden");
    dom.lightboxGlbButtons.classList.remove("hidden");
    dom.lightboxGlbAnimControls.classList.add("hidden");
    dom.lightboxGlbLightingSelect.value = "studio";
    dom.lightboxGlbStats.textContent = "正在加载 WebGL PBR / glTF 2.0 预览…";
    dom.assetLightboxModal.classList.add("open");
    dom.assetLightboxModal.setAttribute("aria-hidden", "false");
    if (glbViewer) {
      glbViewer.setAutoSpin(false);
      glbViewer.setWireframe(false);
      glbViewer.setLightingPreset("studio");
      dom.btnLightboxGlbSpin.classList.remove("active");
      dom.btnLightboxGlbWire.classList.remove("active");
      void glbViewer.loadGlbDataUrl(glbDataUrl);
    }
  }

  function closeAssetLightbox(): void {
    setInspectionFeedback();
    glbViewer?.clear();
    dom.lightboxGlbWrap.classList.add("hidden");
    dom.lightboxGlbAnimControls.classList.add("hidden");
    dom.lightboxModeRow.classList.remove("hidden");
    setLightboxMode("static");
    dom.assetLightboxModal.classList.remove("open");
    dom.assetLightboxModal.setAttribute("aria-hidden", "true");
    dom.lightboxImg.removeAttribute("src");
    const trigger = inspectionTrigger;
    inspectionTrigger = null;
    if (trigger?.isConnected) trigger.focus();
  }

  function bindLightboxEvents(): void {
    dom.btnCloseLightbox.addEventListener("click", () => closeAssetLightbox());
    dom.assetLightboxModal.addEventListener("click", (e) => {
      if (e.target === dom.assetLightboxModal) closeAssetLightbox();
    });
    dom.btnLightboxModeStatic.addEventListener("click", () => setLightboxMode("static"));
    dom.btnLightboxModeAnim.addEventListener("click", () => setLightboxMode("anim"));
    const syncLightboxGrid = () => {
      if (!spritePlayer) return;
      const cols = Math.max(1, Math.min(32, Math.round(Number(dom.lightboxColsInput.value) || 1)));
      const rows = Math.max(1, Math.min(32, Math.round(Number(dom.lightboxRowsInput.value) || 1)));
      spritePlayer.setGrid(cols, rows);
    };
    dom.lightboxColsInput.addEventListener("change", syncLightboxGrid);
    dom.lightboxRowsInput.addEventListener("change", syncLightboxGrid);
    dom.lightboxFpsInput.addEventListener("change", () => {
      spritePlayer?.setFps(Number(dom.lightboxFpsInput.value) || 8);
    });
    dom.btnLightboxPlayToggle.addEventListener("click", () => spritePlayer?.toggle());
    dom.btnLightboxPrevFrame.addEventListener("click", () => spritePlayer?.step(-1));
    dom.btnLightboxNextFrame.addEventListener("click", () => spritePlayer?.step(1));
    dom.btnLightboxGlbSpin.addEventListener("click", () => {
      if (!glbViewer) return;
      const next = !glbViewer.getAutoSpin();
      glbViewer.setAutoSpin(next);
      dom.btnLightboxGlbSpin.classList.toggle("active", next);
    });
    dom.btnLightboxGlbWire.addEventListener("click", () => {
      if (!glbViewer) return;
      const next = !glbViewer.getWireframe();
      glbViewer.setWireframe(next);
      dom.btnLightboxGlbWire.classList.toggle("active", next);
    });
    dom.btnLightboxGlbReset.addEventListener("click", () => glbViewer?.resetView());
    dom.lightboxGlbLightingSelect.addEventListener("change", () => {
      const val = dom.lightboxGlbLightingSelect.value;
      if (val === "studio" || val === "warm" || val === "neutral") {
        glbViewer?.setLightingPreset(val);
      }
    });
    dom.lightboxGlbClipSelect.addEventListener("change", () => {
      const idx = Number(dom.lightboxGlbClipSelect.value);
      if (Number.isInteger(idx) && idx >= 0) {
        glbViewer?.setAnimationClip(idx);
        glbViewer?.setAnimationPlaying(true);
        localState.glbAnimPlaying = true;
        dom.btnLightboxGlbAnimToggle.textContent = "暂停动画";
      }
    });
    dom.btnLightboxGlbAnimToggle.addEventListener("click", () => {
      localState.glbAnimPlaying = !localState.glbAnimPlaying;
      glbViewer?.setAnimationPlaying(localState.glbAnimPlaying);
      dom.btnLightboxGlbAnimToggle.textContent = localState.glbAnimPlaying ? "暂停动画" : "播放动画";
    });
  }

  async function handleCheckPixelArt(relPath: string): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || typeof desktop.checkWorkspacePixelArt !== "function") return;
    const seq = ++localState.pixelArtCheckSeq;
    const isCurrent = () => seq === localState.pixelArtCheckSeq && shell.isCurrentWorkspaceRevision(snap);
    localState.pixelArtCheckingPath = relPath;
    callbacks.renderAssetsPanel();
    try {
      const report = await desktop.checkWorkspacePixelArt({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        relPath,
      });
      if (!isCurrent()) return;
      localState.pixelArtCheckByPath.set(relPath, report);
      shell.showToast(
        report.passed
          ? `像素画体检通过（逻辑网格 ${report.logicalWidth}×${report.logicalHeight}，${report.paletteSize} 色）`
          : `发现像素画问题：${report.items.filter((i) => i.status === "fail").map((i) => i.labelZh).join("、")}`,
        3600,
      );
    } catch (err) {
      if (isCurrent()) {
        shell.showToast(`像素画体检失败：${err instanceof Error ? err.message : String(err)}`, 4000);
      }
    } finally {
      if (seq === localState.pixelArtCheckSeq) localState.pixelArtCheckingPath = null;
      if (isCurrent()) callbacks.renderAssetsPanel();
    }
  }

  async function handleWorkshopProcess(
    inputPath: string,
    params: Omit<
      Parameters<PressMakeDesktopBridge["processWorkspaceImage"]>[0],
      "projectId" | "projectSessionId" | "inputPath" | "expectedRevision" | "expectedCasVersion" | "turnToken"
    >,
    actionLabel: string,
  ): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || snap.pointers.previewRev === null) {
      shell.showToast("请等待项目初始化完成后再处理图片");
      return;
    }
    if (typeof desktop.processWorkspaceImage !== "function") {
      shell.showToast("当前宿主暂不支持图片工坊处理");
      return;
    }
    if (shell.isAnyWriteRunning()) {
      shell.showToast("当前有其他写入任务正在运行，请稍候");
      return;
    }
    const origSessionId = snap.projectSessionId;
    const turnToken = makeTurnToken("img-op");
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase = `图片工坊：${actionLabel}`;
    shell.updateStatusChrome();
    callbacks.renderAssetsPanel();

    try {
      const res = await desktop.processWorkspaceImage({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        inputPath,
        ...params,
        expectedRevision: snap.pointers.previewRev,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken,
      });
      if (projectState.snapshot?.projectSessionId !== origSessionId) return;
      const latest = await context.projects.refreshSnapshot(origSessionId);
      if (projectState.snapshot?.projectSessionId !== origSessionId) return;
      const syncPending = Boolean(res.committed && (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latest)));
      if (syncPending) projectState.workspaceSyncPending = true;
      callbacks.resetWorkspaceMedia();
      callbacks.renderAssetsPanel();
      context.revisions.renderVersionPopover();
      void callbacks.refreshWorkspaceMediaSection();
      if (res.committed && res.revision) {
        if (syncPending) {
          context.stream.addNote("agent", `图片工坊「${actionLabel}」已随 v${res.revision.revision} 写入账本，重新打开项目可恢复工作区同步。`);
          shell.showToast("图片版本已保存，工作区待恢复同步", 4200);
        } else {
          context.stream.addNote("agent", `图片工坊「${actionLabel}」已完成（${inputPath}，保存为 v${res.revision.revision}）。`);
          await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
          if (projectState.snapshot?.projectSessionId === origSessionId) {
            shell.showToast(`已${actionLabel}并提交新版本（v${res.revision.revision}）`);
          }
        }
      } else {
        shell.showToast(`${actionLabel}未通过验证门禁：${res.errorMessage ?? "已保留旧版"}`, 4200);
      }
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === origSessionId) {
        shell.showToast(`${actionLabel}失败：${err instanceof Error ? err.message : String(err)}`, 4200);
      }
    } finally {
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
      }
      shell.updateStatusChrome();
      if (projectState.snapshot?.projectSessionId === origSessionId) {
        callbacks.renderAssetsPanel();
      }
    }
  }

  function buildSpriteWorkshopDrawer(
    relPath: string,
    actionsDisabled: boolean,
    defaultW?: number,
    defaultH?: number,
  ): HTMLDivElement {
    const box = document.createElement("div");
    box.className = "sprite-workshop-box";

    const quickRow = document.createElement("div");
    quickRow.className = "sprite-workshop-actions";

    const tolLabel = document.createElement("label");
    tolLabel.style.display = "inline-flex";
    tolLabel.style.alignItems = "center";
    tolLabel.style.gap = "4px";
    tolLabel.style.fontSize = "11px";
    tolLabel.style.color = "var(--pm-text-2)";
    const tolSpan = document.createElement("span");
    tolSpan.textContent = "容差";
    const tolInput = document.createElement("input");
    tolInput.type = "number";
    tolInput.min = "0";
    tolInput.max = "120";
    tolInput.value = "28";
    tolInput.className = "text-field sprite-workshop-num";
    tolLabel.append(tolSpan, tolInput);

    const btnBgRemove = document.createElement("button");
    btnBgRemove.type = "button";
    btnBgRemove.className = "outline-btn";
    btnBgRemove.textContent = "抠图去背景";
    btnBgRemove.disabled = actionsDisabled;
    btnBgRemove.addEventListener("click", () => {
      const tol = Math.max(0, Math.min(255, Number(tolInput.value) || 28));
      void handleWorkshopProcess(relPath, { op: "bg_remove", tolerance: tol, feather: 6 }, "抠图去背景");
    });

    const btnTrim = document.createElement("button");
    btnTrim.type = "button";
    btnTrim.className = "outline-btn";
    btnTrim.textContent = "自动裁边";
    btnTrim.disabled = actionsDisabled;
    btnTrim.addEventListener("click", () => {
      void handleWorkshopProcess(relPath, { op: "trim", padding: 2 }, "自动裁边");
    });

    const pixelGridSelect = document.createElement("select");
    pixelGridSelect.className = "text-field";
    pixelGridSelect.style.height = "25px";
    pixelGridSelect.style.fontSize = "11px";
    pixelGridSelect.style.width = "auto";
    for (const [val, label] of [
      ["auto", "网格:自动"],
      ["16", "16×16"],
      ["32", "32×32"],
      ["64", "64×64"],
    ] as const) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = label;
      pixelGridSelect.appendChild(opt);
    }

    const btnFixPixel = document.createElement("button");
    btnFixPixel.type = "button";
    btnFixPixel.className = "primary-btn";
    btnFixPixel.textContent = "像素画修复";
    btnFixPixel.disabled = actionsDisabled;
    btnFixPixel.addEventListener("click", () => {
      const chosen = pixelGridSelect.value;
      const dim = chosen === "auto" ? undefined : Number(chosen);
      void handleWorkshopProcess(
        relPath,
        {
          op: "fix_pixel_art",
          ...(dim ? { targetWidth: dim, targetHeight: dim } : {}),
          preserveScale: true,
        },
        "像素画修复",
      );
    });

    const btnCheckPixel = document.createElement("button");
    btnCheckPixel.type = "button";
    btnCheckPixel.className = "outline-btn";
    btnCheckPixel.textContent = localState.pixelArtCheckingPath === relPath ? "体检中…" : "像素画体检";
    btnCheckPixel.disabled = !projectState.snapshot || localState.pixelArtCheckingPath === relPath;
    btnCheckPixel.addEventListener("click", () => {
      void handleCheckPixelArt(relPath);
    });

    quickRow.append(tolLabel, btnBgRemove, btnTrim, pixelGridSelect, btnFixPixel, btnCheckPixel);

    const row2 = document.createElement("div");
    row2.className = "sprite-workshop-row";

    const colsInput = document.createElement("input");
    colsInput.type = "number";
    colsInput.min = "1";
    colsInput.max = "32";
    colsInput.value = "4";
    colsInput.className = "text-field sprite-workshop-num";
    const rowsInput = document.createElement("input");
    rowsInput.type = "number";
    rowsInput.min = "1";
    rowsInput.max = "32";
    rowsInput.value = "1";
    rowsInput.className = "text-field sprite-workshop-num";
    const splitLabel = document.createElement("label");
    splitLabel.append("切帧 ", colsInput, "×", rowsInput);

    const btnSplit = document.createElement("button");
    btnSplit.type = "button";
    btnSplit.className = "outline-btn";
    btnSplit.style.height = "24px";
    btnSplit.style.fontSize = "11px";
    btnSplit.textContent = "雪碧图切帧";
    btnSplit.disabled = actionsDisabled;
    btnSplit.addEventListener("click", () => {
      const cols = Math.max(1, Math.min(32, Math.round(Number(colsInput.value) || 4)));
      const rows = Math.max(1, Math.min(32, Math.round(Number(rowsInput.value) || 1)));
      void handleWorkshopProcess(
        relPath,
        { op: "grid_split", cols, rows, skipEmpty: true, emitAtlasJson: true },
        `雪碧图切帧与图集 (${cols}×${rows})`,
      );
    });

    const wInput = document.createElement("input");
    wInput.type = "number";
    wInput.min = "4";
    wInput.max = "2048";
    wInput.value = String(defaultW && defaultW > 0 ? defaultW : 64);
    wInput.className = "text-field sprite-workshop-num";
    const hInput = document.createElement("input");
    hInput.type = "number";
    hInput.min = "4";
    hInput.max = "2048";
    hInput.value = String(defaultH && defaultH > 0 ? defaultH : 64);
    hInput.className = "text-field sprite-workshop-num";
    const interpSelect = document.createElement("select");
    interpSelect.className = "text-field";
    interpSelect.style.height = "24px";
    interpSelect.style.fontSize = "11px";
    interpSelect.style.width = "auto";
    for (const [val, lbl] of [
      ["nearest", "最近邻(像素)"],
      ["bilinear", "双线性"],
    ] as const) {
      const o = document.createElement("option");
      o.value = val;
      o.textContent = lbl;
      interpSelect.appendChild(o);
    }
    const resizeLabel = document.createElement("label");
    resizeLabel.append("缩放 ", wInput, "×", hInput);

    const btnResize = document.createElement("button");
    btnResize.type = "button";
    btnResize.className = "outline-btn";
    btnResize.style.height = "24px";
    btnResize.style.fontSize = "11px";
    btnResize.textContent = "应用缩放";
    btnResize.disabled = actionsDisabled;
    btnResize.addEventListener("click", () => {
      const width = Math.max(4, Math.min(2048, Math.round(Number(wInput.value) || 64)));
      const height = Math.max(4, Math.min(2048, Math.round(Number(hInput.value) || 64)));
      const interpolation = interpSelect.value === "bilinear" ? "bilinear" : "nearest";
      void handleWorkshopProcess(relPath, { op: "resize", width, height, interpolation }, `缩放至 ${width}×${height}`);
    });

    row2.append(splitLabel, btnSplit, resizeLabel, interpSelect, btnResize);
    box.append(quickRow, row2);

    const report = localState.pixelArtCheckByPath.get(relPath);
    if (report) {
      const reportEl = document.createElement("div");
      reportEl.className = "pixel-check-report";
      const head = document.createElement("div");
      head.className = "pixel-check-head";
      const summary = document.createElement("strong");
      summary.textContent = `${report.passed ? "✓ 像素画体检通过" : "⚠ 检测到像素画瑕疵"} · 逻辑网格 ${report.logicalWidth}×${report.logicalHeight} · ${report.scale}x · ${report.paletteSize} 色`;
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "outline-btn";
      clearBtn.style.height = "20px";
      clearBtn.style.fontSize = "11px";
      clearBtn.textContent = "收起报告";
      clearBtn.addEventListener("click", () => {
        localState.pixelArtCheckByPath.delete(relPath);
        callbacks.renderAssetsPanel();
      });
      head.append(summary, clearBtn);

      const grid = document.createElement("div");
      grid.className = "pixel-check-grid";
      for (const item of report.items) {
        const pill = document.createElement("div");
        const statusCls = item.status === "fail" ? "is-fail" : item.status === "pass" ? "is-pass" : "";
        const icon = item.status === "fail" ? "✕" : item.status === "pass" ? "✓" : "•";
        pill.className = `pixel-check-pill ${statusCls}`.trim();
        const nameEl = document.createElement("strong");
        nameEl.textContent = `${icon} ${item.labelZh}`;
        const detailEl = document.createElement("span");
        detailEl.textContent = item.expected ? `${item.value}（期望 ${item.expected}）` : item.value;
        pill.append(nameEl, detailEl);
        grid.appendChild(pill);
      }
      reportEl.append(head, grid);
      box.appendChild(reportEl);
    }

    return box;
  }

  function renderArtBiblePaletteSwatches(rawValue: string): void {
    const { colors } = parseHexPaletteInput(rawValue);
    dom.artBiblePaletteSwatches.innerHTML = "";
    for (const hex of colors) {
      const pill = document.createElement("span");
      pill.className = "art-palette-swatch";
      const dot = document.createElement("span");
      dot.className = "art-palette-dot";
      dot.style.background = hex;
      const label = document.createElement("span");
      label.textContent = hex;
      pill.append(dot, label);
      dom.artBiblePaletteSwatches.appendChild(pill);
    }
  }

  function loadArtBibleDraft(draft: ArtBibleDraft | null): void {
    localState.artBibleDraft = draft;
    const art = draft?.artDirection;
    localState.artBiblePresetId = art?.presetId ?? "custom";
    dom.artBibleStyleInput.value = art?.stylePrompt ?? "";
    dom.artBiblePaletteInput.value = art?.paletteHex?.join(", ") ?? "";
    dom.artBibleLightingInput.value = art?.lighting ?? "";
    dom.artBibleCameraInput.value = art?.cameraStyle ?? "";
    dom.artBibleAvoidInput.value = art?.avoidList?.join(", ") ?? "";
    renderArtBiblePaletteSwatches(dom.artBiblePaletteInput.value);
  }

  function artBibleDraftForSnapshot(snap: StudioProjectSnapshot | null): ArtBibleDraft | null {
    const pending = snap && snap.syncState.syncedCasVersion < snap.pointers.casVersion;
    const previouslySaved = localState.artBibleDraft?.projectSessionId === snap?.projectSessionId &&
      localState.artBibleDraft?.waitingForCasVersion === snap?.pointers.casVersion ? localState.artBibleDraft?.artDirection : null;
    return snap && {
      projectSessionId: snap.projectSessionId,
      revision: snap.pointers.previewRev,
      casVersion: snap.pointers.casVersion,
      artDirection: (pending ? previouslySaved : snap.constraints?.artDirection) ?? null,
    };
  }

  function holdArtBibleForSnapshot(snap: StudioProjectSnapshot, artDirection: ArtDirection | null): void {
    if (projectState.snapshot?.projectSessionId !== snap.projectSessionId ||
        projectState.snapshot.pointers.casVersion > snap.pointers.casVersion) return;
    loadArtBibleDraft({ ...artBibleDraftForSnapshot(snap)!, artDirection, waitingForCasVersion: snap.pointers.casVersion + 1 });
  }

  function canEditArtBible(snap: StudioProjectSnapshot | null): boolean {
    const draft = localState.artBibleDraft;
    return Boolean(snap && draft?.projectSessionId === snap.projectSessionId &&
      draft.revision === snap.pointers.previewRev && draft.casVersion === snap.pointers.casVersion &&
      draft.waitingForCasVersion === undefined && !projectState.projectSwitching && !shell.isAnyWriteRunning() &&
      !stage.getAbState()?.active && !shell.isSyncPendingSnapshot(snap) && !snap.needsRepair);
  }

  function renderArtBibleCard(): void {
    const snap = projectState.snapshot;
    const savedArt = localState.artBibleDraft?.artDirection;
    const canEdit = canEditArtBible(snap);

    if (savedArt) {
      const presetMeta = ART_DIRECTION_PRESETS.find((p) => p.id === savedArt.presetId);
      dom.artBibleStatusBadge.textContent = presetMeta ? `已启用 · ${presetMeta.labelZh}` : "已启用 · 自定义";
      dom.artBibleStatusBadge.classList.add("saved");
    } else {
      dom.artBibleStatusBadge.textContent = localState.artBibleDraft?.waitingForCasVersion !== undefined
        ? "等待版本更新" : snap ? "未设定" : "需打开项目";
      dom.artBibleStatusBadge.classList.remove("saved");
    }

    dom.artBiblePresetChips.innerHTML = "";
    for (const preset of ART_DIRECTION_PRESETS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `art-preset-chip${localState.artBiblePresetId === preset.id ? " active" : ""}`;
      btn.textContent = preset.labelZh;
      btn.title = preset.taglineZh;
      btn.disabled = !canEdit;
      btn.addEventListener("click", () => {
        if (!canEditArtBible(projectState.snapshot)) return;
        localState.artBiblePresetId = preset.id;
        dom.artBibleStyleInput.value = preset.stylePrompt;
        dom.artBiblePaletteInput.value = preset.paletteHex.join(", ");
        dom.artBibleLightingInput.value = preset.lighting;
        dom.artBibleCameraInput.value = preset.cameraStyle;
        dom.artBibleAvoidInput.value = preset.avoidList.join(", ");
        renderArtBiblePaletteSwatches(dom.artBiblePaletteInput.value);
        renderArtBibleCard();
      });
      dom.artBiblePresetChips.appendChild(btn);
    }

    dom.artBibleStyleInput.disabled = !canEdit;
    dom.artBiblePaletteInput.disabled = !canEdit;
    dom.artBibleLightingInput.disabled = !canEdit;
    dom.artBibleCameraInput.disabled = !canEdit;
    dom.artBibleAvoidInput.disabled = !canEdit;
    dom.btnArtBibleSave.disabled = !canEdit || !desktop.updateArtDirection;
    dom.btnArtBibleClear.disabled = !canEdit || !savedArt || !desktop.updateArtDirection;
    renderArtBiblePaletteSwatches(dom.artBiblePaletteInput.value);
  }

  async function handleSaveArtBible(clear = false): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !canEditArtBible(snap) || !desktop.updateArtDirection) return;
    if (clear && !localState.artBibleDraft?.artDirection) return;

    let payload: ArtDirection | null = null;
    if (!clear) {
      const { colors, invalid, excessCount } = parseHexPaletteInput(dom.artBiblePaletteInput.value);
      if (invalid.length || excessCount) {
        shell.showToast([
          invalid.length ? `色板格式有误（需 #RRGGBB）：${invalid.join(", ")}` : "",
          excessCount ? `色板最多 8 色，超出 ${excessCount} 色` : "",
        ].filter(Boolean).join("。"), 4000);
        return;
      }
      const stylePrompt = dom.artBibleStyleInput.value.trim();
      const lighting = dom.artBibleLightingInput.value.trim();
      const cameraStyle = dom.artBibleCameraInput.value.trim();
      const avoidList = parseAvoidListInput(dom.artBibleAvoidInput.value);
      if (!stylePrompt && colors.length === 0 && !lighting && !cameraStyle && avoidList.length === 0) {
        shell.showToast("请先选择预设或填写至少一项画风圣经内容");
        return;
      }
      payload = {
        presetId: localState.artBiblePresetId,
        stylePrompt,
        paletteHex: colors,
        lighting,
        cameraStyle,
        avoidList,
      };
    }

    const sessionId = snap.projectSessionId;
    const turnToken = `artbible-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase = clear ? "清除画风圣经" : "保存画风圣经";
    shell.updateStatusChrome();
    renderArtBibleCard();

    try {
      const res = await desktop.updateArtDirection({
        projectId: snap.project.projectId,
        projectSessionId: sessionId,
        artDirection: payload,
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken,
      });
      if (projectState.snapshot?.projectSessionId !== sessionId) return;
      if (res.committed) {
        holdArtBibleForSnapshot(snap, payload);
        const latest = await context.projects.refreshSnapshot(sessionId);
        if (projectState.snapshot?.projectSessionId !== sessionId) return;
        callbacks.renderAssetsPanel();
        context.revisions.renderVersionPopover();
        if (latest && latest.pointers.casVersion > snap.pointers.casVersion && latest.pointers.previewRev !== null) {
          context.stream.addNote(
            "agent",
            clear
              ? `已清除项目画风圣经（保存为 v${latest.pointers.previewRev}）。`
              : `已保存项目画风圣经（v${latest.pointers.previewRev}）。后续 AI 对话与生图会带上这套设定。`,
          );
        }
        if (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latest)) {
          shell.showToast("画风设置已写入版本，重新打开项目可恢复工作区同步。");
        } else {
          shell.showToast(clear ? "画风圣经已清除" : "画风圣经已保存");
        }
      } else {
        shell.showToast(`保存画风圣经未通过：${res.errorMessage ?? "请稍后重试"}`, 4000);
      }
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === sessionId) {
        shell.showToast(`保存画风圣经失败：${err instanceof Error ? err.message : String(err)}`, 4000);
      }
    } finally {
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
      }
      shell.updateStatusChrome();
      renderArtBibleCard();
    }
  }

  function syncArtBibleSnapshot(snap: StudioProjectSnapshot | null, syncChanged: boolean): void {
    const artBibleDraft = refreshArtBibleDraft(localState.artBibleDraft, artBibleDraftForSnapshot(snap));
    if (artBibleDraft !== localState.artBibleDraft || syncChanged) {
      loadArtBibleDraft(syncChanged && artBibleDraft?.waitingForCasVersion === undefined
        ? artBibleDraftForSnapshot(snap) : artBibleDraft);
      renderArtBibleCard();
    }
  }

  return {
    bindLightboxEvents,
    buildSpriteWorkshopDrawer,
    closeAssetLightbox,
    handleSaveArtBible,
    holdArtBibleForSnapshot,
    initLightboxViewers,
    openAssetLightbox,
    openGlbLightbox,
    openInspectionLightbox,
    renderArtBibleCard,
    renderArtBiblePaletteSwatches,
    syncArtBibleSnapshot,
  };
}
