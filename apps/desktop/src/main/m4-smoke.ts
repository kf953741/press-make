import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WebContents } from "electron";
import type { TurnExecutionResult } from "@pressmake/core";
import type { StudioProjectSnapshot } from "@pressmake/studio-host/main";
import type { StudioWorkerBridge } from "./worker-bridge.js";

function makeWav(samples: number): Buffer {
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(500 * Math.sin(i / 5)), 44 + i * 2);
  return wav;
}

export async function verifyM4Workbench(
  contents: WebContents,
  worker: StudioWorkerBridge,
  startCheck: (name: string) => string,
  record: (name: string, ok: boolean, detail: string) => void,
): Promise<void> {
  const sourceDraftCheck = startCheck("m4_source_draft_survives_refresh_and_tabs");
  const create = async (name: string, durationSec: number) => {
    const snap = (await contents.executeJavaScript(
      `window.pressmakeDesktop.createManagedProject({ name: ${JSON.stringify(name)}, autoBootstrapV1: false })`,
    )) as StudioProjectSnapshot;
    const boot = (await contents.executeJavaScript(
      `window.pressmakeDesktop.synthesizeProceduralAudio(${JSON.stringify({
        projectId: snap.project.projectId, projectSessionId: snap.projectSessionId,
        preset: "coin", durationSec, outputPath: "assets/m4-smoke.wav", adoptIntoProject: true,
        expectedRevision: 0, expectedCasVersion: snap.pointers.casVersion,
      })})`,
    )) as TurnExecutionResult;
    if (!boot.committed) throw new Error(`Could not bootstrap ${name}: ${boot.errorMessage}`);
    return snap;
  };
  const b = await create("M4 Workspace B", 0.5);
  const a = await create("M4 Workspace A", 1);
  const stateA = (await contents.executeJavaScript(
    "window.__PM_WORKBENCH_TEST__.syncFromHost()",
  )) as StudioProjectSnapshot;
  await contents.executeJavaScript("window.__PM_WORKBENCH_TEST__.refreshManagedProjects()");

  const browserHelpers = `
    const api = window.__PM_WORKBENCH_TEST__;
    const byId = (id) => document.getElementById(id);
    const editorHost = byId("code-editor-host");
    if (!editorHost) throw new Error("Missing #code-editor-host");
    const editorContent = () => editorHost.querySelector(".cm-content");
    const isEditorDisabled = () => editorContent()?.getAttribute("contenteditable") !== "true";
    const getEditorValue = () => api.getCodeEditorValue();
    const setEditorValue = (value) => api.setCodeEditorValue(value);
    const save = byId("btn-code-save");
    const waitFor = async (condition, label) => {
      const end = Date.now() + 8000;
      while (Date.now() < end) {
        const result = condition();
        if (result) return result;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("Timed out waiting for " + label);
    };
    const file = (p) => document.querySelector(".code-tree-item[title='" + p + "']");
    const selectFile = async (p) => {
      (await waitFor(() => file(p), p)).click();
      await waitFor(() => !isEditorDisabled() && byId("code-active-path").textContent === p, p + " contents");
    };
    const showAudioCard = async () => {
      api.setActiveTab("assets");
      const findCard = () => [...document.querySelectorAll(".media-asset-card")]
        .find((card) => card.textContent.includes("assets/m4-smoke.wav"));
      return waitFor(findCard, "M4 audio card");
    };
    const loadAudio = async () => {
      const card = await showAudioCard();
      const loadButton = card.querySelector("button");
      if (!loadButton) throw new Error("Reused cached audio from another project or revision");
      loadButton.click();
      const audio = await waitFor(() => card.querySelector("audio"), "audio element");
      audio.preload = "auto";
      audio.load();
      await waitFor(() => audio.error || audio.readyState >= 2, "decoded WAV data");
      if (audio.error) throw new Error("WAV decode failed: " + audio.error.message);
      return audio;
    };
  `;
  const wavCspCheck = startCheck("m4_workbench_csp_decodes_wav_data_url");
  const draft = await contents.executeJavaScript(`(async () => {
    ${browserHelpers}
    api.setActiveTab("code");
    await selectFile("src/main.ts");
    setEditorValue(getEditorValue() + "\\n// M4 unique project A draft\\n");
    await selectFile("src/config.json");
    await selectFile("src/main.ts");
    const afterFileSwitch = getEditorValue().includes("M4 unique project A draft");
    byId("btn-code-refresh").click();
    const lockedWhileLoading = isEditorDisabled() && save.disabled;
    await waitFor(() => !isEditorDisabled(), "code refresh");
    const afterRefresh = getEditorValue().includes("M4 unique project A draft");
    const audio = await loadAudio();
    window.__PM_M4_AUDIO__ = audio;
    const external = document.createElement("audio");
    external.hidden = true;
    let cspBlockedExternal = false;
    const checkCsp = (event) => {
      if (event.effectiveDirective === "media-src" && event.blockedURI.startsWith("http://127.0.0.1:1")) {
        cspBlockedExternal = true;
      }
    };
    document.addEventListener("securitypolicyviolation", checkCsp);
    document.body.appendChild(external);
    try {
      external.src = "http://127.0.0.1:1/m4-smoke.wav";
      external.load();
      await waitFor(() => cspBlockedExternal, "external audio blocked by CSP");
    } finally {
      document.removeEventListener("securitypolicyviolation", checkCsp);
      external.removeAttribute("src");
      external.load();
      external.remove();
    }
    api.setActiveTab("code");
    await waitFor(() => !isEditorDisabled(), "code tab return");
    return { afterFileSwitch, lockedWhileLoading, afterRefresh,
      afterTabSwitch: getEditorValue().includes("M4 unique project A draft") && !save.disabled,
      duration: audio.duration, dataUri: audio.currentSrc.startsWith("data:audio/wav;base64,"), cspBlockedExternal };
  })()`) as {
    afterFileSwitch: boolean; lockedWhileLoading: boolean; afterRefresh: boolean;
    afterTabSwitch: boolean; duration: number; dataUri: boolean; cspBlockedExternal: boolean;
  };
  record(sourceDraftCheck,
    draft.afterFileSwitch && draft.lockedWhileLoading && draft.afterRefresh && draft.afterTabSwitch,
    JSON.stringify(draft));
  record(wavCspCheck,
    draft.cspBlockedExternal && draft.dataUri && Math.abs(draft.duration - 1) < 0.01, JSON.stringify(draft));

  const tuningConflictCheck = startCheck("m4_tuning_preserves_external_changes");
  const submitTune = () => contents.executeJavaScript(`window.pressmakeDesktop.submitTuningSave(${JSON.stringify({
    projectId: a.project.projectId, projectSessionId: a.projectSessionId,
    expectedRevision: 1, expectedCasVersion: stateA.pointers.casVersion, tuningPatch: { turnRate: 3.9 },
  })})`) as Promise<TurnExecutionResult>;
  const audioPath = path.join(a.workspaceDir, "assets", "m4-smoke.wav");
  const originalAudio = await readFile(audioPath);
  const editedAudio = makeWav(6000);
  await writeFile(audioPath, editedAudio);
  const conflict = await submitTune();
  const externalPreserved = (await readFile(audioPath)).equals(editedAudio);
  record(tuningConflictCheck,
    !conflict.committed && conflict.errorCode === "MANUAL_EDIT_CONFLICT" && externalPreserved &&
      conflict.workspaceConflict?.changedFiles.includes("assets/m4-smoke.wav") === true,
    JSON.stringify({ externalPreserved, conflict: conflict.workspaceConflict }));
  const newRevisionCheck = startCheck("m4_new_revision_keeps_conflicted_draft_and_disposes_media");
  await writeFile(audioPath, originalAudio);
  const tune = await submitTune();
  if (!tune.committed) throw new Error(`M4 fixture tuning failed: ${tune.errorMessage}`);
  const updated = await contents.executeJavaScript(`(async () => {
    ${browserHelpers}
    await api.syncFromHost();
    await waitFor(() => !isEditorDisabled(), "updated code reader");
    const audio = window.__PM_M4_AUDIO__;
    return {
      conflict: byId("code-dirty-badge").textContent.includes("版本冲突") && save.disabled,
      draftKept: getEditorValue().includes("M4 unique project A draft"),
      disposedAudio: !audio.isConnected && !audio.hasAttribute("src") && audio.paused,
    };
  })()`) as { conflict: boolean; draftKept: boolean; disposedAudio: boolean };
  record(newRevisionCheck,
    updated.conflict && updated.draftKept && updated.disposedAudio, JSON.stringify(updated));

  const projectSwitchCheck = startCheck("m4_project_switch_drops_old_drafts_and_late_reads");
  await writeFile(audioPath, editedAudio);
  // Keep A's code and media responses in Main while the production project-switch button opens B.
  const originalCall = worker.call;
  const pending = new Set(["readWorkspaceFile", "readWorkspaceMediaAsset"]);
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  worker.call = async <T>(...args: Parameters<StudioWorkerBridge["call"]>): Promise<T> => {
    const [method, req] = args;
    const result = await originalCall.call(worker, ...args) as T;
    if (pending.has(method) &&
        (req as { projectSessionId: string }).projectSessionId === a.projectSessionId) {
      pending.delete(method);
      if (pending.size === 0) enter();
      await hold;
    }
    return result;
  };

  try {
    await contents.executeJavaScript(`(async () => {
      ${browserHelpers}
      (await showAudioCard()).querySelector("button").click();
      api.setActiveTab("code");
    })()`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([entered, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("A code and media reads did not reach the Worker")), 8000);
      })]);
    } finally {
      clearTimeout(timer);
    }
    const switched = await contents.executeJavaScript(`(async () => {
      ${browserHelpers}
      byId("btn-open-project-top").click();
      const openB = await waitFor(() => [...document.querySelectorAll("#hub-project-grid [data-hub-project-dir]")]
        .find((card) => card.dataset.hubProjectDir === ${JSON.stringify(b.workspaceDir)})
        ?.querySelector(".proj-card-actions button.primary-btn"), "project B in Projects Hub");
      openB.click();
      const synchronouslyCleared = getEditorValue() === "" && isEditorDisabled() && save.disabled &&
        !document.querySelector(".code-tree-item");
      await waitFor(() => byId("top-project-name").textContent === "M4 Workspace B" &&
        api.getState().currentPreview?.revision === 1, "project B preview");
      if (byId("stage-diag-drawer").classList.contains("hidden")) byId("btn-diagnostics-toggle").click();
      const correctDiagRevision = byId("diag-revision").textContent === "v1";
      api.setActiveTab("code");
      await selectFile("src/main.ts");
      return { synchronouslyCleared, correctDiagRevision, noDraft: !getEditorValue().includes("M4 unique project A draft") && save.disabled };
    })()`) as { synchronouslyCleared: boolean; correctDiagRevision: boolean; noDraft: boolean };
    release();
    const final = await contents.executeJavaScript(`(async () => {
      ${browserHelpers}
      const audio = await loadAudio();
      return { duration: audio.duration, noDraft: !getEditorValue().includes("M4 unique project A draft") && save.disabled };
    })()`) as { duration: number; noDraft: boolean };
    record(projectSwitchCheck,
      switched.synchronouslyCleared && switched.correctDiagRevision && switched.noDraft &&
      final.noDraft && Math.abs(final.duration - 0.5) < 0.01,
      JSON.stringify({ ...switched, final }));
  } finally {
    release();
    worker.call = originalCall;
    await contents.executeJavaScript("window.pressmakeDesktop.closeProject()").catch(() => {});
  }
}
