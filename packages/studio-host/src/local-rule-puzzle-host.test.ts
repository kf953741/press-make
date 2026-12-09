import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AssetsManifestSchema,
  DesignConstraintsSchema,
  GameConfigSchema,
  PersistedEditableDocumentSchema,
  PlaytestEvidenceSchema,
  type PlaytestEvidence,
  type PlaytestProfile,
} from "@pressmake/protocol";
import type { PlaytestExecutor } from "@pressmake/core";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { StudioHost } from "./host.js";
import { initStudioProject } from "./project-lifecycle.js";
import {
  LOCAL_HARBOR_POST_SKELETON_ID,
  LOCAL_RULE_PUZZLE_SKELETON_ID,
} from "./director/fast-first-playable-director.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
  "base64",
);

const tempRoots: string[] = [];

async function makeTempRoot(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function createFakePassingPlaytest(): { executor: PlaytestExecutor; runProfiles: PlaytestProfile[] } {
  const suiteVersion = "local-rule-puzzle-host-test@1";
  const runProfiles: PlaytestProfile[] = [];
  const executor: PlaytestExecutor = {
    suiteVersion,
    async run({ artifact, profile, seed, startSceneId, evidenceOutputDir, evidenceBaseDir }): Promise<PlaytestEvidence> {
      runProfiles.push(profile);
      await mkdir(evidenceOutputDir, { recursive: true });
      const frames = new Map<string, string>();
      for (const vp of profile.viewports) {
        const abs = path.join(evidenceOutputDir, `${vp.id}-playing.png`);
        await writeFile(abs, TINY_PNG);
        frames.set(
          vp.id,
          evidenceBaseDir ? path.relative(evidenceBaseDir, abs).split(path.sep).join("/") : abs,
        );
      }
      const assertionIds = [
        ...profile.mandatoryAssertions,
        ...(profile.experienceProbe ? ["representative_action_replayed"] : []),
        ...(profile.regressionProbes?.length ? ["regression_probes_replayed"] : []),
      ];
      return PlaytestEvidenceSchema.parse({
        schemaVersion: 1,
        evidenceId: `ev-${seed}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        artifactDigestHex: artifact.artifactDigestHex,
        artifactDigestLabel: artifact.artifactDigestLabel,
        seed,
        startSceneId,
        testSuiteVersion: suiteVersion,
        hookDetected: true,
        gameplayMode: profile.gameplayMode ?? "generic-interactive",
        verificationLevel: "gameplay_verified",
        verificationTrack: "full_gate",
        promotable: true,
        ...(profile.experienceProbe ? { experienceProbe: profile.experienceProbe } : {}),
        ...(profile.regressionProbes?.length ? { regressionProbes: profile.regressionProbes } : {}),
        environments: profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: profile.viewports.flatMap((vp) =>
          assertionIds.map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frames.get(vp.id)!,
          })),
        ),
        contactSheetPaths: profile.viewports.map((vp) => frames.get(vp.id)!),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 12,
        createdAt: new Date().toISOString(),
      });
    },
  };
  return { executor, runProfiles };
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Local Rule-Puzzle Pilot — Studio Host Lifecycle, Pre-Creation Guards, CAS & Inspector Edits", () => {
  it("re-verifies prompt and engine BEFORE creating the target directory on disk", async () => {
    const root = await makeTempRoot("pm-r3a-reject-");
    const badCases = [
      { name: "wrong-engine", engineId: "phaser-2d", initialPrompt: "做个旋转齿轮打开机关盒的游戏" },
      { name: "godot-engine", engineId: "godot-4", initialPrompt: "做个旋转齿轮打开机关盒的游戏" },
      { name: "missing-prompt", engineId: "three-3d", initialPrompt: undefined },
      { name: "negation", engineId: "three-3d", initialPrompt: "不要齿轮，做个旋转齿轮打开机关盒的游戏" },
      { name: "poster-card", engineId: "three-3d", initialPrompt: "墙上有机关盒海报，我想做卡牌" },
      { name: "multi-stage", engineId: "three-3d", initialPrompt: "做个旋转齿轮打开机关盒的游戏，还要三关和联机" },
      { name: "unsupported-style", engineId: "three-3d", initialPrompt: "做个旋转齿轮打开机关盒的游戏；画风：温暖粘土。" },
      { name: "look-override", engineId: "three-3d", initialPrompt: "做个旋转齿轮打开机关盒的游戏", lookPreset: "unbound-neon" },
      { name: "prepared-original", engineId: "three-3d", initialPrompt: "做个旋转齿轮打开机关盒的游戏", preparedOriginal: { expandedPrompt: "Adapt the clockwork game as a multiplayer boss battle" } },
    ] as const;

    for (const tc of badCases) {
      const targetDir = path.join(root, tc.name);
      await expect(
        initStudioProject({
          targetDir,
          name: tc.name,
          engineId: tc.engineId,
          skeletonId: LOCAL_RULE_PUZZLE_SKELETON_ID,
          ...(tc.initialPrompt !== undefined ? { initialPrompt: tc.initialPrompt } : {}),
          ...("lookPreset" in tc ? { lookPreset: tc.lookPreset } : {}),
          ...("preparedOriginal" in tc ? { preparedOriginal: tc.preparedOriginal } : {}),
          playtestSuiteVersion: "test@1",
        }),
      ).rejects.toThrow();
      expect(await pathExists(targetDir), `Directory must NOT be created for rejected case "${tc.name}"`).toBe(false);
    }
  });

  it("stamps distinct schema-validated puzzle-box and brass-clock projects, builds self-contained bundles, and embeds editable docs", async () => {
    const root = await makeTempRoot("pm-r3a-presets-");
    const adapter = new Three3DEngineAdapter();

    const boxDir = path.join(root, "puzzle-box");
    const clockDir = path.join(root, "brass-clock");
    const boxPrompt = "做个旋转齿轮打开机关盒的游戏";
    const clockPrompt = "做个转动齿轮修好黄铜座钟的游戏";

    const boxInit = await initStudioProject({
      targetDir: boxDir,
      name: "黄铜机关盒",
      engineId: "three-3d",
      skeletonId: LOCAL_RULE_PUZZLE_SKELETON_ID,
      initialPrompt: boxPrompt,
      playtestSuiteVersion: "test@1",
    });
    const clockInit = await initStudioProject({
      targetDir: clockDir,
      name: "黄铜座钟",
      engineId: "three-3d",
      skeletonId: LOCAL_RULE_PUZZLE_SKELETON_ID,
      initialPrompt: clockPrompt,
      playtestSuiteVersion: "test@1",
    });

    expect(boxInit.project.engineId).toBe("three-3d");
    expect(boxInit.project.skeletonId).toBe(LOCAL_RULE_PUZZLE_SKELETON_ID);
    expect(clockInit.project.engineId).toBe("three-3d");
    expect(clockInit.project.skeletonId).toBe(LOCAL_RULE_PUZZLE_SKELETON_ID);

    const boxDesign = DesignConstraintsSchema.parse(
      JSON.parse(await readFile(path.join(boxDir, "design-constraints.json"), "utf8")),
    );
    const clockDesign = DesignConstraintsSchema.parse(
      JSON.parse(await readFile(path.join(clockDir, "design-constraints.json"), "utf8")),
    );
    expect(boxDesign.creatorRequest).toBe(boxPrompt);
    expect(clockDesign.creatorRequest).toBe(clockPrompt);
    expect(boxDesign.experienceProbe?.metric).toEqual({ name: "gearAStep", equals: 1 });
    expect(clockDesign.experienceProbe?.metric).toEqual({ name: "gearBStep", equals: 2 });
    expect(boxDesign.assetPlan?.every((item) => item.targetPath === "src/board.ts")).toBe(true);
    expect(clockDesign.assetPlan?.every((item) => item.targetPath === "src/board.ts")).toBe(true);

    const boxBoard = await readFile(path.join(boxDir, "src/board.ts"), "utf8");
    const clockBoard = await readFile(path.join(clockDir, "src/board.ts"), "utf8");
    expect(boxBoard).toContain('ACTIVE_CLOCKWORK_PRESET_ID: ClockworkPresetId = "puzzle-box"');
    expect(clockBoard).toContain('ACTIVE_CLOCKWORK_PRESET_ID: ClockworkPresetId = "brass-clock"');

    const boxDoc = PersistedEditableDocumentSchema.parse(
      JSON.parse(await readFile(path.join(boxDir, "src/editable-document.json"), "utf8")),
    );
    const clockDoc = PersistedEditableDocumentSchema.parse(
      JSON.parse(await readFile(path.join(clockDir, "src/editable-document.json"), "utf8")),
    );
    expect(boxDoc.cameraEntityId).toBe("main-camera");
    expect(boxDoc.entities.map((e) => e.entityId)).toEqual(["gear-a", "gear-b", "lock-l", "case-body", "main-camera"]);
    expect(boxDoc.entities[0]!.label).not.toBe(clockDoc.entities[0]!.label);
    expect(boxDoc.entities[3]!.label).not.toBe(clockDoc.entities[3]!.label);

    // Every config & manifest validates strictly and NOTICE.md declares Apache-2.0
    expect(GameConfigSchema.parse(JSON.parse(await readFile(path.join(boxDir, "src/config.json"), "utf8"))).playtestMode).toBe("generic-interactive");
    expect(AssetsManifestSchema.parse(JSON.parse(await readFile(path.join(boxDir, "src/assets.manifest.json"), "utf8"))).slots).toEqual([]);
    const notice = await readFile(path.join(boxDir, "NOTICE.md"), "utf8");
    expect(notice).toContain("Apache-2.0");

    // Both compile cleanly, produce distinct artifact digests, embed #pm-editable-document, and contain ZERO external URLs
    const limits = { timeoutMs: 45_000, maxOutputBytes: 32 * 1024 * 1024 };
    const boxOut = path.join(root, "out-box");
    const clockOut = path.join(root, "out-clock");
    const boxRes = await adapter.validateAndBuild(boxDir, boxOut, limits);
    const clockRes = await adapter.validateAndBuild(clockDir, clockOut, limits);
    expect(boxRes.validation.ok).toBe(true);
    expect(clockRes.validation.ok).toBe(true);
    expect(boxRes.artifact!.artifactDigestHex).not.toBe(clockRes.artifact!.artifactDigestHex);

    const builtHtml = await readFile(path.join(boxOut, "index.html"), "utf8");
    expect(builtHtml).toContain('id="pm-editable-document"');
    const builtCss = await readFile(path.join(boxOut, "assets/style.css"), "utf8");
    expect(builtHtml).not.toMatch(/https?:\/\//i);
    expect(builtCss).not.toMatch(/https?:\/\//i);

    const profile = adapter.playtestProfile(boxInit.project);
    expect(profile.requiresWebGL).toBe(true);
    expect(profile.gameplayMode).toBe("generic-interactive");
    expect(profile.viewports.map((v) => v.id)).toEqual(["desktop", "mobile"]);
  });

  it("promotes zero-key pilot to sealed v1 via StudioHost, supports live Inspector/EditCommand + undo, and preserves doc across reopen", async () => {
    const root = await makeTempRoot("pm-r3a-host-");
    const projectDir = path.join(root, "clockwork-zero-key");
    const { executor, runProfiles } = createFakePassingPlaytest();

    const host = new StudioHost({ playtest: executor });
    try {
      const prompt = "做个转动齿轮修好黄铜座钟的游戏";
      const plan = host.planFastFirstPlayable({ prompt });
      expect(plan.localPlayable).toMatchObject({
        eligible: true,
        engineId: "three-3d",
        skeletonId: LOCAL_RULE_PUZZLE_SKELETON_ID,
        presetId: "brass-clock",
      });

      const createdSnap = await host.createProject({
        targetDir: projectDir,
        name: plan.localPlayable!.title,
        engineId: "three-3d",
        skeletonId: LOCAL_RULE_PUZZLE_SKELETON_ID,
        initialPrompt: prompt,
        autoBootstrapV1: false,
      });
      expect(createdSnap.pointers.previewRev).toBeNull();
      expect(createdSnap.constraints?.creatorRequest).toBe(prompt);

      const v1Res = await host.ensureV1Bootstrapped({
        projectId: createdSnap.project.projectId,
        projectSessionId: createdSnap.projectSessionId,
      });
      expect(v1Res?.committed).toBe(true);
      expect(v1Res?.revision?.revision).toBe(1);
      expect(runProfiles).toHaveLength(1);
      expect(runProfiles[0]?.requiresWebGL).toBe(true);
      expect(runProfiles[0]?.gameplayMode).toBe("generic-interactive");
      expect(runProfiles[0]?.experienceProbe?.metric).toEqual({ name: "gearBStep", equals: 2 });
      expect(runProfiles[0]?.regressionProbes).toHaveLength(1);

      // Duplicate ensureV1Bootstrapped on already-sealed v1 MUST return null and never run a second build
      const dupRes = await host.ensureV1Bootstrapped({
        projectId: createdSnap.project.projectId,
        projectSessionId: createdSnap.projectSessionId,
      });
      expect(dupRes).toBeNull();
      expect(runProfiles).toHaveLength(1);

      // Verify existing Inspector / CreatorSession EditCommand & declared NL edit on gear-a and main-camera
      const creatorSnap = await host.getCreatorSessionState({
        projectId: createdSnap.project.projectId,
        projectSessionId: createdSnap.projectSessionId,
      });
      expect(creatorSnap.documentView.cameraEntityId).toBe("main-camera");
      expect(creatorSnap.documentView.entities.some((e) => e.entityId === "gear-a")).toBe(true);

      const colorEdit = await host.dispatchEditCommand({
        projectId: createdSnap.project.projectId,
        projectSessionId: createdSnap.projectSessionId,
        command: {
          operationId: "op-gear-a-color",
          projectSessionEpoch: creatorSnap.projectSessionEpoch,
          expectedDocumentRevision: creatorSnap.documentRevision,
          target: { kind: "material", entityId: "gear-a" },
          patch: { color: "#3b82f6", roughness: 0.84 },
          applyPolicy: "live",
          source: "inspector",
        },
      });
      expect(colorEdit.result.status).toBe("accepted");

      const zoomResolution = await host.resolveDeclaredNaturalLanguageEdit({
        projectId: createdSnap.project.projectId,
        projectSessionId: createdSnap.projectSessionId,
        text: "镜头拉近一点",
      });
      expect(zoomResolution.kind).toBe("edit_command");
      if (zoomResolution.kind === "edit_command") {
        expect(zoomResolution.command.target).toEqual({ kind: "camera", entityId: "main-camera" });
        expect(zoomResolution.command.patch.zoom).toBeGreaterThan(1);
        const zoomEdit = await host.dispatchEditCommand({
          projectId: createdSnap.project.projectId,
          projectSessionId: createdSnap.projectSessionId,
          command: zoomResolution.command,
        });
        expect(zoomEdit.result.status).toBe("accepted");
      }

      // Undo / Redo works cleanly on declared live edits before reopen
      const afterZoomRev = (
        await host.getCreatorSessionState({
          projectId: createdSnap.project.projectId,
          projectSessionId: createdSnap.projectSessionId,
        })
      ).documentRevision;
      expect(afterZoomRev).toBeGreaterThan(creatorSnap.documentRevision);
      const undone = await host.undoEditCommand({
        projectId: createdSnap.project.projectId,
        projectSessionId: createdSnap.projectSessionId,
      });
      expect(undone.result.status).toBe("accepted");
      const redone = await host.redoEditCommand({
        projectId: createdSnap.project.projectId,
        projectSessionId: createdSnap.projectSessionId,
      });
      expect(redone.result.status).toBe("accepted");

      // Close & cold-reopen with zero keys: sealed v1, creatorRequest, and CreatorSession draft all survive!
      await host.closeProject();
      const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
      expect(reopened.pointers.previewRev).toBe(1);
      expect(reopened.constraints?.creatorRequest).toBe(prompt);
      const reopenedCreator = await host.getCreatorSessionState({
        projectId: reopened.project.projectId,
        projectSessionId: reopened.projectSessionId,
      });
      const gearA = reopenedCreator.documentView.entities.find((e) => e.entityId === "gear-a");
      expect(gearA?.props.color).toBe("#3b82f6");
      expect(gearA?.props.roughness).toBe(0.84);
      const cam = reopenedCreator.documentView.entities.find((e) => e.entityId === "main-camera");
      expect(Number(cam?.props.zoom)).toBeGreaterThan(1);
    } finally {
      await host.closeProject().catch(() => {});
    }
  });

  it("re-verifies Harbor Post prompt, engine, and skeleton alignment BEFORE creating targetDir on disk", async () => {
    const root = await makeTempRoot("pm-r6a-harbor-reject-");
    const badCases = [
      { name: "harbor-wrong-engine", engineId: "phaser-2d", skeletonId: LOCAL_HARBOR_POST_SKELETON_ID, initialPrompt: "做个开小艇穿过浮标把信送到码头的游戏" },
      { name: "harbor-missing-prompt", engineId: "three-3d", skeletonId: LOCAL_HARBOR_POST_SKELETON_ID, initialPrompt: undefined },
      { name: "harbor-cross-clockwork-prompt", engineId: "three-3d", skeletonId: LOCAL_HARBOR_POST_SKELETON_ID, initialPrompt: "做个旋转齿轮打开机关盒的游戏" },
      { name: "clockwork-cross-harbor-prompt", engineId: "three-3d", skeletonId: LOCAL_RULE_PUZZLE_SKELETON_ID, initialPrompt: "做个开小艇穿过浮标把信送到码头的游戏" },
      { name: "harbor-negation", engineId: "three-3d", skeletonId: LOCAL_HARBOR_POST_SKELETON_ID, initialPrompt: "做个不要浮标的开小艇把信送到码头的游戏" },
      { name: "harbor-extra-scope", engineId: "three-3d", skeletonId: LOCAL_HARBOR_POST_SKELETON_ID, initialPrompt: "做个开小艇穿过浮标把信送到码头的游戏，还要 5 个关卡和多人联机" },
      { name: "harbor-wrong-style", engineId: "three-3d", skeletonId: LOCAL_HARBOR_POST_SKELETON_ID, initialPrompt: "做个开小艇穿过浮标把信送到码头的游戏；画风：温暖粘土。" },
      { name: "harbor-look-override", engineId: "three-3d", skeletonId: LOCAL_HARBOR_POST_SKELETON_ID, initialPrompt: "做个开小艇穿过浮标把信送到码头的游戏", lookPreset: "unbound-neon" },
      { name: "harbor-prepared-original", engineId: "three-3d", skeletonId: LOCAL_HARBOR_POST_SKELETON_ID, initialPrompt: "做个开小艇穿过浮标把信送到码头的游戏", preparedOriginal: { expandedPrompt: "Make it a multiplayer pirate battle" } },
    ] as const;

    for (const tc of badCases) {
      const targetDir = path.join(root, tc.name);
      await expect(
        initStudioProject({
          targetDir,
          name: tc.name,
          engineId: tc.engineId,
          skeletonId: tc.skeletonId,
          ...(tc.initialPrompt !== undefined ? { initialPrompt: tc.initialPrompt } : {}),
          ...("lookPreset" in tc ? { lookPreset: tc.lookPreset } : {}),
          ...("preparedOriginal" in tc ? { preparedOriginal: tc.preparedOriginal } : {}),
          playtestSuiteVersion: "test@1",
        }),
      ).rejects.toThrow();
      expect(await pathExists(targetDir), `Directory must NOT be created for rejected case "${tc.name}"`).toBe(false);
    }
  });

  it("cleans up a failed Harbor scaffold write and retries at the same path", async () => {
    const root = await makeTempRoot("pm-r6a-harbor-write-failure-");
    const templatesDir = path.join(root, "templates");
    const template = path.join(templatesDir, LOCAL_HARBOR_POST_SKELETON_ID);
    const original = fileURLToPath(new URL("../../engines/three-3d/templates/harbor-post-pilot", import.meta.url));
    await cp(original, template, { recursive: true });
    const bindingPath = path.join(template, "src/art-recipe.json");
    await rm(bindingPath);
    await mkdir(bindingPath);

    const targetDir = path.join(root, "harbor");
    const request = {
      targetDir,
      name: "港湾送信",
      skeletonId: LOCAL_HARBOR_POST_SKELETON_ID,
      initialPrompt: "做个开小艇穿过浮标把信送到码头的游戏",
      playtestSuiteVersion: "test@1",
    };
    await expect(initStudioProject({
      ...request, enginesOptions: { three: { templatesDir } },
    })).rejects.toThrow(/art-recipe\.json/);
    expect(await pathExists(targetDir)).toBe(false);

    const project = await initStudioProject(request);
    expect(project.project).toMatchObject({ engineId: "three-3d", skeletonId: LOCAL_HARBOR_POST_SKELETON_ID });
    expect(await pathExists(path.join(targetDir, ".pressmake", ".scaffold-tmp"))).toBe(false);
  });

  it("scaffolds and builds Harbor Post pilot offline with schema-valid metadata, zero external URLs, and full zero-key StudioHost lifecycle", async () => {
    const root = await makeTempRoot("pm-r6a-harbor-host-");
    const adapter = new Three3DEngineAdapter();
    const prompt = "做个开小艇穿过浮标把信送到码头的游戏";
    const scaffoldDir = path.join(root, "harbor-scaffold");

    const init = await initStudioProject({
      targetDir: scaffoldDir,
      name: "港湾送信",
      engineId: "three-3d",
      skeletonId: LOCAL_HARBOR_POST_SKELETON_ID,
      initialPrompt: prompt,
      playtestSuiteVersion: "test@1",
    });
    expect(init.project.engineId).toBe("three-3d");
    expect(init.project.skeletonId).toBe(LOCAL_HARBOR_POST_SKELETON_ID);

    const design = DesignConstraintsSchema.parse(
      JSON.parse(await readFile(path.join(scaffoldDir, "design-constraints.json"), "utf8")),
    );
    expect(design.creatorRequest).toBe(prompt);
    expect(design.experienceProbe?.metric).toEqual({ name: "departedBerth", equals: true });
    expect(design.regressionProbes?.[0]?.metric).toEqual({ name: "gate1Cleared", equals: true });
    expect(design.assetPlan?.every((item) => item.targetPath === "src/harbor-run.ts")).toBe(true);

    const editableDoc = PersistedEditableDocumentSchema.parse(
      JSON.parse(await readFile(path.join(scaffoldDir, "src/editable-document.json"), "utf8")),
    );
    expect(editableDoc.cameraEntityId).toBe("main-camera");
    expect(editableDoc.entities.map((e) => e.entityId)).toEqual([
      "boat-hull",
      "buoy-gate-1",
      "buoy-gate-2",
      "target-dock",
      "main-camera",
    ]);
    const camPropKeys = editableDoc.entities.find((e) => e.entityId === "main-camera")?.editableProps.map((p) => p.key);
    expect(camPropKeys).toEqual(["chaseDistance"]);

    const artRecipeRaw = JSON.parse(await readFile(path.join(scaffoldDir, "src/art-recipe.json"), "utf8"));
    expect(artRecipeRaw.family).toBe("kinetic-arcade-coastal");
    expect(artRecipeRaw.lightingRig.lighting).toBe("daylight");
    expect(artRecipeRaw.palette.skyZenith).toBe("#4c9be8");

    expect(GameConfigSchema.parse(JSON.parse(await readFile(path.join(scaffoldDir, "src/config.json"), "utf8"))).playtestMode).toBe("generic-interactive");
    expect(AssetsManifestSchema.parse(JSON.parse(await readFile(path.join(scaffoldDir, "src/assets.manifest.json"), "utf8"))).slots).toEqual([]);

    const outDir = path.join(root, "out-harbor");
    const buildRes = await adapter.validateAndBuild(scaffoldDir, outDir, {
      timeoutMs: 45_000,
      maxOutputBytes: 32 * 1024 * 1024,
    });
    expect(buildRes.validation.ok).toBe(true);
    expect(buildRes.artifact?.artifactDigestHex).toMatch(/^[0-9a-f]{64}$/);
    const builtHtml = await readFile(path.join(outDir, "index.html"), "utf8");
    const builtCss = await readFile(path.join(outDir, "assets/style.css"), "utf8");
    expect(builtHtml).toContain('id="pm-editable-document"');
    expect(builtHtml).not.toMatch(/https?:\/\//i);
    expect(builtCss).not.toMatch(/https?:\/\//i);

    const profile = adapter.playtestProfile(init.project);
    expect(profile.requiresWebGL).toBe(true);
    expect(profile.gameplayMode).toBe("generic-interactive");
    expect(profile.defaultSceneId).toBe("main");
    expect(profile.viewports.map((v) => v.id)).toEqual(["desktop", "mobile"]);

    // Full zero-key StudioHost lifecycle: plan -> create -> ensureV1Bootstrapped -> NL color & chaseDistance edits -> undo/redo -> reopen
    const hostDir = path.join(root, "harbor-host-proj");
    const { executor, runProfiles } = createFakePassingPlaytest();
    const host = new StudioHost({ playtest: executor });
    try {
      const plan = host.planFastFirstPlayable({ prompt });
      expect(plan.localPlayable).toMatchObject({
        eligible: true,
        engineId: "three-3d",
        skeletonId: LOCAL_HARBOR_POST_SKELETON_ID,
        presetId: "harbor-delivery",
        artRecipeFamily: "kinetic-arcade-coastal",
      });

      const created = await host.createProject({
        targetDir: hostDir,
        name: plan.localPlayable!.title,
        engineId: "three-3d",
        skeletonId: LOCAL_HARBOR_POST_SKELETON_ID,
        initialPrompt: prompt,
        autoBootstrapV1: false,
      });
      expect(created.pointers.previewRev).toBeNull();
      expect(created.constraints?.creatorRequest).toBe(prompt);

      const v1Res = await host.ensureV1Bootstrapped({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      });
      expect(v1Res?.committed).toBe(true);
      expect(v1Res?.revision?.revision).toBe(1);
      expect(runProfiles).toHaveLength(1);
      expect(runProfiles[0]?.requiresWebGL).toBe(true);
      expect(runProfiles[0]?.experienceProbe?.metric).toEqual({ name: "departedBerth", equals: true });
      expect(runProfiles[0]?.regressionProbes?.[0]?.metric).toEqual({ name: "gate1Cleared", equals: true });

      // Duplicate ensureV1Bootstrapped is a no-op
      expect(
        await host.ensureV1Bootstrapped({
          projectId: created.project.projectId,
          projectSessionId: created.projectSessionId,
        }),
      ).toBeNull();
      expect(runProfiles).toHaveLength(1);

      // Baseline 2nd-sentence NL edit #1: normalized pronoun ("改成蓝色" with selected boat-hull) & named ("把小艇改成蓝色")
      const colorResolution = await host.resolveDeclaredNaturalLanguageEdit({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        selectedEntityId: "boat-hull",
        text: "改成蓝色",
      });
      expect(colorResolution.kind).toBe("edit_command");
      if (colorResolution.kind === "edit_command") {
        expect(colorResolution.command.target).toEqual({ kind: "material", entityId: "boat-hull" });
        expect(colorResolution.command.patch.color).toBe("#3b82f6");
        const colorAck = await host.dispatchEditCommand({
          projectId: created.project.projectId,
          projectSessionId: created.projectSessionId,
          command: colorResolution.command,
        });
        expect(colorAck.result.status).toBe("accepted");
      }
      const namedColorResolution = await host.resolveDeclaredNaturalLanguageEdit({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        text: "把小艇改成蓝色",
      });
      expect(namedColorResolution.kind).toBe("edit_command");

      // Baseline 2nd-sentence NL edit #2: "把镜头拉远一点" on main-camera chaseDistance (9.5 -> 11)
      const camResolution = await host.resolveDeclaredNaturalLanguageEdit({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        text: "把镜头拉远一点",
      });
      expect(camResolution.kind).toBe("edit_command");
      if (camResolution.kind === "edit_command") {
        expect(camResolution.command.target).toEqual({ kind: "camera", entityId: "main-camera" });
        expect(Number(camResolution.command.patch.chaseDistance)).toBeGreaterThan(9.5);
        const camAck = await host.dispatchEditCommand({
          projectId: created.project.projectId,
          projectSessionId: created.projectSessionId,
          command: camResolution.command,
        });
        expect(camAck.result.status).toBe("accepted");
      }

      // Undo + Redo
      const undone = await host.undoEditCommand({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      });
      expect(undone.result.status).toBe("accepted");
      const afterUndo = await host.getCreatorSessionState({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      });
      expect(afterUndo.documentView.entities.find((e) => e.entityId === "main-camera")?.props.chaseDistance).toBe(9.5);

      const redone = await host.redoEditCommand({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      });
      expect(redone.result.status).toBe("accepted");

      // Close & cold-reopen offline -> v1 + creatorRequest + edited hull color & chaseDistance survive!
      await host.closeProject();
      const reopened = await host.openProject({ projectDir: hostDir, autoBootstrapV1: false });
      expect(reopened.pointers.previewRev).toBe(1);
      expect(reopened.constraints?.creatorRequest).toBe(prompt);
      const reopenedCreator = await host.getCreatorSessionState({
        projectId: reopened.project.projectId,
        projectSessionId: reopened.projectSessionId,
      });
      expect(reopenedCreator.documentView.entities.find((e) => e.entityId === "boat-hull")?.props.color).toBe("#3b82f6");
      expect(
        Number(reopenedCreator.documentView.entities.find((e) => e.entityId === "main-camera")?.props.chaseDistance),
      ).toBeGreaterThan(9.5);
    } finally {
      await host.closeProject().catch(() => {});
    }
  });
});
