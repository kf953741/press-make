import { constants, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_TEMPLATE_CATALOG, resolveArchetypeSkills } from "@pressmake/protocol";
import {
  MAX_INVOKED_SKILLS_PROMPT_CHARS,
  MAX_SKILL_FILE_BYTES,
  deleteProjectCustomSkill,
  formatInvokedSkillsPromptBlock,
  formatInvokedSkillsPromptResult,
  getProjectSkillsDir,
  listAvailableSkills,
  listAvailableSkillsWithDiagnostics,
  resolveInvokedSkills,
  saveProjectCustomSkill,
  type LoadedSkillEntry,
} from "./skills.js";

const hooks = vi.hoisted(() => ({
  beforeOpen: undefined as ((file: string, flags: number) => void) | undefined,
  afterOpen: undefined as ((file: string) => void) | undefined,
  afterWrite: undefined as (() => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    openSync(file: string, flags: number, mode?: number) {
      hooks.beforeOpen?.(file, flags);
      const fd = fs.openSync(file, flags, mode);
      hooks.afterOpen?.(file);
      return fd;
    },
    writeFileSync(file: Parameters<typeof fs.writeFileSync>[0], data: Parameters<typeof fs.writeFileSync>[1]) {
      fs.writeFileSync(file, data);
      if (typeof file === "number") hooks.afterWrite?.();
    },
  };
});

const workspaces: string[] = [];

function makeSkill(slug: string, body: string): LoadedSkillEntry {
  return {
    slug,
    name: slug,
    description: slug,
    scope: "studio",
    editable: false,
    disableModelInvocation: false,
    bodyPreview: body.slice(0, 80),
    filePath: `/tmp/${slug}/SKILL.md`,
    content: body,
    body,
    sha256Hex: "0".repeat(64),
  };
}

async function tempWorkspace() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-verified-skills-"));
  workspaces.push(dir);
  return dir;
}

async function writeSkill(root: string, slug: string, markdown: string) {
  const dir = path.join(root, slug);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  await writeFile(file, markdown);
  return file;
}

const skillInput = { slug: "camera-shake", name: "Camera shake", description: "Visual effects", body: "Apply a small shake." };

afterEach(async () => {
  hooks.beforeOpen = hooks.afterOpen = hooks.afterWrite = undefined;
  for (const workspace of workspaces.splice(0)) await rm(workspace, { force: true, recursive: true });
});

describe("Project skill mutation and discovery", () => {
  it("exclusively creates a temporary file and preserves files occupying the generated name", async () => {
    const workspace = await tempWorkspace();
    let occupied = "";
    hooks.beforeOpen = (file, flags) => {
      if (!file.endsWith(".tmp")) return;
      expect(flags & constants.O_CREAT).toBeTruthy();
      expect(flags & constants.O_EXCL).toBeTruthy();
      occupied = file;
      writeFileSync(file, "already exists");
    };
    await expect(saveProjectCustomSkill(workspace, skillInput)).rejects.toMatchObject({ code: "EEXIST" });
    // The Linux descriptor path closes with the operation. Inspect the original directory by name.
    const dir = path.join(getProjectSkillsDir(workspace), skillInput.slug);
    expect(await readFile(path.join(dir, path.basename(occupied)), "utf8")).toBe("already exists");
    expect(await readdir(dir)).toEqual([path.basename(occupied)]);
  });

  it.skipIf(process.platform === "win32")("refuses linked skill hierarchies on save and delete", async () => {
    const workspace = await tempWorkspace();
    const outside = await tempWorkspace();
    const outsideFile = await writeSkill(outside, skillInput.slug, "external skill");
    await mkdir(path.join(workspace, ".pressmake"));
    await symlink(outside, getProjectSkillsDir(workspace), "dir");
    await expect(saveProjectCustomSkill(workspace, skillInput)).rejects.toThrow(/symlink/i);
    await expect(deleteProjectCustomSkill(workspace, skillInput.slug)).rejects.toThrow(/symlink/i);
    expect(await readFile(outsideFile, "utf8")).toBe("external skill");
  });

  it.skipIf(process.platform === "win32")("fences the final save if the skills parent is replaced after staging", async () => {
    const workspace = await tempWorkspace();
    const outside = await tempWorkspace();
    const external = await writeSkill(outside, skillInput.slug, "external skill");
    const root = getProjectSkillsDir(workspace);
    const parked = root + "-parked";
    await writeSkill(root, skillInput.slug, "original skill");
    hooks.afterWrite = () => {
      renameSync(root, parked);
      symlinkSync(outside, root, "dir");
    };
    await expect(saveProjectCustomSkill(workspace, skillInput)).rejects.toThrow(/directory changed/i);
    expect(await readFile(path.join(parked, skillInput.slug, "SKILL.md"), "utf8")).toBe("original skill");
    expect(await readFile(external, "utf8")).toBe("external skill");
    expect(await readdir(path.dirname(external))).toEqual(["SKILL.md"]);
  });

  it.skipIf(process.platform === "win32")("fences deletion if the slug directory is replaced after opening the skill file", async () => {
    const workspace = await tempWorkspace();
    const outside = await tempWorkspace();
    const external = await writeSkill(outside, skillInput.slug, "external skill");
    const original = await writeSkill(getProjectSkillsDir(workspace), skillInput.slug, "original skill");
    const dir = path.dirname(original);
    hooks.afterOpen = (file) => {
      if (path.basename(file) !== "SKILL.md") return;
      renameSync(dir, dir + "-parked");
      symlinkSync(path.dirname(external), dir, "dir");
    };
    await expect(deleteProjectCustomSkill(workspace, skillInput.slug)).rejects.toThrow(/directory changed/i);
    expect(await readFile(path.join(dir + "-parked", "SKILL.md"), "utf8")).toBe("original skill");
    expect(await readFile(external, "utf8")).toBe("external skill");
  });

  it("preserves supporting files when deleting and rejects slugs composed of numbers", async () => {
    const workspace = await tempWorkspace();
    const entry = await saveProjectCustomSkill(workspace, { ...skillInput, expectedSha256Hex: null });
    const supportingPath = path.join(path.dirname(entry.filePath), "reference.md");
    await writeFile(supportingPath, "external notes");
    await expect(deleteProjectCustomSkill(workspace, entry.slug)).resolves.toEqual({ slug: entry.slug, deleted: true });
    await expect(readFile(entry.filePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(supportingPath, "utf8")).toBe("external notes");
    await expect(saveProjectCustomSkill(workspace, { ...skillInput, slug: "50" })).rejects.toThrow("at least one letter");
    await expect(deleteProjectCustomSkill(workspace, "12")).rejects.toThrow("at least one letter");
  });

  it("uses project > engine > studio precedence and skips invalid overrides", async () => {
    const workspaceDir = await tempWorkspace();
    const studioSkillsDir = await tempWorkspace();
    const engineSkillsDir = await tempWorkspace();
    const projectSkillsDir = getProjectSkillsDir(workspaceDir);
    for (const root of [studioSkillsDir, engineSkillsDir, projectSkillsDir]) {
      await writeSkill(root, "shared-slug", path.basename(root));
    }
    await writeSkill(studioSkillsDir, "engine-wins", "studio fallback");
    await writeSkill(engineSkillsDir, "engine-wins", "engine instructions");
    await writeSkill(projectSkillsDir, "engine-wins", "---\nname: malformed: YAML\n---\nnever loads");
    await writeSkill(projectSkillsDir, "50", "numeric slug");
    await writeSkill(projectSkillsDir, "multi-line", "---\r\nname: |\r\n  Line one\r\n  line two\r\n---meta: safe\r\n---\r\nBody\r\n");
    const available = await listAvailableSkills({ workspaceDir, studioSkillsDir, engineSkillsDir, engineId: "fixture" });
    expect(available).toMatchObject([
      { slug: "multi-line", scope: "project", name: "Line one\nline two", body: "Body" },
      { slug: "shared-slug", scope: "project", body: "skills" },
      { slug: "engine-wins", scope: "engine", body: "engine instructions", engineId: "fixture" },
    ]);
  });

  it("uses fair quota allocation so oversized earlier skills never starve later skills", () => {
    const huge = makeSkill("giant-skill", "A".repeat(28_000));
    const small1 = makeSkill("asset-pipeline", "B".repeat(1_800));
    const small2 = makeSkill("vfx-juice", "C".repeat(1_600));
    const small3 = makeSkill("playtest-qa", "D".repeat(1_400));

    expect(formatInvokedSkillsPromptResult([huge], { maxChars: 0 })).toMatchObject({
      block: "", totalChars: 0, truncated: true, droppedSlugs: ["giant-skill"],
    });
    const formatted = formatInvokedSkillsPromptResult([huge, small1, small2, small3], { maxChars: 12_000 });
    expect(formatted.totalChars).toBeLessThanOrEqual(12_000);
    expect(formatted.droppedSlugs).toEqual([]);
    expect(formatted.truncated).toBe(true);
    expect(formatted.truncatedSlugs).toEqual(["giant-skill"]);
    expect(formatted.block).toContain("### $giant-skill");
    expect(formatted.block).toContain("staged path `giant-skill/SKILL.md`");
    expect(formatted.block).toContain("### $asset-pipeline");
    expect(formatted.block).toContain("### $vfx-juice");
    expect(formatted.block).toContain("### $playtest-qa");
    expect(formatted.block).toContain("B".repeat(1_800));
    expect(formatted.block).toContain("C".repeat(1_600));
    expect(formatted.block).toContain("D".repeat(1_400));
    expect(formatted.skills.find((s) => s.slug === "playtest-qa")?.truncated).toBe(false);

    // When all skills exceed average share, each receives a balanced quota instead of starvation.
    const equalized = formatInvokedSkillsPromptResult(
      [makeSkill("s1", "1".repeat(8_000)), makeSkill("s2", "2".repeat(8_000)), makeSkill("s3", "3".repeat(8_000))],
      { maxChars: 9_000 },
    );
    expect(equalized.droppedSlugs).toEqual([]);
    expect(equalized.truncatedSlugs).toEqual(["s1", "s2", "s3"]);
    for (const meta of equalized.skills) {
      expect(meta.includedChars).toBeGreaterThan(2_500);
    }
  });

  it("reports structured diagnostics for oversized/malformed skills and loads topic references", async () => {
    const studioSkillsDir = await tempWorkspace();
    const projectDir = await tempWorkspace();
    await writeSkill(studioSkillsDir, "valid-skill", "---\nname: Valid\n---\nFollow instructions.");
    await writeSkill(studioSkillsDir, "huge-skill", "X".repeat(MAX_SKILL_FILE_BYTES + 64));
    await writeSkill(getProjectSkillsDir(projectDir), "bad-yaml", "---\nname: [unterminated\n---\nBody");
    const refDir = path.join(studioSkillsDir, "valid-skill", "references");
    await mkdir(refDir, { recursive: true });
    await writeFile(
      path.join(refDir, "combat.md"),
      "---\nname: Combat Ref\ntriggers: [sword, melee]\n---\nTelegraph enemy attacks for 250ms.",
    );

    await writeFile(path.join(refDir, "oversized.md"), "R".repeat(MAX_SKILL_FILE_BYTES + 64));
    const outside = path.join(projectDir, "external.md");
    await writeFile(outside, "External material must not be loaded.");
    await symlink(outside, path.join(refDir, "external.md"));

    const result = await listAvailableSkillsWithDiagnostics({ studioSkillsDir, workspaceDir: projectDir });
    expect(result.skills.map((s) => s.slug)).toEqual(["valid-skill"]);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ slug: "valid-skill", scope: "studio", code: "reference_skipped",
        filePath: path.join(refDir, "oversized.md") }),
      expect.objectContaining({ slug: "huge-skill", scope: "studio", code: "oversized" }),
      expect.objectContaining({ slug: "bad-yaml", scope: "project", code: "parse_error" }),
    ]));
    expect(result.skills[0]?.references?.map((r) => r.slug)).toEqual(["combat"]);

    const invoked = resolveInvokedSkills("Build a melee sword duel $valid-skill", result.skills, {
      projectId: "p1",
      name: "Sword Duel",
      engineId: "phaser-2d",
      skeletonId: "blank",
      archetypeId: "custom-2d-runtime",
      servingProfile: "standard-static",
      createdAt: "2026-12-04T00:00:00.000Z",
    });
    expect(invoked.block).toContain("Telegraph enemy attacks for 250ms.");
    expect(invoked.promptMeta.truncated).toBe(false);
  });

  it("keeps every core skill compact and includes 100% of recommended skills without truncation across all templates and blank engines", async () => {
    const studioSkillsDir = fileURLToPath(new URL("../../agent/skills/", import.meta.url));
    const engineSkillsDirs = {
      "three-3d": fileURLToPath(new URL("../../engines/three-3d/skills/", import.meta.url)),
      "phaser-2d": fileURLToPath(new URL("../../engines/phaser-2d/skills/", import.meta.url)),
      "godot-4": fileURLToPath(new URL("../../engines/godot-4/skills/", import.meta.url)),
    } as const;

    const threeSkills = await listAvailableSkills({ studioSkillsDir, engineSkillsDir: engineSkillsDirs["three-3d"], engineId: "three-3d" });
    const phaserSkills = await listAvailableSkills({ studioSkillsDir, engineSkillsDir: engineSkillsDirs["phaser-2d"], engineId: "phaser-2d" });
    const godotSkills = await listAvailableSkills({ studioSkillsDir, engineSkillsDir: engineSkillsDirs["godot-4"], engineId: "godot-4" });
    const byEngine = { "three-3d": threeSkills, "phaser-2d": phaserSkills, "godot-4": godotSkills } as const;

    expect(threeSkills.find((s) => s.slug === "three-3d-creator")!.content.length).toBeLessThanOrEqual(7_500);
    expect(threeSkills.find((s) => s.slug === "three-3d-creator")!.references?.map((r) => r.slug).sort()).toEqual([
      "combat-and-telemetry",
      "custom-vfx-authoring",
      "driving-presets",
      "live-growth-workflow",
      "racing-audio",
      "three-runtime-api",
      "vib3-visual-kits",
    ]);

    const customVfxInvoked = resolveInvokedSkills("Build a 3D wuxia sword game with custom azure dragon slash .vfx.json VFX", threeSkills, {
      projectId: "p-vfx",
      name: "Wuxia Dragon",
      engineId: "three-3d",
      skeletonId: "blank",
      archetypeId: "custom-3d-runtime",
      servingProfile: "standard-static",
      createdAt: "2026-12-07T00:00:00.000Z",
    });
    expect(customVfxInvoked.promptMeta.attachedReferences.some((r) => r.refSlug === "custom-vfx-authoring")).toBe(true);
    expect(customVfxInvoked.promptMeta.truncated).toBe(false);

    const liveGrowth3dInvoked = resolveInvokedSkills("Ship a 60s graybox playable prototype with progressive live-growth hot-swap", threeSkills, {
      projectId: "p-lg-3d",
      name: "Live Growth 3D",
      engineId: "three-3d",
      skeletonId: "blank",
      archetypeId: "custom-3d-runtime",
      servingProfile: "standard-static",
      createdAt: "2026-12-08T00:00:00.000Z",
    });
    expect(liveGrowth3dInvoked.promptMeta.attachedReferences.some((r) => r.refSlug === "live-growth-workflow")).toBe(true);
    expect(liveGrowth3dInvoked.promptMeta.truncated).toBe(false);

    const waterCausticsInvoked = resolveInvokedSkills("Build a cozy 3D boat river game with reactive-water, bathymetry and shallow-water caustics", threeSkills, {
      projectId: "p-water-3d",
      name: "Cozy River",
      engineId: "three-3d",
      skeletonId: "blank",
      archetypeId: "custom-3d-runtime",
      servingProfile: "standard-static",
      createdAt: "2026-12-08T00:00:00.000Z",
    });
    expect(waterCausticsInvoked.promptMeta.attachedReferences.some((r) => r.refSlug === "three-runtime-api" && r.mode === "indexed" && !r.truncated)).toBe(true);
    expect(waterCausticsInvoked.block).toContain("#### Reference Index: $three-3d-creator/references/three-runtime-api.md");
    expect(waterCausticsInvoked.block).toContain("@pressmake/three-runtime/reactive-water");
    expect(waterCausticsInvoked.block).toContain("three-3d-creator/references/three-runtime-api.md");
    const runtimeApiRef = threeSkills.find((s) => s.slug === "three-3d-creator")!.references!.find((r) => r.slug === "three-runtime-api")!;
    expect(runtimeApiRef.body).toContain("water.dispose()");
    expect(waterCausticsInvoked.promptMeta.truncated).toBe(false);
    expect(waterCausticsInvoked.block.length).toBeLessThan(36_000);

    expect(phaserSkills.find((s) => s.slug === "phaser-2d")!.content.length).toBeLessThanOrEqual(5_500);
    expect(phaserSkills.find((s) => s.slug === "phaser-2d")!.references?.map((r) => r.slug).sort()).toEqual([
      "live-growth-workflow",
    ]);
    const liveGrowth2dInvoked = resolveInvokedSkills("Ship a 60s graybox playable prototype with progressive live-growth hot-swap", phaserSkills, {
      projectId: "p-lg-2d",
      name: "Live Growth 2D",
      engineId: "phaser-2d",
      skeletonId: "blank",
      archetypeId: "custom-2d-runtime",
      servingProfile: "standard-static",
      createdAt: "2026-12-08T00:00:00.000Z",
    });
    expect(liveGrowth2dInvoked.promptMeta.attachedReferences.some((r) => r.refSlug === "live-growth-workflow")).toBe(true);
    expect(liveGrowth2dInvoked.promptMeta.truncated).toBe(false);
    expect(godotSkills.find((s) => s.slug === "godot-4-creator")!.content.length).toBeLessThanOrEqual(4_500);
    for (const slug of ["game-studio", "game-juice-tuning", "sprite-2d-pipeline"]) {
      expect(phaserSkills.find((s) => s.slug === slug)!.content.length, slug).toBeLessThanOrEqual(4_000);
    }

    for (const tpl of CANONICAL_TEMPLATE_CATALOG) {
      const available = byEngine[tpl.engineId];
      const bySlug = new Map(available.map((s) => [s.slug, s]));
      const selected = resolveArchetypeSkills({ engineId: tpl.engineId, skeletonId: tpl.skeletonId });
      const invoked = selected.skillSlugs.map((slug) => bySlug.get(slug)!);
      expect(invoked.every(Boolean), `missing skill for ${tpl.skeletonId}`).toBe(true);
      const res = formatInvokedSkillsPromptResult(invoked);
      expect(res.truncated, tpl.skeletonId).toBe(false);
      expect(res.droppedSlugs, tpl.skeletonId).toEqual([]);
      expect(res.truncatedSlugs, tpl.skeletonId).toEqual([]);
      expect(res.totalChars, tpl.skeletonId).toBeLessThanOrEqual(MAX_INVOKED_SKILLS_PROMPT_CHARS);
      const assembled = resolveInvokedSkills("Mobile fighting controls and a 9-slice HUD", available, {
        projectId: "skill-budget", name: tpl.name, engineId: tpl.engineId, skeletonId: tpl.skeletonId,
        servingProfile: "standard-static", createdAt: "2026-12-08T00:00:00.000Z",
      });
      expect(assembled.block.length, tpl.skeletonId).toBeLessThanOrEqual(MAX_INVOKED_SKILLS_PROMPT_CHARS);
      expect(assembled.block, tpl.skeletonId).toContain("### $game-ui-frontend");
      expect(formatInvokedSkillsPromptBlock(invoked), tpl.skeletonId).not.toContain("...(truncated");
      for (const slug of selected.skillSlugs) {
        expect(res.block, `${tpl.skeletonId} missing $${slug}`).toContain(`### $${slug}`);
      }
    }

    const explicitOnly = {
      ...makeSkill("creator-rules", "Always preserve the creator's explicit rules."),
      disableModelInvocation: true,
    };
    for (const [engineId, prompt, expectedEngineSkill] of [
      ["three-3d", "Build an original 3D third-person sword adventure", "three-3d-creator"],
      ["phaser-2d", "Build an original 2D pixel bakery management game", "phaser-2d"],
      ["godot-4", "Build an original Godot 4 tactical puzzle dungeon", "godot-4-creator"],
    ] as const) {
      const available = byEngine[engineId];
      const bySlug = new Map(available.map((s) => [s.slug, s]));
      const selected = resolveArchetypeSkills({ engineId, prompt });
      expect(selected.skillSlugs, engineId).toContain(expectedEngineSkill);
      const invoked = selected.skillSlugs.map((slug) => bySlug.get(slug)!);
      expect(invoked.every(Boolean), `missing blank skill for ${engineId}`).toBe(true);
      const res = formatInvokedSkillsPromptResult(invoked);
      expect(res.truncated, engineId).toBe(false);
      expect(res.droppedSlugs, engineId).toEqual([]);
      expect(res.truncatedSlugs, engineId).toEqual([]);
      for (const slug of selected.skillSlugs) {
        expect(res.block, `${engineId} blank missing $${slug}`).toContain(`### $${slug}`);
      }
      const project = {
        projectId: "prepared-skill", name: "Prepared original", engineId, skeletonId: "blank",
        preparedOriginal: true as const, servingProfile: "standard-static" as const, createdAt: "2026-12-08T00:00:00.000Z",
      };
      const candidates = [...available, explicitOnly];
      const created = resolveInvokedSkills(prompt, candidates, project, { creatorPrompt: "Use $creator-rules" });
      const edit = resolveInvokedSkills(`${prompt} $creator-rules`, candidates, project, { turnKind: "edit" });
      const generated = resolveInvokedSkills(`${prompt} $creator-rules`, candidates, project, { creatorPrompt: prompt });
      for (const result of [created, edit]) {
        expect(result.block, engineId).toContain(explicitOnly.body);
        expect(result.promptMeta.indexedSlugs).not.toContain(explicitOnly.slug);
      }
      expect(generated.block, engineId).not.toContain(explicitOnly.body);
    }
  });

  it("prevents custom-3d-runtime trigger pollution, reports reference truncation honestly, and scopes optional skills on narrow edit turns", async () => {
    const studioSkillsDir = fileURLToPath(new URL("../../agent/skills/", import.meta.url));
    const threeSkills = await listAvailableSkills({
      studioSkillsDir,
      engineSkillsDir: fileURLToPath(new URL("../../engines/three-3d/skills/", import.meta.url)),
      engineId: "three-3d",
    });
    const threeBlank = {
      projectId: "p-scope-3d",
      name: "Prism Garden",
      engineId: "three-3d",
      skeletonId: "blank",
      archetypeId: "custom-3d-runtime",
      servingProfile: "standard-static" as const,
      createdAt: "2026-12-08T00:00:00.000Z",
    };

    // 1. Generic custom-3d-runtime must NOT falsely trigger combat-and-telemetry on puzzle or racing briefs.
    const puzzleCreate = resolveInvokedSkills(
      "Build a 3D prism rotation puzzle in a sunlit stone courtyard",
      threeSkills,
      threeBlank,
      { turnKind: "create" },
    );
    expect(puzzleCreate.promptMeta.attachedReferences.some((r) => r.refSlug === "combat-and-telemetry")).toBe(false);
    expect(puzzleCreate.promptMeta.truncated).toBe(false);

    const racingCreate = resolveInvokedSkills(
      "Build a 3D stylized kart racing circuit with coastal curves and drift boost pads",
      threeSkills,
      threeBlank,
      { turnKind: "create" },
    );
    expect(racingCreate.promptMeta.attachedReferences.map((r) => r.refSlug)).toEqual(["driving-presets"]);
    expect(racingCreate.promptMeta.attachedReferences[0]?.mode).toBe("indexed");
    expect(racingCreate.promptMeta.attachedReferences[0]?.truncated).toBe(false);
    expect(racingCreate.promptMeta.truncated).toBe(false);

    for (const prompt of [
      "Fix the puzzle action that double-counts when I hit restart",
      "Fix the racing checkpoint when I hit the barrier during a run",
    ]) {
      const edit = resolveInvokedSkills(prompt, threeSkills, threeBlank, { turnKind: "edit" });
      expect(edit.promptMeta.attachedReferences.map((ref) => ref.refSlug), prompt).not.toContain("combat-and-telemetry");
      expect(edit.promptMeta.truncated).toBe(false);
    }
    for (const prompt of [
      "Build a 3D fighting game",
      "Give the bosses clearer telegraphs",
      "Build a 3D sword fighting arena with parry, hit-stop, and boss phases",
      "调整格斗游戏的打击感",
    ]) {
      const combat = resolveInvokedSkills(prompt, threeSkills, threeBlank);
      expect(combat.promptMeta.attachedReferences, prompt).toContainEqual(expect.objectContaining({
        refSlug: "combat-and-telemetry", mode: "indexed", truncated: false,
      }));
      expect(combat.block).toContain("staged path): `three-3d-creator/references/combat-and-telemetry.md`");
      expect(combat.promptMeta.truncated).toBe(false);
    }

    // 2. Honest truncation reporting: slicing an inline reference or dropping a matched reference MUST set truncated=true.
    const threeCreator = threeSkills.find((s) => s.slug === "three-3d-creator")!;
    const slicedInline = formatInvokedSkillsPromptResult([threeCreator], {
      matchText: "kart racing drift",
      referenceMode: "inline",
      maxChars: threeCreator.body.length + 2_000,
    });
    expect(slicedInline.attachedReferences[0]?.truncated).toBe(true);
    expect(slicedInline.truncated).toBe(true);

    const droppedRef = formatInvokedSkillsPromptResult([threeCreator], {
      matchText: "kart racing drift",
      referenceMode: "index",
      maxChars: threeCreator.body.length + 180,
    });
    expect(droppedRef.attachedReferences).toEqual([]);
    expect(droppedRef.truncated).toBe(true);

    const indexAtLimit = formatInvokedSkillsPromptResult([threeCreator], {
      matchText: "kart racing drift", referenceMode: "index",
    });
    const oneCharShort = formatInvokedSkillsPromptResult([threeCreator], {
      matchText: "kart racing drift", referenceMode: "index", maxChars: indexAtLimit.totalChars - 1,
    });
    expect(oneCharShort.attachedReferences).toEqual([]);
    expect(oneCharShort.truncated).toBe(true);
    expect(oneCharShort.block).not.toContain("#### Reference Index");

    // 3. Narrow edit turn scopes heavy optional skills to compact staged-skill index entries while preserving plan fingerprint parity.
    const narrowEditPrompt = "Fix the puzzle tile rotation bug where clicking the corner prism increments score twice";
    const narrowAsCreate = resolveInvokedSkills(narrowEditPrompt, threeSkills, threeBlank, { turnKind: "create" });
    const narrowAsEdit = resolveInvokedSkills(narrowEditPrompt, threeSkills, threeBlank, { turnKind: "edit" });
    expect(narrowAsEdit.fingerprint).toBe(narrowAsCreate.fingerprint);
    expect(narrowAsEdit.promptMeta.indexedSlugs).toEqual(
      expect.arrayContaining(["3d-asset-pipeline", "game-ui-frontend", "game-playtest-qa"]),
    );
    expect(narrowAsEdit.promptMeta.indexedSlugs).not.toContain("three-3d-creator");
    expect(narrowAsEdit.promptMeta.indexedSlugs).not.toContain("game-studio");
    expect(narrowAsEdit.promptMeta.truncated).toBe(false);
    expect(narrowAsEdit.block).toContain("3d-asset-pipeline/SKILL.md");
    expect(narrowAsEdit.block.length).toBeLessThan(narrowAsCreate.block.length * 0.55);

    // 4. Domain-matched edit & explicit $skill edit keep the relevant skill full inline.
    const uiEdit = resolveInvokedSkills(
      "Fix the mobile portrait HUD button overlap and score bar",
      threeSkills,
      threeBlank,
      { turnKind: "edit" },
    );
    expect(uiEdit.promptMeta.indexedSlugs).not.toContain("game-ui-frontend");
    expect(uiEdit.promptMeta.indexedSlugs).toContain("3d-asset-pipeline");

    const cardUpgradeEdit = resolveInvokedSkills(
      "重做过关三选一强化卡牌和技能徽章，避免廉价 SaaS 灰框",
      threeSkills,
      threeBlank,
      { turnKind: "edit" },
    );
    expect(cardUpgradeEdit.promptMeta.indexedSlugs).not.toContain("game-ui-frontend");
    expect(cardUpgradeEdit.promptMeta.attachedReferences).toContainEqual(
      expect.objectContaining({ refSlug: "in-game-diegetic-ui", truncated: false }),
    );
    expect(cardUpgradeEdit.promptMeta.truncated).toBe(false);

    const explicitEdit = resolveInvokedSkills(
      "Fix prism score bug using $3d-asset-pipeline",
      threeSkills,
      threeBlank,
      { turnKind: "edit" },
    );
    expect(explicitEdit.promptMeta.indexedSlugs).not.toContain("3d-asset-pipeline");
  });

  it("binds matched reference revisions across budget, turn kind, and tool surface", async () => {
    const studioSkillsDir = fileURLToPath(new URL("../../agent/skills/", import.meta.url));
    const skills = await listAvailableSkills({
      studioSkillsDir,
      engineSkillsDir: fileURLToPath(new URL("../../engines/three-3d/skills/", import.meta.url)),
      engineId: "three-3d",
    });
    const project = {
      projectId: "plan-fingerprint", name: "Drift Arena", engineId: "three-3d", skeletonId: "blank",
      archetypeId: "custom-3d-runtime", servingProfile: "standard-static" as const, createdAt: "2026-12-08T00:00:00.000Z",
    };
    const prompt = "Adjust drift timing using $race-rules";
    const withProjectSkill = [...skills, {
      ...makeSkill("race-rules", "Race constraints.\n".repeat(1_100).trim()),
      scope: "project" as const,
      editable: true,
    }];
    const create = resolveInvokedSkills(prompt, withProjectSkill, project, { turnKind: "create", toolSurface: "unified" });
    const edit = resolveInvokedSkills(prompt, withProjectSkill, project, { turnKind: "edit", toolSurface: "legacy" });
    expect(create.promptMeta.attachedReferences).toEqual([]);
    expect(create.promptMeta.truncated).toBe(true);
    expect(edit.promptMeta.attachedReferences.map((ref) => ref.refSlug)).toEqual(["driving-presets"]);
    expect(edit.promptMeta.truncated).toBe(false);
    expect(edit.fingerprint).toBe(create.fingerprint);
    expect(create.block).toContain('pressmake_asset (action: "materialize_art_kit")');
    expect(edit.block).toContain("pressmake_materialize_art_kit");
    const changed = withProjectSkill.map((skill) => skill.slug === "three-3d-creator"
      ? {
          ...skill,
          references: skill.references?.map((ref) => ref.slug === "driving-presets"
            ? { ...ref, body: "Updated driving guidance.", sha256Hex: "a".repeat(64) }
            : ref) ?? [],
        }
      : skill);
    const stale = resolveInvokedSkills(prompt, changed, project, { turnKind: "create" });
    expect(stale.promptMeta.attachedReferences).toEqual([]);
    expect(stale.fingerprint).not.toBe(create.fingerprint);
  });
});
