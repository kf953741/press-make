import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalCasStore, encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import { PlaytestEvidenceSchema, isIgnoredSourceEntry } from "@pressmake/protocol";
import { StudioHost } from "./host.js";
import {
  isHarmlessGodotProjectMetadataOnlyDiff,
  isPureGodotEditorSideEffect,
} from "./godot-editor-noise.js";

const BASELINE_PROJECT_GODOT = `; Engine configuration file.
; Press Make Godot 4.3+ Compatibility 3D Web-Ready Template

config_version=5

[application]

config/name="Puzzle Room 3D"
run/main_scene="res://main.tscn"
config/features=PackedStringArray("4.3", "GL Compatibility")
config/icon="res://icon.svg"

[display]

window/size/viewport_width=1280
window/size/viewport_height=720
window/stretch/mode="canvas_items"

[rendering]

renderer/rendering_method="gl_compatibility"
renderer/rendering_method.mobile="gl_compatibility"
`;

const GODOT_4_7_AUTO_UPGRADED_PROJECT_GODOT = `; Engine configuration file.
; It's best edited using the editor UI and not directly,
; since the parameters that go here are not all obvious.
;
; Format:
;   [section] ; section goes between []
;   param=value ; assign values to parameters

config_version=5

[animation]

compatibility/default_parent_skeleton_in_mesh_instance_3d=true

[application]

config/name="Puzzle Room 3D"
run/main_scene="res://main.tscn"
config/features=PackedStringArray("4.7", "GL Compatibility")
config/icon="res://icon.svg"

[display]

window/size/viewport_width=1280
window/size/viewport_height=720
window/stretch/mode="canvas_items"

[rendering]

renderer/rendering_method="gl_compatibility"
renderer/rendering_method.mobile="gl_compatibility"
`;

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("godot-editor-noise — harmless Godot 4.x editor open side-effects", () => {
  it("accepts Godot 4.7 auto-upgrade of project.godot + .import + .uid sidecars", async () => {
    expect(
      isHarmlessGodotProjectMetadataOnlyDiff(
        BASELINE_PROJECT_GODOT,
        GODOT_4_7_AUTO_UPGRADED_PROJECT_GODOT,
      ),
    ).toBe(true);

    const root = await mkdtemp(path.join(os.tmpdir(), "pm-godot-noise-"));
    tempDirs.push(root);
    const ws = path.join(root, "ws");
    const cas = path.join(root, "cas");
    await mkdir(path.join(ws, "assets"), { recursive: true });
    await mkdir(path.join(ws, "scripts"), { recursive: true });
    await writeFile(path.join(ws, "project.godot"), BASELINE_PROJECT_GODOT, "utf8");
    await writeFile(path.join(ws, "icon.svg"), "<svg/>", "utf8");
    await writeFile(path.join(ws, "assets", "hero-cube.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(path.join(ws, "scripts", "main.gd"), "extends Node3D\n", "utf8");

    const store = new LocalCasStore(cas);
    await store.init();
    const snap = await store.snapshotSource(ws);
    const baseline = await store.openSourceSnapshot(snap.sourceRev);

    // Simulate opening in Godot 4.7 Editor without user editing anything:
    await writeFile(path.join(ws, "project.godot"), GODOT_4_7_AUTO_UPGRADED_PROJECT_GODOT, "utf8");
    await writeFile(path.join(ws, "icon.svg.import"), "[remap]\nimporter=\"texture\"\n", "utf8");
    await writeFile(path.join(ws, "assets", "hero-cube.png.import"), "[remap]\nimporter=\"texture\"\n", "utf8");
    await writeFile(path.join(ws, "scripts", "main.gd.uid"), "uid://abc123def456\n", "utf8");
    await writeFile(path.join(ws, ".DS_Store"), "finder-junk", "utf8");

    expect(await isPureGodotEditorSideEffect(ws, baseline)).toBe(true);
  });

  it("rejects any real user edit to project.godot, scripts, orphan .import/.uid, deletions, or symlinks", async () => {
    const editedName = BASELINE_PROJECT_GODOT.replace('config/name="Puzzle Room 3D"', 'config/name="My Custom Game"');
    expect(isHarmlessGodotProjectMetadataOnlyDiff(BASELINE_PROJECT_GODOT, editedName)).toBe(false);

    const editedRenderer = BASELINE_PROJECT_GODOT.replace('"gl_compatibility"', '"forward_plus"');
    expect(isHarmlessGodotProjectMetadataOnlyDiff(BASELINE_PROJECT_GODOT, editedRenderer)).toBe(false);

    const addedAutoload = `${BASELINE_PROJECT_GODOT}\n[autoload]\nGame="*res://scripts/game.gd"\n`;
    expect(isHarmlessGodotProjectMetadataOnlyDiff(BASELINE_PROJECT_GODOT, addedAutoload)).toBe(false);

    const root = await mkdtemp(path.join(os.tmpdir(), "pm-godot-noise-neg-"));
    tempDirs.push(root);
    const ws = path.join(root, "ws");
    const cas = path.join(root, "cas");
    await mkdir(path.join(ws, "scripts"), { recursive: true });
    await writeFile(path.join(ws, "project.godot"), BASELINE_PROJECT_GODOT, "utf8");
    await writeFile(path.join(ws, "scripts", "main.gd"), "extends Node3D\n", "utf8");

    const store = new LocalCasStore(cas);
    await store.init();
    const snap = await store.snapshotSource(ws);
    const baseline = await store.openSourceSnapshot(snap.sourceRev);

    // 1. Real script edit MUST NOT be treated as harmless noise
    await writeFile(path.join(ws, "scripts", "main.gd"), "extends Node3D\nvar speed = 9\n", "utf8");
    expect(await isPureGodotEditorSideEffect(ws, baseline)).toBe(false);
    await writeFile(path.join(ws, "scripts", "main.gd"), "extends Node3D\n", "utf8");

    // 2. Orphan .uid with no matching sibling MUST return false
    await writeFile(path.join(ws, "scripts", "ghost.gd.uid"), "uid://orphan999\n", "utf8");
    expect(await isPureGodotEditorSideEffect(ws, baseline)).toBe(false);
    await rm(path.join(ws, "scripts", "ghost.gd.uid"));

    // 3. Symlink .uid MUST return false
    const outside = path.join(root, "outside.txt");
    await writeFile(outside, "uid://evil123\n", "utf8");
    await symlink(outside, path.join(ws, "scripts", "main.gd.uid"));
    expect(await isPureGodotEditorSideEffect(ws, baseline)).toBe(false);
  });

  it("ignores OS Finder/Explorer junk (.DS_Store, Thumbs.db, desktop.ini) and supports one-click adopt & restore in StudioHost", async () => {
    expect(isIgnoredSourceEntry(".DS_Store", 0)).toBe(true);
    expect(isIgnoredSourceEntry(".DS_Store", 2)).toBe(true);
    expect(isIgnoredSourceEntry("Thumbs.db", 1)).toBe(true);
    expect(isIgnoredSourceEntry("desktop.ini", 1)).toBe(true);

    const root = await mkdtemp(path.join(os.tmpdir(), "pm-ext-resolve-"));
    tempDirs.push(root);
    const projectDir = path.join(root, "game");

    const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([14, 165, 233, 255]) });
    const passPlaytest: PlaytestExecutor = {
      suiteVersion: "1.0.0",
      async run(params) {
        const frameDir = path.join(params.evidenceOutputDir, "frames");
        await mkdir(frameDir, { recursive: true });
        const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
        await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
        return PlaytestEvidenceSchema.parse({
          evidenceId: `ev-ext-${Math.random().toString(36).slice(2)}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: "1.0.0",
          seed: params.seed,
          startSceneId: params.startSceneId,
          gameplayMode: params.profile.gameplayMode ?? "action",
          hookDetected: true,
          smokePromotionAuthorized: false,
          verificationLevel: "gameplay_verified",
          promotable: true,
          environments: params.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136.0.0.0",
            gpuBackend: "angle-metal",
            renderMode: "hardware",
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
          })),
          assertions: params.profile.viewports.flatMap((vp) =>
            params.profile.mandatoryAssertions.map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              screenshotPath: frameFor(vp.id),
            })),
          ),
          contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 12,
          createdAt: new Date().toISOString(),
        });
      },
    };

    const host = new StudioHost({ playtest: passPlaytest });
    try {
      const created = await host.createProject({
        name: "Resolve Test",
        targetDir: projectDir,
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const v1 = await host.ensureV1Bootstrapped({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      });
      expect(v1?.committed).toBe(true);
      const stateV1 = await host.getProjectState();

      // 1. OS Finder .DS_Store MUST NOT trigger external conflict on tuning save!
      await writeFile(path.join(projectDir, ".DS_Store"), "mac-finder-junk", "utf8");
      const tuneWithDsStore = await host.submitTuningSave({
        projectId: stateV1.project.projectId,
        projectSessionId: stateV1.projectSessionId,
        expectedRevision: 1,
        expectedCasVersion: stateV1.pointers.casVersion,
        tuningPatch: { turnRate: 3.4 },
      });
      expect(tuneWithDsStore.committed).toBe(true);
      expect(tuneWithDsStore.revision?.revision).toBe(2);

      // 2. Real external edit MUST still block tuning save (zero silent data loss!)
      const stateV2 = await host.getProjectState();
      const mainPath = path.join(projectDir, "src", "main.ts");
      const beforeMain = await readFile(mainPath, "utf8");
      const editedMain = `${beforeMain}\n// creator external edit\n`;
      await writeFile(mainPath, editedMain, "utf8");

      const blocked = await host.submitTuningSave({
        projectId: stateV2.project.projectId,
        projectSessionId: stateV2.projectSessionId,
        expectedRevision: 2,
        expectedCasVersion: stateV2.pointers.casVersion,
        tuningPatch: { turnRate: 3.6 },
      });
      expect(blocked.committed).toBe(false);
      expect(blocked.errorCode).toBe("MANUAL_EDIT_CONFLICT");
      expect(await readFile(mainPath, "utf8")).toBe(editedMain);

      // 3. One-click ADOPT commits verified v3 preserving the external edit!
      const adopted = await host.resolveExternalWorkspaceChanges({
        projectId: stateV2.project.projectId,
        projectSessionId: stateV2.projectSessionId,
        expectedCasVersion: stateV2.pointers.casVersion,
        mode: "adopt",
      });
      expect(adopted.ok).toBe(true);
      expect(adopted.mode).toBe("adopt");
      expect(adopted.revision).toBe(3);
      expect(await readFile(mainPath, "utf8")).toBe(editedMain);

      // 4. Another external edit + one-click RESTORE retains backup AND restores clean v3!
      const stateV3 = await host.getProjectState();
      const extraEdit = `${editedMain}\n// discardable edit\n`;
      await writeFile(mainPath, extraEdit, "utf8");

      const restored = await host.resolveExternalWorkspaceChanges({
        projectId: stateV3.project.projectId,
        projectSessionId: stateV3.projectSessionId,
        expectedCasVersion: stateV3.pointers.casVersion,
        mode: "restore",
      });
      expect(restored.ok).toBe(true);
      expect(restored.mode).toBe("restore");
      expect(restored.backupDir).toBeTruthy();
      expect(await readFile(mainPath, "utf8")).toBe(editedMain);
      // Backup preserved the displaced file!
      expect(await readFile(path.join(projectDir, restored.backupDir!, "src", "main.ts"), "utf8")).toBe(extraEdit);
    } finally {
      await host.closeProject().catch(() => {});
    }
  });
});
