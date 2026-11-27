import { access, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

export interface ResolvedBrowserBinary {
  executablePath?: string;
  source: string;
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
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

  const macArmCandidates = (dir: string) => [
    path.join(cacheDir, dir, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
    path.join(cacheDir, dir, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
    path.join(cacheDir, dir, "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
    path.join(cacheDir, dir, "chrome-headless-shell-mac-x64", "chrome-headless-shell"),
    path.join(cacheDir, dir, "chrome-linux", "chrome"),
    path.join(cacheDir, dir, "chrome-headless-shell-linux64", "chrome-headless-shell"),
  ];

  for (const dir of [...fullChromiumDirs, ...headlessDirs]) {
    for (const candidate of macArmCandidates(dir)) {
      if (await isExecutable(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Resolves a local Chromium binary with zero cloud dependency:
 * 1) Explicit path / `PRESSMAKE_CHROMIUM_PATH`
 * 2) `playwright-core`'s bundled `chromium.executablePath()`
 * 3) Local `ms-playwright` cache (`chromium-*` or `chromium_headless_shell-*`)
 * 4) System Google Chrome / Chromium installation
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

  const cacheDirs = [
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    path.join(os.homedir(), ".cache", "ms-playwright"),
  ];
  for (const dir of cacheDirs) {
    const found = await scanPlaywrightCache(dir);
    if (found) {
      return { executablePath: found, source: "ms-playwright-cache" };
    }
  }

  const systemCandidates = [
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
