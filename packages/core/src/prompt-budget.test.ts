import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectMeta } from "@pressmake/protocol";
import {
  CREATOR_REPORTING_PROMPT_BLOCK,
  buildCreatorReportingPromptBlock,
  buildSystemPrompt,
  resolvePromptToolSurface,
} from "./prompt-budget.js";
import { listAvailableSkills, resolveInvokedSkills } from "./skills.js";

function makeProject(overrides: Partial<ProjectMeta> = {}): ProjectMeta {
  return {
    projectId: "proj-budget-1",
    name: "Sunlit Drift 3D",
    engineId: "three-3d",
    skeletonId: "blank",
    archetypeId: "custom-3d-runtime",
    servingProfile: "standard-static",
    createdAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  };
}

const savedToolSurfaceEnv = process.env.PRESSMAKE_TOOL_SURFACE;

afterEach(() => {
  if (savedToolSurfaceEnv === undefined) {
    delete process.env.PRESSMAKE_TOOL_SURFACE;
  } else {
    process.env.PRESSMAKE_TOOL_SURFACE = savedToolSurfaceEnv;
  }
});

describe("prompt-budget — KV-cache layering, turnKind scoping & unified tool surface default", () => {
  it("defaults resolvePromptToolSurface() to unified while preserving explicit and env legacy overrides", () => {
    delete process.env.PRESSMAKE_TOOL_SURFACE;
    expect(resolvePromptToolSurface()).toBe("unified");
    expect(resolvePromptToolSurface("unified")).toBe("unified");
    expect(resolvePromptToolSurface("legacy")).toBe("legacy");

    process.env.PRESSMAKE_TOOL_SURFACE = "legacy";
    expect(resolvePromptToolSurface()).toBe("legacy");
    expect(resolvePromptToolSurface("unified")).toBe("unified");

    process.env.PRESSMAKE_TOOL_SURFACE = "unified";
    expect(resolvePromptToolSurface()).toBe("unified");
    expect(resolvePromptToolSurface("legacy")).toBe("legacy");
  });

  it("orders assembled system prompt into 3 KV-cache-friendly layers with byte-identical Layer 1 prefix across turns", () => {
    const project = makeProject({
      sceneAuditPolicy: { lighting: "daylight", setting: "land" },
    });
    const skillBlock = "## Project Craft Skills\n### $three-3d-creator (three-3d-creator · engine)\nKeep 60 Hz sim.";
    const constraints = "## Versioned Design Constraints (Sunlit Drift 3D)\nCore Loop: Drift and boost.";
    const dynamicHint = "Pending media receipt: op-123";

    const createPrompt = buildSystemPrompt(project, constraints, [skillBlock, dynamicHint], { turnKind: "create" });
    const editPrompt = buildSystemPrompt(project, constraints, [skillBlock, dynamicHint], { turnKind: "edit" });
    const repairPrompt = buildSystemPrompt(project, constraints, [skillBlock, dynamicHint], { turnKind: "repair" });

    // Layer 1 (stable safety/contract prefix) comes first and is byte-identical across create/edit/repair.
    const layer1End = createPrompt.indexOf("\n\n");
    expect(layer1End).toBeGreaterThan(200);
    const layer1Prefix = createPrompt.slice(0, layer1End);
    expect(editPrompt.startsWith(layer1Prefix)).toBe(true);
    expect(repairPrompt.startsWith(layer1Prefix)).toBe(true);
    expect(layer1Prefix).toContain("Preserve fixed-timestep simulation determinism");
    expect(layer1Prefix).toContain("Preserve customInstructions, artDirection, lockedRules");

    // Layer 2 (engine + skill guidance) appears BEFORE Layer 3 (dynamic constraints + dynamic extra hints).
    for (const assembled of [createPrompt, editPrompt, repairPrompt]) {
      const idxLayer1 = assembled.indexOf("Use ONLY the provided workspace tools");
      const idxSkills = assembled.indexOf("## Project Craft Skills");
      const idxConstraints = assembled.indexOf("## Versioned Design Constraints");
      const idxDynamic = assembled.indexOf("Pending media receipt: op-123");
      expect(idxLayer1).toBeGreaterThanOrEqual(0);
      expect(idxSkills).toBeGreaterThan(idxLayer1);
      expect(idxConstraints).toBeGreaterThan(idxSkills);
      expect(idxDynamic).toBeGreaterThan(idxConstraints);
    }
  });

  it("emits crisp edit-mode invariants on edit/repair turns instead of repeating initial creation scaffolding", () => {
    const project = makeProject();
    const createPrompt = buildSystemPrompt(project, "## Constraints", [], { turnKind: "create" });
    const editPrompt = buildSystemPrompt(project, "## Constraints", [], { turnKind: "edit" });
    const repairPrompt = buildSystemPrompt(project, "## Constraints", [], { turnKind: "repair" });

    expect(createPrompt).toContain("Develop an original game around the creator's idea.");
    expect(createPrompt).toContain("First-2-seconds opening shot & live world menu");

    for (const followUp of [editPrompt, repairPrompt]) {
      expect(followUp).toContain("Edit-mode invariants");
      expect(followUp).toContain("lockedRules");
      expect(followUp).toContain("regressionProbes");
      expect(followUp).toContain('pressmake_verify (action: "playtest_candidate")');
      expect(followUp).not.toContain("Develop an original game around the creator's idea.");
      expect(followUp).not.toContain("First-2-seconds opening shot & live world menu");
      expect(followUp.length).toBeLessThan(createPrompt.length * 0.55);
    }
  });

  it.each([
    ["three-3d", "skyward-drift", "Three.js 3D template edit invariants"],
    ["phaser-2d", "sunlit-cove", "Phaser 2D edit invariants"],
    ["godot-4", "puzzle-room-3d", "JavaScriptBridge.get_interface('__PRESSMAKE_GODOT__')"],
  ])("keeps %s template follow-ups in place and bound to their runtime contracts", (engineId, skeletonId, invariant) => {
    const project = makeProject({ engineId, skeletonId });
    for (const turnKind of ["edit", "repair"] as const) {
      const prompt = buildSystemPrompt(project, "Stored rules", [], { turnKind, toolSurface: "unified" });
      expect(prompt).toContain(invariant);
      expect(prompt).toContain("Preserve approved plan scope");
      expect(prompt).toContain("lockedRules");
      expect(prompt).toContain("directorSpec.verificationChecklist");
      expect(prompt).toContain('pressmake_verify (action: "playtest_candidate")');
      expect(prompt).not.toContain("Develop an original game");
    }
  });

  it("meets quantitative Wave-1 Lane-B prompt budget reductions across 3D create, 3D edit, and 2D template edit with zero silent truncation", async () => {
    const studioSkillsDir = fileURLToPath(new URL("../../agent/skills/", import.meta.url));
    const threeSkills = await listAvailableSkills({
      studioSkillsDir,
      engineSkillsDir: fileURLToPath(new URL("../../engines/three-3d/skills/", import.meta.url)),
      engineId: "three-3d",
    });
    const phaserSkills = await listAvailableSkills({
      studioSkillsDir,
      engineSkillsDir: fileURLToPath(new URL("../../engines/phaser-2d/skills/", import.meta.url)),
      engineId: "phaser-2d",
    });

    const threeBlank = makeProject();
    const threeCreateInvoked = resolveInvokedSkills(
      "Build a 3D stylized cartoon kart racing game with sunlit coastal curves, turbo boost pads, drift sparks, and rivals",
      threeSkills,
      threeBlank,
      { turnKind: "create" },
    );
    const threeCreateSys = buildSystemPrompt(
      threeBlank,
      "## Versioned Design Constraints (Sunlit Drift 3D)",
      [threeCreateInvoked.block],
      { turnKind: "create" },
    );
    expect(threeCreateInvoked.promptMeta.truncated).toBe(false);
    expect(threeCreateInvoked.promptMeta.attachedReferences.every((r) => !r.truncated)).toBe(true);
    // >= 35% reduction vs 61,599 BEFORE baseline (<= 40,039 chars)
    expect(threeCreateSys.length).toBeLessThanOrEqual(40_039);

    const threeEditInvoked = resolveInvokedSkills(
      "Fix the puzzle tile rotation bug where clicking the corner prism increments score twice",
      threeSkills,
      threeBlank,
      { turnKind: "edit" },
    );
    const threeEditSys = buildSystemPrompt(
      threeBlank,
      "## Versioned Design Constraints (Sunlit Drift 3D)",
      [threeEditInvoked.block],
      { turnKind: "edit" },
    );
    expect(threeEditInvoked.promptMeta.truncated).toBe(false);
    // >= 55% reduction vs 56,193 BEFORE baseline (<= 25,286 chars)
    expect(threeEditSys.length).toBeLessThanOrEqual(25_286);

    const phaserTemplate = makeProject({
      projectId: "proj-budget-2d",
      name: "Sunlit Cove",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      archetypeId: "arcade-boat-2d",
    });
    const phaserEditInvoked = resolveInvokedSkills(
      "Fix the buoy scoring bug where hitting a checkpoint twice increments combo twice",
      phaserSkills,
      phaserTemplate,
      { turnKind: "edit" },
    );
    const phaserEditSys = buildSystemPrompt(
      phaserTemplate,
      "## Versioned Design Constraints (Sunlit Cove)",
      [phaserEditInvoked.block],
      { turnKind: "edit" },
    );
    expect(phaserEditInvoked.promptMeta.truncated).toBe(false);
    // >= 35% reduction vs 29,043 BEFORE baseline (<= 18,877 chars)
    expect(phaserEditSys.length).toBeLessThanOrEqual(18_877);

    // Creator reporting constraint injected into Layer 1 (stable prefix) still meets ALL budgets!
    const threeCreateCreatorSys = buildSystemPrompt(
      threeBlank,
      "## Versioned Design Constraints (Sunlit Drift 3D)",
      [threeCreateInvoked.block, CREATOR_REPORTING_PROMPT_BLOCK],
      { turnKind: "create" },
    );
    const threeEditCreatorSys = buildSystemPrompt(
      threeBlank,
      "## Versioned Design Constraints (Sunlit Drift 3D)",
      [threeEditInvoked.block, CREATOR_REPORTING_PROMPT_BLOCK],
      { turnKind: "edit" },
    );
    const phaserEditCreatorSys = buildSystemPrompt(
      phaserTemplate,
      "## Versioned Design Constraints (Sunlit Cove)",
      [phaserEditInvoked.block, CREATOR_REPORTING_PROMPT_BLOCK],
      { turnKind: "edit" },
    );
    expect(threeCreateCreatorSys.length).toBeLessThanOrEqual(40_039);
    expect(threeEditCreatorSys.length).toBeLessThanOrEqual(25_286);
    expect(phaserEditCreatorSys.length).toBeLessThanOrEqual(18_877);
  });

  it("injects the short fixed Creator reporting constraint into Layer 1 ONLY when opted in, keeping Developer/CLI output untouched and KV-cache prefix byte-identical", () => {
    const snippet = buildCreatorReportingPromptBlock();
    expect(snippet).toBe(CREATOR_REPORTING_PROMPT_BLOCK);
    expect(snippet.length).toBeLessThanOrEqual(240);
    expect(snippet).toContain("3-5");
    expect(snippet).toContain("file://");
    expect(snippet).toContain("paths");
    expect(snippet).toContain("source filenames");
    expect(snippet).toContain("function names");
    expect(snippet).toContain("internal gate");

    const project = makeProject({ sceneAuditPolicy: { lighting: "daylight", setting: "land" } });
    const skillBlock = "## Project Craft Skills\n### $three-3d-creator (three-3d-creator · engine)\nKeep 60 Hz sim.";
    const constraints = "## Versioned Design Constraints (Sunlit Drift 3D)\nCore Loop: Drift and boost.";
    const dynamicHint = "Pending media receipt: op-999";

    // Default Developer/CLI call does NOT inject the Creator reporting snippet
    const devPrompt = buildSystemPrompt(project, constraints, [skillBlock, dynamicHint], { turnKind: "create" });
    expect(devPrompt).not.toContain(CREATOR_REPORTING_PROMPT_BLOCK);

    // Creator flow via extraSystemPromptBlocks OR creatorReporting option promotes snippet into Layer 1 once
    const creatorCreateViaBlock = buildSystemPrompt(
      project,
      constraints,
      [skillBlock, dynamicHint, CREATOR_REPORTING_PROMPT_BLOCK],
      { turnKind: "create" },
    );
    const creatorCreateViaOpt = buildSystemPrompt(project, constraints, [skillBlock, dynamicHint], {
      turnKind: "create",
      creatorReporting: true,
    });
    const creatorEditViaBlock = buildSystemPrompt(
      project,
      constraints,
      [skillBlock, dynamicHint, CREATOR_REPORTING_PROMPT_BLOCK],
      { turnKind: "edit" },
    );
    const creatorRepairViaBlock = buildSystemPrompt(
      project,
      constraints,
      [skillBlock, dynamicHint, CREATOR_REPORTING_PROMPT_BLOCK],
      { turnKind: "repair" },
    );

    expect(creatorCreateViaBlock).toBe(creatorCreateViaOpt);
    // Appears strictly once, inside Layer 1 (before Layer 2 skills and Layer 3 dynamic constraints)
    expect(creatorCreateViaBlock.split(CREATOR_REPORTING_PROMPT_BLOCK)).toHaveLength(2);
    const layer1End = creatorCreateViaBlock.indexOf("\n\n");
    const layer1Prefix = creatorCreateViaBlock.slice(0, layer1End);
    const developerLayer1 = devPrompt.slice(0, devPrompt.indexOf("\n\n"));
    expect(layer1Prefix).toBe(`${developerLayer1}\n${CREATOR_REPORTING_PROMPT_BLOCK}`);
    expect(layer1Prefix).toContain(CREATOR_REPORTING_PROMPT_BLOCK);
    expect(creatorEditViaBlock.startsWith(layer1Prefix)).toBe(true);
    expect(creatorRepairViaBlock.startsWith(layer1Prefix)).toBe(true);
    expect(creatorCreateViaBlock.indexOf(CREATOR_REPORTING_PROMPT_BLOCK)).toBeLessThan(
      creatorCreateViaBlock.indexOf("## Project Craft Skills"),
    );
    expect(creatorCreateViaBlock.indexOf("## Project Craft Skills")).toBeLessThan(
      creatorCreateViaBlock.indexOf("## Versioned Design Constraints"),
    );
    expect(creatorCreateViaBlock.indexOf("## Versioned Design Constraints")).toBeLessThan(
      creatorCreateViaBlock.indexOf(dynamicHint),
    );
    // Edit follow-up stays well under 0.55x create budget
    const createBare = buildSystemPrompt(project, "## Constraints", [CREATOR_REPORTING_PROMPT_BLOCK], {
      turnKind: "create",
    });
    const editBare = buildSystemPrompt(project, "## Constraints", [CREATOR_REPORTING_PROMPT_BLOCK], {
      turnKind: "edit",
    });
    expect(editBare.length).toBeLessThan(createBare.length * 0.55);
  });
});
