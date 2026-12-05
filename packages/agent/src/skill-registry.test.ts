import { glob, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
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

it("typechecks the skill Markdown examples against the shipped Three.js runtime declarations", async () => {
  const engineUrl = new URL("../../engines/three-3d/", import.meta.url);
  const engine = fileURLToPath(engineUrl);
  const docs = [
    new URL("../skills/visual-juice-vfx/SKILL.md", import.meta.url),
    new URL("skills/three-3d-creator/SKILL.md", engineUrl),
  ];
  const normalizeTsPath = (file: string) => file.replace(/\\/g, "/");
  const fixtures = new Map<string, string>();
  for (const doc of docs) {
    const markdown = await readFile(doc, "utf8");
    const snippets = [...markdown.matchAll(/^```ts\r?\n([\s\S]*?)^```/gm)];
    expect(snippets.length, doc.pathname).toBeGreaterThan(0);
    for (const [, code] of snippets) {
      const contract = doc.pathname.includes("/visual-juice-vfx/")
        ? '\nconst _contact: import("@pressmake/three-runtime/contact-bus").ContactEvent = landingContact;\n'
        : "";
      fixtures.set(normalizeTsPath(path.join(engine, `skill-example-${fixtures.size + 1}.mts`)), code + contract);
    }
  }
  const options: ts.CompilerOptions = {
    noEmit: true,
    strict: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.NodeNext,
  };
  const host = ts.createCompilerHost(options);
  const originalSource = host.getSourceFile.bind(host);
  const originalFileExists = host.fileExists.bind(host);
  host.fileExists = (file) => fixtures.has(normalizeTsPath(file)) || originalFileExists(file);
  host.getSourceFile = (file, target, onError, createNewSourceFile) => {
    const code = fixtures.get(normalizeTsPath(file));
    return code === undefined
      ? originalSource(file, target, onError, createNewSourceFile)
      : ts.createSourceFile(file, code, target, true);
  };
  const program = ts.createProgram([...fixtures.keys()], options, host);
  expect(ts.formatDiagnosticsWithColorAndContext(ts.getPreEmitDiagnostics(program), host)).toBe("");
});

it("checks documented provenance and dynamic tool names against their real definitions", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-skill-doc-"));
  try {
    const file = path.join(dir, "SKILL.md");
    await writeFile(file, '{"source": "fictional"} pressmake_missing_tool');
    expect((await auditSkillMarkdownConsistency(file)).issues).toHaveLength(2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
