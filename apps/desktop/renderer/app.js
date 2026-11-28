(() => {
  const api = window.pressmakeDesktop;
  if (!api) return;

  const statusBadge = document.getElementById("status-badge");
  const projectMeta = document.getElementById("project-meta");
  const btnPlay = document.getElementById("btn-play-sunlit");
  const btnOpen = document.getElementById("btn-open-project");
  const btnSave = document.getElementById("btn-save-tune");
  const btnExport = document.getElementById("btn-export-zip");
  const sliderSpeed = document.getElementById("slider-speed");
  const sliderBoost = document.getElementById("slider-boost");
  const valSpeed = document.getElementById("val-speed");
  const valBoost = document.getElementById("val-boost");
  const stageFrame = document.getElementById("stage-frame");

  let currentState = null;

  const setStatus = (text) => {
    if (statusBadge) statusBadge.textContent = text;
  };

  const renderState = (state) => {
    currentState = state;
    if (!state) return;
    const rev = state.pointers.previewRev;
    if (projectMeta) {
      projectMeta.textContent = `${state.project.name} · v${rev ?? "—"} · ${state.bootstrapState}`;
    }
    if (btnSave) btnSave.disabled = rev === null || Boolean(state.activeTurn);
    if (btnExport) btnExport.disabled = rev === null;
    if (state.config?.values) {
      if (typeof state.config.values.cruiseSpeed === "number") {
        sliderSpeed.value = String(state.config.values.cruiseSpeed);
        valSpeed.textContent = String(state.config.values.cruiseSpeed);
      }
      if (typeof state.config.values.boostMultiplier === "number") {
        sliderBoost.value = String(state.config.values.boostMultiplier);
        valBoost.textContent = String(state.config.values.boostMultiplier);
      }
    }
  };

  const mountPreview = async () => {
    if (!currentState) return;
    const info = await api.startPreview({ projectId: currentState.project.projectId });
    if (stageFrame) {
      stageFrame.src = `${info.baseUrl}/?seed=${info.seed}&scene=${encodeURIComponent(info.sceneId)}`;
    }
    setStatus(`Preview v${info.revision ?? "sample"}`);
  };

  sliderSpeed?.addEventListener("input", () => {
    valSpeed.textContent = sliderSpeed.value;
  });
  sliderBoost?.addEventListener("input", () => {
    valBoost.textContent = sliderBoost.value;
  });

  btnPlay?.addEventListener("click", async () => {
    try {
      setStatus("Creating Sunlit Cove…");
      const created = await api.createManagedProject({ name: "Sunlit Cove", autoBootstrapV1: false });
      renderState(created);
      setStatus("Verifying v1…");
      await api.ensureV1Bootstrapped({ projectId: created.project.projectId });
      const st = await api.getProjectState();
      renderState(st);
      await mountPreview();
    } catch (err) {
      setStatus(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  btnOpen?.addEventListener("click", async () => {
    try {
      const picked = await api.pickProjectDirectory();
      if (picked.canceled) return;
      const st = await api.openProject({ projectDir: picked.path, autoBootstrapV1: false });
      renderState(st);
      if (st.pointers.previewRev !== null) await mountPreview();
    } catch (err) {
      setStatus(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  btnSave?.addEventListener("click", async () => {
    if (!currentState || currentState.pointers.previewRev === null) return;
    try {
      setStatus("Verifying changes…");
      const res = await api.submitTuningSave({
        projectId: currentState.project.projectId,
        expectedRevision: currentState.pointers.previewRev,
        expectedCasVersion: currentState.pointers.casVersion,
        tuningPatch: {
          cruiseSpeed: Number(sliderSpeed.value),
          boostMultiplier: Number(sliderBoost.value),
        },
      });
      const st = await api.getProjectState();
      renderState(st);
      if (res.committed) {
        await mountPreview();
        setStatus(`Saved v${res.revision?.revision}`);
      } else {
        setStatus(`Rejected: ${res.errorMessage ?? res.errorCode}`);
      }
    } catch (err) {
      setStatus(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  btnExport?.addEventListener("click", async () => {
    if (!currentState || currentState.pointers.previewRev === null) return;
    try {
      const picked = await api.pickExportZipPath(
        `${currentState.project.name.toLowerCase().replace(/\s+/g, "-")}-v${currentState.pointers.previewRev}.zip`,
      );
      if (picked.canceled) return;
      const res = await api.exportRevisionZip({
        projectId: currentState.project.projectId,
        revision: currentState.pointers.previewRev,
        outZipPath: picked.path,
      });
      setStatus(`Exported ${res.fileCount} files`);
    } catch (err) {
      setStatus(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  api.onStudioEvent((ev) => {
    if (ev?.event?.type === "build_started") setStatus("Building…");
    if (ev?.event?.type === "playtest_started") setStatus("Playtesting…");
  });

  void api.getDesktopInfo().then((info) => {
    setStatus(`Electron ${info.electronVersion} · ${info.platform}/${info.arch}`);
  });
})();
