import { constants as fsConstants } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface ParsedGodotBuild {
  raw: string;
  number: string;
  major: number;
  minor: number;
  patch: number;
  status: string;
  mono: boolean;
  official: boolean;
  /** Exact folder name Godot expects under `export_templates/` (e.g. `4.3.stable`, `4.4.beta1.mono`). */
  folder: string;
}

export type GodotBuildProblem = "old" | "mono" | "custom" | "unknown";

export interface FindGodotOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  steamRoot?: string;
}

/**
 * Parses a `godot --version` output line (e.g. `4.3.stable.official.77dcf97d8`,
 * `4.4.beta1.mono.official.4ce466d7f`) into structured version & build metadata.
 */
export function parseGodotVersion(versionLine: string | null | undefined): ParsedGodotBuild | undefined {
  const raw = String(versionLine ?? "").trim().split(/\r?\n/).pop()?.trim() ?? "";
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?\.([a-z]+\d*)((?:\.[a-z0-9]+)*)/.exec(raw);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] ? Number(match[3]) : 0;
  const number = match[3] ? `${major}.${minor}.${patch}` : `${major}.${minor}`;
  const status = match[4]!;
  const flags = (match[5] ?? "").split(".").filter(Boolean);
  const mono = flags.includes("mono");
  const official = flags.includes("official");
  return {
    raw,
    number,
    major,
    minor,
    patch,
    status,
    mono,
    official,
    folder: `${number}.${status}${mono ? ".mono" : ""}`,
  };
}

/**
 * Diagnoses whether a detected Godot build can export single-threaded Web builds via official templates.
 * - `< 4.3`: single-threaded Web export (`variant/thread_support=false`) requires Godot 4.3+
 * - `mono`: Godot 4 .NET/C# builds do not ship Web export templates
 * - `!official`: custom builds do not match official GitHub Release `.tpz` archives
 */
export function diagnoseGodotBuild(build: ParsedGodotBuild | undefined): GodotBuildProblem | null {
  if (!build) return "unknown";
  if (build.major < 4 || (build.major === 4 && build.minor < 3)) return "old";
  if (build.mono && build.major >= 4) return "mono";
  if (!build.official) return "custom";
  return null;
}

/** Detects Godot portable self-contained mode (`_sc_` or `._sc_` next to the executable on Win/Linux). */
export async function isSelfContainedGodot(
  executablePath: string | null | undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!executablePath || platform === "darwin") return false;
  const dir = path.dirname(executablePath);
  for (const marker of ["_sc_", "._sc_"]) {
    const exists = await stat(path.join(dir, marker)).then(() => true, () => false);
    if (exists) return true;
  }
  return false;
}

async function isRunnableFile(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return false;
    if (platform !== "win32") {
      await access(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key];
  if (direct) return direct;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && v) return v;
  }
  return undefined;
}

function parseWindowsReleaseSemver(filename: string): [number, number, number] | null {
  // Match official Windows Godot 4 release binaries, strictly excluding `_console.exe`!
  if (/_console\.exe$/i.test(filename)) return null;
  const m = /^Godot_v(\d+)\.(\d+)(?:\.(\d+))?[._-][^\\/]+\.exe$/i.exec(filename);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : 0];
}

function compareSemverDesc(a: [number, number, number], b: [number, number, number]): number {
  if (a[0] !== b[0]) return b[0] - a[0];
  if (a[1] !== b[1]) return b[1] - a[1];
  return b[2] - a[2];
}

function windowsArchPriority(filename: string, hostArch: string): number | null {
  const lower = filename.toLowerCase();
  const isArm64 = /arm64/.test(lower);
  const isX64 = /win64|x86_64|x64/.test(lower);
  const isWin32 = /win32|x86_32/.test(lower);
  if (hostArch === "arm64") {
    if (isArm64) return 3;
    if (isX64) return 2;
    if (isWin32) return 1;
    return 2;
  }
  if (isArm64) return null;
  if (isX64) return 3;
  if (isWin32) return 1;
  return 2;
}

function isSupportedWindowsReleaseVersion(ver: [number, number, number], filename: string): boolean {
  if (filename.toLowerCase().split(/[._-]/).includes("mono")) return false;
  return ver[0] > 4 || (ver[0] === 4 && ver[1] >= 3);
}

async function scanWindowsDirForGodot(dir: string, hostArch: string): Promise<string | undefined> {
  const entries = await readdir(dir).catch(() => []);
  const releaseMatches: Array<{
    file: string;
    ver: [number, number, number];
    supported: boolean;
    archScore: number;
  }> = [];
  for (const name of entries) {
    const ver = parseWindowsReleaseSemver(name);
    if (!ver) continue;
    const archScore = windowsArchPriority(name, hostArch);
    if (archScore === null) continue;
    releaseMatches.push({
      file: name,
      ver,
      supported: isSupportedWindowsReleaseVersion(ver, name),
      archScore,
    });
  }
  releaseMatches.sort((a, b) => {
    // Always prioritize usable Godot 4.3+ standard builds over incompatible <4.3 / mono builds!
    if (a.supported !== b.supported) return a.supported ? -1 : 1;
    if (a.archScore !== b.archScore) return b.archScore - a.archScore;
    return compareSemverDesc(a.ver, b.ver);
  });
  for (const item of releaseMatches) {
    const full = path.join(dir, item.file);
    if (await isRunnableFile(full, "win32")) return full;
  }
  const plainNames =
    hostArch === "arm64"
      ? ["godot4.exe", "godot.exe", "Godot.exe", "godot.windows.editor.arm64.exe", "godot.windows.editor.x86_64.exe"]
      : ["godot4.exe", "godot.exe", "Godot.exe", "godot.windows.editor.x86_64.exe"];
  for (const plain of plainNames) {
    const full = path.join(dir, plain);
    if (await isRunnableFile(full, "win32")) return full;
  }
  return undefined;
}

async function parseSteamLibraryPaths(steamRoot: string): Promise<string[]> {
  const libraries = new Set<string>([steamRoot]);
  const vdfPath = path.join(steamRoot, "steamapps", "libraryfolders.vdf");
  const content = await readFile(vdfPath, "utf8").catch(() => "");
  if (content) {
    const re = /"path"\s+"([^"]+)"/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) !== null) {
      const unescaped = match[1]!.replace(/\\\\/g, "\\").trim();
      if (unescaped) libraries.add(unescaped);
    }
  }
  return [...libraries];
}

/**
 * Cross-platform local Godot 4 executable discovery:
 * 1) Explicit user setting (`explicitPath`)
 * 2) `GODOT_PATH` environment variable
 * 3) Platform PATH & standard install directories (macOS `/Applications/Godot*.app` + Homebrew;
 *    Windows official versioned `.exe` newest-first skipping `_console.exe` + WinGet + Scoop +
 *    all drives' Steam `libraryfolders.vdf`; Linux `godot4` / `godot`)
 */
export async function findGodotExecutable(
  explicitPath?: string | null,
  opts?: FindGodotOptions,
): Promise<string | undefined> {
  const platform = opts?.platform ?? process.platform;
  const hostArch = opts?.arch ?? process.arch;
  const env = opts?.env ?? process.env;
  const home = opts?.home ?? os.homedir();
  const pathSep = platform === "win32" && process.platform !== "win32" && !readEnvCaseInsensitive(env, "PATH")?.includes(";")
    ? path.delimiter
    : platform === "win32"
      ? ";"
      : ":";

  // 1. Explicit configured path
  const trimmedExplicit = explicitPath?.trim();
  if (trimmedExplicit && (await isRunnableFile(trimmedExplicit, platform))) {
    return trimmedExplicit;
  }

  // 2. GODOT_PATH environment variable
  const envGodot = readEnvCaseInsensitive(env, "GODOT_PATH")?.trim();
  if (envGodot && (await isRunnableFile(envGodot, platform))) {
    return envGodot;
  }

  const rawPath = readEnvCaseInsensitive(env, "PATH") ?? "";
  const pathDirs = rawPath
    .split(pathSep)
    .map((s) => s.trim())
    .filter(Boolean);

  if (platform === "win32") {
    for (const dir of pathDirs) {
      const hit = await scanWindowsDirForGodot(dir, hostArch);
      if (hit) return hit;
    }

    const scoopDir = path.join(home, "scoop", "shims");
    const scoopHit = await scanWindowsDirForGodot(scoopDir, hostArch);
    if (scoopHit) return scoopHit;

    const localAppData =
      readEnvCaseInsensitive(env, "LOCALAPPDATA") ?? path.join(home, "AppData", "Local");
    const wingetHit = await scanWindowsDirForGodot(
      path.join(localAppData, "Microsoft", "WinGet", "Links"),
      hostArch,
    );
    if (wingetHit) return wingetHit;

    const steamRoots = opts?.steamRoot
      ? [opts.steamRoot]
      : [
          path.join(readEnvCaseInsensitive(env, "PROGRAMFILES(X86)") ?? "C:\\Program Files (x86)", "Steam"),
          path.join(readEnvCaseInsensitive(env, "PROGRAMFILES") ?? "C:\\Program Files", "Steam"),
        ];
    for (const steamRoot of steamRoots) {
      const libs = await parseSteamLibraryPaths(steamRoot);
      for (const lib of libs) {
        const hit = await scanWindowsDirForGodot(
          path.join(lib, "steamapps", "common", "Godot Engine"),
          hostArch,
        );
        if (hit) return hit;
      }
    }
    return undefined;
  }

  if (platform === "darwin") {
    // Check standard macOS .app bundles first + PATH + Homebrew
    const appRoots = ["/Applications", path.join(home, "Applications")];
    for (const appRoot of appRoots) {
      const entries = (await readdir(appRoot).catch(() => []))
        .filter((name) => /^Godot.*\.app$/i.test(name))
        .sort()
        .reverse();
      for (const bundle of entries) {
        const bin = path.join(appRoot, bundle, "Contents", "MacOS", "Godot");
        if (await isRunnableFile(bin, "darwin")) return bin;
      }
    }
    const macDirs = [...pathDirs, "/opt/homebrew/bin", "/usr/local/bin"];
    for (const dir of macDirs) {
      for (const name of ["godot4", "godot"]) {
        const full = path.join(dir, name);
        if (await isRunnableFile(full, "darwin")) return full;
      }
    }
    return undefined;
  }

  // Linux / POSIX
  for (const dir of pathDirs) {
    for (const name of ["godot4", "godot"]) {
      const full = path.join(dir, name);
      if (await isRunnableFile(full, platform)) return full;
    }
  }
  return undefined;
}
