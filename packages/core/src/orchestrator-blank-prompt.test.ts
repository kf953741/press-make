import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  formatLookSpecPromptBlock,
  getLookSpecForPreset,
  getRecommendedArtKitMaterializeIds,
  resolveLookSpecForPrompt,
  type ProjectMeta,
} from "@pressmake/protocol";
import { buildSystemPrompt } from "./orchestrator.js";
import { listAvailableSkills, resolveInvokedSkills } from "./skills.js";

function makeProject(overrides: Partial<ProjectMeta>): ProjectMeta {
  return {
    projectId: "proj-test-1",
    name: "Test Project",
    engineId: "three-3d",
    skeletonId: "blank",
    archetypeId: "custom-3d-runtime",
    servingProfile: "standard-static",
    createdAt: "2026-12-02T12:00:00.000Z",
    ...overrides,
  };
}

describe("Fresh Three.js blank turn prompt guidance & LookSpec wiring", () => {
  it("keeps a project's requested 3D art medium and lighting on a non-visual edit", () => {
    const result = resolveInvokedSkills("Adjust the interaction cooldown", [], makeProject({
      lookPreset: "standard-pbr",
      sceneAuditPolicy: { artMedium: "paper", lighting: "nocturnal", setting: "land" },
    }));
    expect(result.block).toContain('preset="standard-pbr" ibl="night-city"');
    expect(result.block).toContain('artMedium="paper"');
    expect(result.block).toContain("layered cut edges");

    const daylightEdit = resolveInvokedSkills("Add a small origami prop and moonlight icon on the HUD", [], makeProject({
      lookPreset: "standard-pbr",
      worldTheme: "daylight-general",
      sceneAuditPolicy: { lighting: "daylight", setting: "land" },
    }));
    expect(daylightEdit.block).toContain('preset="standard-pbr" ibl="alpine-day"');
    expect(daylightEdit.block).not.toContain('artMedium="paper"');
  });
  it("injects Phase 4 Three.js world-craft guidance into fresh Three.js blank turns while preserving original blank & ExperienceProbe instructions", () => {
    const prompt = buildSystemPrompt(
      makeProject({ engineId: "three-3d", skeletonId: "blank", name: "Amalfi Sunset Drift" }),
      "## Versioned Design Constraints (Amalfi Sunset Drift)",
    );

    // Phase 4 composable runtime modules
    expect(prompt).toContain("createWorldPresentation");
    expect(prompt).toContain("createTerrainSurface");
    expect(prompt).toContain("createPathSurface");
    expect(prompt).toContain("createKitbashDressing");
    expect(prompt).toContain("createWindowFacadeMaterial");
    expect(prompt).toContain("createHeroPresentation");
    expect(prompt).toContain("createFollowCamera3C");
    expect(prompt).not.toContain("KartDriftController");
    expect(prompt).toContain("createSignatureEffects");
    expect(prompt).toContain("createThreeGameShell");
    expect(prompt).toContain("createActorAnimationGraph");
    expect(prompt).toContain("createThirdPersonOrbitCamera");
    expect(prompt).toContain("createTopDownCamera");
    expect(prompt).not.toContain("Lock 30s core loop");

    // Exact offline art-kit IDs and unified tool surface defaults.
    expect(prompt).toContain('pressmake_asset (action: "materialize_art_kit")');
    expect(prompt).toContain("hdri/golden-coast");
    expect(prompt).toContain("pbr/asphalt/diff");
    expect(prompt).toContain("models/coastal_kit");
    expect(prompt).toContain("hdri/night-city");
    expect(prompt).toContain("models/city_kit");
    expect(prompt).toContain('pressmake_asset (action: "generate_3d_model")');
    expect(prompt).toContain('pressmake_asset (action: "process_3d_actor")');
    expect(prompt).toContain("actual mesh and articulation");

    // Anti-slop bans
    expect(prompt).toContain("SHADOWLESS_SUNLIT_WORLD");
    expect(prompt).toContain("UNLIT_WORLD_MATERIALS");
    expect(prompt).toContain("PRIMITIVE_DRESSING_SPAM");
    expect(prompt).toContain("MeshBasicMaterial");
    expect(prompt).toContain("IcosahedronGeometry");

    // Original ca9e057 blank brief & ExperienceProbe instructions preserved 100%
    expect(prompt).toContain("Develop an original game around the creator's idea.");
    expect(prompt).toContain("one polished, replayable slice");
    expect(prompt).toContain("Explicit creator requirements and approved plans");
    expect(prompt).toContain("Write design-constraints.json.experienceProbe");
    expect(prompt).toContain("Assert its player-visible consequence");
    expect(prompt).toContain('Call pressmake_verify (action: "playtest_candidate") with both viewports after the core action works');
    expect(prompt).toContain("3D asset production:");
    expect(prompt).toContain("## Versioned Design Constraints (Amalfi Sunset Drift)");

    // Explicit legacy toolSurface override stays supported for legacy callers/tests.
    const legacyPrompt = buildSystemPrompt(
      makeProject({ engineId: "three-3d", skeletonId: "blank", name: "Amalfi Sunset Drift" }),
      "## Versioned Design Constraints (Amalfi Sunset Drift)",
      [],
      { toolSurface: "legacy" },
    );
    expect(legacyPrompt).toContain("pressmake_materialize_art_kit");
    expect(legacyPrompt).toContain("pressmake_generate_3d_model");
    expect(legacyPrompt).toContain("pressmake_process_3d_actor");
    expect(legacyPrompt).toContain("Call pressmake_playtest_candidate with both viewports after the core action works");
  });

  it.each([
    ["phaser-2d", "custom-2d-runtime", "Pocket Pixel Bakery"],
    ["godot-4", "godot-puzzle-3d", "Vault Clockwork 3D puzzle room"],
  ])("assembles %s blank prompts with injected skills and no Three.js recipe", async (engineId, archetypeId, name) => {
    const project = makeProject({ engineId, archetypeId, name });
    const skills = await listAvailableSkills({
      engineId,
      engineSkillsDir: fileURLToPath(new URL(`../../engines/${engineId}/skills/`, import.meta.url)),
      studioSkillsDir: fileURLToPath(new URL("../../agent/skills/", import.meta.url)),
    });
    const engineSkill = engineId === "godot-4" ? "godot-4-creator" : "phaser-2d";
    const invoked = resolveInvokedSkills(`${name} $visual-juice-vfx $${engineSkill}`, skills, project);
    const prompt = buildSystemPrompt(project, `## Versioned Design Constraints (${name})`, [invoked.block]);
    expect(prompt).toContain("Develop an original game around the creator's idea.");
    expect(prompt).toContain("design-constraints.json.experienceProbe");
    expect(prompt).toContain("### $visual-juice-vfx");
    expect(prompt).toContain(`### $${engineSkill}`);
    expect(prompt).toContain("Inspect the action frame");
    expect(prompt).not.toMatch(/@pressmake\/three-runtime|three\.js|createWorldPresentation|createHeroPresentation|createSignatureEffects|createFollowCamera3C|createLayeredAudioEngine|createHumanoidPoseController|createAtmosphericSkyRig|createSurfaceTrailSystem/i);
    if (engineId === "godot-4") {
      expect(prompt).toContain("__PRESSMAKE_GODOT__");
      expect(prompt).toContain('preset="godot-forward-plus"');
      expect(prompt).toContain("### $3d-asset-pipeline");
    } else {
      expect(prompt).not.toContain("3D asset production:");
      expect(prompt).toContain("2D asset production:");
      expect(prompt).toContain('pressmake_asset (action: "process_image")');
      expect(prompt).toContain("normalize_frames");
      expect(prompt).toContain("make_tileable");
      expect(prompt).toContain("derive_pbr");
      expect(prompt).toContain("AudioDirector");
      expect(prompt).toContain("Juice2D");
      expect(prompt).toContain("createStageDirectEditBridge");
    }
  });

  it("injects 2D image workflow onto 2D Godot templates without leaking Three.js or browser SDK symbols", () => {
    const prompt = buildSystemPrompt(
      makeProject({ engineId: "godot-4", skeletonId: "lantern-hopper", archetypeId: "godot-action-2d", name: "Lantern Hopper" }),
      "## Constraints",
    );
    expect(prompt).toContain("2D asset production:");
    expect(prompt).toContain("normalize_frames");
    expect(prompt).toContain("make_tileable");
    expect(prompt).toContain("derive_pbr");
    expect(prompt).not.toMatch(/@pressmake\/three-runtime|@pressmake\/game-sdk|AudioDirector|Juice2D|createStageDirectEditBridge/);
  });

  it("preserves template Three.js runtime guidance on non-blank Three.js skeletons without blankGuidance", () => {
    const templatePrompt = buildSystemPrompt(
      makeProject({
        engineId: "three-3d",
        skeletonId: "sand-kite-rescue",
        archetypeId: "sand-kite-rescue",
      }),
      "## Constraints",
    );
    expect(templatePrompt).toContain("High-Craft 3D Runtime & Studio Production Pipeline");
    expect(templatePrompt).toContain("createWorldPresentation");
    expect(templatePrompt).toContain("SlopeGlideController");
    expect(templatePrompt).not.toContain("Develop an original game around the creator's idea.");
  });

  it("formats <pressmake-look-spec> with Phase 4 runtime modules and verified offline art-kit manifest IDs", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const manifestPath = path.resolve(here, "../assets/art-kit/manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      entries: Array<{ id: string }>;
    };
    const validIds = new Set(manifest.entries.map((entry) => entry.id));

    const coastalSpec = resolveLookSpecForPrompt("3D Mediterranean sunset coastal drift rally", "three-3d");
    const coastalBlock = formatLookSpecPromptBlock(coastalSpec);
    expect(coastalBlock).toContain("@pressmake/three-runtime/world-presentation");
    expect(coastalBlock).toContain("@pressmake/three-runtime/terrain-surface");
    expect(coastalBlock).toContain("@pressmake/three-runtime/path-surface");
    expect(coastalBlock).toContain("@pressmake/three-runtime/facade-material");
    expect(coastalBlock).toContain("@pressmake/three-runtime/hero-presentation");
    expect(coastalBlock).toContain('pressmake_asset (action: "materialize_art_kit")');
    expect(coastalBlock).not.toContain("pressmake_materialize_art_kit");
    expect(coastalBlock).toContain("hdri/golden-coast");
    expect(coastalBlock).toContain("pbr/asphalt/diff");
    expect(coastalBlock).toContain("pbr/limestone/diff");
    expect(coastalBlock).toContain("models/coastal_kit");

    const neonSpec = resolveLookSpecForPrompt("Midnight rainy neon street drift racer", "three-3d");
    const neonBlock = formatLookSpecPromptBlock(neonSpec);
    expect(neonBlock).toContain("@pressmake/three-runtime/world-presentation");
    expect(neonBlock).toContain("@pressmake/three-runtime/facade-material");
    expect(neonBlock).toContain("hdri/night-city");
    expect(neonBlock).toContain("pbr/asphalt/diff");
    expect(neonBlock).toContain("pbr/dark_metal/diff");
    expect(neonBlock).toContain("models/city_kit");

    const godotSpec = getLookSpecForPreset("godot-forward-plus");
    const godotBlock = formatLookSpecPromptBlock(godotSpec);
    expect(godotBlock).not.toContain("@pressmake/three-runtime/");
    expect(godotBlock).toContain('pressmake_asset (action: "materialize_art_kit")');
    expect(godotBlock).not.toContain("pressmake_materialize_art_kit");

    const kartSpec = resolveLookSpecForPrompt("我想要一个类似跑跑卡丁车一样的游戏", "three-3d");
    const kartBlock = formatLookSpecPromptBlock(kartSpec);
    expect(kartBlock).toContain("@pressmake/three-runtime/kart-drift-physics");
    expect(kartBlock).toContain("hdri/alpine-day");
    expect(kartBlock).not.toContain("models/coastal_kit");

    // Every emitted art-kit ID across ALL presets & themes must exist in manifest.json!
    for (const spec of [
      coastalSpec,
      kartSpec,
      resolveLookSpecForPrompt("3D alpine snow ridge downhill", "three-3d"),
      resolveLookSpecForPrompt("3D clay pottery on a wheel", "three-3d"),
      neonSpec,
      getLookSpecForPreset("standard-pbr"),
      resolveLookSpecForPrompt("3D cinematic realism service bay of concrete and weathered steel", "three-3d"),
      godotSpec,
      getLookSpecForPreset("godot-forward-plus", { iblPreset: "night-city" }),
    ]) {
      const ids = getRecommendedArtKitMaterializeIds(spec);
      expect(ids.length).toBeGreaterThanOrEqual(1);
      for (const id of ids) {
        expect(validIds.has(id), `Expected manifest.json to contain art-kit ID ${id}`).toBe(true);
      }
    }
  });
});
