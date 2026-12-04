import { copyFile, lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  AssetsManifestSchema,
  DesignConstraintsSchema,
  GameConfigSchema,
  inferArtifactContentType,
  meetsGodotMinimumVersion,
  minimumGodotVersionForTemplate,
  type ArtifactFileEntry,
  type BuiltArtifact,
  type EngineAdapter,
  type EngineEnvironmentStatus,
  type PlaytestProfile,
  type ProjectMeta,
  type RunLimits,
  type ValidationIssue,
  type ValidationReport,
} from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256FileStreaming } from "@pressmake/protocol/node";
import {
  diagnoseGodotBuild,
  findGodotExecutable,
  isSelfContainedGodot,
  parseGodotVersion,
  type GodotBuildProblem,
  type ParsedGodotBuild,
} from "./discovery.js";
import {
  GodotSandboxUnavailableError,
  ensureWebExportPreset,
  exportGodotWeb,
  precompressGodotWebArtifacts,
  readGodotExecutableVersion,
  runGodotHeadless,
  scanGodotScriptsForUnsafeApis,
  upgradeLegacyGodotBridgeIfNeeded,
} from "./runner.js";
import { GODOT_WEB_TEMPLATE_FILES, getGodotTemplatesFolder, hasGodotWebTemplates } from "./templates.js";

const RAW_PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG_ROOT =
  RAW_PKG_ROOT.includes("app.asar") && !RAW_PKG_ROOT.includes("app.asar.unpacked")
    ? RAW_PKG_ROOT.replace("app.asar", "app.asar.unpacked")
    : RAW_PKG_ROOT;
const DEFAULT_TEMPLATES_DIR = path.join(PKG_ROOT, "templates");
const DEFAULT_SKILLS_DIR = path.join(PKG_ROOT, "skills");

export interface Godot4EngineOptions {
  templatesDir?: string;
  skillsDir?: string;
  godotPath?: string;
  /** Optional explicit Godot Web export templates folder resolved by Main (keeps Worker env sandbox minimal). */
  templatesFolder?: string;
}

export interface GodotEnvironmentStatus extends EngineEnvironmentStatus {
  found: boolean;
  build?: ParsedGodotBuild;
  problem: GodotBuildProblem | null;
  webTemplatesInstalled: boolean;
  templatesFolder?: string;
  selfContained: boolean;
}

const ALLOWED_SKELETONS = new Set(["blank", "lantern-hopper", "puzzle-room-3d", "forward-plus-3d"]);
const DEFAULT_SCENE_BY_SKELETON: Record<string, string> = {
  blank: "main",
  "lantern-hopper": "lantern-main",
  "puzzle-room-3d": "puzzle-room-main",
  "forward-plus-3d": "forward-plus-main",
};
const REQUIRED_FILES = [
  "project.godot",
  "src/config.json",
  "design-constraints.json",
  "src/assets.manifest.json",
] as const;

async function forwardPlusVersionError(workspace: string, env: GodotEnvironmentStatus): Promise<string | undefined> {
  const project = await readFile(path.join(workspace, "project.godot"), "utf8");
  const features = /^config\/features\s*=\s*PackedStringArray\(([^\n]*)\)/m.exec(project)?.[1] ?? "";
  // Legacy Forward+ projects are allowed on older Godot versions. The starter
  // advertises its higher engine requirement in the project feature list.
  const minimum = minimumGodotVersionForTemplate("forward-plus-3d");
  if (!features.includes(`"${minimum}"`) || !features.includes('"Forward Plus"')) return undefined;
  if (env.build && meetsGodotMinimumVersion(env.build.number, minimum)) return undefined;
  return `forward-plus-3d requires Godot ${minimum}+ (detected ${env.version ?? "no compatible Godot executable"})`;
}

export async function probeGodotEnvironment(
  explicitPath?: string | null,
  signal?: AbortSignal,
  opts?: { templatesFolder?: string },
): Promise<GodotEnvironmentStatus> {
  const executablePath = await findGodotExecutable(explicitPath);
  if (!executablePath) {
    return {
      available: false,
      found: false,
      problem: null,
      webTemplatesInstalled: false,
      selfContained: false,
      details: "未检测到本机 Godot 4。请安装 Godot 4.3+ 标准版，或在设置中指定 Godot 可执行文件路径。",
    };
  }
  let version: string | null = null;
  let sandboxBlocked = false;
  try {
    version = await readGodotExecutableVersion(executablePath, signal);
  } catch (error) {
    signal?.throwIfAborted();
    sandboxBlocked = error instanceof GodotSandboxUnavailableError;
  }
  const build = parseGodotVersion(version);
  if (!version || !build) {
    return {
      available: false,
      found: true,
      executablePath,
      problem: "unknown",
      webTemplatesInstalled: false,
      selfContained: false,
      details: sandboxBlocked
        ? "已找到 Godot，但当前环境无法启动 macOS 隔离检查（sandbox_apply）。尚未检查 Web 模板；请在常规桌面环境中重新检测。"
        : "已找到 Godot，但未能读取有效版本号。请确认可执行文件能正常启动，再重新检测；尚未检查 Web 模板。",
    };
  }
  const problem = diagnoseGodotBuild(build);
  const selfContained = await isSelfContainedGodot(executablePath);
  const templatesFolder =
    opts?.templatesFolder?.trim() || getGodotTemplatesFolder(version, { executablePath, selfContained });
  const webTemplatesInstalled = await hasGodotWebTemplates(version, {
    folder: templatesFolder,
    executablePath,
    selfContained,
  });

  let details = `Godot ${version} 已就绪，单线程 Web 导出模板已安装。`;
  if (problem === "old") {
    details = `当前 Godot ${version} 低于 4.3，暂不支持免线程 Web 导出，请升级到 Godot 4.3+ 标准版。`;
  } else if (problem === "mono") {
    details = `当前检测到 Godot .NET/C# 版（${version}）；Godot 4 暂不支持将 C# 导出到 Web，纯 GDScript 项目请使用标准版 Godot。`;
  } else if (problem === "custom") {
    details = `当前为非官方 Godot 构建（${version}），请在 Godot 编辑器内手动安装对应导出模板。`;
  } else if (!webTemplatesInstalled) {
    details = `已检测到 Godot ${version}，缺少 Web 导出模板（支持一键精准下载约 17 MB，无需下载 1 GB 全量包）。`;
  }

  return {
    available: problem === null && webTemplatesInstalled,
    found: true,
    executablePath,
    version,
    ...(build ? { build } : {}),
    problem,
    webTemplatesInstalled,
    templatesFolder,
    selfContained,
    details,
  };
}

export class Godot4EngineAdapter implements EngineAdapter {
  readonly id = "godot-4" as const;
  readonly displayName = "Godot 4";
  private readonly templatesRoot: string;
  private readonly skillsRoot: string;
  private readonly godotPath: string | undefined;
  private readonly templatesFolder: string | undefined;

  constructor(options?: Godot4EngineOptions) {
    this.templatesRoot = options?.templatesDir ?? DEFAULT_TEMPLATES_DIR;
    this.skillsRoot = options?.skillsDir ?? DEFAULT_SKILLS_DIR;
    this.godotPath = options?.godotPath;
    this.templatesFolder = options?.templatesFolder;
  }

  async detectEnvironment(): Promise<GodotEnvironmentStatus> {
    return probeGodotEnvironment(
      this.godotPath,
      undefined,
      this.templatesFolder ? { templatesFolder: this.templatesFolder } : undefined,
    );
  }

  skillsDir(): string {
    return this.skillsRoot;
  }

  async scaffold(
    targetDir: string,
    skeletonId: string,
    projectName: string,
    opts?: { allowExistingPressMakeDir?: boolean },
  ): Promise<void> {
    const resolvedSkeleton = skeletonId || "lantern-hopper";
    if (!ALLOWED_SKELETONS.has(resolvedSkeleton)) {
      throw new Error(
        `Unknown or disallowed godot-4 skeleton "${resolvedSkeleton}" (allowed: ${[...ALLOWED_SKELETONS].join(", ")})`,
      );
    }
    const templateRoot = path.join(this.templatesRoot, resolvedSkeleton);
    const resolvedTarget = path.resolve(targetDir);

    await assertNoSymlinkAncestors(resolvedTarget);
    try {
      const existing = await lstat(resolvedTarget);
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new Error(`Invalid Godot scaffold target: ${targetDir}`);
      }
      const entries = await readdir(resolvedTarget);
      const nonMeta = entries.filter(
        (e) => e !== ".DS_Store" && !(opts?.allowExistingPressMakeDir && e === ".pressmake"),
      );
      if (nonMeta.length > 0) {
        throw new Error(`Refusing to scaffold into non-empty directory "${targetDir}"`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    await copyRecursiveNoSymlinks(templateRoot, resolvedTarget);

    const title = projectName.trim();
    if (title) {
      const dcPath = path.join(resolvedTarget, "design-constraints.json");
      const dc = DesignConstraintsSchema.parse(JSON.parse(await readFile(dcPath, "utf8")));
      dc.gameTitle = title;
      await writeFile(dcPath, `${JSON.stringify(dc, null, 2)}\n`, "utf8");

      const pgPath = path.join(resolvedTarget, "project.godot");
      const pg = await readFile(pgPath, "utf8");
      const updated = pg.replace(/^config\/name=".*"$/m, () => `config/name=${JSON.stringify(title)}`);
      await writeFile(pgPath, updated, "utf8");
    }
  }

  async validate(workspaceDir: string, limits: RunLimits): Promise<ValidationReport> {
    const start = Date.now();
    const issues: ValidationIssue[] = [];

    for (const rel of REQUIRED_FILES) {
      try {
        const st = await lstat(path.join(workspaceDir, rel));
        if (st.isSymbolicLink() || !st.isFile()) {
          issues.push({
            severity: "error",
            code: "MISSING_FILE",
            message: `Required Godot project file is missing or symlink: ${rel}`,
            file: rel,
          });
        }
      } catch {
        issues.push({
          severity: "error",
          code: "MISSING_FILE",
          message: `Missing required Godot project file: ${rel}`,
          file: rel,
        });
      }
    }

    await validateJsonSchema(path.join(workspaceDir, "src/config.json"), "src/config.json", GameConfigSchema, issues);
    await validateJsonSchema(
      path.join(workspaceDir, "design-constraints.json"),
      "design-constraints.json",
      DesignConstraintsSchema,
      issues,
    );
    await validateJsonSchema(
      path.join(workspaceDir, "src/assets.manifest.json"),
      "src/assets.manifest.json",
      AssetsManifestSchema,
      issues,
    );

    const unsafeScripts = await scanGodotScriptsForUnsafeApis(workspaceDir);
    for (const u of unsafeScripts) {
      issues.push({
        severity: "error",
        code: "GODOT_UNSAFE_API",
        message: u.message,
        file: u.file,
      });
    }

    if (issues.some((i) => i.severity === "error")) {
      return { ok: false, issues, durationMs: Date.now() - start };
    }

    // Run isolated 60-frame headless check via local Godot 4.3+ when installed!
    const env = await probeGodotEnvironment(
      this.godotPath,
      limits.signal,
      this.templatesFolder ? { templatesFolder: this.templatesFolder } : undefined,
    );
    const versionError = await forwardPlusVersionError(workspaceDir, env);
    if (versionError) {
      issues.push({ severity: "error", code: "GODOT_FORWARD_PLUS_VERSION", message: versionError, file: "project.godot" });
    } else if (env.found && env.executablePath && env.problem === null) {
      const canonicalWs = await realpath(workspaceDir);
      const res = await runGodotHeadless(env.executablePath, canonicalWs, {
        frames: 60,
        ...(limits.signal ? { signal: limits.signal } : {}),
        timeoutMs: Math.min(limits.timeoutMs, 60_000),
      });
      if (res.exitCode !== 0 || res.errors.length > 0) {
        for (const errLine of res.errors.length > 0 ? res.errors : [`Godot headless exited with code ${res.exitCode}`]) {
          issues.push({
            severity: "error",
            code: "GODOT_HEADLESS_ERROR",
            message: errLine,
          });
        }
      }
    }

    return {
      ok: !issues.some((i) => i.severity === "error"),
      issues,
      durationMs: Date.now() - start,
    };
  }

  async build(stagingDir: string, outDir: string, limits: RunLimits): Promise<BuiltArtifact> {
    const start = Date.now();
    const env = await probeGodotEnvironment(
      this.godotPath,
      limits.signal,
      this.templatesFolder ? { templatesFolder: this.templatesFolder } : undefined,
    );
    const versionError = await forwardPlusVersionError(stagingDir, env);
    if (versionError) throw new Error(versionError);
    if (!env.found || !env.executablePath) {
      throw new Error(
        "未检测到本机 Godot 4：请安装 Godot 4.3+ 标准版或在「设置 → Godot」中指定可执行文件路径。",
      );
    }
    if (env.problem !== null) {
      throw new Error(env.details ?? `Unsupported Godot build (${env.problem})`);
    }
    if (!env.webTemplatesInstalled) {
      throw new Error(
        `本机 Godot ${env.version ?? ""} 尚未安装 Web 导出模板：请在右侧 Godot 状态面板点击「一键下载 Web 模板（约 17 MB）」后再试。`,
      );
    }

    const canonicalStaging = await realpath(stagingDir);
    const exportRes = await exportGodotWeb(env.executablePath, canonicalStaging, outDir, {
      ...(limits.signal ? { signal: limits.signal } : {}),
      timeoutMs: Math.max(limits.timeoutMs, 240_000),
      ...(env.templatesFolder ? { templatesFolder: env.templatesFolder } : {}),
    });

    const compression = await precompressGodotWebArtifacts(outDir, {
      ...(limits.signal ? { signal: limits.signal } : {}),
    });
    const relFiles = await listRelativeFilesNoSymlinks(outDir);
    const files: ArtifactFileEntry[] = [];
    let totalBytes = 0;
    for (const rel of relFiles) {
      const hash = await sha256FileStreaming(path.join(outDir, rel), limits.signal);
      totalBytes += hash.bytes;
      files.push({ path: rel, ...hash, contentType: inferArtifactContentType(rel) });
    }

    const hashed = normalizeAndHashManifest({
      schemaVersion: 1,
      engineId: this.id,
      entry: "index.html",
      servingProfile: "standard-static",
      files,
      totalBytes,
    });

    return {
      manifest: hashed.canonicalManifest,
      artifactDigestHex: hashed.artifactDigestHex,
      artifactDigestLabel: hashed.artifactDigestLabel,
      outDir,
      durationMs: Date.now() - start,
      warnings: [...exportRes.errors, ...compression.warnings],
      builtFromSourceRev: exportRes.builtFromSourceRev,
    };
  }

  playtestProfile(project: ProjectMeta): PlaytestProfile {
    return {
      engineId: this.id,
      skeletonId: project.skeletonId,
      ...(project.archetypeId ? { archetypeId: project.archetypeId } : {}),
      ...(project.lookPreset ? { lookPreset: project.lookPreset } : {}),
      ...(project.worldTheme ? { worldTheme: project.worldTheme } : {}),
      ...(project.sceneAuditPolicy ? { sceneAuditPolicy: project.sceneAuditPolicy } : {}),
      viewports: [
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      ],
      bootTimeoutMs: 25_000,
      requiresWebGL: true,
      requiresPressMakeHook: true,
      allowSmokePromotion: false,
      mandatoryAssertions: [
        "boot_no_errors",
        "seed_and_scene_bound",
        "start_transitions_to_playing",
        "real_input_moves_player",
        "restart_resets_state_cleanly",
        "no_horizontal_overflow",
      ],
      ...(project.skeletonId === "puzzle-room-3d" ? { gameplayMode: "sandbox-pointer" as const } : {}),
      ...(project.skeletonId === "forward-plus-3d" || (project.skeletonId === "blank" && project.archetypeId) ? { gameplayMode: "generic-interactive" as const } : {}),
      ...(project.skeletonId === "forward-plus-3d" ? { requireAudioResponse: false } : {}),
      defaultSeed: 42,
      defaultSceneId: DEFAULT_SCENE_BY_SKELETON[project.skeletonId] ?? "lantern-main",
    };
  }

  async prepareCandidateWorkspace(workspaceDir: string): Promise<void> {
    const upgraded = await upgradeLegacyGodotBridgeIfNeeded(workspaceDir, this.templatesRoot);
    if (upgraded) {
      await ensureWebExportPreset(workspaceDir);
    }
  }
}

async function listRelativeFilesNoSymlinks(rootDir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) throw new Error(`Symlink forbidden in Godot build output: ${full}`);
      if (st.isDirectory()) await walk(full);
      else if (st.isFile()) out.push(path.relative(rootDir, full).split(path.sep).join("/"));
    }
  }
  await walk(rootDir);
  return out.sort();
}

async function copyRecursiveNoSymlinks(src: string, dest: string): Promise<void> {
  await mkdir(dest, { recursive: true });
  const entries = await readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    const st = await lstat(s);
    if (st.isSymbolicLink()) throw new Error(`Symlink forbidden while copying template: ${s}`);
    if (st.isDirectory()) await copyRecursiveNoSymlinks(s, d);
    else if (st.isFile()) await copyFile(s, d);
  }
}

const DARWIN_SYSTEM_ROOT_LINKS = new Set(["/var", "/tmp", "/etc"]);

async function assertNoSymlinkAncestors(targetPath: string): Promise<void> {
  let cur = path.resolve(targetPath);
  while (true) {
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        if (!(process.platform === "darwin" && DARWIN_SYSTEM_ROOT_LINKS.has(cur))) {
          throw new Error(`Symlink ancestor forbidden: ${cur}`);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return;
    cur = parent;
  }
}

async function validateJsonSchema(
  absPath: string,
  relPath: string,
  schema: z.ZodTypeAny,
  issues: ValidationIssue[],
): Promise<void> {
  try {
    const raw = await readFile(absPath, "utf8");
    const parsed = JSON.parse(raw);
    const res = schema.safeParse(parsed);
    if (!res.success) {
      for (const issue of res.error.issues) {
        issues.push({
          severity: "error",
          code: "SCHEMA_INVALID",
          message: `${issue.path.join(".") || "(root)"}: ${issue.message}`,
          file: relPath,
        });
      }
    }
  } catch (err) {
    issues.push({
      severity: "error",
      code: "JSON_INVALID",
      message: err instanceof Error ? err.message : String(err),
      file: relPath,
    });
  }
}
