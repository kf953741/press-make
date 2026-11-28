import os from "node:os";
import path from "node:path";

export interface MinimalChildEnvOptions {
  platform?: NodeJS.Platform;
  sourceEnv?: Record<string, string | undefined>;
  /** App-controlled temp directory (preferred over ambient TEMP/TMP). */
  controlledTempDir?: string;
  /** Optional minimal extra executable directories (e.g. unpacked binary dir). */
  extraPaths?: string[];
  /** Only enable for Chromium/Electron renderer child processes that require user profile dirs on Windows. */
  includeWindowsUserProfile?: boolean;
}

function getEnvCaseInsensitive(
  env: Record<string, string | undefined>,
  targetKey: string,
): string | undefined {
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === "string" && v.length > 0) {
      return v;
    }
  }
  return undefined;
}

/**
 * Builds an explicit minimal environment variable whitelist for child processes (`esbuild`,
 * UtilityProcess, Playtest browser).
 * - Guarantees BYOK API keys, proxy vars, `NODE_OPTIONS`, and external `ESBUILD_BINARY_PATH`
 *   NEVER leak into build or playtest child processes!
 * - On Windows, preserves exact required OS variables (`SystemRoot`, controlled `TEMP`/`TMP`,
 *   minimal system `Path`, and optional `ComSpec`/`LOCALAPPDATA`/`APPDATA`/`USERPROFILE`),
 *   deduplicating keys case-insensitively!
 */
export function buildMinimalChildEnv(options?: MinimalChildEnvOptions): Record<string, string> {
  const platform = options?.platform ?? process.platform;
  const src = options?.sourceEnv ?? process.env;
  const tempDir = options?.controlledTempDir ?? os.tmpdir();
  const extraPaths = options?.extraPaths ?? [];

  if (platform === "win32") {
    const out: Record<string, string> = {};
    const systemRoot = getEnvCaseInsensitive(src, "SystemRoot") ?? "C:\\Windows";
    const system32 = path.win32.join(systemRoot, "System32");
    const wbem = path.win32.join(system32, "Wbem");
    const winPsDir = path.win32.join(system32, "WindowsPowerShell", "v1.0");
    const systemDrive =
      getEnvCaseInsensitive(src, "SystemDrive") ??
      (/^[a-zA-Z]:/.test(systemRoot) ? systemRoot.slice(0, 2) : "C:");

    out.SystemRoot = systemRoot;
    out.WINDIR = systemRoot;
    out.SystemDrive = systemDrive;
    out.TEMP = tempDir;
    out.TMP = tempDir;
    out.Path = [...extraPaths, system32, systemRoot, wbem, winPsDir].join(";");

    const comSpec =
      getEnvCaseInsensitive(src, "ComSpec") ?? path.win32.join(system32, "cmd.exe");
    out.ComSpec = comSpec;

    if (options?.includeWindowsUserProfile) {
      for (const key of ["LOCALAPPDATA", "APPDATA", "USERPROFILE"] as const) {
        const val = getEnvCaseInsensitive(src, key);
        if (val) out[key] = val;
      }
    }
    return out;
  }

  const out: Record<string, string> = {
    PATH: [...extraPaths, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    TMPDIR: tempDir,
    LANG: "en_US.UTF-8",
  };
  const home = src.HOME;
  if (home) {
    out.HOME = home;
  }
  return out;
}
