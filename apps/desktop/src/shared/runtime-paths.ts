import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Phaser2DEngineOptions } from "@pressmake/engine-phaser-2d";
import type { StudioEnginesOptions } from "@pressmake/studio-host/main";

export interface ResolveDesktopPathOptions {
  moduleUrl?: string;
  isPackaged?: boolean;
  resourcesPath?: string;
}

export interface DesktopRuntimePaths {
  isPackaged: boolean;
  appRootDir: string;
  rendererDir: string;
  preloadPath: string;
  workerEntryPath: string;
  driveHelperPath?: string;
  studioSkillsDir?: string;
  artKitDir: string;
  kitbashScriptPath: string;
  mcpCliPath?: string;
  engineOptions: Phaser2DEngineOptions;
  enginesOptions: StudioEnginesOptions;
}

/**
 * Resolves Press Make Desktop runtime paths cleanly across:
 * 1) Monorepo development (`apps/desktop/dist/...`)
 * 2) Packaged Electron apps (`.app/Contents/Resources/...` on macOS, `resources/...` on Windows)
 *
 * All templates, skills, and Phaser runtime modules live outside `app.asar` in
 * `resources/pressmake-runtime/` when packaged so `esbuild` and scaffold file copies work
 * identically on macOS arm64/x64 and Windows x64/arm64 with zero symlink or ASAR traps.
 */
export function resolveDesktopRuntimePaths(opts?: ResolveDesktopPathOptions): DesktopRuntimePaths {
  const currentFile = fileURLToPath(opts?.moduleUrl ?? import.meta.url);
  const currentDir = path.dirname(currentFile);
  // In dist/main/*.js or dist/shared/*.js, `..` is `dist`, `../..` is app root.
  // When bundled by stage-app into `build-stage/dist/main.mjs`, `..` is `build-stage`.
  const appRootDir = currentDir.endsWith(path.sep + "dist")
    ? path.resolve(currentDir, "..")
    : path.resolve(currentDir, "../..");

  const resourcesPath =
    opts?.resourcesPath ?? (process as unknown as { resourcesPath?: string }).resourcesPath;
  const packagedRuntimeRoot = resourcesPath
    ? path.join(resourcesPath, "pressmake-runtime")
    : null;
  const isPackaged =
    opts?.isPackaged ??
    Boolean(packagedRuntimeRoot && existsSync(path.join(packagedRuntimeRoot, "templates")));

  if (isPackaged) {
    const runtimeRoot = packagedRuntimeRoot ?? path.join(path.dirname(appRootDir), "pressmake-runtime");
    const rendererDir = path.join(appRootDir, "renderer");
    const preloadPath = path.join(appRootDir, "dist", "preload.cjs");
    // Studio UtilityProcess worker lives in unpacked `pressmake-runtime/worker/` alongside its
    // platform `esbuild` binary so child_process.spawn never sees an `app.asar` path on macOS/Windows!
    const workerEntryPath = path.join(runtimeRoot, "worker", "studio-worker.mjs");
    const packagedMcpPath = path.join(runtimeRoot, "worker", "pressmake-mcp.mjs");
    let hasPackagedMcp = false;
    try {
      hasPackagedMcp = statSync(packagedMcpPath, { throwIfNoEntry: false })?.isFile() ?? false;
    } catch {
      // Packaged builds still boot cleanly even when the optional standalone MCP bundle is absent.
    }
    return {
      isPackaged: true,
      appRootDir,
      rendererDir,
      preloadPath,
      workerEntryPath,
      ...(process.platform === "win32" ? {
        driveHelperPath: path.join(runtimeRoot, "bin", "pressmake-drive-type.exe"),
      } : {}),
      studioSkillsDir: path.join(runtimeRoot, "studio-skills"),
      artKitDir: path.join(runtimeRoot, "art-kit"),
      kitbashScriptPath: path.join(runtimeRoot, "kitbash", "build_kitbash.py"),
      ...(hasPackagedMcp ? { mcpCliPath: packagedMcpPath } : {}),
      engineOptions: {
        templatesDir: path.join(runtimeRoot, "templates"),
        skillsDir: path.join(runtimeRoot, "skills"),
        // Placed under `engine-libs` (not `node_modules`) so electron-builder never auto-prunes extraResources!
        nodeModulesDir: path.join(runtimeRoot, "engine-libs"),
      },
      enginesOptions: {
        phaser: {
          templatesDir: path.join(runtimeRoot, "templates"),
          skillsDir: path.join(runtimeRoot, "skills"),
          nodeModulesDir: path.join(runtimeRoot, "engine-libs"),
        },
        three: {
          templatesDir: path.join(runtimeRoot, "three-templates"),
          skillsDir: path.join(runtimeRoot, "three-skills"),
          nodeModulesDir: path.join(runtimeRoot, "engine-libs"),
        },
        godot: {
          templatesDir: path.join(runtimeRoot, "godot-templates"),
          skillsDir: path.join(runtimeRoot, "godot-skills"),
        },
      },
    };
  }

  // Monorepo dev layout (`apps/desktop`)
  const repoRoot = path.resolve(appRootDir, "../..");
  const phaserPkgRoot = path.join(repoRoot, "packages", "engines", "phaser-2d");
  const threePkgRoot = path.join(repoRoot, "packages", "engines", "three-3d");
  const godotPkgRoot = path.join(repoRoot, "packages", "engines", "godot-4");
  const workbenchDistDir = path.join(repoRoot, "apps", "workbench", "dist");
  const rendererDir = existsSync(path.join(workbenchDistDir, "index.html"))
    ? workbenchDistDir
    : path.join(appRootDir, "renderer");
  const cliEntryPath = path.join(repoRoot, "cli", "dist", "index.js");
  let hasCliEntry = false;
  try {
    hasCliEntry = statSync(cliEntryPath, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    // Development also works without a locally readable CLI build.
  }
  return {
    isPackaged: false,
    appRootDir,
    rendererDir,
    preloadPath: path.join(appRootDir, "dist", "preload", "index.cjs"),
    workerEntryPath: path.join(appRootDir, "dist", "worker", "studio-worker.js"),
    ...(process.platform === "win32" ? {
      driveHelperPath: path.join(repoRoot, "packages", "core", "dist", "bin", "pressmake-drive-type.exe"),
    } : {}),
    studioSkillsDir: path.join(repoRoot, "packages", "agent", "skills"),
    artKitDir: path.join(repoRoot, "packages", "core", "assets", "art-kit"),
    kitbashScriptPath: path.join(repoRoot, "packages", "core", "scripts", "kitbash", "build_kitbash.py"),
    ...(hasCliEntry ? { mcpCliPath: cliEntryPath } : {}),
    engineOptions: {
      templatesDir: path.join(phaserPkgRoot, "templates"),
      skillsDir: path.join(phaserPkgRoot, "skills"),
      nodeModulesDir: path.join(phaserPkgRoot, "node_modules"),
    },
    enginesOptions: {
      phaser: {
        templatesDir: path.join(phaserPkgRoot, "templates"),
        skillsDir: path.join(phaserPkgRoot, "skills"),
        nodeModulesDir: path.join(phaserPkgRoot, "node_modules"),
      },
      three: {
        templatesDir: path.join(threePkgRoot, "templates"),
        skillsDir: path.join(threePkgRoot, "skills"),
        nodeModulesDir: path.join(threePkgRoot, "node_modules"),
      },
      godot: {
        templatesDir: path.join(godotPkgRoot, "templates"),
        skillsDir: path.join(godotPkgRoot, "skills"),
      },
    },
  };
}

/** Resolves the bundled offline Art Kit directory (dev monorepo or packaged `pressmake-runtime/art-kit/`). */
export function resolveBundledArtKitDir(opts?: ResolveDesktopPathOptions): string {
  return resolveDesktopRuntimePaths(opts).artKitDir;
}

/** Resolves the bundled Blender kitbash builder script (`build_kitbash.py`). */
export function resolveBundledKitbashScript(opts?: ResolveDesktopPathOptions): string {
  return resolveDesktopRuntimePaths(opts).kitbashScriptPath;
}
