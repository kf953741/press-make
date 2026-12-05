import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, mkdirSync, openSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type CodexBinarySource = "manual" | "bundled" | "path" | "login-shell" | "common";

export interface ResolvedCodexBinary {
  path: string;
  realPath: string;
  source: CodexBinarySource;
  version: string | null;
}

const ALLOWED_ENV_EXACT = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "CODEX_HOME",
  "LANG",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SYSTEMROOT",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
]);

function collectVersionedBinDirs(baseDir: string, suffixParts: string[]): string[] {
  try {
    const entries = readdirSync(baseDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    entries.sort((a, b) => compareSemver(b, a));
    return entries.map((name) => path.join(baseDir, name, ...suffixParts));
  } catch {
    return [];
  }
}

export function augmentPosixCodexPath(
  existingPath: string,
  opts?: { home?: string; extraDirs?: string[] },
): string {
  const home = opts?.home || os.homedir();
  const seen = new Set<string>();
  const parts: string[] = [];
  const add = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    parts.push(trimmed);
  };

  for (const seg of existingPath.split(path.delimiter)) {
    add(seg);
  }
  for (const extra of opts?.extraDirs ?? []) {
    add(extra);
  }
  // GUI-launched macOS/Linux apps (e.g. Finder) inherit a minimal PATH (/usr/bin:/bin:...)
  // lacking Homebrew / Node managers, breaking `#!/usr/bin/env node` Codex shims!
  add("/opt/homebrew/bin");
  add("/opt/homebrew/sbin");
  add("/usr/local/bin");
  add(path.join(home, ".volta", "bin"));
  add(path.join(home, ".mise", "shims"));
  add(path.join(home, ".asdf", "shims"));
  add(path.join(home, ".nodenv", "shims"));
  add(path.join(home, ".local", "bin"));
  add(path.join(home, ".npm-global", "bin"));
  if (process.platform === "darwin") {
    add(path.join(home, "Library", "pnpm"));
  }
  for (const dir of collectVersionedBinDirs(path.join(home, ".nvm", "versions", "node"), ["bin"])) {
    add(dir);
  }
  for (const dir of collectVersionedBinDirs(path.join(home, ".fnm", "node-versions"), ["installation", "bin"])) {
    add(dir);
  }
  return parts.join(path.delimiter);
}

function probeWritableTempDir(raw: string | undefined): string | undefined {
  const dir = raw?.trim();
  if (!dir || !path.isAbsolute(dir)) return undefined;
  const probe = path.join(dir, `.pressmake-tmp-test-${randomUUID()}`);
  try {
    if (!statSync(dir).isDirectory()) return undefined;
    const fd = openSync(probe, "wx", 0o600);
    try {
      closeSync(fd);
    } finally {
      unlinkSync(probe);
    }
    return dir;
  } catch {
    return undefined;
  }
}

/** Try inherited temp directories in priority order, then verified OS and private fallbacks. */
export function resolveHealthyTempDir(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { privateFallbackDir?: string },
): string {
  for (const raw of new Set([env.TMPDIR, env.TEMP, env.TMP, os.tmpdir()])) {
    const healthy = probeWritableTempDir(raw);
    if (healthy) return healthy;
  }
  if (process.platform === "darwin") {
    try {
      const darwinTmp = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
        encoding: "utf8",
        timeout: 2_000,
      });
      const healthy = probeWritableTempDir(darwinTmp);
      if (healthy) return healthy;
    } catch {
      // Try the platform fallback below.
    }
  }
  const platformFallback = process.platform === "win32"
    ? path.join(os.homedir(), "AppData", "Local", "Temp")
    : "/tmp";
  const healthyFallback = probeWritableTempDir(platformFallback);
  if (healthyFallback) return healthyFallback;

  const privateDir = opts?.privateFallbackDir?.trim() || path.join(os.homedir(), ".pressmake-tmp");
  if (path.isAbsolute(privateDir)) {
    mkdirSync(privateDir, { recursive: true, mode: 0o700 });
    const healthyPrivate = probeWritableTempDir(privateDir);
    if (healthyPrivate) return healthyPrivate;
  }
  throw new Error("No writable Press Make temporary directory is available");
}

export function buildCodexChildEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  opts?: { extraPathDirs?: string[] },
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (
      upper.includes("API_KEY") ||
      upper.includes("SECRET") ||
      upper.includes("TOKEN") ||
      upper.startsWith("PRESSMAKE_")
    ) {
      continue;
    }
    if (ALLOWED_ENV_EXACT.has(key) || ALLOWED_ENV_EXACT.has(upper) || upper.startsWith("LC_")) {
      out[key] = value;
    }
  }
  if (process.platform !== "win32") {
    out.PATH = augmentPosixCodexPath(out.PATH ?? "", {
      home: out.HOME || os.homedir(),
      ...(opts?.extraPathDirs ? { extraDirs: opts.extraPathDirs } : {}),
    });
  }
  const healthyTmp = resolveHealthyTempDir(out);
  out.TMPDIR = healthyTmp;
  out.TEMP = healthyTmp;
  out.TMP = healthyTmp;
  return out;
}

export function getCodexHomeDir(env: Record<string, string>): string {
  if (env.CODEX_HOME && env.CODEX_HOME.trim()) {
    return env.CODEX_HOME.trim();
  }
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, ".codex");
}

function compareSemver(a: string | null, b: string | null): number {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const parse = (v: string) => {
    const m = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(v);
    if (!m) return null;
    return {
      major: Number(m[1]),
      minor: Number(m[2]),
      patch: Number(m[3]),
      pre: m[4] ?? null,
    };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return false;
    await access(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveWindowsCodexNpmShim(shimPath: string): Promise<string | null> {
  const lower = shimPath.toLowerCase();
  if (!lower.endsWith(".cmd")) return null;
  try {
    const content = await readFile(shimPath, "utf8");
    if (!/codex/i.test(content)) return null;
  } catch {
    return null;
  }
  const dir = path.dirname(shimPath);
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const archTriple = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const candidates = [
    path.join(dir, "node_modules", "@openai", `codex-win32-${arch}`, "vendor", archTriple, "codex", "codex.exe"),
    path.join(dir, "node_modules", "@openai", "codex", "vendor", archTriple, "codex", "codex.exe"),
    path.join(dir, "node_modules", "@openai", `codex-win32-${arch}`, "bin", "codex.exe"),
  ];
  for (const cand of candidates) {
    if (await isExecutableFile(cand)) return cand;
  }
  return null;
}

async function normalizeCandidatePath(rawPath: string): Promise<string | null> {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (process.platform === "win32") {
    const lower = trimmed.toLowerCase();
    if (lower.endsWith(".ps1") || lower.endsWith(".bat")) {
      return null;
    }
    if (lower.endsWith(".cmd")) {
      return resolveWindowsCodexNpmShim(trimmed);
    }
    if (!lower.endsWith(".exe")) {
      const exe = `${trimmed}.exe`;
      if (await isExecutableFile(exe)) return exe;
      return null;
    }
  }
  return (await isExecutableFile(trimmed)) ? trimmed : null;
}

export async function probeCodexVersion(
  binaryPath: string,
  env: Record<string, string>,
): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ["--version"], {
      env,
      timeout: 5_000,
      windowsHide: true,
    });
    const combined = `${stdout}\n${stderr}`;
    const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(combined);
    return match ? match[1]! : combined.trim().slice(0, 64) || null;
  } catch {
    return null;
  }
}

export async function probeCodexLoginStatus(
  binaryPath: string,
  env: Record<string, string>,
): Promise<{ status: "signed-in" | "signed-out" | "unknown"; billing: "subscription" | "api-key" | "unknown" }> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ["login", "status"], {
      env,
      timeout: 6_000,
      windowsHide: true,
    });
    const text = `${stdout}\n${stderr}`;
    if (/not logged in/i.test(text)) {
      return { status: "signed-out", billing: "unknown" };
    }
    if (/logged in using chatgpt/i.test(text)) {
      return { status: "signed-in", billing: "subscription" };
    }
    if (/logged in using an api key/i.test(text)) {
      return { status: "signed-in", billing: "api-key" };
    }
    return { status: "unknown", billing: "unknown" };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    const text = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
    if (/not logged in/i.test(text)) {
      return { status: "signed-out", billing: "unknown" };
    }
    return { status: "unknown", billing: "unknown" };
  }
}

export async function resolveCodexBinary(opts?: {
  overridePath?: string;
  env?: Record<string, string>;
}): Promise<ResolvedCodexBinary | null> {
  const env = opts?.env ?? buildCodexChildEnv();

  if (opts?.overridePath && opts.overridePath.trim()) {
    const normalized = await normalizeCandidatePath(opts.overridePath);
    if (!normalized) return null;
    const real = await realpath(normalized).catch(() => normalized);
    const version = await probeCodexVersion(normalized, env);
    return { path: normalized, realPath: real, source: "manual", version };
  }

  const rawCandidates: Array<{ path: string; source: CodexBinarySource }> = [];
  const home = env.HOME || env.USERPROFILE || os.homedir();

  if (process.platform === "darwin") {
    rawCandidates.push(
      { path: "/Applications/Codex.app/Contents/Resources/codex", source: "bundled" },
      { path: "/Applications/ChatGPT.app/Contents/Resources/codex", source: "bundled" },
      { path: path.join(home, "Applications/Codex.app/Contents/Resources/codex"), source: "bundled" },
      { path: path.join(home, "Applications/ChatGPT.app/Contents/Resources/codex"), source: "bundled" },
      { path: "/opt/homebrew/bin/codex", source: "common" },
      { path: "/usr/local/bin/codex", source: "common" },
      { path: path.join(home, ".local/bin/codex"), source: "common" },
    );
  } else if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    rawCandidates.push(
      { path: path.join(localAppData, "OpenAI", "Codex", "bin", "codex.exe"), source: "bundled" },
      { path: path.join(appData, "npm", "codex.cmd"), source: "common" },
      { path: path.join(appData, "npm", "codex.exe"), source: "common" },
    );
  } else {
    rawCandidates.push(
      { path: "/usr/local/bin/codex", source: "common" },
      { path: path.join(home, ".local/bin/codex"), source: "common" },
    );
  }

  const pathEntries = (env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    if (process.platform === "win32") {
      rawCandidates.push(
        { path: path.join(dir, "codex.exe"), source: "path" },
        { path: path.join(dir, "codex.cmd"), source: "path" },
      );
    } else {
      rawCandidates.push({ path: path.join(dir, "codex"), source: "path" });
    }
  }

  const seenRealPaths = new Set<string>();
  const resolved: ResolvedCodexBinary[] = [];
  for (const cand of rawCandidates) {
    const normalized = await normalizeCandidatePath(cand.path);
    if (!normalized) continue;
    const real = await realpath(normalized).catch(() => normalized);
    if (seenRealPaths.has(real)) continue;
    seenRealPaths.add(real);
    const version = await probeCodexVersion(normalized, env);
    resolved.push({ path: normalized, realPath: real, source: cand.source, version });
  }

  if (resolved.length === 0) return null;
  resolved.sort((a, b) => compareSemver(b.version, a.version));
  return resolved[0]!;
}
