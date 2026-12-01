import { glob, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REGISTERED_PRESSMAKE_TOOLS, auditSkillMarkdownConsistency, resolveArchetypeSkills } from "./skill-registry.js";

describe("Layer 5 — Registry-Driven Skill Selection & Doc-Code Drift Guard", () => {
  it("selects archetype-matched skills and @pressmake/three-runtime for 3D prompts while preserving explicit skills", () => {
    const res = resolveArchetypeSkills({
      prompt: "做一个在沙海里用风筝滑沙救人的 3D 游戏",
      explicitSkills: ["game-ui-frontend"],
    });
    expect(res.route.skeletonId).toBe("sand-kite-rescue");
    expect(res.runtimePackages).toContain("@pressmake/three-runtime");
    expect(res.skillSlugs).toContain("three-3d-creator");
    expect(res.skillSlugs).toContain("3d-asset-pipeline");
    expect(res.skillSlugs).toContain("game-ui-frontend");
  });

  it("verifies studio and three-3d SKILL.md files have zero enum or tool-name drift", async () => {
    const repoRoot = process.cwd();
    const skillFiles = [];
    for await (const file of glob(["packages/agent/skills/**/SKILL.md", "packages/engines/*/skills/**/SKILL.md"], { cwd: repoRoot })) {
      skillFiles.push(path.join(repoRoot, file));
    }
    expect(skillFiles.length).toBeGreaterThan(5);
    expect(REGISTERED_PRESSMAKE_TOOLS).toContain("pressmake_update_tuning_config");
    for (const file of skillFiles) {
      const report = await auditSkillMarkdownConsistency(file);
      expect(report.issues, `Drift issues in ${file}: ${report.issues.join("; ")}`).toEqual([]);
    }
  });
});

it("checks documented provenance and dynamic tool names against their real definitions", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-skill-doc-"));
  try {
    const file = path.join(dir, "SKILL.md");
    await writeFile(file, '{"source": "fictional"} pressmake_missing_tool');
    expect((await auditSkillMarkdownConsistency(file)).issues).toHaveLength(2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
