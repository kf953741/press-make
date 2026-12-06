import type { RevisionCodeDiff } from "@pressmake/protocol";
import type { WorkbenchAppContext } from "./app-context.js";
import { CodeEditorController } from "./code-editor.js";
import { RevisionEvidenceCache, evidenceFrameLabel, evidenceFrameViewport } from "./evidence.js";
import { formatBytes, makeTurnToken } from "./state.js";
import type {
  RevisionDiffSummary,
  RevisionEvidenceResponse,
  StudioProjectSnapshot,
  WorkbenchTheme,
  WorkspaceFileEntry,
} from "./types.js";

interface CodeDraft {
  projectSessionId: string;
  revision: number | null;
  casVersion: number;
  originalContent: string;
  originalSha256: string;
  content: string;
  diskChanged: boolean;
}

type CodeDiffContext = Pick<WorkbenchAppContext,
  "assets" | "desktop" | "dom" | "exporter" | "preview" | "projects" | "shell" | "stage"
  | "state" | "stream" | "tuning"
>;

export function createCodeDiff(context: CodeDiffContext) {
  const { dom, desktop, stage, shell, state } = context;

  const { project: projectState, turn: turnState, shell: shellState } = state;

  const localState = {
    evidenceCache: new RevisionEvidenceCache(closeEvictedProofDrawers),
    openProofRevs: new Set<number>(),
    lastRollbackBadge: "",
    revisionDiffCache: new Map<string, RevisionDiffSummary>(),
    openDiffRevs: new Set<number>(),
    diffCompareFromRev: null as number | null,
    diffCompareToRev: null as number | null,
    diffRequestSeq: 0,
    codeSelectedPath: null as string | null,
    codeDrafts: new Map<string, CodeDraft>(),
    diffFilmstripSeq: 0,
    workspaceFiles: [] as WorkspaceFileEntry[],
    codeLoading: false,
    codeLoadingPath: null as string | null,
    codeLoadSeq: 0,
  };

  function initializeEditor(): void {
    codeEditor = new CodeEditorController({
      parent: dom.codeEditorHost,
      theme: shellState.theme,
      readOnly: true,
      placeholder:
        "在左侧点击任意源码文件即可查看或手工编辑（Cmd/Ctrl+S 触发自动构建与双视口试玩门禁，Cmd/Ctrl+F 查找，绝不破坏当前可玩版本）…",
      onChange: (value) => {
        const draft = selectedCodeDraft();
        if (!draft || codeEditor?.isReadOnly()) return;
        draft.content = value;
        updateCodeEditorChrome();
      },
      onSave: () => {
        void handleSaveManualCodeEdit();
      },
      onCursorChange: (pos) => {
        dom.codeCursorPos.textContent = `Ln ${pos.line}, Col ${pos.col}`;
      },
    });
  }

  let codeEditor: CodeEditorController | null = null;
  let buildingDraftSession: string | null = null;
  let versionPopoverRenderer: (() => void) | null = null;

  function getCodeDraftEdits(snap: StudioProjectSnapshot) {
    const dirty = [...localState.codeDrafts.entries()].filter(([, draft]) => isDirtyCodeDraft(draft));
    if (dirty.some(([, draft]) => draft.diskChanged || !isDraftBoundToSnapshot(draft, snap))) return null;
    return dirty.map(([path, draft]) => ({ path, content: draft.content }));
  }

  async function handleDraftPreview(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) return;
    if (buildingDraftSession === snap.projectSessionId) {
      await context.preview.stopDraftPreview();
      return;
    }
    if (!canEditCode(snap)) return;
    const edits = getCodeDraftEdits(snap);
    if (!edits) return;
    buildingDraftSession = snap.projectSessionId;
    updateCodeEditorChrome();
    try {
      await context.preview.startDraftPreview(edits);
    } finally {
      if (buildingDraftSession === snap.projectSessionId) buildingDraftSession = null;
      updateCodeEditorChrome();
    }
  }

  function isDirtyCodeDraft(draft: CodeDraft): boolean {
    return draft.content !== draft.originalContent;
  }

  function isDraftBoundToSnapshot(draft: CodeDraft, snap: StudioProjectSnapshot): boolean {
    return draft.projectSessionId === snap.projectSessionId && draft.revision === snap.pointers.previewRev &&
      draft.casVersion === snap.pointers.casVersion;
  }

  function selectedCodeDraft(): CodeDraft | undefined {
    return localState.codeSelectedPath ? localState.codeDrafts.get(localState.codeSelectedPath) : undefined;
  }

  function canEditCode(snap: StudioProjectSnapshot): boolean {
    return !projectState.projectSwitching && !localState.codeLoading &&
      (snap.pointers.previewRev !== null || snap.project.skeletonId === "blank") &&
      !snap.needsRepair && !shell.isAnyWriteRunning() && !shell.isSyncPendingSnapshot(snap) && !stage.getAbState()?.active;
  }

  function updateCodeEditorChrome(): void {
    const snap = projectState.snapshot;
    const draft = selectedCodeDraft();
    const dirty = Boolean(draft && isDirtyCodeDraft(draft));
    const canEdit = Boolean(snap && canEditCode(snap));
    const versionConflict = Boolean(dirty && snap && draft && !isDraftBoundToSnapshot(draft, snap));
    const diskConflict = Boolean(dirty && draft?.diskChanged);
    if (localState.codeLoading) {
      dom.codeActivePath.textContent = localState.codeLoadingPath ? `正在读取 ${localState.codeLoadingPath}…` : "正在扫描源码…";
    } else {
      dom.codeActivePath.textContent = localState.codeSelectedPath ?? "请选择左侧源码文件";
    }
    dom.codeDirtyBadge.textContent = versionConflict
      ? `版本冲突：草稿基于 ${draft?.revision === null ? "草稿" : `v${draft?.revision}`}，请复制修改后还原文件`
      : diskConflict ? "文件已在磁盘上变更，请复制修改后还原文件" : "未保存";
    dom.codeDirtyBadge.classList.toggle("hidden", !dirty);
    dom.btnCodeFind.disabled = !draft || localState.codeLoading;
    dom.btnExportSourceZip.disabled = !context.exporter.getExportTarget();
    dom.btnCodeRevert.disabled = !dirty || projectState.projectSwitching || localState.codeLoading || shell.isAnyWriteRunning();
    dom.btnCodeSave.disabled = !dirty || !canEdit || versionConflict || diskConflict;
    const buildingDraft = Boolean(snap && buildingDraftSession === snap.projectSessionId);
    dom.btnCodePreview.disabled = !desktop.startDraftPreview || !desktop.stopDraftPreview ||
      (!buildingDraft && (!canEdit || !snap || getCodeDraftEdits(snap) === null));
    dom.btnCodePreview.textContent = buildingDraft ? "取消草稿构建" : "预览草稿";

    const content = draft?.content.replace(/\r\n?/g, "\n") ?? "";
    if (codeEditor) {
      codeEditor.setReadOnly(!draft || !canEdit);
      codeEditor.setDocument(content, localState.codeSelectedPath);
      dom.codeLangBadge.textContent = localState.codeSelectedPath
        ? `${codeEditor.getLanguageLabel()}${!draft || !canEdit ? " · 只读" : ""}`
        : "未选择文件";
    }
  }

  async function openCodeFile(relPath: string): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || shell.isSyncPendingSnapshot(snap)) return;
    const reqSeq = ++localState.codeLoadSeq;
    const isCurrent = () => reqSeq === localState.codeLoadSeq && shell.isCurrentWorkspaceRevision(snap);
    localState.codeSelectedPath = relPath;
    localState.codeLoading = true;
    localState.codeLoadingPath = relPath;
    renderCodeFileTree();
    updateCodeEditorChrome();

    try {
      const file = await desktop.readWorkspaceFile({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        relPath,
      });
      if (!isCurrent()) return;
      const draft = localState.codeDrafts.get(relPath);
      if (draft && isDirtyCodeDraft(draft)) {
        draft.diskChanged = file.sha256Hex !== draft.originalSha256;
      } else {
        localState.codeDrafts.set(relPath, {
          projectSessionId: snap.projectSessionId,
          revision: snap.pointers.previewRev,
          casVersion: snap.pointers.casVersion,
          originalContent: file.content,
          originalSha256: file.sha256Hex,
          content: file.content,
          diskChanged: false,
        });
      }
    } catch (err) {
      if (!isCurrent()) return;
      const draft = localState.codeDrafts.get(relPath);
      if (draft && isDirtyCodeDraft(draft)) draft.diskChanged = true;
      else localState.codeDrafts.delete(relPath);
      shell.showToast(`读取源码失败：${err instanceof Error ? err.message : String(err)}`, 3600);
    } finally {
      if (isCurrent()) {
        localState.codeLoading = false;
        localState.codeLoadingPath = null;
        updateCodeEditorChrome();
      }
    }
  }

  function renderCodeFileTree(): void {
    dom.codeFileTree.innerHTML = "";
    const editableFiles = localState.workspaceFiles.filter((f) => f.editable);
    if (editableFiles.length === 0) {
      const empty = document.createElement("div");
      empty.className = "agent-muted";
      empty.style.padding = "8px";
      empty.textContent = projectState.snapshot ? "未找到可编辑源码文件。" : "打开项目后显示源码目录。";
      dom.codeFileTree.appendChild(empty);
      return;
    }
    for (const f of editableFiles) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `code-tree-item${localState.codeSelectedPath === f.path ? " active" : ""}`;
      btn.title = f.path;
      const nameSpan = document.createElement("span");
      nameSpan.className = "code-tree-path";
      nameSpan.textContent = f.path;
      const sizeSpan = document.createElement("span");
      sizeSpan.className = "code-tree-size";
      sizeSpan.textContent = formatBytes(f.bytes);
      btn.append(nameSpan, sizeSpan);
      btn.addEventListener("click", () => {
        if (localState.codeSelectedPath === f.path && (selectedCodeDraft() || localState.codeLoading)) return;
        void openCodeFile(f.path);
      });
      dom.codeFileTree.appendChild(btn);
    }
  }

  async function refreshCodeExplorer(requestedPath?: string): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || shell.isSyncPendingSnapshot(snap)) return;
    const reqSeq = ++localState.codeLoadSeq;
    const isCurrent = () => reqSeq === localState.codeLoadSeq && shell.isCurrentWorkspaceRevision(snap);
    localState.codeLoading = true;
    localState.codeLoadingPath = null;
    updateCodeEditorChrome();
    try {
      const files = await desktop.listWorkspaceFiles({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
      });
      if (!isCurrent()) return;
      localState.workspaceFiles = files;
      const editableFiles = files.filter((f) => f.editable);
      if (requestedPath !== undefined) {
        if (!editableFiles.some((f) => f.path === requestedPath)) {
          if (localState.codeSelectedPath === requestedPath) {
            const draft = selectedCodeDraft();
            if (draft && isDirtyCodeDraft(draft)) draft.diskChanged = true;
            else {
              localState.codeDrafts.delete(requestedPath);
              localState.codeSelectedPath = null;
            }
          }
          renderCodeFileTree();
          shell.showToast(`当前工作区没有可打开的文件：${requestedPath}`);
          return;
        }
        await openCodeFile(requestedPath);
        return;
      }
      const selected = localState.codeSelectedPath;
      const draft = selectedCodeDraft();
      const preferred = selected && ((draft && isDirtyCodeDraft(draft)) || editableFiles.some((f) => f.path === selected))
        ? selected
        : editableFiles.find((f) => /sim\.ts$|main\.gd$|main\.ts$|config\.json$/i.test(f.path))?.path ??
          editableFiles[0]?.path;
      if (preferred) {
        await openCodeFile(preferred);
      } else {
        localState.codeSelectedPath = null;
        renderCodeFileTree();
      }
    } catch (err) {
      if (!isCurrent()) return;
      shell.showToast(`扫描项目文件失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (isCurrent()) {
        localState.codeLoading = false;
        updateCodeEditorChrome();
      }
    }
  }

  async function handleSaveManualCodeEdit(): Promise<void> {
    const snap = projectState.snapshot;
    const targetPath = localState.codeSelectedPath;
    const draft = selectedCodeDraft();
    if (!snap || !targetPath || !draft ||
        (draft.revision === null && snap.project.skeletonId !== "blank") || !canEditCode(snap) ||
        !isDirtyCodeDraft(draft) || draft.diskChanged || !isDraftBoundToSnapshot(draft, snap)) return;

    const turnToken = makeTurnToken("manual");
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase = `校验手工编辑 (${targetPath})`;
    shell.updateStatusChrome();

    try {
      const res = await desktop.submitManualFileEdit({
        projectId: snap.project.projectId,
        projectSessionId: draft.projectSessionId,
        expectedRevision: draft.revision ?? 0,
        expectedCasVersion: draft.casVersion,
        edits: [{ path: targetPath, content: draft.content, expectedSha256Hex: draft.originalSha256 }],
        turnToken,
      });
      if (projectState.snapshot?.projectSessionId !== draft.projectSessionId) return;
      if (res.committed) localState.codeDrafts.delete(targetPath);
      const latest = await context.projects.refreshSnapshot(draft.projectSessionId);
      if (!latest) return;
      if (res.workspaceConflict) return;
      if (res.committed && res.revision) {
        context.tuning.syncDraftFromSnapshot();
        context.tuning.renderTuningPanel();
        context.assets.renderAssetsPanel();
        renderVersionPopover();
        context.stream.renderStream();
        if (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latest)) {
          context.stream.addNote("agent", `v${res.revision.revision} 已写入账本，重新打开项目可恢复工作区同步。`);
          shell.showToast("版本已保存，工作区待恢复同步", 4200);
        } else {
          context.stream.addNote("agent", `手工编辑 ${targetPath} 已通过自动试玩检查并保存为 v${res.revision.revision}。`);
          await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
          shell.showToast(`已保存为 v${res.revision.revision}`);
        }
      } else {
        context.stream.addNote("agent", `手工编辑未通过检查，已安全保留当前可玩版本：${res.errorMessage ?? "验证失败"}`, {
          subtext: "代码草稿已保留。",
          ...(res.failedDiagnosis ? { failedDiagnosis: res.failedDiagnosis } : {}),
        });
        shell.showToast(`校验未通过：${res.errorMessage ?? "请检查代码"}`, 4200);
      }
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === draft.projectSessionId) {
        shell.showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`, 4200);
      }
    } finally {
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
      }
      shell.updateStatusChrome();
    }
  }

  async function jumpToCodeFile(relPath: string, projectSessionId: string): Promise<void> {
    if (projectState.projectSwitching || projectState.snapshot?.projectSessionId !== projectSessionId) return;
    shell.setActiveTab("code", false);
    await refreshCodeExplorer(relPath);
  }

  function renderCodeDiffFilesElement(
    fileDiff: RevisionCodeDiff,
    snap: StudioProjectSnapshot,
    targetRev: number,
    opts?: { compact?: boolean },
  ): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = `code-diff-wrap${opts?.compact ? " is-compact" : ""}`;

    const summaryRow = document.createElement("div");
    summaryRow.className = "code-diff-summary-row";
    const countSpan = document.createElement("span");
    countSpan.textContent =
      fileDiff.filesChanged === 0
        ? "无文件级内容变更"
        : `${fileDiff.filesChanged} 个文件变更${fileDiff.truncatedFiles ? `（展示前 ${fileDiff.files.length} 个）` : ""}`;
    const statSpan = document.createElement("span");
    statSpan.className = "code-diff-file-stats";
    const addBadge = document.createElement("span");
    addBadge.className = "rev-diff-stat-add";
    addBadge.textContent = `+${fileDiff.totalAdded}`;
    const delBadge = document.createElement("span");
    delBadge.className = "rev-diff-stat-del";
    delBadge.textContent = `-${fileDiff.totalRemoved}`;
    statSpan.append(addBadge, delBadge);
    summaryRow.append(countSpan, statSpan);
    wrap.appendChild(summaryRow);

    if (fileDiff.files.length === 0) {
      const empty = document.createElement("div");
      empty.className = "code-diff-note";
      empty.textContent = "两个版本之间的源码文件内容完全一致（可能是仅元信息重建或相同快照）。";
      wrap.appendChild(empty);
      return wrap;
    }

    fileDiff.files.forEach((file, idx) => {
      const details = document.createElement("details");
      details.className = "code-diff-file";
      details.open = opts?.compact ? fileDiff.files.length <= 2 : idx < 6;

      const head = document.createElement("summary");
      head.className = "code-diff-file-head";

      const badge = document.createElement("span");
      badge.className = `code-diff-badge is-${file.status}`;
      badge.textContent =
        file.status === "added" ? "新增" : file.status === "deleted" ? "删除" : "修改";

      const pathEl = document.createElement("code");
      pathEl.className = "code-diff-path";
      pathEl.textContent = file.path;
      pathEl.title = file.path;

      const stats = document.createElement("span");
      stats.className = "code-diff-file-stats";
      if (file.isBinary) {
        stats.textContent = `二进制 · ${formatBytes(file.oldBytes)} → ${formatBytes(file.newBytes)}`;
      } else {
        const a = document.createElement("span");
        a.className = "rev-diff-stat-add";
        a.textContent = `+${file.addedLines}`;
        const d = document.createElement("span");
        d.className = "rev-diff-stat-del";
        d.textContent = `-${file.removedLines}`;
        stats.append(a, d);
        if (file.truncated) {
          const trunc = document.createElement("span");
          trunc.className = "agent-muted";
          trunc.textContent = file.approximate ? "近似差异 · 已截断" : "已截断";
          stats.appendChild(trunc);
        }
      }

      head.append(badge, pathEl, stats);

      if (file.status !== "deleted" && !file.isBinary) {
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "outline-btn code-diff-open-btn";
        openBtn.textContent = targetRev === snap.pointers.previewRev ? "在代码页打开" : "打开当前工作区副本";
        openBtn.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          void jumpToCodeFile(file.path, snap.projectSessionId);
        });
        head.appendChild(openBtn);
      }
      details.appendChild(head);

      if (file.isBinary) {
        const note = document.createElement("div");
        note.className = "code-diff-note";
        note.textContent = `二进制资产文件变更（${formatBytes(file.oldBytes)} → ${formatBytes(file.newBytes)}），请前往「素材」页预览。`;
        details.appendChild(note);
      } else if (file.lines.length === 0) {
        const note = document.createElement("div");
        note.className = "code-diff-note";
        note.textContent = file.truncated
          ? "超过差异展示上限，可在代码页查看当前工作区文件。"
          : "（无可显示的文本差异行）";
        details.appendChild(note);
      } else {
        const table = document.createElement("div");
        table.className = "code-diff-table";
        for (const line of file.lines) {
          const row = document.createElement("div");
          row.className = `code-diff-line is-${line.kind}`;
          if (line.kind === "hunk") {
            row.textContent = line.text;
          } else {
            const oldLn = document.createElement("span");
            oldLn.className = "code-diff-ln";
            oldLn.textContent = line.oldLine !== undefined ? String(line.oldLine) : "";
            const newLn = document.createElement("span");
            newLn.className = "code-diff-ln";
            newLn.textContent = line.newLine !== undefined ? String(line.newLine) : "";
            const sign = document.createElement("span");
            sign.className = "code-diff-sign";
            sign.textContent = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
            const text = document.createElement("span");
            text.className = "code-diff-text";
            text.textContent = line.text;
            if (line.noNewlineAtEnd) {
              const marker = document.createElement("span");
              marker.className = "agent-muted";
              marker.textContent = "\n\\ 文件末尾无换行";
              text.appendChild(marker);
            }
            row.append(oldLn, newLn, sign, text);
          }
          table.appendChild(row);
        }
        details.appendChild(table);
      }

      wrap.appendChild(details);
    });

    return wrap;
  }

  const MAX_REVISION_DIFF_CACHE_ENTRIES = 12;

  function rememberRevisionSummary(cacheKey: string, summary: RevisionDiffSummary): void {
    const cache = localState.revisionDiffCache;
    cache.set(cacheKey, summary);
    if (cache.size > MAX_REVISION_DIFF_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value!;
      if (oldest.endsWith(":auto")) localState.openDiffRevs.delete(cache.get(oldest)!.revision.revision);
      cache.delete(oldest);
    }
  }

  async function fetchRevisionSummaryCached(
    revNum: number,
    compareToRevision?: number,
  ): Promise<RevisionDiffSummary | null> {
    const snap = projectState.snapshot;
    if (!snap) return null;
    const cacheKey = `${snap.projectSessionId}:${revNum}:${compareToRevision ?? "auto"}`;
    const existing = localState.revisionDiffCache.get(cacheKey);
    if (existing) return existing;
    const summary = await desktop.getRevisionSummary({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      revision: revNum,
      ...(compareToRevision !== undefined ? { compareToRevision } : {}),
    });
    if (projectState.snapshot?.projectSessionId === snap.projectSessionId && summary.revision.revision === revNum) {
      rememberRevisionSummary(cacheKey, summary);
    }
    return summary;
  }

  async function toggleRevisionDiffDrawer(revNum: number): Promise<void> {
    const origSessionId = projectState.snapshot?.projectSessionId;
    if (localState.openDiffRevs.has(revNum)) {
      localState.openDiffRevs.delete(revNum);
      context.stream.renderStream();
      return;
    }
    localState.openDiffRevs.add(revNum);
    context.stream.renderStream();
    try {
      await fetchRevisionSummaryCached(revNum);
    } catch (err) {
      if (projectState.snapshot?.projectSessionId !== origSessionId) return;
      localState.openDiffRevs.delete(revNum);
      shell.showToast(`加载 v${revNum} 文件变更失败：${err instanceof Error ? err.message : String(err)}`, 3600);
    } finally {
      if (projectState.snapshot?.projectSessionId === origSessionId) context.stream.renderStream();
    }
  }

  function syncDiffRevisionSelectors(): void {
    const snap = projectState.snapshot;
    const revisions = snap?.revisions ?? [];
    if (!snap || revisions.length === 0) {
      dom.diffControlsBar.classList.add("hidden");
      return;
    }
    dom.diffControlsBar.classList.remove("hidden");

    const currentPreview = stage.getCurrentPreview();
    const defaultTarget = currentPreview ? currentPreview.revision : snap.pointers.previewRev;
    const validRevSet = new Set(revisions.map((r) => r.revision));
    const targetRev =
      localState.diffCompareToRev !== null && validRevSet.has(localState.diffCompareToRev)
        ? localState.diffCompareToRev
        : defaultTarget !== null && validRevSet.has(defaultTarget)
          ? defaultTarget
          : revisions[revisions.length - 1]!.revision;

    const fromRev =
      localState.diffCompareFromRev !== null && validRevSet.has(localState.diffCompareFromRev)
        ? localState.diffCompareFromRev
        : null;

    dom.diffFromSelect.innerHTML = "";
    const autoOpt = document.createElement("option");
    autoOpt.value = "";
    autoOpt.textContent = "自动（上一版）";
    dom.diffFromSelect.appendChild(autoOpt);
    for (const rev of [...revisions].reverse()) {
      const opt = document.createElement("option");
      opt.value = String(rev.revision);
      opt.textContent = `v${rev.revision}`;
      dom.diffFromSelect.appendChild(opt);
    }
    dom.diffFromSelect.value = fromRev !== null ? String(fromRev) : "";

    dom.diffToSelect.innerHTML = "";
    for (const rev of [...revisions].reverse()) {
      const opt = document.createElement("option");
      opt.value = String(rev.revision);
      opt.textContent = `v${rev.revision}${rev.revision === snap.pointers.previewRev ? "（当前）" : ""}`;
      dom.diffToSelect.appendChild(opt);
    }
    dom.diffToSelect.value = String(targetRev);
  }

  function clearDiffEvidenceFilmstrip(): void {
    ++localState.diffFilmstripSeq;
    dom.diffFilmstripSection.classList.add("hidden");
    dom.diffFilmstripMeta.textContent = "";
    dom.diffFilmstripGrid.replaceChildren();
  }

  async function refreshDiffPanel(): Promise<void> {
    clearDiffEvidenceFilmstrip();
    const snap = projectState.snapshot;
    const currentPreview = stage.getCurrentPreview();
    const defaultRev = currentPreview ? currentPreview.revision : (snap?.pointers.previewRev ?? null);
    const reqSeq = ++localState.diffRequestSeq;

    syncDiffRevisionSelectors();

    if (!snap || defaultRev === null) {
      dom.diffHeading.textContent = "改动明细";
      dom.diffMeta.textContent = "对比任意两个已验证版本的代码、参数和素材变化";
      dom.diffStatsPill.textContent = "";
      dom.diffBody.textContent = "尚未挂载已验证版本，等待 v1 验收完成并挂载后即可查看差异。";
      return;
    }

    const validRevs = new Set(snap.revisions.map((r) => r.revision));
    const revNum =
      localState.diffCompareToRev !== null && validRevs.has(localState.diffCompareToRev)
        ? localState.diffCompareToRev
        : defaultRev;
    const compareToRev =
      localState.diffCompareFromRev !== null && validRevs.has(localState.diffCompareFromRev)
        ? localState.diffCompareFromRev
        : undefined;

    const expectedSessionId = snap.projectSessionId;
    dom.diffHeading.textContent = compareToRev
      ? `v${compareToRev} → v${revNum} 代码与参数变更`
      : `v${revNum} 变更明细`;
    dom.diffBody.textContent = "正在对比两个版本的画面、参数与代码变化…";
    try {
      const summary = await fetchRevisionSummaryCached(revNum, compareToRev);
      // Guard against stale async responses after project switch or newer revision mount!
      if (
        reqSeq !== localState.diffRequestSeq ||
        projectState.snapshot?.projectSessionId !== expectedSessionId ||
        summary?.revision.revision !== revNum
      ) {
        return;
      }

      dom.diffMeta.textContent = summary.previousRevision
        ? `对比 v${summary.previousRevision.revision} → v${summary.revision.revision} · 产物 ${summary.revision.artifactDigestLabel} · ${summary.revision.summary}`
        : `初始版本 v${summary.revision.revision} · 产物 ${summary.revision.artifactDigestLabel} · ${summary.revision.summary}`;

      void refreshDiffEvidenceFilmstrip(
        snap,
        summary.previousRevision ? summary.previousRevision.revision : null,
        summary.revision.revision,
      );

      dom.diffStatsPill.innerHTML = "";
      if (summary.fileDiff) {
        const fTxt = document.createElement("span");
        fTxt.textContent = `${summary.fileDiff.filesChanged} 文件`;
        const aTxt = document.createElement("span");
        aTxt.className = "rev-diff-stat-add";
        aTxt.textContent = `+${summary.fileDiff.totalAdded}`;
        const dTxt = document.createElement("span");
        dTxt.className = "rev-diff-stat-del";
        dTxt.textContent = `-${summary.fileDiff.totalRemoved}`;
        dom.diffStatsPill.append(fTxt, aTxt, dTxt);
      }

      dom.diffBody.innerHTML = "";
      if (summary.fileDiff) {
        dom.diffBody.appendChild(renderCodeDiffFilesElement(summary.fileDiff, snap, revNum));
      }

      // Secondary collapsible summary of structured tuning parameters & asset slots
      const metaDetails = document.createElement("details");
      metaDetails.className = "diff-meta-details";
      metaDetails.open = !summary.fileDiff || summary.fileDiff.filesChanged === 0;
      const metaSum = document.createElement("summary");
      metaSum.textContent = "展开手感参数（src/config.json）与素材槽摘要";
      metaDetails.appendChild(metaSum);

      const header = document.createElement("div");
      header.style.color = "var(--pm-text-3)";
      header.textContent = `src/config.json · ${summary.revision.summary}`;
      metaDetails.appendChild(header);

      const keys = new Set([
        ...Object.keys(summary.configValues),
        ...Object.keys(summary.previousConfigValues ?? {}),
      ]);
      let changedCount = 0;
      for (const key of [...keys].sort()) {
        const nextVal = summary.configValues[key];
        const prevVal = summary.previousConfigValues?.[key];
        if (summary.previousConfigValues && prevVal !== nextVal) {
          changedCount++;
          const delLine = document.createElement("div");
          delLine.className = "diff-del";
          delLine.textContent = `- ${key}: ${String(prevVal)}`;
          const addLine = document.createElement("div");
          addLine.className = "diff-add";
          addLine.textContent = `+ ${key}: ${String(nextVal)}`;
          metaDetails.append(delLine, addLine);
        } else {
          const eqLine = document.createElement("div");
          eqLine.textContent = `  ${key}: ${String(nextVal)}`;
          metaDetails.appendChild(eqLine);
        }
      }

      const assetHeader = document.createElement("div");
      assetHeader.style.color = "var(--pm-text-3)";
      assetHeader.style.marginTop = "8px";
      assetHeader.textContent = "src/assets.manifest.json";
      metaDetails.appendChild(assetHeader);

      const prevSlotMap = new Map(
        (summary.previousAssetSlots ?? []).map((s) => [s.slotId, s]),
      );
      for (const slot of summary.assetSlots) {
        const prevSlot = prevSlotMap.get(slot.slotId);
        const line = document.createElement("div");
        if (prevSlot && prevSlot.adoptedHash !== slot.adoptedHash) {
          changedCount++;
          line.className = "diff-add";
          line.textContent = `+ ${slot.slotId}: #${slot.adoptedHash.slice(0, 8)} (${slot.source})`;
        } else {
          line.textContent = `  ${slot.slotId}: #${slot.adoptedHash.slice(0, 8)} (${slot.source})`;
        }
        metaDetails.appendChild(line);
      }

      if (summary.previousRevision && changedCount === 0 && !summary.fileDiff?.filesChanged) {
        const note = document.createElement("div");
        note.style.marginTop = "6px";
        note.style.color = "var(--pm-text-3)";
        note.textContent = "（两个版本之间无配置字段或源码文件差异）";
        metaDetails.appendChild(note);
      }
      dom.diffBody.appendChild(metaDetails);
    } catch (err) {
      if (reqSeq !== localState.diffRequestSeq) return;
      clearDiffEvidenceFilmstrip();
      dom.diffBody.innerHTML = "";
      const errNode = document.createElement("div");
      errNode.className = "diff-del";
      errNode.textContent = `读取 v${revNum} 差异失败（CAS 快照不可读或损坏）：${err instanceof Error ? err.message : String(err)}`;
      dom.diffBody.appendChild(errNode);
    }
  }

  function closeEvictedProofDrawers(entries: ReadonlyArray<{ sessionId: string; revision: number }>): void {
    let changed = false;
    for (const { sessionId, revision } of entries) {
      if (projectState.snapshot?.projectSessionId === sessionId && localState.openProofRevs.delete(revision)) {
        changed = true;
      }
    }
    if (changed) context.stream.renderStream();
  }

  function fetchRevisionEvidenceCached(
    snap: StudioProjectSnapshot,
    revNum: number,
  ): Promise<RevisionEvidenceResponse | null> {
    return localState.evidenceCache.load(snap.projectSessionId, revNum, () =>
      desktop.getRevisionEvidence({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        revision: revNum,
      }),
    );
  }

  async function refreshDiffEvidenceFilmstrip(
    snap: StudioProjectSnapshot,
    fromRev: number | null,
    toRev: number,
  ): Promise<void> {
    const seq = ++localState.diffFilmstripSeq;
    const expectedSessionId = snap.projectSessionId;
    const targets: Array<{ rev: number; roleLabel: string }> = [];
    if (fromRev !== null && fromRev !== toRev) {
      targets.push({ rev: fromRev, roleLabel: `基准 v${fromRev}` });
      targets.push({ rev: toRev, roleLabel: `目标 v${toRev}` });
    } else {
      targets.push({ rev: toRev, roleLabel: `版本 v${toRev}` });
    }

    dom.diffFilmstripSection.classList.remove("hidden");
    dom.diffFilmstripMeta.textContent = "正在加载双端验收关键帧…";
    dom.diffFilmstripGrid.replaceChildren();

    const results = await Promise.all(
      targets.map(async (item) => ({
        ...item,
        evidence: await fetchRevisionEvidenceCached(snap, item.rev).catch(() => null),
      })),
    );
    if (seq !== localState.diffFilmstripSeq || projectState.snapshot?.projectSessionId !== expectedSessionId) return;

    const anyFrames = results.some((r) => (r.evidence?.frames.length ?? 0) > 0);
    if (!anyFrames) {
      dom.diffFilmstripSection.classList.add("hidden");
      return;
    }

    dom.diffFilmstripMeta.textContent =
      targets.length === 2
        ? `对比 v${fromRev} ↔ v${toRev} 自动试玩帧 · 点击任意缩略图放大检视`
        : `v${toRev} 自动试玩帧 · 点击任意缩略图放大检视`;
    dom.diffFilmstripGrid.replaceChildren();

    for (const item of results) {
      const col = document.createElement("div");
      col.className = "diff-filmstrip-col";
      const head = document.createElement("div");
      head.className = "diff-filmstrip-col-head";
      const title = document.createElement("strong");
      title.textContent = item.roleLabel;
      const pill = document.createElement("span");
      const ev = item.evidence?.evidence;
      if (ev) {
        const assertions = ev.assertions ?? [];
        const passed = assertions.filter((a) => a.passed).length;
        pill.className = `diff-filmstrip-pill ${ev.promotable ? "ok" : "fail"}`;
        pill.textContent = `${ev.promotable ? "验收通过" : "门禁未通过"} ${passed}/${assertions.length}`;
        if (ev.promotable && assertions.some((a) => !a.mandatory && !a.passed)) {
          pill.title = "含未通过的可选检查";
        }
      } else {
        pill.className = "diff-filmstrip-pill";
        pill.textContent = "无验收摘要";
      }
      head.append(title, pill);
      col.appendChild(head);

      const thumbs = document.createElement("div");
      thumbs.className = "diff-filmstrip-thumbs";
      const frames = selectFourEvidenceFrames(item.evidence?.frames ?? [], true);
      if (frames.length === 0) {
        const empty = document.createElement("span");
        empty.className = "agent-muted";
        empty.textContent = "该版本暂无可展示截图";
        thumbs.appendChild(empty);
      } else {
        for (const frame of frames) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "diff-filmstrip-thumb";
          btn.setAttribute("aria-label", `放大 ${item.roleLabel} ${frame.label}`);
          const img = document.createElement("img");
          img.src = frame.dataUrl;
          img.alt = "";
          const cap = document.createElement("span");
          cap.textContent = frame.label;
          btn.append(img, cap);
          btn.addEventListener("click", () => {
            context.assets.openInspectionLightbox(
              `${item.roleLabel} · ${frame.label}`,
              "自动试玩原图 · 手机为模拟触控",
              frame.dataUrl,
              btn,
            );
          });
          thumbs.appendChild(btn);
        }
      }
      col.appendChild(thumbs);
      dom.diffFilmstripGrid.appendChild(col);
    }
  }

  function renderVersionPopover(): void {
    if (versionPopoverRenderer) {
      versionPopoverRenderer();
      return;
    }
    dom.verList.innerHTML = "";
    dom.rollbackLatencyBadge.textContent = localState.lastRollbackBadge;
    const snap = projectState.snapshot;
    if (!snap || snap.revisions.length === 0) {
      const empty = document.createElement("div");
      empty.className = "pop-row";
      empty.textContent = "暂无已验证版本";
      dom.verList.appendChild(empty);
      return;
    }

    const currentPreview = stage.getCurrentPreview();
    const mountedRev = currentPreview ? currentPreview.revision : snap.pointers.previewRev;
    const syncPending = shell.isSyncPendingSnapshot(snap);
    const sorted = [...snap.revisions].sort((a, b) => b.revision - a.revision);
    for (const rev of sorted) {
      const row = document.createElement("div");
      row.className = "pop-row";
      if (rev.revision === mountedRev) row.classList.add("current");

      const main = document.createElement("div");
      main.className = "pop-main";
      const strong = document.createElement("strong");
      strong.textContent = `v${rev.revision} · ${rev.summary}`;
      const sub = document.createElement("span");
      sub.textContent =
        rev.revision === snap.pointers.previewRev
          ? mountedRev === null
            ? `已就绪版本（舞台仍显示草稿） · ${rev.artifactDigestLabel}`
            : `当前线上版本 · ${rev.artifactDigestLabel}`
          : `已通过试玩验收 · ${rev.artifactDigestLabel}`;
      main.append(strong, sub);

      const actions = document.createElement("div");
      actions.className = "pop-actions";

      if (snap.revisions.length >= 2 && rev.revision !== snap.pointers.previewRev && snap.pointers.previewRev !== null) {
        const abBtn = document.createElement("button");
        abBtn.className = "outline-btn";
        abBtn.style.height = "21px";
        abBtn.style.padding = "0 7px";
        abBtn.style.fontSize = "10px";
        abBtn.textContent = "A/B";
        abBtn.disabled = shell.isAnyWriteRunning() || syncPending;
        abBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          dom.verPopover.classList.remove("open");
          void context.preview.startAbCompare(rev.revision, snap.pointers.previewRev!);
        });
        actions.appendChild(abBtn);
      }

      if (rev.revision === snap.pointers.previewRev) {
        if (mountedRev === null) {
          const mountBtn = document.createElement("button");
          mountBtn.className = "outline-btn";
          mountBtn.style.height = "21px";
          mountBtn.style.padding = "0 7px";
          mountBtn.style.fontSize = "10px";
          mountBtn.textContent = `切到 v${rev.revision}`;
          mountBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            dom.verPopover.classList.remove("open");
            void context.preview.mountPreviewRevision({ revision: rev.revision, captureFreeze: true });
          });
          actions.appendChild(mountBtn);
        } else {
          const dot = document.createElement("span");
          dot.className = "status-dot";
          actions.appendChild(dot);
        }
      } else {
        const rbBtn = document.createElement("button");
        rbBtn.className = "outline-btn";
        rbBtn.style.height = "21px";
        rbBtn.style.padding = "0 7px";
        rbBtn.style.fontSize = "10px";
        rbBtn.textContent = "回退";
        rbBtn.disabled = shell.isAnyWriteRunning() || syncPending;
        rbBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          dom.verPopover.classList.remove("open");
          void context.tuning.handleRollback(rev.revision);
        });
        actions.appendChild(rbBtn);
      }

      row.append(main, actions);
      dom.verList.appendChild(row);
    }
  }

  function selectFourEvidenceFrames(
    frames: RevisionEvidenceResponse["frames"],
    includeMobile = false,
  ): Array<{ label: string; dataUrl: string }> {
    const desktopFrames = frames.filter((f) => evidenceFrameViewport(f.name) === "desktop");
    const mobileFrame = includeMobile ? frames.find((f) => evidenceFrameViewport(f.name) === "mobile") : undefined;
    const picks = mobileFrame
      ? [...new Set([...desktopFrames.slice(0, 3), mobileFrame, ...frames])].slice(0, 4)
      : (desktopFrames.length >= 4 ? desktopFrames : frames).slice(0, 4);
    return picks.map(({ name, dataUrl }) => ({ label: evidenceFrameLabel(name), dataUrl }));
  }

  async function toggleProofDrawer(revNum: number): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) return;
    if (localState.openProofRevs.has(revNum)) {
      localState.openProofRevs.delete(revNum);
      context.stream.renderStream();
      return;
    }
    localState.openProofRevs.add(revNum);
    context.stream.renderStream();

    if (localState.evidenceCache.get(snap.projectSessionId, revNum)) return;
    const drawerIsOpen = () =>
      projectState.snapshot?.projectSessionId === snap.projectSessionId && localState.openProofRevs.has(revNum);
    try {
      await fetchRevisionEvidenceCached(snap, revNum);
      if (!drawerIsOpen()) return;
      if (!localState.evidenceCache.get(snap.projectSessionId, revNum)) {
        localState.openProofRevs.delete(revNum);
        shell.showToast(`v${revNum} 验收帧超出工作台缓存预算`);
      }
    } catch (err) {
      if (!drawerIsOpen()) return;
      localState.openProofRevs.delete(revNum);
      shell.showToast(`加载 v${revNum} 验收帧失败：${err instanceof Error ? err.message : String(err)}`);
    }
    context.stream.renderStream();
  }

  function invalidateCodeReads(): void {
    localState.codeLoadSeq++;
    localState.codeLoading = false;
    localState.codeLoadingPath = null;
    localState.workspaceFiles = [];
  }

  function setEditorTheme(theme: WorkbenchTheme): void {
    codeEditor?.setTheme(theme);
  }

  function getEditorValue(): string {
    return codeEditor?.getValue() ?? "";
  }

  function setEditorValue(value: string): void {
    codeEditor?.replaceContent(value);
  }

  function bindEvents(): void {
    dom.diffFromSelect.addEventListener("change", () => {
      const val = dom.diffFromSelect.value;
      localState.diffCompareFromRev = val ? Number(val) : null;
      void refreshDiffPanel();
    });
    dom.diffToSelect.addEventListener("change", () => {
      const val = dom.diffToSelect.value;
      localState.diffCompareToRev = val ? Number(val) : null;
      void refreshDiffPanel();
    });
    dom.btnCodeRefresh.addEventListener("click", () => void refreshCodeExplorer());
    dom.btnCodeFind.addEventListener("click", () => {
      codeEditor?.openSearch();
    });
    dom.btnCodeRevert.addEventListener("click", () => {
      const selected = localState.codeSelectedPath;
      if (!selected || dom.btnCodeRevert.disabled) return;
      localState.codeDrafts.delete(selected);
      void openCodeFile(selected);
      updateCodeEditorChrome();
    });
    dom.btnCodePreview.addEventListener("click", () => void handleDraftPreview());
    dom.btnCodeSave.addEventListener("click", () => void handleSaveManualCodeEdit());
  }

  function resetWorkspaceCode({ keepDirtyDrafts = false } = {}): void {
    invalidateCodeReads();
    if (keepDirtyDrafts) {
      for (const [filePath, draft] of localState.codeDrafts) {
        if (!isDirtyCodeDraft(draft)) localState.codeDrafts.delete(filePath);
      }
      return;
    }
    localState.codeSelectedPath = null;
    localState.codeDrafts.clear();
  }

  function resetDiffFilmstrip(): void {
    ++localState.diffRequestSeq;
    clearDiffEvidenceFilmstrip();
  }

  function resetRevisionEvidence(): void {
    localState.evidenceCache.clear();
    localState.openProofRevs.clear();
  }

  function resetDiffComparison(): void {
    localState.diffCompareFromRev = null;
    localState.diffCompareToRev = null;
  }

  function closeRevisionDiffs(): void {
    localState.openDiffRevs.clear();
    resetDiffComparison();
  }

  function clearRevisionDiffs(): void {
    localState.revisionDiffCache.clear();
    closeRevisionDiffs();
  }

  function readRevisionDrawers(sessionId: string, revision: number) {
    const isProofOpen = localState.openProofRevs.has(revision);
    return {
      isProofOpen,
      evidence: isProofOpen ? localState.evidenceCache.get(sessionId, revision) : undefined,
      isDiffOpen: localState.openDiffRevs.has(revision),
      diff: localState.revisionDiffCache.get(`${sessionId}:${revision}:auto`),
    };
  }

  function setRollbackBadge(text: string): void {
    localState.lastRollbackBadge = text;
  }

  function getLastRollbackBadge(): string {
    return localState.lastRollbackBadge;
  }

  function setVersionPopoverRenderer(renderer: (() => void) | null): void {
    versionPopoverRenderer = renderer;
  }

  return {
    getLastRollbackBadge,
    setRollbackBadge,
    setVersionPopoverRenderer,
    readRevisionDrawers,
    clearRevisionDiffs,
    closeRevisionDiffs,
    resetDiffComparison,
    resetRevisionEvidence,
    resetDiffFilmstrip,
    resetWorkspaceCode,
    bindEvents,
    getEditorValue,
    initializeEditor,
    jumpToCodeFile,
    refreshCodeExplorer,
    refreshDiffPanel,
    renderCodeDiffFilesElement,
    renderCodeFileTree,
    renderVersionPopover,
    selectFourEvidenceFrames,
    setEditorTheme,
    setEditorValue,
    toggleProofDrawer,
    toggleRevisionDiffDrawer,
    updateCodeEditorChrome,
  };
}
