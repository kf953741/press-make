import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
import { LOCAL_RULE_PUZZLE_SKELETON_ID } from "./director/fast-first-playable-director.js";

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
});
