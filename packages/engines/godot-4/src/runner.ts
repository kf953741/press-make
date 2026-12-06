import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, createWriteStream, existsSync, realpathSync } from "node:fs";
import { GameConfigSchema, isIgnoredSourceEntry, isOfflineArtSourceEntry } from "@pressmake/protocol";
import { computeTrackedSourceDigest, decodeStandardPngRgba } from "@pressmake/protocol/node";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { stripVTControlCharacters } from "node:util";
import { createBrotliCompress, constants as zlibConstants } from "node:zlib";
import { parseGodotVersion } from "./discovery.js";

export class GodotSandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GodotSandboxUnavailableError";
  }
}

const MAX_GODOT_OUTPUT_CHARS = 40_000;
const MAX_GODOT_ERRORS = 50;
const GODOT_FATAL_EXPORT_ERROR_LINE = /(?:couldn['’]?t save project\.binary|can['’]?t open file from path .*tmpproject\.binary|(?:no|missing) (?:valid )?export (?:preset|template)|export (?:preset|template).*?(?:not found|missing|invalid)|failed to (?:export|pack)|(?:packing|exporting).*\bfailed\b)/i;
const GODOT_ERROR_LINE = new RegExp(`^(?:\\s*(?:SCRIPT ERROR|ERROR|Parse Error|USER ERROR)\\b)|${GODOT_FATAL_EXPORT_ERROR_LINE.source}`, "i");
const WEB_PRESET_NAME = "Web";
const WEB_INCLUDE_FILTER = "*.json, *.png, *.svg, *.webp, *.ogg, *.wav";
export const OFFLINE_ART_EXPORT_FILTER = "art-source/*, */art-source/*";
const WEB_EXCLUDE_FILTER = `.pressmake/*, .godot/*, ${OFFLINE_ART_EXPORT_FILTER}`;

export interface GodotProcessResult {
  exitCode: number;
  output: string;
  errors: string[];
  durationMs: number;
}

export interface GodotNativeGpuInfo {
  rendererMethod: string | null;
  driverName: string | null;
  adapterName: string | null;
  adapterVendor: string | null;
  godotVersion: string | null;
  preset: string | null;
  displayServer: string | null;
  forwardPlusActive: boolean;
  rawLine: string | null;
}

export interface GodotNativeGpuCaptureOptions {
  godotPath: string;
  projectDir: string;
  outputDir: string;
  args?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
}

export interface GodotNativeGpuCaptureResult extends GodotProcessResult {
  pngPaths: string[];
  gpuInfo: GodotNativeGpuInfo;
}

export interface GodotEditorHandle {
  pid: number | undefined;
  stop: () => Promise<void>;
}

export interface GodotSandboxPolicy {
  writableDirs: string[];
  /** Optional Godot export templates directory to expose read-only when running isolated exports. */
  templatesFolder?: string;
}

const UNSAFE_GDSCRIPT_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\bOS\s*\.\s*(?:execute|create_process|create_instance|shell_open|kill)\s*\(/, label: "OS process execution API" },
  { pattern: /\bJavaScriptBridge\s*\.\s*eval\s*\(/, label: "JavaScriptBridge.eval (blocked by CSP; use fixed window.__PRESSMAKE_GODOT__ interface)" },
  { pattern: /\b(?:HTTPRequest|HTTPClient|StreamPeerTCP|PacketPeerUDP|TCPServer|UDPServer|WebSocketPeer|ENetMultiplayerPeer)\b/, label: "Network API (forbidden in offline automated check)" },
  { pattern: /\bDirAccess\s*\.\s*(?:open|remove_absolute)\s*\(\s*["'](?:\/|[a-zA-Z]:[\\/]|user:\/\/\.\.)/, label: "Host filesystem escape path" },
];

/**
 * Static safety pre-scan of candidate `.gd` scripts before spawning local headless Godot:
 * blocks OS process execution, raw host network APIs, host path escapes, and CSP-incompatible `eval()`.
 */
export async function scanGodotScriptsForUnsafeApis(
  projectDir: string,
  options?: { signal?: AbortSignal; strict?: boolean },
): Promise<Array<{ file: string; message: string }>> {
  const findings: Array<{ file: string; message: string }> = [];
  const ignored = new Set([".git", ".godot", ".pressmake", "node_modules", "build", "dist", "out"]);
  async function walk(dir: string, depth: number): Promise<void> {
    options?.signal?.throwIfAborted();
    const entries = await readdir(dir, { withFileTypes: true }).catch(err => {
      if (options?.strict) throw err;
      return [];
    });
    for (const ent of entries) {
      options?.signal?.throwIfAborted();
      if ((depth === 0 && ignored.has(ent.name.toLowerCase())) ||
          (ent.isDirectory() && isOfflineArtSourceEntry(ent.name))) continue;
      const full = path.join(dir, ent.name);
      const st = await lstat(full).catch(err => {
        if (options?.strict) throw err;
        return null;
      });
      if (!st || st.isSymbolicLink()) {
        if (options?.strict) throw new Error(`Unexpected symlink in staged Godot project: ${full}`);
        continue;
      }
      if (st.isDirectory()) {
        await walk(full, depth + 1);
      } else if (st.isFile() && ent.name.toLowerCase().endsWith(".gd")) {
        const rel = path.relative(projectDir, full).split(path.sep).join("/");
        const content = await readFile(full, { encoding: "utf8", signal: options?.signal }).catch(err => {
          if (options?.strict) throw err;
          return "";
        });
        const stripped = content
          .split(/\r?\n/)
          .map((line) => line.replace(/#.*$/, ""))
          .join("\n");
        for (const rule of UNSAFE_GDSCRIPT_PATTERNS) {
          if (rule.pattern.test(stripped)) {
            findings.push({
              file: rel,
              message: `Disallowed GDScript API in automated Godot sandbox (${rule.label})`,
            });
          }
        }
      }
    }
  }
  await walk(projectDir, 0);
  return findings;
}

export function extractGodotErrors(output: string): string[] {
  return stripVTControlCharacters(output)
    .split(/\r?\n/)
    .filter((line) => GODOT_ERROR_LINE.test(line))
    .slice(0, MAX_GODOT_ERRORS)
    .map((line) => line.trim());
}

function escapeSbplString(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

let cachedDarwinUserTempDir: string | null | undefined;
function getDarwinUserTempDir(): string | null {
  if (process.platform !== "darwin") return null;
  if (cachedDarwinUserTempDir !== undefined) return cachedDarwinUserTempDir;
  try {
    const raw = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim();
    if (!raw) {
      cachedDarwinUserTempDir = null;
      return null;
    }
    const clean = raw.replace(/\/+$/, "");
    cachedDarwinUserTempDir = realpathSync(clean);
    return cachedDarwinUserTempDir;
  } catch {
    cachedDarwinUserTempDir = null;
    return null;
  }
}

function escapeSbplRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/"/g, '\\"');
}

function resolveDarwinReadableExeScope(realExe: string): { kind: "subpath" | "literal"; path: string } {
  const appMarker = ".app/";
  const idx = realExe.indexOf(appMarker);
  if (idx > 0) {
    return { kind: "subpath", path: realExe.slice(0, idx + 4) };
  }
  return { kind: "literal", path: realExe };
}

function buildDarwinSandboxProfile(params: {
  executableRealPath: string;
  writableDirs: readonly string[];
  readOnlyDirs?: readonly string[];
  writableRegexes?: readonly string[];
}): string {
  const realHome = (() => {
    try {
      return realpathSync(os.homedir());
    } catch {
      return os.homedir();
    }
  })();
  const realOsTmpDir = (() => {
    try {
      return realpathSync(os.tmpdir());
    } catch {
      return path.resolve(os.tmpdir());
    }
  })();
  const deniedReadRoots = new Set<string>([
    "/Users",
    realHome,
    "/tmp",
    "/private/tmp",
    "/var/tmp",
    "/private/var/tmp",
    "/var/folders",
    "/private/var/folders",
  ]);
  if (realOsTmpDir && realOsTmpDir !== "/") {
    deniedReadRoots.add(realOsTmpDir);
  }
  const exeScope = resolveDarwinReadableExeScope(params.executableRealPath);
  const roAllows = [
    `(allow file-read-data (${exeScope.kind} "${escapeSbplString(exeScope.path)}"))`,
    ...(params.readOnlyDirs ?? []).map(
      (dir) => `(allow file-read-data (subpath "${escapeSbplString(dir)}"))`,
    ),
  ];
  const rwAllows = [
    ...params.writableDirs.flatMap((dir) => [
      `(allow file-read-data (subpath "${escapeSbplString(dir)}"))`,
      `(allow file-write* (subpath "${escapeSbplString(dir)}"))`,
    ]),
    ...(params.writableRegexes ?? []).flatMap((re) => [
      `(allow file-read-data (regex #"${re}"))`,
      `(allow file-write* (regex #"${re}"))`,
    ]),
  ];

  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    '(allow file-write* (literal "/dev/null"))',
    // Strict read boundary: deny reading user home & ALL shared temp trees (/tmp, /var/tmp, /var/folders, custom TMPDIR)
    // by default; SBPL evaluates last-match-wins so ONLY explicit scoped roAllows/rwAllows below are readable!
    ...[...deniedReadRoots].map((dir) => `(deny file-read-data (subpath "${escapeSbplString(dir)}"))`),
    ...roAllows,
    ...rwAllows,
  ].join("\n");
}

function findLinuxBubblewrap(): string | null {
  for (const candidate of ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findWindowsGodotSandboxHelper(): string | null {
  const candidates: string[] = [];
  if (process.env.PRESSMAKE_GODOT_SANDBOX_EXE) {
    candidates.push(process.env.PRESSMAKE_GODOT_SANDBOX_EXE);
  }
  candidates.push(
    fileURLToPath(new URL("./bin/pressmake-godot-sandbox.exe", import.meta.url)),
    fileURLToPath(new URL("../dist/bin/pressmake-godot-sandbox.exe", import.meta.url)),
    fileURLToPath(new URL("../bin/pressmake-godot-sandbox.exe", import.meta.url)),
  );
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, "pressmake-runtime", "bin", "pressmake-godot-sandbox.exe"));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Builds a minimal, secret-free child environment with isolated temp directory. */
function buildIsolatedGodotEnv(opts: {
  isolatedTempDir?: string;
  isolatedHomeDir?: string;
  baseEnv?: NodeJS.ProcessEnv;
  keepUserAppData?: boolean;
}): NodeJS.ProcessEnv {
  const baseEnv = opts.baseEnv ?? process.env;
  const out: NodeJS.ProcessEnv = {};
  const allowKeys = new Set([
    "PATH",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "OS",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_DATA_HOME",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
  ]);
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (/API_KEY|SECRET|TOKEN|PASSWORD|COOKIE|AUTH|PROXY/i.test(k)) continue;
    if (allowKeys.has(k.toUpperCase())) {
      out[k] = v;
    }
  }
  if (opts.isolatedTempDir) {
    out.TMPDIR = opts.isolatedTempDir;
    out.TEMP = opts.isolatedTempDir;
    out.TMP = opts.isolatedTempDir;
  }
  if (opts.isolatedHomeDir && !opts.keepUserAppData) {
    out.HOME = opts.isolatedHomeDir;
    out.USERPROFILE = opts.isolatedHomeDir;
    out.APPDATA = path.join(opts.isolatedHomeDir, "AppData", "Roaming");
    out.LOCALAPPDATA = path.join(opts.isolatedHomeDir, "AppData", "Local");
    out.XDG_DATA_HOME = path.join(opts.isolatedHomeDir, "data");
    out.XDG_CONFIG_HOME = path.join(opts.isolatedHomeDir, "config");
    out.XDG_CACHE_HOME = path.join(opts.isolatedHomeDir, "cache");
  }
  return out;
}

function killProcessTree(pid: number | undefined, signal: NodeJS.Signals = "SIGKILL"): void {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
      stdio: "ignore",
      windowsHide: true,
    }).once("error", () => {
      try {
        process.kill(pid, signal);
      } catch {
        // ignore
      }
    });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // ignore
    }
  }
}

export interface GodotExecutablePin {
  path: string;
  identity: string;
}

export async function pinGodotExecutable(executable: string): Promise<GodotExecutablePin> {
  const canonicalPath = await realpath(executable);
  const file = await stat(canonicalPath, { bigint: true });
  if (!file.isFile()) throw new Error("Godot executable is not a regular file");
  return {
    path: canonicalPath,
    identity: [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":"),
  };
}

export async function runGodotProcess(
  executable: string,
  args: string[],
  opts: {
    cwd?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    onProgress?: (line: string) => void;
    sandbox?: GodotSandboxPolicy;
    keepUserAppData?: boolean;
    executablePin?: GodotExecutablePin;
    /** Defaults to true when `sandbox` is provided: refuses unsandboxed execution if OS sandbox is unavailable! */
    requireOsSandbox?: boolean;
    /** Override `windowsHide` for child spawn (defaults to true for headless/CLI invocations). */
    windowsHide?: boolean;
  } = {},
): Promise<GodotProcessResult> {
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? 120_000;
  let ephemeralTmpDir: string | null = null;
  let ephemeralHomeDir: string | null = null;

  if (opts.sandbox) {
    ephemeralTmpDir = await mkdtemp(path.join(os.tmpdir(), "pm-godot-tmp-"));
    if (!opts.keepUserAppData) {
      ephemeralHomeDir = await mkdtemp(path.join(os.tmpdir(), "pm-godot-home-"));
    }
  }

  try {
    let spawnBin = executable;
    let spawnArgs = args;
    const writableDirs: string[] = [];
    const readOnlyDirs: string[] = [];
    if (opts.sandbox) {
      const requireOsSandbox = opts.requireOsSandbox !== false;
      const realExe = await realpath(executable).catch(() => path.resolve(executable));
      for (const dir of opts.sandbox.writableDirs) {
        writableDirs.push(await realpath(dir).catch(() => path.resolve(dir)));
      }
      if (ephemeralTmpDir) {
        writableDirs.push(await realpath(ephemeralTmpDir).catch(() => ephemeralTmpDir!));
      }
      if (ephemeralHomeDir) {
        writableDirs.push(await realpath(ephemeralHomeDir).catch(() => ephemeralHomeDir!));
        // Expose ONLY the resolved read-only export templates folder inside the isolated ephemeral home
        // so Godot never touches the user's real ~/Library/Application Support/Godot or %APPDATA%/Godot!
        if (opts.sandbox.templatesFolder && existsSync(opts.sandbox.templatesFolder)) {
          const tplReal = await realpath(opts.sandbox.templatesFolder).catch(() => opts.sandbox!.templatesFolder!);
          readOnlyDirs.push(tplReal);
          const tplBase = path.basename(tplReal);
          const mountParent =
            process.platform === "darwin"
              ? path.join(ephemeralHomeDir, "Library", "Application Support", "Godot", "export_templates")
              : process.platform === "win32"
                ? path.join(ephemeralHomeDir, "AppData", "Roaming", "Godot", "export_templates")
                : path.join(ephemeralHomeDir, "data", "godot", "export_templates");
          await mkdir(mountParent, { recursive: true });
          const mountLink = path.join(mountParent, tplBase);
          await symlink(tplReal, mountLink, process.platform === "win32" ? "junction" : "dir").catch(() => {});
        }
      }

      if (process.platform === "darwin") {
        if (!existsSync("/usr/bin/sandbox-exec")) {
          if (requireOsSandbox) {
            throw new GodotSandboxUnavailableError(
              "macOS OS sandbox (/usr/bin/sandbox-exec) is unavailable; refusing automated Godot execution.",
            );
          }
        } else {
          const darwinTmp = getDarwinUserTempDir();
          const writableRegexes: string[] = [];
          if (darwinTmp) {
            writableRegexes.push(`^${escapeSbplRegex(darwinTmp)}/tmpproject\\.binary[^/]*$`);
          }
          const profile = buildDarwinSandboxProfile({
            executableRealPath: realExe,
            writableDirs,
            readOnlyDirs,
            writableRegexes,
          });
          spawnBin = "/usr/bin/sandbox-exec";
          spawnArgs = ["-p", profile, realExe, ...args];
        }
      } else if (process.platform === "win32") {
        const winHelper = findWindowsGodotSandboxHelper();
        if (!winHelper) {
          if (requireOsSandbox) {
            throw new GodotSandboxUnavailableError(
              "Windows AppContainer sandbox helper (pressmake-godot-sandbox.exe) is unavailable; refusing automated Godot execution.",
            );
          }
        } else {
          const helperArgs = ["--ro-file", realExe];
          for (const ro of readOnlyDirs) helperArgs.push("--ro", ro);
          for (const rw of writableDirs) helperArgs.push("--rw", rw);
          if (opts.cwd) helperArgs.push("--cwd", opts.cwd);
          helperArgs.push("--", realExe, ...args);
          spawnBin = winHelper;
          spawnArgs = helperArgs;
        }
      } else {
        const bwrap = findLinuxBubblewrap();
        if (!bwrap) {
          if (requireOsSandbox) {
            throw new GodotSandboxUnavailableError(
              "Linux OS sandbox (bwrap) is unavailable; refusing automated Godot execution.",
            );
          }
        } else {
          const realHome = await realpath(os.homedir()).catch(() => os.homedir());
          const realTmp = await realpath(os.tmpdir()).catch(() => path.resolve(os.tmpdir()));
          const sandboxCwd = opts.cwd ? await realpath(opts.cwd) : "/";
          const bwrapArgs: string[] = [
            "--unshare-net",
            "--die-with-parent",
            "--ro-bind",
            "/",
            "/",
            "--tmpfs",
            "/tmp",
            "--tmpfs",
            "/var/tmp",
            "--tmpfs",
            realHome,
          ];
          if (realTmp && realTmp !== "/" && realTmp !== "/tmp" && realTmp !== "/var/tmp") {
            bwrapArgs.push("--tmpfs", realTmp);
          }
          for (const ro of readOnlyDirs) bwrapArgs.push("--ro-bind", ro, ro);
          for (const rw of writableDirs) bwrapArgs.push("--bind", rw, rw);
          bwrapArgs.push("--ro-bind", realExe, realExe, "--chdir", sandboxCwd, "--", realExe, ...args);
          spawnBin = bwrap;
          spawnArgs = bwrapArgs;
        }
      }
    }

    const env = buildIsolatedGodotEnv({
      ...(ephemeralTmpDir ? { isolatedTempDir: ephemeralTmpDir } : {}),
      ...(ephemeralHomeDir ? { isolatedHomeDir: ephemeralHomeDir } : {}),
      keepUserAppData: Boolean(opts.keepUserAppData),
    });

    if (opts.executablePin) {
      const current = await pinGodotExecutable(executable);
      if (current.path !== opts.executablePin.path || current.identity !== opts.executablePin.identity) {
        throw new Error("The approved Godot executable changed before launch");
      }
    }
    return await new Promise<GodotProcessResult>((resolve, reject) => {
      if (opts.signal?.aborted) {
        const err = new Error("Godot command cancelled before start");
        err.name = "AbortError";
        reject(err);
        return;
      }
      const useDetachedGroup = process.platform !== "win32";
      const child = spawn(spawnBin, spawnArgs, {
        cwd: opts.cwd,
        env,
        detached: useDetachedGroup,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: opts.windowsHide ?? true,
      });
      let output = "";
      const errors: string[] = [];
      let timedOut = false;
      const rememberError = (line: string) => {
        if (errors.length >= MAX_GODOT_ERRORS) return;
        const diagnostic = stripVTControlCharacters(line).trim();
        if (GODOT_ERROR_LINE.test(diagnostic)) {
          errors.push(diagnostic.slice(0, MAX_GODOT_OUTPUT_CHARS));
        }
      };
      const captureStream = (stream: typeof child.stdout) => {
        let partial = "";
        stream.setEncoding("utf8");
        stream.on("data", (text: string) => {
          output = (output + text).slice(-MAX_GODOT_OUTPUT_CHARS);
          const lines = text.split("\n");
          const trailing = lines.pop()!;
          for (const line of lines) {
            rememberError(partial + line);
            partial = "";
          }
          partial = (partial + trailing).slice(0, MAX_GODOT_OUTPUT_CHARS);
          const last = text.trim().split(/\r?\n/).pop();
          if (last) opts.onProgress?.(last);
        });
        stream.on("end", () => rememberError(partial));
      };
      captureStream(child.stdout);
      captureStream(child.stderr);

      const stop = () => {
        killProcessTree(child.pid, "SIGKILL");
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);
      opts.signal?.addEventListener("abort", stop, { once: true });

      child.on("error", (err) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", stop);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", stop);
        if (opts.signal?.aborted) {
          const err = new Error("Godot command cancelled");
          err.name = "AbortError";
          reject(err);
          return;
        }
        if (timedOut) {
          reject(new Error(`Godot command timed out after ${timeoutMs}ms`));
          return;
        }
        resolve({
          exitCode: code ?? 1,
          output,
          errors,
          durationMs: Date.now() - startedAt,
        });
      });
    });
  } finally {
    if (ephemeralTmpDir) await rm(ephemeralTmpDir, { recursive: true, force: true }).catch(() => {});
    if (ephemeralHomeDir) await rm(ephemeralHomeDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function versionFromGodotProbe(result: Pick<GodotProcessResult, "exitCode" | "output">): string | null {
  const output = stripVTControlCharacters(result.output);
  if (result.exitCode !== 0) {
    if (/^\s*sandbox-exec:\s*sandbox_apply:/m.test(output)) {
      throw new GodotSandboxUnavailableError("macOS could not apply the Godot sandbox for the version probe.");
    }
    return null;
  }
  const lines = output.trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    const version = parseGodotVersion(line);
    if (version) return version.raw;
  }
  return null;
}

export async function readGodotExecutableVersion(
  executable: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const res = await runGodotProcess(executable, ["--version"], {
    ...(signal ? { signal } : {}),
    timeoutMs: 30_000,
    sandbox: { writableDirs: [] },
    requireOsSandbox: false,
  });
  return versionFromGodotProbe(res);
}

async function assertNoSymlinkSegments(projectDir: string, relPath: string): Promise<void> {
  let cur = projectDir;
  for (const part of relPath.split("/").filter(Boolean)) {
    cur = path.join(cur, part);
    const st = await lstat(cur).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (!st) return;
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink forbidden inside Godot project path: ${relPath}`);
    }
  }
}

export async function copyWorkspaceNoSymlinks(src: string, dest: string, signal?: AbortSignal): Promise<void> {
  async function walk(curSrc: string, curDest: string, depth: number): Promise<void> {
    signal?.throwIfAborted();
    await mkdir(curDest, { recursive: true });
    const entries = await readdir(curSrc, { withFileTypes: true });
    for (const ent of entries) {
      signal?.throwIfAborted();
      if (isIgnoredSourceEntry(ent.name, depth)) continue;
      const s = path.join(curSrc, ent.name);
      const d = path.join(curDest, ent.name);
      const st = await lstat(s);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink forbidden inside Godot project workspace: ${s}`);
      }
      if (st.isDirectory()) {
        await walk(s, d, depth + 1);
      } else if (st.isFile()) {
        await copyFile(s, d);
      }
    }
  }
  await walk(src, dest, 0);
}

/**
 * Strips offline source masters (`art-source/`) from an ephemeral Godot staging directory
 * strictly AFTER `computeTrackedSourceDigest` and BEFORE `--import` / `--export-release`,
 * preventing raw 4K/Draco masters from breaking Godot import or leaking into exported `.pck` bundles.
 */
export async function stripOfflineArtSourceDir(stagedProjectDir: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  for (const entry of await readdir(stagedProjectDir, { withFileTypes: true })) {
    signal?.throwIfAborted();
    if (!entry.isDirectory()) continue;
    const fullPath = path.join(stagedProjectDir, entry.name);
    if (isOfflineArtSourceEntry(entry.name)) await rm(fullPath, { recursive: true, force: true });
    else await stripOfflineArtSourceDir(fullPath, signal);
  }
}

interface PresetSection {
  header: string;
  lines: string[];
}

function parsePresetSections(text: string): PresetSection[] {
  let current: PresetSection = { header: "", lines: [] };
  const sections = [current];
  for (const rawLine of text.split("\n")) {
    if (/^\[[^\]]+\]$/.test(rawLine.trim())) {
      current = { header: rawLine, lines: [] };
      sections.push(current);
    } else {
      current.lines.push(rawLine);
    }
  }
  return sections;
}

function setKeyInSection(section: PresetSection, key: string, valueLiteral: string, cr: string): void {
  const keyRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=`);
  const idx = section.lines.findIndex((line) => keyRe.test(line));
  const formatted = `${key}=${valueLiteral}${cr}`;
  if (idx >= 0) {
    section.lines[idx] = formatted;
  } else {
    const insertionIndex = section.lines.findLastIndex((line) => line.trim() !== "") + 1;
    section.lines.splice(insertionIndex, 0, formatted);
  }
}

function readQuotedKeyFromSection(section: PresetSection, key: string): string | null {
  const keyRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=\\s*"(.*)"\\s*$`);
  for (const line of section.lines) {
    const m = keyRe.exec(line);
    if (m) return m[1] ?? "";
  }
  return null;
}

function mergeCsvFilter(existingCsv: string | null, requiredCsv: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [existingCsv ?? "", requiredCsv]) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out.join(", ");
}

/**
 * Ensures `export_presets.cfg` contains a single-threaded (`variant/thread_support=false`)
 * Web preset with JSON/image `include_filter` while preserving all user-defined presets and filters!
 * Only edits a preset whose name and platform are both "Web".
 */
export async function ensureWebExportPreset(projectDir: string): Promise<void> {
  await configureWebExportPreset(projectDir, false);
}

async function configureWebExportPreset(projectDir: string, forExport: boolean): Promise<string> {
  await assertNoSymlinkSegments(projectDir, "export_presets.cfg");
  const filePath = path.join(projectDir, "export_presets.cfg");
  const existing = await readFile(filePath, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return "";
    throw err;
  });
  const sections = parsePresetSections(existing);

  const presets = sections.filter((section) => /^\[preset\.\d+\]$/.test(section.header.trim()));
  const web = presets.find((section) =>
    readQuotedKeyFromSection(section, "name") === WEB_PRESET_NAME &&
    readQuotedKeyFromSection(section, "platform") === "Web",
  );
  const cr = existing.includes("\r\n") ? "\r" : "";
  let presetName = WEB_PRESET_NAME;
  // Godot's CLI looks up a preset by name. Only the ephemeral export copy needs a unique name.
  if (forExport) {
    const otherNames = new Set(presets.filter((section) => section !== web)
      .map((section) => readQuotedKeyFromSection(section, "name")));
    for (let suffix = 1; otherNames.has(presetName); suffix++) {
      presetName = `Press Make Web ${suffix}`;
    }
  }

  if (web) {
    const optHeader = web.header.trim().replace(/\]$/, ".options]");
    if (presetName !== WEB_PRESET_NAME) {
      setKeyInSection(web, "name", `"${presetName}"`, cr);
    }
    setKeyInSection(web, "runnable", "true", cr);
    setKeyInSection(web, "export_filter", '"all_resources"', cr);
    const mergedInclude = mergeCsvFilter(
      readQuotedKeyFromSection(web, "include_filter"),
      WEB_INCLUDE_FILTER,
    );
    const mergedExclude = mergeCsvFilter(
      readQuotedKeyFromSection(web, "exclude_filter"),
      WEB_EXCLUDE_FILTER,
    );
    setKeyInSection(web, "include_filter", `"${mergedInclude}"`, cr);
    setKeyInSection(web, "exclude_filter", `"${mergedExclude}"`, cr);

    let optSec = sections.find((s) => s.header.trim() === optHeader);
    if (!optSec) {
      optSec = { header: optHeader + cr, lines: [] };
      sections.splice(sections.indexOf(web) + 1, 0, optSec);
    }
    setKeyInSection(optSec, "variant/thread_support", "false", cr);

    const serialized = sections
      .flatMap((s) => s.header ? [s.header, ...s.lines] : s.lines)
      .join("\n");
    await writeFile(filePath, serialized.endsWith("\r") ? serialized + "\n" : serialized, "utf8");
    return presetName;
  }

  const existingIndices = presets.map((section) => Number(section.header.trim().slice(8, -1)));
  const nextIndex = existingIndices.length > 0 ? Math.max(...existingIndices) + 1 : 0;
  const block = [
    `[preset.${nextIndex}]`,
    "",
    `name="${presetName}"`,
    'platform="Web"',
    "runnable=true",
    'export_filter="all_resources"',
    `include_filter="${WEB_INCLUDE_FILTER}"`,
    `exclude_filter="${WEB_EXCLUDE_FILTER}"`,
    'export_path="build/web/index.html"',
    "",
    `[preset.${nextIndex}.options]`,
    "",
    "variant/thread_support=false",
    "",
  ].join(cr + "\n");
  const separator = existing && !existing.endsWith("\n") ? cr + "\n" : "";
  await writeFile(filePath, existing + separator + block, "utf8");
  return presetName;
}

/**
 * Shared isolated `--import` step used by BOTH `runGodotHeadless` and `exportGodotWeb` so
 * fresh PNG/resource imports succeed cleanly without mutating the source staging directory,
 * and import failures are NEVER silently ignored!
 */
export async function runIsolatedGodotImport(
  executable: string,
  ephemeralWorkDir: string,
  opts: {
    writableDirs: string[];
    templatesFolder?: string;
    executablePin?: GodotExecutablePin;
    signal?: AbortSignal;
    timeoutMs: number;
    onProgress?: (line: string) => void;
  },
): Promise<GodotProcessResult> {
  opts.onProgress?.("Importing Godot project resources...");
  return runGodotProcess(executable, ["--headless", "--path", ephemeralWorkDir, "--import"], {
    cwd: ephemeralWorkDir,
    ...(opts.signal ? { signal: opts.signal } : {}),
    timeoutMs: opts.timeoutMs,
    ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
    sandbox: {
      writableDirs: opts.writableDirs,
      ...(opts.templatesFolder ? { templatesFolder: opts.templatesFolder } : {}),
    },
    ...(opts.executablePin ? { executablePin: opts.executablePin } : {}),
    keepUserAppData: false,
    requireOsSandbox: true,
  });
}

/**
 * Runs a Godot project headlessly for N frames (default 60) inside an isolated ephemeral copy
 * after completing isolated `--import`, with OS-level read/write/network sandboxing and static
 * GDScript pre-scan, guaranteeing `projectDir` is NEVER mutated!
 */
export async function runGodotHeadless(
  executable: string,
  projectDir: string,
  opts: {
    frames?: number;
    scene?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    onProgress?: (line: string) => void;
  } = {},
): Promise<GodotProcessResult> {
  const unsafe = await scanGodotScriptsForUnsafeApis(projectDir);
  if (unsafe.length > 0) {
    return {
      exitCode: 1,
      output: unsafe.map((u) => `ERROR: ${u.file}: ${u.message}`).join("\n"),
      errors: unsafe.map((u) => `ERROR: ${u.file}: ${u.message}`),
      durationMs: 0,
    };
  }

  const frames = Number.isInteger(opts.frames) && (opts.frames ?? 0) > 0 ? opts.frames! : 60;
  const ephemeralDir = await mkdtemp(path.join(os.tmpdir(), "pm-godot-headless-"));
  const totalBudgetMs = opts.timeoutMs ?? 90_000;
  try {
    await copyWorkspaceNoSymlinks(projectDir, ephemeralDir, opts.signal);
    await stripOfflineArtSourceDir(ephemeralDir, opts.signal);
    const importRes = await runIsolatedGodotImport(executable, ephemeralDir, {
      writableDirs: [ephemeralDir],
      ...(opts.signal ? { signal: opts.signal } : {}),
      timeoutMs: Math.min(totalBudgetMs, 60_000),
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
    });
    if (importRes.exitCode !== 0 || importRes.errors.length > 0) {
      return {
        exitCode: importRes.exitCode !== 0 ? importRes.exitCode : 1,
        output: importRes.output,
        errors:
          importRes.errors.length > 0
            ? importRes.errors
            : [`ERROR: Godot --import failed with exit code ${importRes.exitCode}`],
        durationMs: importRes.durationMs,
      };
    }

    const args = ["--headless", "--path", ephemeralDir, "--quit-after", String(frames)];
    if (opts.scene?.trim()) args.push(opts.scene.trim());
    const runRes = await runGodotProcess(executable, args, {
      cwd: ephemeralDir,
      ...(opts.signal ? { signal: opts.signal } : {}),
      timeoutMs: totalBudgetMs,
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
      sandbox: { writableDirs: [ephemeralDir] },
      keepUserAppData: false,
      requireOsSandbox: true,
    });
    return {
      ...runRes,
      durationMs: importRes.durationMs + runRes.durationMs,
    };
  } finally {
    await rm(ephemeralDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Zero-eval dormant Press Make preview & Playtest bridge injected alongside Godot's exported `index.html`.
 * - GDScript calls fixed `window.__PRESSMAKE_GODOT__` methods via `JavaScriptBridge.get_interface("window")` (NO `eval`!).
 * - Exposes `window.__PRESSMAKE__` ONLY once GDScript publishes a real snapshot (empty `<canvas>` fails Playtest!).
 * - Provides lightweight Start / Restart controls so real user/Playtest clicks drive GDScript cleanly.
 */
const GODOT_BRIDGE_CONFIG = "/*__PRESSMAKE_GODOT_CONFIG__*/null";

export const PRESSMAKE_GODOT_WEB_BRIDGE_JS = `
(function(config){
  if (typeof window === "undefined") return;
  var host = window.location.hostname;
  var q = new URLSearchParams(window.location.search);
  var isLocal = host === "127.0.0.1" || host === "[::1]" || host === "localhost";
  var tuning = Object.assign(Object.create(null), config && config.values);
  var specs = new Map(config ? config.specs.map(function(spec){ return [spec.key, spec]; }) : []);
  var pendingPatch = Object.create(null);
  var pendingCommand = "";
  var latestSnapshot = null;
  var latestInspectorObjects = [];
  var touchMask = 0;
  var touchControlsOverride = null;
  var selectedObjectId = null;
  var pendingTunes = [];
  var consumedTunes = [];
  var restartQueue = [];
  var consumedRestart = null;
  var onSnapshot = null;

  window.addEventListener("blur", function(){ touchMask = 0; });

  function isTouchCapableViewport(){
    try {
      if (typeof navigator !== "undefined" && typeof navigator.maxTouchPoints === "number" && navigator.maxTouchPoints > 0) return true;
      if (typeof window.matchMedia === "function") {
        if (window.matchMedia("(pointer: coarse)").matches || window.matchMedia("(any-pointer: coarse)").matches) return true;
        if (window.matchMedia("(pointer: fine)").matches) return false;
      }
    } catch(_) {}
    return true;
  }

  function isStaticTouchControlsDisabled(){
    if (config && config.touchControls === "none") return true;
    try {
      var docEl = document.documentElement;
      if (docEl && docEl.dataset && docEl.dataset.pmTouchControls === "none") return true;
      if (document.body && document.body.dataset && document.body.dataset.pmTouchControls === "none") return true;
      var meta = typeof document.querySelector === "function"
        ? document.querySelector('meta[name="pressmake-touch-controls"]')
        : null;
      if (meta && String(meta.getAttribute("content") || "").toLowerCase() === "none") return true;
    } catch(_) {}
    return false;
  }

  function shouldShowTouchControls(){
    if (touchControlsOverride !== null) return touchControlsOverride === true;
    if (latestSnapshot) {
      if (latestSnapshot.touchControls === false || latestSnapshot.touchControls === "none") return false;
      if (latestSnapshot.touchControls === true || latestSnapshot.touchControls === "dpad") return true;
    }
    if (isStaticTouchControlsDisabled()) return false;
    if (config && config.touchControls === "dpad") return true;
    return isTouchCapableViewport();
  }

  function focusGameCanvas(){
    var c = document.getElementById("canvas") || document.querySelector("canvas");
    if (c && typeof c.focus === "function") {
      try { c.focus(); } catch(_) {}
    }
  }

  function syncOverlayButtons(){
    var startBtn = document.getElementById("btn-start");
    var restartBtn = document.getElementById("btn-hud-restart");
    var touchWrap = document.getElementById("pm-touch-controls");
    var phase = latestSnapshot && latestSnapshot.phase;
    if (startBtn) startBtn.hidden = phase !== "menu";
    if (restartBtn) restartBtn.hidden = !phase || phase === "menu";
    var showTouch = phase === "playing" && shouldShowTouchControls();
    if (touchWrap) {
      touchWrap.hidden = !showTouch;
      touchWrap.style.display = showTouch ? "flex" : "none";
    }
    if (!showTouch) touchMask = 0;
  }

  function bindTouchBit(el, bit){
    var on = function(ev){ if (ev && ev.cancelable) ev.preventDefault(); touchMask |= bit; };
    var off = function(){ touchMask &= ~bit; };
    el.addEventListener("pointerdown", on);
    el.addEventListener("pointerup", off);
    el.addEventListener("pointercancel", off);
    el.addEventListener("pointerleave", off);
    el.addEventListener("touchstart", on, { passive: false });
    el.addEventListener("touchend", off);
    el.addEventListener("touchcancel", off);
  }

  function ensureOverlayControls(){
    if (!document.body || document.getElementById("btn-start")) return;
    var startBtn = document.createElement("button");
    startBtn.id = "btn-start";
    startBtn.type = "button";
    startBtn.textContent = "开始试玩";
    startBtn.hidden = true;
    startBtn.style.cssText = "position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:20;padding:12px 24px;border-radius:10px;border:none;background:#f0ac00;color:#14151a;font-weight:700;cursor:pointer;";
    startBtn.addEventListener("click", function(){ pendingCommand = "start"; focusGameCanvas(); });

    var restartBtn = document.createElement("button");
    restartBtn.id = "btn-hud-restart";
    restartBtn.type = "button";
    restartBtn.textContent = "↻";
    restartBtn.hidden = true;
    restartBtn.style.cssText = "position:fixed;right:16px;top:16px;z-index:20;padding:8px 12px;border-radius:8px;border:1px solid rgba(255,255,255,0.25);background:rgba(15,23,42,0.75);color:#fff;cursor:pointer;";
    restartBtn.addEventListener("click", function(){
      var seed = latestSnapshot && typeof latestSnapshot.seed === "number" ? latestSnapshot.seed : 42;
      pendingCommand = "restart:" + String(seed);
      focusGameCanvas();
    });

    var touchWrap = document.createElement("div");
    touchWrap.id = "pm-touch-controls";
    touchWrap.hidden = true;
    touchWrap.style.cssText = "position:fixed;left:16px;right:16px;bottom:16px;z-index:20;display:none;justify-content:space-between;pointer-events:none;";

    var leftGroup = document.createElement("div");
    leftGroup.style.cssText = "display:flex;gap:10px;pointer-events:auto;";
    var btnLeft = document.createElement("button");
    btnLeft.id = "touch-left";
    btnLeft.type = "button";
    btnLeft.textContent = "◀";
    btnLeft.style.cssText = "width:52px;height:52px;border-radius:12px;border:1px solid rgba(255,255,255,0.25);background:rgba(15,23,42,0.7);color:#fff;font-size:18px;touch-action:none;";
    bindTouchBit(btnLeft, 1);

    var btnRight = document.createElement("button");
    btnRight.id = "touch-right";
    btnRight.type = "button";
    btnRight.textContent = "▶";
    btnRight.style.cssText = "width:52px;height:52px;border-radius:12px;border:1px solid rgba(255,255,255,0.25);background:rgba(15,23,42,0.7);color:#fff;font-size:18px;touch-action:none;";
    bindTouchBit(btnRight, 2);
    leftGroup.appendChild(btnLeft);
    leftGroup.appendChild(btnRight);

    var btnBoost = document.createElement("button");
    btnBoost.id = "touch-boost";
    btnBoost.dataset.pmAction = "touch-boost";
    btnBoost.type = "button";
    btnBoost.textContent = "▲";
    btnBoost.style.cssText = "width:58px;height:52px;border-radius:12px;border:none;background:#f0ac00;color:#14151a;font-weight:700;font-size:18px;pointer-events:auto;touch-action:none;";
    bindTouchBit(btnBoost, 4);

    touchWrap.appendChild(leftGroup);
    touchWrap.appendChild(btnBoost);

    document.body.appendChild(startBtn);
    document.body.appendChild(restartBtn);
    document.body.appendChild(touchWrap);
    syncOverlayButtons();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", ensureOverlayControls);
  } else {
    ensureOverlayControls();
  }

  window.__PRESSMAKE_GODOT__ = {
    getInitialSeedStr: function(){
      var s = q.get("seed");
      return s !== null ? String(s) : "";
    },
    getTouchMask: function(){
      return touchMask;
    },
    setTouchControlsVisible: function(visible){
      touchControlsOverride = visible == null ? null : Boolean(visible);
      syncOverlayButtons();
    },
    getSelectedObjectId: function(){
      return selectedObjectId || "";
    },
    publishSnapshot: function(jsonStr){
      try {
        var parsed = typeof jsonStr === "string" ? JSON.parse(jsonStr) : jsonStr;
        if (parsed && typeof parsed === "object") {
          latestInspectorObjects = Array.isArray(parsed.inspectorObjects) ? parsed.inspectorObjects
            : Array.isArray(parsed.objects) ? parsed.objects : [];
          delete parsed.inspectorObjects;
          latestSnapshot = parsed;
          // A browser frame may contain several Godot physics steps.
          if (typeof window.__pmSampleNow === "function") window.__pmSampleNow();
          syncOverlayButtons();
          if (onSnapshot) onSnapshot();
        }
      } catch(_) {}
    },
    consumePendingPatch: function(){
      var keys = Object.keys(pendingPatch);
      if (keys.length === 0) return "";
      var out = JSON.stringify(pendingPatch);
      Object.assign(tuning, pendingPatch);
      pendingPatch = Object.create(null);
      consumedTunes = pendingTunes;
      pendingTunes = [];
      return out;
    },
    consumePendingCommand: function(){
      if (restartQueue.length > 0) {
        consumedRestart = restartQueue.shift();
        touchMask = 0;
        return (consumedRestart.autoPlay ? "restart:" : "reset:") + String(consumedRestart.seed);
      }
      var cmd = pendingCommand;
      pendingCommand = "";
      return cmd;
    }
  };

  window.__PRESSMAKE__ = {
    schemaVersion: 1,
    isReady: function(){
      return latestSnapshot !== null;
    },
    getSnapshot: function(){
      return latestSnapshot;
    },
    reset: function(seed){
      var s = typeof seed === "number" ? seed : (latestSnapshot && typeof latestSnapshot.seed === "number" ? latestSnapshot.seed : 42);
      pendingCommand = "restart:" + String(s);
      focusGameCanvas();
    },
    applyConfigPatch: function(patch){
      if (patch && typeof patch === "object") {
        Object.assign(pendingPatch, patch);
      }
    }
  };

  if (!window.parent || window.parent === window || !isLocal || q.get("pm_bridge") !== "1") return;
  var TRUSTED = "pressmake://workbench";
  var port = null, meta = null, timer = null, ready = false;

  function metric(snap, key){
    var value = snap.metrics && snap.metrics[key];
    return Number.isFinite(value) ? value : 0;
  }

  function pushProj(){
    if (!port || !ready) return;
    var snap = latestSnapshot;
    port.postMessage({
      type: "pm:bridge:projection",
      protocolVersion: 1,
      phase: snap.phase,
      tick: snap.tick,
      seed: snap.seed,
      sceneId: snap.sceneId,
      score: metric(snap, "score"),
      ringsPassed: metric(snap, "ringsPassed"),
      totalRings: metric(snap, "totalRings"),
      hull: metric(snap, "hull"),
      maxHull: metric(snap, "maxHull"),
      boostCharge: metric(snap, "boostCharge"),
      selectedObjectId: selectedObjectId,
      viewport: { cssWidth: window.innerWidth, cssHeight: window.innerHeight, dpr: window.devicePixelRatio || 1 },
      objects: latestInspectorObjects.slice(0, 128)
    });
  }

  function stopPort(){
    if (timer !== null) clearInterval(timer);
    timer = null;
    ready = false;
    pendingTunes = [];
    consumedTunes = [];
    restartQueue = [];
    consumedRestart = null;
    if (port) {
      pendingPatch = Object.create(null);
      port.onmessage = null;
      port.close();
      port = null;
    }
  }

  function announceReady(){
    if (!port || ready || !latestSnapshot) return;
    ready = true;
    port.postMessage({
      type: "pm:bridge:ready",
      protocolVersion: 1,
      nonce: meta.nonce,
      sceneId: latestSnapshot.sceneId,
      seed: latestSnapshot.seed,
      phase: latestSnapshot.phase,
      tuning: Object.assign({}, tuning)
    });
    pushProj();
    timer = setInterval(pushProj, 160);
  }

  function patchForSpecs(patch){
    var clean = Object.create(null);
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) return clean;
    Object.keys(patch).forEach(function(key){
      var spec = specs.get(key);
      var value = patch[key];
      if (!spec || key === "__proto__" || key === "constructor" || key === "prototype") return;
      if (spec.type === "boolean" && typeof value === "boolean") {
        clean[key] = value;
      } else if (spec.type === "number" && Number.isFinite(value)) {
        var clamped = Math.min(spec.max, Math.max(spec.min, value));
        var steps = Math.round((clamped - spec.min) / spec.step);
        var snapped = Number((spec.min + steps * spec.step).toFixed(6));
        clean[key] = Math.min(spec.max, Math.max(spec.min, snapped));
      }
    });
    return clean;
  }

  function pickAt(normX, normY){
    if (!(normX >= 0 && normX <= 1 && normY >= 0 && normY <= 1)) return null;
    return latestInspectorObjects.slice(0, 128).find(function(object){
      var b = object && object.screenBounds;
      return b && b.w > 0 && b.h > 0 && normX >= b.x && normX <= b.x + b.w && normY >= b.y && normY <= b.y + b.h;
    }) || null;
  }

  onSnapshot = function(){
    if (!port) return;
    announceReady();
    var snap = latestSnapshot;
    if (consumedRestart) {
      var restart = consumedRestart;
      consumedRestart = null;
      if (snap.seed === restart.seed && snap.phase === (restart.autoPlay ? "playing" : "menu") && snap.tick <= 1) {
        port.postMessage({ type: "pm:bridge:restarted", reqId: restart.reqId, sceneId: snap.sceneId, seed: snap.seed, phase: snap.phase, tick: snap.tick });
        pushProj();
      }
    }
    for (var reply of consumedTunes) {
      port.postMessage({ type: "pm:bridge:tuned", reqId: reply.reqId, appliedKeys: reply.appliedKeys, tuning: Object.assign({}, tuning) });
    }
    consumedTunes = [];
  };

  window.addEventListener("message", function(ev){
    if (!meta) return;
    var d = ev.data;
    if (ev.source !== window.parent || ev.origin !== TRUSTED || !ev.ports || ev.ports.length !== 1) return;
    if (!d || d.type !== "pm:bridge:connect" || d.protocolVersion !== 1 || d.nonce !== meta.nonce) return;
    stopPort();
    var active = ev.ports[0];
    port = active;
    active.onmessage = function(me){
      var msg = me.data;
      if (port !== active || !ready || !msg || typeof msg !== "object") return;
      var reqId = typeof msg.reqId === "string" ? msg.reqId : undefined;
      if (msg.type === "pm:bridge:tune") {
        var clean = patchForSpecs(msg.patch);
        var appliedKeys = Object.keys(clean);
        if (appliedKeys.length > 0) {
          Object.assign(pendingPatch, clean);
          pendingTunes.push({ reqId: reqId, appliedKeys: appliedKeys });
        } else {
          port.postMessage({ type: "pm:bridge:tuned", reqId: reqId, appliedKeys: appliedKeys, tuning: Object.assign({}, tuning) });
        }
      } else if (msg.type === "pm:bridge:pick") {
        var hit = pickAt(msg.normX, msg.normY);
        selectedObjectId = hit ? hit.objectId : null;
        port.postMessage({ type: "pm:bridge:picked", reqId: reqId, normX: msg.normX, normY: msg.normY, object: hit });
        pushProj();
      } else if (msg.type === "pm:bridge:select") {
        selectedObjectId = typeof msg.objectId === "string" ? msg.objectId : null;
        port.postMessage({ type: "pm:bridge:selected", reqId: reqId, selectedObjectId: selectedObjectId });
        pushProj();
      } else if (msg.type === "pm:bridge:restart") {
        touchMask = 0;
        pendingCommand = "";
        selectedObjectId = null;
        restartQueue.push({
          reqId: reqId,
          seed: Number.isSafeInteger(msg.seed) ? msg.seed : latestSnapshot.seed,
          autoPlay: msg.autoPlay !== false
        });
      } else if (msg.type === "pm:bridge:request_projection") {
        pushProj();
      } else if (msg.type === "pm:bridge:teardown") {
        touchMask = 0;
        selectedObjectId = null;
        port.postMessage({ type: "pm:bridge:torn_down", reqId: reqId });
        stopPort();
      }
    };
    active.start();
    announceReady();
  });
  fetch("./__pm_bridge_nonce", { credentials: "omit", cache: "no-store" })
    .then(function(r){ return r.ok ? r.json() : null; })
    .then(function(b){
      if (!b || b.protocolVersion !== 1 || typeof b.nonce !== "string" || b.nonce.length < 16 || b.parentOrigin !== TRUSTED) return;
      meta = b;
      window.parent.postMessage({ type: "pm:bridge:available", protocolVersion: 1 }, TRUSTED);
    }).catch(function(){});
})(${GODOT_BRIDGE_CONFIG});
`.trim();

const exportQueues = new Map<string, Promise<unknown>>();

/**
 * Serialized Godot 4.3+ single-threaded Web export (`--import` -> `--export-release "Web"`):
 * - Runs inside an ephemeral copy of `projectDir` so `projectDir` (`stagingWorkspace`) is NEVER
 *   mutated by Godot's `.import` / `.uid` / `.godot` side-effects!
 * - Enforces static GDScript safety scan + OS-level network/write sandbox!
 * - Injects zero-eval `pm-godot-bridge.js` next to `index.html`.
 */
export async function exportGodotWeb(
  executable: string,
  projectDir: string,
  outDir: string,
  opts: {
    signal?: AbortSignal;
    timeoutMs?: number;
    onProgress?: (line: string) => void;
    templatesFolder?: string;
  } = {},
): Promise<GodotProcessResult & { builtFromSourceRev: string }> {
  const key = path.resolve(projectDir);
  const prev = exportQueues.get(key) ?? Promise.resolve();
  const task = prev
    .catch(() => {})
    .then(async () => {
      opts.signal?.throwIfAborted();
      await rm(outDir, { recursive: true, force: true });
      await mkdir(outDir, { recursive: true });

      const buildWorkDir = await mkdtemp(path.join(os.tmpdir(), `pm-godot-build-${randomUUID().slice(0, 8)}-`));
      try {
        await copyWorkspaceNoSymlinks(projectDir, buildWorkDir, opts.signal);
        const builtFromSourceRev = await computeTrackedSourceDigest(buildWorkDir, opts.signal);
        await stripOfflineArtSourceDir(buildWorkDir, opts.signal);
        const unsafe = await scanGodotScriptsForUnsafeApis(buildWorkDir);
        if (unsafe.length > 0) {
          throw new Error(
            `Blocked unsafe GDScript API before Godot export:\n${unsafe.map((u) => `- ${u.file}: ${u.message}`).join("\n")}`,
          );
        }
        const presetName = await configureWebExportPreset(buildWorkDir, true);

        const importRes = await runIsolatedGodotImport(executable, buildWorkDir, {
          writableDirs: [buildWorkDir, outDir],
          ...(opts.templatesFolder ? { templatesFolder: opts.templatesFolder } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
          timeoutMs: Math.min(opts.timeoutMs ?? 300_000, 300_000),
          ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
        });
        if (importRes.exitCode !== 0 || importRes.errors.length > 0) {
          throw new Error(
            `Godot --import failed before Web export (exit ${importRes.exitCode}):\n${importRes.errors.join("\n") || importRes.output.slice(-3000)}`,
          );
        }

        opts.onProgress?.("Exporting Godot single-threaded Web build...");
        const outHtml = path.join(outDir, "index.html");
        const res = await runGodotProcess(
          executable,
          ["--headless", "--path", buildWorkDir, "--export-release", presetName, outHtml],
          {
            cwd: buildWorkDir,
            ...(opts.signal ? { signal: opts.signal } : {}),
            timeoutMs: opts.timeoutMs ?? 480_000,
            ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
            sandbox: {
              writableDirs: [buildWorkDir, outDir],
              ...(opts.templatesFolder ? { templatesFolder: opts.templatesFolder } : {}),
            },
            keepUserAppData: false,
            requireOsSandbox: true,
          },
        );
        const packError = res.errors.find((e) => GODOT_FATAL_EXPORT_ERROR_LINE.test(e));
        if (res.exitCode !== 0 || packError) {
          throw new Error(
            `Godot Web export failed (exit ${res.exitCode}):\n${res.errors.join("\n") || res.output.slice(-3000)}`,
          );
        }

        // Inject zero-eval dormant Press Make bridge script next to Godot's exported index.html
        const configJson = await readFile(path.join(buildWorkDir, "src", "config.json"), "utf8").catch((err) => {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw err;
        });
        const config = configJson === null ? null : GameConfigSchema.parse(JSON.parse(configJson));
        const bridgeScript = PRESSMAKE_GODOT_WEB_BRIDGE_JS.replace(GODOT_BRIDGE_CONFIG, () => JSON.stringify(config));
        await writeFile(path.join(outDir, "pm-godot-bridge.js"), `${bridgeScript}\n`, "utf8");
        const html = await readFile(outHtml, "utf8");
        if (!html.includes("pm-godot-bridge.js")) {
          const injected = html.includes("</head>")
            ? html.replace("</head>", '  <script src="./pm-godot-bridge.js"></script>\n</head>')
            : `${html}\n<script src="./pm-godot-bridge.js"></script>\n`;
          await writeFile(outHtml, injected, "utf8");
        }
        return { ...res, builtFromSourceRev };
      } finally {
        await rm(buildWorkDir, { recursive: true, force: true }).catch(() => {});
      }
    });

  exportQueues.set(key, task);
  try {
    return await task;
  } finally {
    if (exportQueues.get(key) === task) {
      exportQueues.delete(key);
    }
  }
}

export const GODOT_WEB_BROTLI_MIN_BYTES = 1024 * 1024;
export const CLOUDFLARE_PAGES_SINGLE_FILE_LIMIT_BYTES = 25 * 1024 * 1024;
export const GODOT_WEB_BROTLI_DEFAULT_QUALITY = 5;

export interface PrecompressGodotWebOptions {
  /** Minimum file size in bytes before emitting `.br`. Defaults to 1 MiB (`1048576`). */
  minBytes?: number;
  /** Brotli compression quality (0..11). Defaults to 5. */
  quality?: number;
  /** Target lowercase file extensions. Defaults to `[".wasm", ".pck"]`. */
  extensions?: readonly string[];
  signal?: AbortSignal;
}

export interface PrecompressGodotWebEntry {
  path: string;
  brPath: string;
  originalBytes: number;
  compressedBytes: number;
  savedBytes: number;
  compressionRatio: number;
  savingsPercent: number;
  exceedsCloudflarePagesLimit: boolean;
}

export interface PrecompressGodotWebResult {
  outDir: string;
  files: PrecompressGodotWebEntry[];
  totalOriginalBytes: number;
  totalCompressedBytes: number;
  compressionRatio: number;
  savingsPercent: number;
  warnings: string[];
}

function formatMiB(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(2);
}

/**
 * Generates `.br` Brotli companion files (quality 5 by default) alongside large Godot Web
 * binaries (`.wasm` / `.pck` >= 1 MiB) while keeping every original uncompressed file intact.
 */
export async function precompressGodotWebArtifacts(
  outDir: string,
  opts: PrecompressGodotWebOptions = {},
): Promise<PrecompressGodotWebResult> {
  opts.signal?.throwIfAborted();
  const minBytes = Math.max(0, Math.floor(opts.minBytes ?? GODOT_WEB_BROTLI_MIN_BYTES));
  const quality = Math.max(0, Math.min(11, Math.floor(opts.quality ?? GODOT_WEB_BROTLI_DEFAULT_QUALITY)));
  const exts = new Set((opts.extensions ?? [".wasm", ".pck"]).map((e) => e.toLowerCase()));
  const canonicalOutDir = await realpath(outDir);

  const candidates: string[] = [];
  async function walk(dir: string): Promise<void> {
    opts.signal?.throwIfAborted();
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      opts.signal?.throwIfAborted();
      const full = path.join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink during Godot Web precompression: ${full}`);
      }
      if (st.isDirectory()) {
        await walk(full);
      } else if (st.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (exts.has(ext) && st.size >= minBytes) {
          candidates.push(full);
        }
      }
    }
  }
  await walk(canonicalOutDir);
  candidates.sort();

  const files: PrecompressGodotWebEntry[] = [];
  const warnings: string[] = [];
  let totalOriginalBytes = 0;
  let totalCompressedBytes = 0;

  for (const absPath of candidates) {
    opts.signal?.throwIfAborted();
    const sourceStat = await lstat(absPath);
    if (!sourceStat.isFile()) throw new Error("Godot Web binary is no longer a regular file");
    const source = await open(absPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    const brAbsPath = `${absPath}.br`;
    let originalBytes: number;
    let compressedBytes: number;
    let tmpDir: string | undefined;
    try {
      const opened = await source.stat();
      if (!opened.isFile() || opened.ino !== sourceStat.ino || opened.dev !== sourceStat.dev) {
        throw new Error("Godot Web binary changed during precompression");
      }
      originalBytes = opened.size;
      if (originalBytes < minBytes) continue;
      tmpDir = await mkdtemp(path.join(path.dirname(absPath), ".pm-brotli-"));
      const temporary = path.join(tmpDir, "data.br");
      await pipeline(
        source.createReadStream({ autoClose: false }),
        createBrotliCompress({
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: quality,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: originalBytes,
          },
        }),
        createWriteStream(temporary, { flags: "wx" }),
        { signal: opts.signal },
      );
      compressedBytes = (await stat(temporary)).size;
      const current = await lstat(absPath);
      if (current.ino !== opened.ino || current.dev !== opened.dev ||
        current.size !== opened.size || current.mtimeMs !== opened.mtimeMs) {
        throw new Error("Godot Web binary changed during precompression");
      }
      opts.signal?.throwIfAborted();
      await rename(temporary, brAbsPath);
    } finally {
      await source.close();
      if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
    }

    const relPath = path.relative(canonicalOutDir, absPath).split(path.sep).join("/");
    const brRelPath = `${relPath}.br`;
    const savedBytes = originalBytes - compressedBytes;
    const compressionRatio = originalBytes > 0 ? Number((compressedBytes / originalBytes).toFixed(4)) : 1;
    const savingsPercent = originalBytes > 0 ? Number(((savedBytes / originalBytes) * 100).toFixed(2)) : 0;
    const exceedsRawLimit = originalBytes > CLOUDFLARE_PAGES_SINGLE_FILE_LIMIT_BYTES;
    const exceedsCompressedLimit = compressedBytes > CLOUDFLARE_PAGES_SINGLE_FILE_LIMIT_BYTES;
    const exceedsCloudflarePagesLimit = exceedsRawLimit || exceedsCompressedLimit;

    if (exceedsCompressedLimit) {
      warnings.push(
        `Cloudflare Pages 25 MiB single-file limit exceeded: "${relPath}" is ${formatMiB(originalBytes)} MiB raw and ${formatMiB(compressedBytes)} MiB even after Brotli compression.`,
      );
    } else if (exceedsRawLimit) {
      warnings.push(
        `Cloudflare Pages 25 MiB single-file limit warning: uncompressed "${relPath}" is ${formatMiB(originalBytes)} MiB (companion "${brRelPath}" is ${formatMiB(compressedBytes)} MiB); ensure static host serves .br or splits files <= 25 MiB.`,
      );
    }

    totalOriginalBytes += originalBytes;
    totalCompressedBytes += compressedBytes;
    files.push({
      path: relPath,
      brPath: brRelPath,
      originalBytes,
      compressedBytes,
      savedBytes,
      compressionRatio,
      savingsPercent,
      exceedsCloudflarePagesLimit,
    });
  }

  const compressionRatio = totalOriginalBytes > 0 ? Number((totalCompressedBytes / totalOriginalBytes).toFixed(4)) : 1;
  const savingsPercent =
    totalOriginalBytes > 0 ? Number((((totalOriginalBytes - totalCompressedBytes) / totalOriginalBytes) * 100).toFixed(2)) : 0;

  return {
    outDir: canonicalOutDir,
    files,
    totalOriginalBytes,
    totalCompressedBytes,
    compressionRatio,
    savingsPercent,
    warnings,
  };
}

// LF-normalized scripts/main.gd shipped by the original Lantern Hopper scaffold (3c7edf5).
const LEGACY_LANTERN_HOPPER_SHA256 = "7c9b6e646de2277ee602bedc4f0c6e92e18020169ede408fe948447d870cfa75";
const LEGACY_PATCH_READ = /^([\t ]*(?:var[\t ]+)?[\w]+[\t ]*(?::)?=[\t ]*)JavaScriptBridge\s*\.\s*eval\s*\(\s*(["'])window\.__PRESSMAKE_GODOT_PENDING_PATCH__\s*\?\s*window\.__PRESSMAKE_GODOT_PENDING_PATCH__\(\)\s*:\s*''\2\s*\)(?=[\t ]*(?:#|\r?$))/gm;
const LEGACY_PATCH_CLEAR = /^([\t ]*)JavaScriptBridge\s*\.\s*eval\s*\(\s*(["'])window\.__PRESSMAKE_GODOT_CLEAR_PATCH__\s*&&\s*window\.__PRESSMAKE_GODOT_CLEAR_PATCH__\(\)\2\s*\)(?=[\t ]*(?:#|\r?$))/gm;
const GDSCRIPT_STRING_OR_COMMENT = /"""(?:\\[\s\S]|(?!""")[^\\])*"""|'''(?:\\[\s\S]|(?!''')[^\\])*'''|"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|#[^\r\n]*/;
const LEGACY_PATCH_HELPER = [
  "func _pressmake_consume_legacy_patch():",
  '\tif not OS.has_feature("web"):',
  '\t\treturn ""',
  '\tvar bridge = JavaScriptBridge.get_interface("__PRESSMAKE_GODOT__")',
  '\treturn bridge.consumePendingPatch() if bridge != null else ""',
  "",
];

function rewriteLegacyBridgeCall(source: string, call: RegExp, replacement: string): string {
  const codeOrLiteral = new RegExp(call.source + "|" + GDSCRIPT_STRING_OR_COMMENT.source, "gm");
  return source.replace(codeOrLiteral, (token: string, prefix?: string) =>
    prefix === undefined ? token : prefix + replacement,
  );
}

/** Migrate the released bridge calls in custom scripts. The exact original scaffold can be replaced. */
export async function upgradeLegacyGodotBridgeIfNeeded(
  workspaceDir: string,
  templatesDir?: string,
): Promise<boolean> {
  const mainGdPath = path.join(workspaceDir, "scripts", "main.gd");
  let current: string;
  try {
    await assertNoSymlinkSegments(workspaceDir, "scripts/main.gd");
    current = await readFile(mainGdPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }

  let nextContent: string;
  const normalized = current.replace(/\r\n/g, "\n");
  if (createHash("sha256").update(normalized).digest("hex") === LEGACY_LANTERN_HOPPER_SHA256) {
    const templateCandidates = [
      ...(templatesDir ? [path.join(templatesDir, "lantern-hopper", "scripts", "main.gd")] : []),
      fileURLToPath(new URL("../templates/lantern-hopper/scripts/main.gd", import.meta.url)),
      fileURLToPath(new URL("../godot-templates/lantern-hopper/scripts/main.gd", import.meta.url)),
    ];
    const templateMainGd = templateCandidates.find((p) => existsSync(p));
    if (!templateMainGd) {
      throw new Error("Unable to locate Godot 4 Lantern Hopper main.gd template for legacy bridge upgrade");
    }
    nextContent = await readFile(templateMainGd, "utf8");
  } else {
    const withPatchRead = rewriteLegacyBridgeCall(current, LEGACY_PATCH_READ, "_pressmake_consume_legacy_patch()");
    if (withPatchRead === current) return false;
    if (/\b_pressmake_consume_legacy_patch\b/.test(current)) {
      throw new Error("Cannot migrate the legacy Godot bridge: _pressmake_consume_legacy_patch is already in use");
    }
    // consumePendingPatch clears the queue itself. Keep a statement in the old clear call's position
    // so any surrounding custom branch remains valid even if the call was its only statement.
    const migrated = rewriteLegacyBridgeCall(withPatchRead, LEGACY_PATCH_CLEAR, "pass");
    const newline = current.includes("\r\n") ? "\r\n" : "\n";
    const separator = migrated.endsWith("\n") ? newline : newline + newline;
    nextContent = migrated + separator + LEGACY_PATCH_HELPER.join(newline);
  }
  const tmpPath = `${mainGdPath}.mig-${randomUUID()}`;
  try {
    await writeFile(tmpPath, nextContent, { encoding: "utf8", flag: "wx" });
    await rename(tmpPath, mainGdPath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
  return true;
}

function createEmptyGodotGpuInfo(): GodotNativeGpuInfo {
  return {
    rendererMethod: null,
    driverName: null,
    adapterName: null,
    adapterVendor: null,
    godotVersion: null,
    preset: null,
    displayServer: null,
    forwardPlusActive: false,
    rawLine: null,
  };
}

/**
 * Parses GPU / renderer telemetry from Godot 4 native stdout:
 * - Prefers structured `[PRESSMAKE_GPU] {...}` JSON emitted by `forward-plus-3d` scenes.
 * - Falls back to standard Godot 4 startup banner lines (Metal / Vulkan / OpenGL / D3D12).
 */
export function parseGodotGpuInfoFromOutput(output: string): GodotNativeGpuInfo {
  const info = createEmptyGodotGpuInfo();
  const clean = stripVTControlCharacters(output);
  const lines = clean.split(/\r?\n/);
  let reportedForwardPlus = false;
  let structuredLineCount = 0;
  let conflictingBanner = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    const verMatch = /Godot Engine v(\d+\.\d+(?:\.\d+)?(?:\.[A-Za-z0-9_-]+)*)/.exec(line);
    if (verMatch?.[1] && !info.godotVersion) {
      info.godotVersion = verMatch[1];
    }

    const bannerMatch =
      /^(Metal|Vulkan|D3D12|OpenGL(?:\s+(?:API|ES))?)\s+[^-\n]*?(?:\(([^)]+)\)|-\s*(Forward\+|Mobile|Compatibility))\s*-\s*Using Device(?:#\d+|\s+#\d+)?:\s*(.+)$/i.exec(
        line,
      );
    if (bannerMatch) {
      const rawDriver = bannerMatch[1]?.trim() ?? null;
      const rawMethod = (bannerMatch[2] ?? bannerMatch[3] ?? "").trim().toLowerCase();
      const deviceTail = bannerMatch[4]?.trim() ?? "";
      if (rawMethod && !rawMethod.includes("forward")) conflictingBanner = true;
      if (rawDriver && !info.driverName) info.driverName = rawDriver;
      if (rawMethod && !info.rendererMethod) {
        if (rawMethod.includes("forward")) info.rendererMethod = "forward_plus";
        else if (rawMethod.includes("compat")) info.rendererMethod = "gl_compatibility";
        else if (rawMethod.includes("mobile")) info.rendererMethod = "mobile";
        else info.rendererMethod = rawMethod;
      }
      if (deviceTail) {
        const parts = deviceTail.split(/\s+-\s+/);
        if (parts.length >= 2) {
          if (!info.adapterVendor) info.adapterVendor = parts[0]!.trim();
          if (!info.adapterName) info.adapterName = parts.slice(1).join(" - ").trim();
        } else if (!info.adapterName) {
          info.adapterName = deviceTail;
        }
      }
      if (!info.rawLine) info.rawLine = line;
    }

    if (line.startsWith("[PRESSMAKE_GPU]")) {
      structuredLineCount++;
      const jsonCandidate = line.slice("[PRESSMAKE_GPU]".length).trim();
      info.rawLine = line;
      try {
        const parsed = JSON.parse(jsonCandidate) as Record<string, unknown>;
        if (typeof parsed.rendererMethod === "string" && parsed.rendererMethod) {
          info.rendererMethod = parsed.rendererMethod;
        }
        if (typeof parsed.driverName === "string" && parsed.driverName) {
          info.driverName = parsed.driverName;
        }
        if (typeof parsed.adapterName === "string" && parsed.adapterName) {
          info.adapterName = parsed.adapterName;
        }
        if (typeof parsed.adapterVendor === "string" && parsed.adapterVendor) {
          info.adapterVendor = parsed.adapterVendor;
        }
        if (typeof parsed.godotVersion === "string" && parsed.godotVersion) {
          info.godotVersion = parsed.godotVersion;
        }
        if (typeof parsed.preset === "string" && parsed.preset) {
          info.preset = parsed.preset;
        }
        if (typeof parsed.displayServer === "string" && parsed.displayServer) {
          info.displayServer = parsed.displayServer;
        }
        reportedForwardPlus = parsed.forwardPlusActive === true && parsed.rendererMethod === "forward_plus" &&
          typeof parsed.displayServer === "string" && parsed.displayServer.trim() !== "" &&
          !/headless|dummy/i.test(parsed.displayServer) &&
          typeof parsed.driverName === "string" && /^(metal|vulkan|d3d12)$/i.test(parsed.driverName) &&
          typeof parsed.adapterName === "string" && parsed.adapterName.trim() !== "" &&
          !/swiftshader|llvmpipe|lavapipe|software|basic render/i.test(parsed.adapterName);
      } catch {
        // Keep regex-parsed fields if JSON payload is malformed.
      }
    }
  }

  info.forwardPlusActive = structuredLineCount === 1 && reportedForwardPlus && !conflictingBanner;
  return info;
}

/** Builds the CLI argv list for real-GPU native frame capture (never includes `--headless`). */
export function buildGodotNativeGpuCaptureArgs(
  projectDir: string,
  outputDir: string,
  extraArgs: readonly string[] = [],
): string[] {
  if (!projectDir.trim()) {
    throw new Error("projectDir is required for runGodotNativeGpuCapture");
  }
  if (!outputDir.trim()) {
    throw new Error("outputDir is required for runGodotNativeGpuCapture");
  }
  const cleanExtra: string[] = [];
  for (const arg of extraArgs) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new Error("Invalid argument passed to runGodotNativeGpuCapture");
    }
    if (arg === "--headless" || arg.startsWith("--headless=")) {
      throw new Error("runGodotNativeGpuCapture requires a real GPU driver and forbids --headless");
    }
    if (arg === "--capture-native-frames" || arg.startsWith("--capture-native-frames=")) {
      throw new Error("The native capture output directory is assigned by the host");
    }
    cleanExtra.push(arg);
  }
  return [
    "--path",
    projectDir,
    "--audio-driver",
    "Dummy",
    "--",
    "--capture-native-frames",
    outputDir,
    ...cleanExtra,
  ];
}

function directoryContains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));
}

async function resolveProspectivePath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(target);
    if (parent === target) throw error;
    return path.join(await resolveProspectivePath(parent), path.basename(target));
  }
}

async function verifyNativeCaptureFrames(directory: string, output: string, signal: AbortSignal): Promise<string[]> {
  const expected = new Map<string, { width: number; height: number }>();
  for (const line of stripVTControlCharacters(output).split(/\r?\n/)) {
    signal.throwIfAborted();
    const prefix = "[PRESSMAKE_CAPTURE] ";
    if (!line.startsWith(prefix)) continue;
    const frame = JSON.parse(line.slice(prefix.length)) as { file?: string; width?: number; height?: number };
    if (typeof frame.file !== "string" || !/^[a-z0-9_-]+\.png$/i.test(frame.file) || expected.has(frame.file) ||
        typeof frame.width !== "number" || typeof frame.height !== "number" ||
        !Number.isSafeInteger(frame.width) || !Number.isSafeInteger(frame.height) ||
        frame.width < 1 || frame.height < 1) throw new Error("Invalid native capture frame telemetry");
    expected.set(frame.file, { width: frame.width, height: frame.height });
  }
  const pngNames = (await readdir(directory, { withFileTypes: true }))
    .filter(entry => /\.png$/i.test(entry.name)).map(entry => entry.name).sort();
  if (expected.size === 0 || pngNames.length !== expected.size) {
    throw new Error("Native capture PNGs do not match the reported frame list");
  }
  const paths: string[] = [];
  for (const name of pngNames) {
    signal.throwIfAborted();
    const frame = expected.get(name);
    const file = path.join(directory, name);
    const st = await lstat(file);
    if (!frame || !st.isFile() || st.isSymbolicLink() || st.size > 64 * 1024 * 1024) {
      throw new Error(`Unexpected native capture PNG: ${name}`);
    }
    const image = decodeStandardPngRgba(await readFile(file, { signal }));
    if (image.width !== frame.width || image.height !== frame.height) {
      throw new Error(`Native capture PNG dimensions differ from the viewport: ${name}`);
    }
    paths.push(file);
  }
  return paths;
}

/** Captures native Forward+ frames from a staged project in a fresh, host-owned output directory. */
export async function runGodotNativeGpuCapture(
  opts: GodotNativeGpuCaptureOptions,
): Promise<GodotNativeGpuCaptureResult> {
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? 90_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error("Invalid native GPU capture timeoutMs");
  }
  const deadline = startedAt + timeoutMs;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  const remaining = () => {
    opts.signal?.throwIfAborted();
    const ms = deadline - Date.now();
    if (timeout.aborted || ms <= 0) throw new Error(`Native Godot GPU capture timed out after ${timeoutMs}ms`);
    return ms;
  };

  const godotPath = opts.godotPath?.trim() ?? "";
  const projectDir = opts.projectDir?.trim() ?? "";
  const outputDir = opts.outputDir?.trim() ?? "";
  if (!godotPath) throw new Error("godotPath is required for runGodotNativeGpuCapture");
  buildGodotNativeGpuCaptureArgs(projectDir, outputDir, opts.args ?? []);
  remaining();

  const projectPath = path.resolve(projectDir);
  const outputPath = path.resolve(outputDir);
  const assertDisjoint = (project: string, output: string) => {
    if (directoryContains(project, output) || directoryContains(output, project)) {
      throw new Error("Native GPU capture outputDir must be disjoint from projectDir");
    }
  };
  assertDisjoint(projectPath, outputPath);
  const [canonicalProject, prospectiveOutput] = await Promise.all([
    realpath(projectPath), resolveProspectivePath(outputPath),
  ]);
  assertDisjoint(canonicalProject, prospectiveOutput);
  remaining();

  const ephemeralDir = await mkdtemp(path.join(os.tmpdir(), "pm-godot-gpu-"));
  let captureDir: string | undefined;
  let succeeded = false;
  const failed = (result: GodotProcessResult, message?: string): GodotNativeGpuCaptureResult => ({
    ...result,
    exitCode: result.exitCode || 1,
    errors: message ? [...result.errors, "ERROR: " + message] : result.errors,
    durationMs: Date.now() - startedAt,
    pngPaths: [],
    gpuInfo: parseGodotGpuInfoFromOutput(result.output),
  });
  try {
    if (directoryContains(canonicalProject, await realpath(ephemeralDir))) {
      throw new Error("Native capture staging directory must be outside the project");
    }
    await copyWorkspaceNoSymlinks(canonicalProject, ephemeralDir, signal);
    await stripOfflineArtSourceDir(ephemeralDir, signal);
    remaining();
    opts.onProgress?.("Scanning staged Godot project before native capture...");
    const unsafe = await scanGodotScriptsForUnsafeApis(ephemeralDir, { signal, strict: true });
    remaining();
    if (unsafe.length) {
      const errors = unsafe.map(u => `ERROR: ${u.file}: ${u.message}`);
      return failed({ exitCode: 1, output: errors.join("\n"), errors, durationMs: 0 });
    }

    const importRes = await runIsolatedGodotImport(godotPath, ephemeralDir, {
      writableDirs: [ephemeralDir],
      signal,
      timeoutMs: remaining(),
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
    });
    remaining();
    if (importRes.exitCode !== 0 || importRes.errors.length) {
      return failed(importRes, importRes.errors.length ? undefined : `Godot --import failed with exit code ${importRes.exitCode}`);
    }

    await mkdir(prospectiveOutput, { recursive: true });
    const outStat = await lstat(prospectiveOutput);
    const canonicalOutput = await realpath(prospectiveOutput);
    if (!outStat.isDirectory() || outStat.isSymbolicLink() || canonicalOutput !== prospectiveOutput) {
      throw new Error(`Invalid native GPU capture outputDir: ${outputDir}`);
    }
    assertDisjoint(canonicalProject, canonicalOutput);
    captureDir = await mkdtemp(path.join(canonicalOutput, "capture-"));
    const captureArgs = buildGodotNativeGpuCaptureArgs(ephemeralDir, captureDir, opts.args ?? []);
    const runRes = await runGodotProcess(godotPath, captureArgs, {
      cwd: ephemeralDir,
      signal,
      timeoutMs: remaining(),
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
      sandbox: { writableDirs: [ephemeralDir, captureDir] },
      keepUserAppData: false,
      requireOsSandbox: true,
      windowsHide: false,
    });
    remaining();
    const gpuInfo = parseGodotGpuInfoFromOutput(runRes.output);
    if (runRes.exitCode !== 0 || runRes.errors.length) {
      return failed(runRes, runRes.errors.length ? undefined : `Native Godot capture exited with code ${runRes.exitCode}`);
    }
    if (!gpuInfo.forwardPlusActive) {
      return failed(runRes, "Native Forward+ rendering was not confirmed");
    }
    opts.onProgress?.(
      `[Godot Native GPU] renderer=${gpuInfo.rendererMethod} driver=${gpuInfo.driverName} device=${gpuInfo.adapterName}`,
    );
    let pngPaths: string[];
    try {
      pngPaths = await verifyNativeCaptureFrames(captureDir, runRes.output, signal);
    } catch (err) {
      remaining();
      return failed(runRes, err instanceof Error ? err.message : String(err));
    }
    remaining();
    succeeded = true;
    return { ...runRes, durationMs: Date.now() - startedAt, pngPaths, gpuInfo };
  } catch (error) {
    remaining();
    throw error;
  } finally {
    await rm(ephemeralDir, { recursive: true, force: true }).catch(() => {});
    if (captureDir && !succeeded) await rm(captureDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function launchGodotEditor(
  executable: string,
  projectDir: string,
): Promise<GodotEditorHandle> {
  const child = spawn(executable, ["--path", projectDir, "--editor"], {
    cwd: projectDir,
    env: buildIsolatedGodotEnv({ keepUserAppData: true }),
    detached: process.platform !== "win32",
    stdio: "ignore",
    windowsHide: false,
  });
  let exited = false;
  const exitPromise = new Promise<void>((resolve) => {
    child.once("close", () => {
      exited = true;
      resolve();
    });
    child.once("exit", () => {
      exited = true;
      resolve();
    });
  });
  await new Promise<void>((resolve, reject) => {
    const onSpawn = () => {
      child.off("error", onError);
      resolve();
    };
    const onError = (err: Error) => {
      child.off("spawn", onSpawn);
      reject(err);
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
  const waitForExitWithTimeout = async (timeoutMs: number): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        exitPromise,
        new Promise<void>((r) => {
          timer = setTimeout(r, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  return {
    pid: child.pid,
    stop: async () => {
      if (exited) return;
      try {
        if (process.platform === "win32") {
          killProcessTree(child.pid, "SIGTERM");
        } else if (child.pid) {
          process.kill(-child.pid, "SIGTERM");
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        // ignore
      }
      await waitForExitWithTimeout(2500);
      if (!exited) {
        killProcessTree(child.pid, "SIGKILL");
        await waitForExitWithTimeout(1500);
      }
      if (!exited) {
        throw new Error(
          `Godot editor process (pid=${String(child.pid)}) did not exit after SIGTERM/SIGKILL; refusing to continue`,
        );
      }
    },
  };
}
