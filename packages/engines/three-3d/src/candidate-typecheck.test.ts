import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Three3DEngineAdapter } from "./adapter.js";
import {
  CANDIDATE_TYPECHECK_RULE_VERSION,
  CandidateTypecheckError,
  clearCandidateTypecheckCaches,
} from "./candidate-typecheck.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../..");
const threePkgDir = path.resolve(__dirname, "..");
const stageAppModulePath = path.join(repoRoot, "apps", "desktop", "scripts", "stage-app.mjs");

const PHYSICAL_THREE_TEMPLATES = [
  "alpine-drift",
  "blank",
  "clockwork-puzzle-pilot",
  "harbor-post-pilot",
  "reedlight-post",
  "sand-kite-rescue",
  "skyward-drift",
  "toy-warehouse-night-race",
  "unbound-nightline",
  "voxel-arena",
] as const;

const LIMITS = { timeoutMs: 30_000 };

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function stageIsolatedRuntime(rootDir: string): Promise<{ engineLibsDir: string; typecheckNodeModulesDir: string }> {
  const { stageThreePackage, stageRegularFile, stagePayloadTree, stageThreeTypecheckPayload } = (await import(
    stageAppModulePath
  )) as {
    stageThreePackage: (src: string, dst: string) => Promise<void>;
    stageRegularFile: (src: string, dst: string, root?: string) => Promise<void>;
    stagePayloadTree: (src: string, dst: string, root?: string) => Promise<void>;
    stageThreeTypecheckPayload: (pkgDir: string, dst: string) => Promise<void>;
  };

  const engineLibsDir = path.join(rootDir, "engine-libs");
  const typecheckNodeModulesDir = path.join(rootDir, "typecheck", "node_modules");
  await mkdir(engineLibsDir, { recursive: true });
  await mkdir(typecheckNodeModulesDir, { recursive: true });

  await stageThreePackage(path.join(threePkgDir, "node_modules", "three"), path.join(engineLibsDir, "three"));

  const runtimeDir = path.join(repoRoot, "packages", "three-runtime");
  const runtimeDest = path.join(engineLibsDir, "@pressmake", "three-runtime");
  await mkdir(runtimeDest, { recursive: true });
  await stageRegularFile(path.join(runtimeDir, "package.json"), path.join(runtimeDest, "package.json"), repoRoot);
  await stagePayloadTree(path.join(runtimeDir, "dist"), path.join(runtimeDest, "dist"), repoRoot);

  const sdkDir = path.join(repoRoot, "packages", "game-sdk");
  const sdkDest = path.join(engineLibsDir, "@pressmake", "game-sdk");
  await mkdir(sdkDest, { recursive: true });
  await stageRegularFile(path.join(sdkDir, "package.json"), path.join(sdkDest, "package.json"), repoRoot);
  await stagePayloadTree(path.join(sdkDir, "dist"), path.join(sdkDest, "dist"), repoRoot);

  await stageThreeTypecheckPayload(threePkgDir, typecheckNodeModulesDir);
  return { engineLibsDir, typecheckNodeModulesDir };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Three.js candidate semantic typecheck gate", () => {
  it("binds compiler receipts to declaration contents even when file size and mtime are restored", async () => {
    const engine = new Three3DEngineAdapter();
    expect(engine.compilerVersion).toContain(CANDIDATE_TYPECHECK_RULE_VERSION);
    expect(engine.compilerVersion).toContain("ts@");

    const stageRoot = await makeTempDir("pm-tc-fp-");
    const { engineLibsDir } = await stageIsolatedRuntime(stageRoot);
    const stagedEngine = new Three3DEngineAdapter({ nodeModulesDir: engineLibsDir });
    const fpBefore = await stagedEngine.getCompilationFingerprint();

    const rtDts = path.join(engineLibsDir, "@pressmake", "three-runtime", "dist", "index.d.ts");
    const orig = await readFile(rtDts, "utf8");
    const times = await stat(rtDts);
    await writeFile(rtDts, orig.replace(/[^\s]/, (char) => char === "x" ? "y" : "x"), "utf8");
    await utimes(rtDts, times.atime, times.mtime);
    const fpAfter = await stagedEngine.getCompilationFingerprint();
    expect(fpAfter).not.toBe(fpBefore);
  });

  it("blocks ctx.setResult(...) with TS2339 across validate, build (emitting no artifact), and validateAndBuild", async () => {
    const engine = new Three3DEngineAdapter();
    const projectDir = await makeTempDir("pm-tc-setresult-");
    const outDir = await makeTempDir("pm-tc-setresult-out-");
    await engine.scaffold(projectDir, "blank", "SetResult Trap");

    const mainPath = path.join(projectDir, "src", "main.ts");
    const mainSrc = await readFile(mainPath, "utf8");
    const badSrc = `${mainSrc}\ncreateOriginalThreeGame({ title: "Bad outcome", onFixedStep(ctx) {\n  ctx.setResult("cleared", "finished");\n} });\n`;
    await writeFile(mainPath, badSrc, "utf8");

    const report = await engine.validate(projectDir, LIMITS);
    expect(report.ok).toBe(false);
    const ts2339 = report.issues.find((i) => i.code === "TYPECHECK_ERROR" && i.message.includes("TS2339") && i.message.includes("setResult"));
    expect(ts2339).toBeDefined();
    expect(ts2339?.file).toBe("src/main.ts");
    expect(ts2339?.line).toBeGreaterThan(1);
    expect(ts2339?.message).toMatch(/\(col \d+\):/);
    expect(ts2339?.message).toContain("OriginalThreeGameContext");
    expect(report.issues).toHaveLength(1);

    await expect(engine.build(projectDir, outDir, LIMITS)).rejects.toThrow(CandidateTypecheckError);
    expect(existsSync(path.join(outDir, "assets", "main.js"))).toBe(false);
    expect(existsSync(path.join(outDir, "index.html"))).toBe(false);

    const outDir2 = await makeTempDir("pm-tc-setresult-out2-");
    const combined = await engine.validateAndBuild(projectDir, outDir2, LIMITS);
    expect(combined.validation.ok).toBe(false);
    expect(combined.artifact).toBeUndefined();
    expect(combined.validation.issues.some((i) => i.code === "TYPECHECK_ERROR" && i.message.includes("TS2339"))).toBe(true);
    expect(existsSync(path.join(outDir2, "assets", "main.js"))).toBe(false);

    await writeFile(mainPath, badSrc.replace('ctx.setResult("cleared", "finished")', 'ctx.setPhase("cleared", { title: "Finished", summary: "Complete" })'));
    expect((await engine.validate(projectDir, LIMITS)).ok).toBe(true);
  });

  it("validates all 10 physical Three.js templates with 0 diagnostics in dev and staged (spaces + Chinese path) layouts", async () => {
    const diskTemplates = (await readdir(path.join(threePkgDir, "templates"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(diskTemplates).toEqual([...PHYSICAL_THREE_TEMPLATES].sort());

    const devEngine = new Three3DEngineAdapter();
    for (const templateId of PHYSICAL_THREE_TEMPLATES) {
      const workDir = await makeTempDir(`pm-tc-dev-${templateId}-`);
      await devEngine.scaffold(workDir, templateId, `Dev ${templateId}`);
      const report = await devEngine.validate(workDir, LIMITS);
      expect(report.issues, `dev template ${templateId}`).toEqual([]);
      expect(report.ok, `dev template ${templateId}`).toBe(true);
    }

    // Isolated staged runtime under a path with spaces & Chinese characters (no repo node_modules fallback)
    const stagedBase = await makeTempDir("pm-tc-staged-");
    const unicodeRoot = path.join(stagedBase, "发布 路径 测试 空间");
    const { engineLibsDir } = await stageIsolatedRuntime(unicodeRoot);
    const stagedEngine = new Three3DEngineAdapter({ nodeModulesDir: engineLibsDir });

    clearCandidateTypecheckCaches();
    const coldStart = performance.now();
    const stagedBlankDir = path.join(unicodeRoot, "候选 项目 空格");
    await stagedEngine.scaffold(stagedBlankDir, "blank", "Staged Blank");
    const coldReport = await stagedEngine.validate(stagedBlankDir, LIMITS);
    const coldMs = performance.now() - coldStart;
    expect(coldReport.ok).toBe(true);
    expect(coldMs).toBeLessThan(10_000);

    for (const templateId of PHYSICAL_THREE_TEMPLATES) {
      const workDir = path.join(unicodeRoot, `模板 ${templateId}`);
      await stagedEngine.scaffold(workDir, templateId, `Staged ${templateId}`);
      const outDir = path.join(unicodeRoot, `out ${templateId}`);
      const res = await stagedEngine.validateAndBuild(workDir, outDir, LIMITS);
      expect(res.validation.issues.filter((i) => i.severity === "error"), `staged template ${templateId}`).toEqual([]);
      expect(res.validation.ok, `staged template ${templateId}`).toBe(true);
      expect(res.artifact).toBeDefined();
      expect(existsSync(path.join(outDir, "index.html"))).toBe(true);
      expect(existsSync(path.join(outDir, "assets", "main.js"))).toBe(true);
    }
  }, 60_000);

  it("checks the same executable JS as esbuild when a TSX namesake is present", async () => {
    const engine = new Three3DEngineAdapter();
    const dir = await makeTempDir("pm-tc-import-order-");
    await engine.scaffold(dir, "blank", "Import order");
    const main = path.join(dir, "src", "main.ts");
    await writeFile(main, `${await readFile(main, "utf8")}\nimport "./gameplay.js";\n`);
    await writeFile(path.join(dir, "src", "gameplay.tsx"), "export const safe = true;\n");
    await writeFile(path.join(dir, "src", "gameplay.js"), 'const state = { ready: true };\nstate.setResult("cleared");\n');
    const out = await makeTempDir("pm-tc-import-order-out-");
    const result = await engine.validateAndBuild(dir, out, LIMITS);
    expect(result.artifact).toBeUndefined();
    expect(result.validation.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "TYPECHECK_ERROR", file: "src/gameplay.js", message: expect.stringContaining("TS2339") }),
    ]));
  });

  it("blocks @ts-nocheck, forged runtime module declarations, candidate .d.ts overrides, tsconfig bypasses, node_modules & symlinks", async () => {
    const engine = new Three3DEngineAdapter();
    const baseProject = await makeTempDir("pm-tc-sec-");
    await engine.scaffold(baseProject, "blank", "Security Probe");
    const cleanMain = await readFile(path.join(baseProject, "src", "main.ts"), "utf8");

    // 1. @ts-nocheck is forbidden
    await writeFile(path.join(baseProject, "src", "main.ts"), `// @ts-nocheck\n${cleanMain}`, "utf8");
    const nocheckRes = await engine.validate(baseProject, LIMITS);
    expect(nocheckRes.ok).toBe(false);
    expect(nocheckRes.issues.some((i) => i.code === "TYPECHECK_ERROR" && i.message.includes("TS9001"))).toBe(true);

    // 2. Forged ambient module declaration in src/main.ts is forbidden
    await writeFile(
      path.join(baseProject, "src", "main.ts"),
      `declare module "@pressmake/three-runtime" { export interface FakeCtx { setResult(x: string): void; } }\n${cleanMain}`,
      "utf8",
    );
    const forgedRes = await engine.validate(baseProject, LIMITS);
    expect(forgedRes.ok).toBe(false);
    expect(forgedRes.issues.some((i) => i.code === "TYPECHECK_ERROR" && i.message.includes("TS9002"))).toBe(true);

    // 3. Candidate .d.ts and permissive tsconfig.json cannot bypass strictness or inject fake APIs
    await writeFile(
      path.join(baseProject, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: false, paths: { "@pressmake/three-runtime": ["./src/fake.d.ts"] } } }),
      "utf8",
    );
    await writeFile(
      path.join(baseProject, "src", "fake.d.ts"),
      `declare module "@pressmake/three-runtime" { export function createOriginalThreeGame(cfg: any): any; }\n`,
      "utf8",
    );
    await writeFile(
      path.join(baseProject, "src", "main.ts"),
      `${cleanMain}\nexport function bad(x) { return x.nope(); }\n`,
      "utf8",
    );
    const bypassRes = await engine.validate(baseProject, LIMITS);
    expect(bypassRes.ok).toBe(false);
    expect(bypassRes.issues.some((i) => i.code === "TYPECHECK_ERROR" && i.message.includes("TS7006"))).toBe(true);

    // 4. Candidate node_modules & external symlinks cannot satisfy unknown imports
    await rm(path.join(baseProject, "tsconfig.json"), { force: true });
    await rm(path.join(baseProject, "src", "fake.d.ts"), { force: true });
    await mkdir(path.join(baseProject, "node_modules", "evil-pkg"), { recursive: true });
    await writeFile(
      path.join(baseProject, "node_modules", "evil-pkg", "index.d.ts"),
      "export const evil: number;\n",
      "utf8",
    );
    const outsideDir = await makeTempDir("pm-tc-outside-");
    await writeFile(path.join(outsideDir, "secret.ts"), "export const secret = 42;\n", "utf8");
    await symlink(path.join(outsideDir, "secret.ts"), path.join(baseProject, "src", "linked.ts"));
    await writeFile(
      path.join(baseProject, "src", "main.ts"),
      `import { evil } from "evil-pkg";\nimport { secret } from "./linked";\nconsole.log(evil, secret);\n${cleanMain}`,
      "utf8",
    );
    const escapeRes = await engine.validate(baseProject, LIMITS);
    expect(escapeRes.ok).toBe(false);
    expect(escapeRes.issues.some((i) => i.severity === "error")).toBe(true);
  });

  it("supports trusted three/addons, JSON and .ts imports, invalidates cache on edits, and fails closed when staged typecheck payload is missing", async () => {
    const engine = new Three3DEngineAdapter();
    const projectDir = await makeTempDir("pm-tc-addons-");
    await engine.scaffold(projectDir, "blank", "Addons & Cache");
    await writeFile(path.join(projectDir, "src", "helper.ts"), `export const HELPER_GAIN: number = 2;\n`, "utf8");
    const cleanMain = await readFile(path.join(projectDir, "src", "main.ts"), "utf8");
    const withAddons = [
      `import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";`,
      `import { HELPER_GAIN } from "./helper.ts";`,
      `import cfg from "./config.json";`,
      cleanMain,
      `export const checkTypes = () => ({ loader: new GLTFLoader(), gain: HELPER_GAIN, schema: cfg.schemaVersion });`,
    ].join("\n");
    await writeFile(path.join(projectDir, "src", "main.ts"), withAddons, "utf8");

    const pass1 = await engine.validate(projectDir, LIMITS);
    expect(pass1.issues.filter((i) => i.severity === "error")).toEqual([]);
    expect(pass1.ok).toBe(true);

    // Edit helper to break typecheck -> cache MUST NOT return stale pass!
    await writeFile(path.join(projectDir, "src", "helper.ts"), `export const HELPER_GAIN: string = 123;\n`, "utf8");
    const failAfterEdit = await engine.validate(projectDir, LIMITS);
    expect(failAfterEdit.ok).toBe(false);
    expect(failAfterEdit.issues.some((i) => i.code === "TYPECHECK_ERROR" && i.file === "src/helper.ts" && i.message.includes("TS2322"))).toBe(true);

    // Staged layout missing adjacent typecheck/node_modules must fail closed (never fall back to dev repo).
    const brokenStage = await makeTempDir("pm-tc-missing-stage-");
    const { engineLibsDir: brokenEngineLibs, typecheckNodeModulesDir } = await stageIsolatedRuntime(brokenStage);
    const brokenEngine = new Three3DEngineAdapter({ nodeModulesDir: brokenEngineLibs });
    await writeFile(path.join(projectDir, "src", "helper.ts"), `export const HELPER_GAIN: number = 2;\n`, "utf8");
    expect((await brokenEngine.validate(projectDir, LIMITS)).ok).toBe(true);
    await rm(path.join(typecheckNodeModulesDir, "@types", "webxr", "index.d.ts"));
    const missingDeclaration = await brokenEngine.validate(projectDir, LIMITS);
    expect(missingDeclaration.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "TYPECHECK_ERROR", message: expect.stringMatching(/inventory.*manifest/) }),
    ]));
    await rm(path.dirname(typecheckNodeModulesDir), { recursive: true, force: true });
    const missingReport = await brokenEngine.validate(projectDir, LIMITS);
    expect(missingReport.ok).toBe(false);
    expect(missingReport.issues.some((i) => i.code === "TYPECHECK_ERROR" && /typecheck payload missing/i.test(i.message))).toBe(true);
  }, 45_000);

  it("flags uninterpolated fixed-step rAF loops via UNINTERPOLATED_FIXED_STEP_LOOP and clears when createFixedStepPresentation is used", async () => {
    const engine = new Three3DEngineAdapter();
    const dir = await makeTempDir("pm-tc-fixedstep-guard-");
    await engine.scaffold(dir, "blank", "Fixed Step Guard");

    const badMain = [
      "const FIXED_DT = 1 / 60;",
      "let accumulator = 0;",
      "let posX = 0;",
      "function animate() {",
      "  requestAnimationFrame(animate);",
      "  accumulator += 1 / 120;",
      "  while (accumulator >= FIXED_DT) {",
      "    posX += 1;",
      "    accumulator -= FIXED_DT;",
      "  }",
      "  void posX;",
      "}",
      "requestAnimationFrame(animate);",
    ].join("\n");
    await writeFile(path.join(dir, "src", "main.ts"), badMain, "utf8");

    const warned = await engine.validate(dir, LIMITS);
    expect(warned.ok).toBe(true);
    expect(warned.issues).toContainEqual(
      expect.objectContaining({
        severity: "warning",
        code: "UNINTERPOLATED_FIXED_STEP_LOOP",
        file: "src/main.ts",
      }),
    );

    const fixedMain = [
      'import { createFixedStepPresentation, lerpPresentationValue } from "@pressmake/game-sdk";',
      "const FIXED_DT = 1 / 60;",
      "let accumulator = 0;",
      "let posX = 0;",
      "const presentation = createFixedStepPresentation({ x: 0 }, (s) => ({ ...s }), (a, b, alpha) => ({ x: lerpPresentationValue(a.x, b.x, alpha) }));",
      "function animate() {",
      "  requestAnimationFrame(animate);",
      "  accumulator += 1 / 120;",
      "  while (accumulator >= FIXED_DT) {",
      "    posX += 1;",
      "    presentation.capture({ x: posX });",
      "    accumulator -= FIXED_DT;",
      "  }",
      "  void presentation.sample(accumulator, FIXED_DT);",
      "}",
      "requestAnimationFrame(animate);",
    ].join("\n");
    await writeFile(path.join(dir, "src", "main.ts"), fixedMain, "utf8");

    const clean = await engine.validate(dir, LIMITS);
    expect(clean.ok).toBe(true);
    expect(clean.issues).toEqual([]);
  });

  it("still flags uninterpolated loops when unrelated alpha division like opacity / 255 is present", async () => {
    const engine = new Three3DEngineAdapter();
    const dir = await makeTempDir("pm-tc-alpha-opacity-");
    await engine.scaffold(dir, "blank", "Opacity Alpha Guard");

    const misleadingMain = [
      "const FIXED_DT = 1 / 60;",
      "let accumulator = 0;",
      "let posX = 0;",
      "export function toAlpha(opacity: number): number {",
      "  const alpha = opacity / 255;",
      "  return alpha;",
      "}",
      "function animate() {",
      "  requestAnimationFrame(animate);",
      "  accumulator += 1 / 120;",
      "  while (accumulator >= FIXED_DT) {",
      "    posX += 1;",
      "    accumulator -= FIXED_DT;",
      "  }",
      "  void posX;",
      "}",
      "requestAnimationFrame(animate);",
    ].join("\n");
    await writeFile(path.join(dir, "src", "main.ts"), misleadingMain, "utf8");

    const report = await engine.validate(dir, LIMITS);
    expect(report.ok).toBe(true);
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        severity: "warning",
        code: "UNINTERPOLATED_FIXED_STEP_LOOP",
        file: "src/main.ts",
      }),
    );
  });

  it("never escalates 51+ pure warnings into an error or blocks valid builds, and prioritizes errors over warnings", async () => {
    const engine = new Three3DEngineAdapter();
    const dir = await makeTempDir("pm-tc-55-warnings-");
    const outDir = await makeTempDir("pm-tc-55-warnings-out-");
    await engine.scaffold(dir, "blank", "Many Warnings Valid Build");

    const imports: string[] = [];
    for (let i = 0; i < 55; i++) {
      const name = `loop_${String(i).padStart(2, "0")}`;
      imports.push(`import { run_${name} } from "./${name}.js";`);
      const loopFile = [
        "const FIXED_DT = 1 / 60;",
        `export function run_${name}(): number {`,
        "  let accumulator = 0;",
        "  let x = 0;",
        "  const step = () => {",
        "    requestAnimationFrame(step);",
        "    accumulator += 1 / 120;",
        "    while (accumulator >= FIXED_DT) {",
        "      x += 1;",
        "      accumulator -= FIXED_DT;",
        "    }",
        "  };",
        "  void step;",
        "  return x;",
        "}",
      ].join("\n");
      await writeFile(path.join(dir, "src", `${name}.ts`), loopFile, "utf8");
    }
    const calls = Array.from({ length: 55 }, (_, i) => `run_loop_${String(i).padStart(2, "0")}()`).join(" + ");
    await writeFile(
      path.join(dir, "src", "main.ts"),
      `${imports.join("\n")}\nexport const total = ${calls};\n`,
      "utf8",
    );

    const validated = await engine.validate(dir, LIMITS);
    expect(validated.ok).toBe(true);
    expect(validated.issues.some((i) => i.severity === "error")).toBe(false);
    expect(validated.issues).toHaveLength(50);
    expect(validated.issues.at(-1)).toMatchObject({
      severity: "warning",
      code: "TYPECHECK_WARNINGS_OMITTED",
      message: "Additional 6 warning(s) omitted",
    });

    // Valid project with 55 warnings must still bundle cleanly without CandidateTypecheckError!
    const built = await engine.validateAndBuild(dir, outDir, LIMITS);
    expect(built.validation.ok).toBe(true);
    expect(built.artifact).toBeDefined();
    expect(existsSync(path.join(outDir, "assets", "main.js"))).toBe(true);

    // Adding 1 real TS error sorted alphabetically AFTER all 55 warnings must fail and preserve the error first.
    await writeFile(
      path.join(dir, "src", "z_broken.ts"),
      "export const broken: number = 'not-a-number';\n",
      "utf8",
    );
    await writeFile(
      path.join(dir, "src", "main.ts"),
      `${imports.join("\n")}\nimport { broken } from "./z_broken.js";\nexport const total = broken + ${calls};\n`,
      "utf8",
    );

    const outDirFail = await makeTempDir("pm-tc-55-warnings-fail-out-");
    const failed = await engine.validateAndBuild(dir, outDirFail, LIMITS);
    expect(failed.validation.ok).toBe(false);
    expect(failed.artifact).toBeUndefined();
    expect(failed.validation.issues).toHaveLength(50);
    expect(failed.validation.issues[0]).toMatchObject({
      severity: "error",
      code: "TYPECHECK_ERROR",
      file: "src/z_broken.ts",
    });
    expect(failed.validation.issues.at(-1)).toMatchObject({
      severity: "warning",
      code: "TYPECHECK_WARNINGS_OMITTED",
      message: "Additional 7 warning(s) omitted",
    });
  });
});
