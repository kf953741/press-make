import { constants as fsConstants } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

// Exposed by the browser entry point. The verifier kernel stays browser-package-free.
export { chromium };

export interface ResolvedBrowserBinary {
  executablePath?: string;
  source: string;
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return false;
    await access(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function scanPlaywrightCache(cacheDir: string): Promise<string | null> {
  let entries: string[];
  try {
    entries = await readdir(cacheDir);
  } catch {
    return null;
  }

  const fullChromiumDirs = entries
    .filter((e) => /^chromium-\d+$/.test(e))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  const headlessDirs = entries
    .filter((e) => /^chromium_headless_shell-\d+$/.test(e))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));

  const platformCandidates = (dir: string) => [
    // macOS
    path.join(cacheDir, dir, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
    path.join(cacheDir, dir, "chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
    path.join(cacheDir, dir, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
    path.join(cacheDir, dir, "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
    path.join(cacheDir, dir, "chrome-headless-shell-mac-x64", "chrome-headless-shell"),
    // Windows
    path.join(cacheDir, dir, "chrome-win64", "chrome.exe"),
    path.join(cacheDir, dir, "chrome-win", "chrome.exe"),
    path.join(cacheDir, dir, "chrome-headless-shell-win64", "chrome-headless-shell.exe"),
    path.join(cacheDir, dir, "chrome-headless-shell-win32", "chrome-headless-shell.exe"),
    // Linux
    path.join(cacheDir, dir, "chrome-linux64", "chrome"),
    path.join(cacheDir, dir, "chrome-linux", "chrome"),
    path.join(cacheDir, dir, "chrome-headless-shell-linux64", "chrome-headless-shell"),
  ];

  for (const dir of [...fullChromiumDirs, ...headlessDirs]) {
    for (const candidate of platformCandidates(dir)) {
      if (await isExecutable(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Resolves a local Chromium binary with zero cloud dependency across macOS, Windows & Linux:
 * 1) Explicit path / `PRESSMAKE_CHROMIUM_PATH`
 * 2) `playwright-core`'s bundled `chromium.executablePath()`
 * 3) Local `ms-playwright` cache (`chromium-*` or `chromium_headless_shell-*`)
 * 4) System Chrome / Chromium / Edge fallback (dev & Windows arm64 fallback)
 */
export async function resolveChromiumBinary(
  explicitPath?: string,
): Promise<ResolvedBrowserBinary> {
  const envPath = explicitPath ?? process.env.PRESSMAKE_CHROMIUM_PATH;
  if (envPath && (await isExecutable(envPath))) {
    return { executablePath: envPath, source: "env" };
  }

  try {
    const pwDefault = chromium.executablePath();
    if (pwDefault && (await isExecutable(pwDefault))) {
      return { executablePath: pwDefault, source: "playwright-default" };
    }
  } catch {
    // Fallback to cache scan
  }

  const cacheDirs: string[] = [
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    path.join(os.homedir(), ".cache", "ms-playwright"),
  ];
  if (process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== "0") {
    cacheDirs.unshift(process.env.PLAYWRIGHT_BROWSERS_PATH);
  }
  if (process.env.LOCALAPPDATA) {
    cacheDirs.push(path.join(process.env.LOCALAPPDATA, "ms-playwright"));
  }
  for (const dir of cacheDirs) {
    const found = await scanPlaywrightCache(dir);
    if (found) {
      return { executablePath: found, source: "ms-playwright-cache" };
    }
  }

  const systemCandidates: string[] =
    process.platform === "win32"
      ? [
          ...(process.env.PROGRAMFILES
            ? [
                path.join(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
                path.join(process.env.PROGRAMFILES, "Microsoft", "Edge", "Application", "msedge.exe"),
              ]
            : []),
          ...(process.env["PROGRAMFILES(X86)"]
            ? [
                path.join(process.env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe"),
                path.join(process.env["PROGRAMFILES(X86)"], "Microsoft", "Edge", "Application", "msedge.exe"),
              ]
            : []),
          ...(process.env.LOCALAPPDATA
            ? [
                path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
                path.join(process.env.LOCALAPPDATA, "Microsoft", "Edge", "Application", "msedge.exe"),
              ]
            : []),
        ]
      : [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/usr/bin/google-chrome",
        ];

  for (const sysPath of systemCandidates) {
    if (await isExecutable(sysPath)) {
      return { executablePath: sysPath, source: "system-chrome" };
    }
  }

  throw new Error(
    "No local Chromium executable found. Install Playwright Chromium (`npx playwright install chromium`) or set PRESSMAKE_CHROMIUM_PATH.",
  );
}


export function chromiumPlatformArgs(platform: NodeJS.Platform = process.platform): string[] {
  return platform === "linux" ? ["--disable-dev-shm-usage"] : [];
}

export interface RunnerWebglPolicy {
  readonly renderingArgs: string[];
  readonly softwareWebgl: boolean;
  readonly relaxedHardwareForSoftwareHost: boolean;
}

export function resolveRunnerWebglPolicy(
  profile: { engineId: string; requiresWebGL: boolean; requireHardware3D?: boolean },
  env: {
    platform?: NodeJS.Platform;
    ci?: string | undefined;
    requireHardware3DEnv?: string | undefined;
    disableWebglEnv?: string | undefined;
  } = {},
): RunnerWebglPolicy {
  const platform = env.platform ?? process.platform;
  const ci = "ci" in env ? env.ci : process.env.CI;
  const requireHardware3DEnv =
    "requireHardware3DEnv" in env
      ? env.requireHardware3DEnv
      : process.env.PRESSMAKE_REQUIRE_HARDWARE_3D;
  const disableWebglEnv =
    "disableWebglEnv" in env
      ? env.disableWebglEnv
      : process.env.PRESSMAKE_DISABLE_WEBGL;
  const strictHardware = profile.requireHardware3D === true || requireHardware3DEnv === "1";
  const usesWebgl =
    profile.requiresWebGL ||
    (ci === "true" && platform !== "win32" && profile.engineId === "three-3d");
  const renderingArgs = strictHardware
    ? []
    : usesWebgl
      ? platform === "win32"
        ? ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"]
        : platform === "linux" && ci === "true"
          ? ["--enable-unsafe-swiftshader", "--use-gl=angle", "--use-angle=swiftshader"]
          : ci === "true"
            ? ["--enable-unsafe-swiftshader"]
            : []
      : platform === "win32" || disableWebglEnv === "1"
        ? ["--disable-gpu", "--disable-webgl", "--disable-webgl2"]
        : [];
  const softwareWebgl = renderingArgs.includes("--enable-unsafe-swiftshader");
  const relaxedHardwareForSoftwareHost =
    profile.requireHardware3D === undefined &&
    requireHardware3DEnv !== "1" &&
    (softwareWebgl || (platform === "win32" && renderingArgs.includes("--disable-webgl2")));
  return { renderingArgs, softwareWebgl, relaxedHardwareForSoftwareHost };
}

export function chromiumRenderingArgs(requiresWebGL: boolean, requireHardware3D = false): string[] {
  if (requireHardware3D) return [];
  if (requiresWebGL) {
    if (process.platform === "win32") return ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"];
    if (process.platform === "linux" && process.env.CI === "true") {
      return ["--enable-unsafe-swiftshader", "--use-gl=angle", "--use-angle=swiftshader"];
    }
    return process.env.CI === "true" ? ["--enable-unsafe-swiftshader"] : [];
  }
  return process.platform === "win32" || process.env.PRESSMAKE_DISABLE_WEBGL === "1"
    ? ["--disable-gpu", "--disable-webgl", "--disable-webgl2"]
    : [];
}
