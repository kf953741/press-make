import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { AcpDiscoveryStatusSchema, type AcpDiscoveryStatus } from "@pressmake/protocol";
import { augmentPosixCodexPath, resolveHealthyTempDir } from "../codex/discovery.js";
import { extractAcpCapabilities, extractAcpModels, parseAcpChoices } from "./capabilities.js";
import { AcpJsonRpcClient, getAcpRpcErrorCode } from "./json-rpc.js";
import type { AcpAgentProfile, AcpSpawnSpec } from "./types.js";

const execFileAsync = promisify(execFile);

const ACP_AUTH_REQUIRED_CODE = -32000;
const ACP_PROBE_TIMEOUT_MS = 20_000;
const ACP_CONFIG_GRACE_MS = 1_500;
const LOOPBACK_NO_PROXY_HOSTS = ["127.0.0.1", "localhost", "::1"] as const;

export type AcpBinarySource = "manual" | "path" | "login-shell" | "common";

export interface ResolvedAcpBinary {
  path: string;
  realPath: string;
  source: AcpBinarySource;
  version: string | null;
}

export type AcpExecFileFn = (
  file: string,
  args: readonly string[],
  options: { env: Record<string, string>; timeout: number; windowsHide: boolean },
) => Promise<{ stdout: string; stderr: string }>;

const defaultExecFile: AcpExecFileFn = async (file, args, options) => {
  const res = await execFileAsync(file, [...args], {
    env: options.env,
    timeout: options.timeout,
    windowsHide: options.windowsHide,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    stdout: typeof res.stdout === "string" ? res.stdout : String(res.stdout ?? ""),
    stderr: typeof res.stderr === "string" ? res.stderr : String(res.stderr ?? ""),
  };
};

const ALLOWED_ACP_ENV_EXACT = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TERM",
  "COLORTERM",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "HOMEDRIVE",
  "HOMEPATH",
  "USERNAME",
]);

/**
 * Builds a strict positive-allowlist child environment for ACP CLI processes.
 * Preserves local OAuth/keyring/XDG/proxy/CA state while stripping ALL ambient API keys,
 * secrets, tokens, and `PRESSMAKE_*` variables, and ensures loopback hosts always bypass HTTP proxies.
 */
export function buildAcpChildEnv(
  profile: Pick<AcpAgentProfile, "extraEnvAllowlist">,
  sourceEnv: NodeJS.ProcessEnv = process.env,
  opts?: { extraPathDirs?: string[]; platform?: NodeJS.Platform; tempDir?: string },
): Record<string, string> {
  const platform = opts?.platform ?? process.platform;
  const allowExtra = new Set(profile.extraEnvAllowlist ?? []);
  const out: Record<string, string> = {};
  const noProxyEntries = new Set<string>();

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
    if (upper === "NO_PROXY") {
      for (const entry of value.split(/[,;]/)) {
        const trimmed = entry.trim();
        if (trimmed) noProxyEntries.add(trimmed);
      }
      continue;
    }
    if (
      ALLOWED_ACP_ENV_EXACT.has(key) ||
      ALLOWED_ACP_ENV_EXACT.has(upper) ||
      allowExtra.has(key) ||
      allowExtra.has(upper) ||
      upper.startsWith("LC_")
    ) {
      out[key] = value;
    }
  }

  for (const host of LOOPBACK_NO_PROXY_HOSTS) {
    noProxyEntries.add(host);
  }
  const mergedNoProxy = [...noProxyEntries].join(",");
  out.NO_PROXY = mergedNoProxy;
  if (platform !== "win32") {
    out.no_proxy = mergedNoProxy;
  }

  if (platform !== "win32") {
    out.PATH = augmentPosixCodexPath(out.PATH ?? "", {
      home: out.HOME || os.homedir(),
      ...(opts?.extraPathDirs ? { extraDirs: opts.extraPathDirs } : {}),
    });
  }

  const healthyTmp = opts?.tempDir || resolveHealthyTempDir(out);
  out.TMPDIR = healthyTmp;
  out.TMP = healthyTmp;
  out.TEMP = healthyTmp;
  return out;
}

/**
 * Resolves a CLI executable + args safely without spawning an interactive shell.
 * On Windows, resolves recognized npm `.cmd` shims to their underlying Node JS script directly
 * and rejects unrecognized `.cmd`/`.bat`/`.ps1` scripts.
 */
export async function resolveAcpExecSpec(
  binaryPath: string,
  cliArgs: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Promise<{ command: string; args: string[] }> {
  if (platform === "win32" && /\.(?:bat|ps1)$/i.test(binaryPath)) {
    throw new Error(`Unsupported Windows shell script "${binaryPath}"; please select the native executable or npm .cmd shim.`);
  }
  if (platform === "win32" && /\.cmd$/i.test(binaryPath)) {
    const source = await readFile(binaryPath, "utf8");
    const match = source.match(/"%(?:dp0|~dp0)%?\\([^"\r\n]+\.(?:[cm]?js))"/i);
    const relative = match?.[1];
    if (!relative || relative.includes("..") || /[%!]/.test(relative)) {
      throw new Error(
        `Unsupported Windows .cmd shim "${binaryPath}"; please configure the official .exe executable path.`,
      );
    }
    const resolvedScript = path.resolve(path.dirname(binaryPath), ...relative.split("\\"));
    return { command: process.execPath, args: [resolvedScript, ...cliArgs] };
  }
  return { command: binaryPath, args: [...cliArgs] };
}

async function defaultIsExecutableFile(filePath: string): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return false;
    await access(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function expandHome(rawPath: string, home: string): string {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(home, rawPath.slice(2));
  }
  return rawPath;
}

async function resolveFromLoginShell(
  binaryName: string,
  env: Record<string, string>,
  execFn: AcpExecFileFn,
  platform: NodeJS.Platform,
): Promise<string[]> {
  try {
    if (platform === "win32") {
      const { stdout } = await execFn("where", [binaryName], {
        env,
        timeout: 4_000,
        windowsHide: true,
      });
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !/INFO:/i.test(line));
    }
    const candidateShells = Array.from(
      new Set(
        [
          env.SHELL && path.isAbsolute(env.SHELL) ? env.SHELL : undefined,
          platform === "darwin" ? "/bin/zsh" : "/bin/bash",
          "/bin/sh",
        ].filter((s): s is string => Boolean(s)),
      ),
    );
    for (const shell of candidateShells) {
      try {
        const { stdout } = await execFn(shell, ["-lc", 'command -v -- "$1"', "_", binaryName], {
          env,
          timeout: 4_000,
          windowsHide: true,
        });
        const lines = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length > 0 && path.isAbsolute(l));
        if (lines.length > 0) return [lines[lines.length - 1]!];
      } catch {
        // try next shell
      }
    }
  } catch {
    // ignore login shell failure
  }
  return [];
}

export function parseCliSemver(output: string): string | null {
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(output);
  return match ? match[1]! : output.trim().slice(0, 64) || null;
}

export async function probeAcpVersion(
  binaryPath: string,
  versionArgs: readonly string[],
  env: Record<string, string>,
  opts?: { execFileImpl?: AcpExecFileFn; platform?: NodeJS.Platform },
): Promise<string | null> {
  const execFn = opts?.execFileImpl ?? defaultExecFile;
  const platform = opts?.platform ?? process.platform;
  try {
    const spec = await resolveAcpExecSpec(binaryPath, versionArgs, platform);
    const { stdout, stderr } = await execFn(spec.command, spec.args, {
      env,
      timeout: 5_000,
      windowsHide: true,
    });
    return parseCliSemver(`${stdout}\n${stderr}`);
  } catch {
    return null;
  }
}

export interface ResolveAcpBinaryOptions {
  overridePath?: string;
  env?: Record<string, string>;
  platform?: NodeJS.Platform;
  execFileImpl?: AcpExecFileFn;
  isExecutableImpl?: (filePath: string) => Promise<boolean>;
}

export async function resolveAcpBinary(
  profile: AcpAgentProfile,
  opts: ResolveAcpBinaryOptions = {},
): Promise<ResolvedAcpBinary | null> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? buildAcpChildEnv(profile, process.env, { platform });
  const isExec = opts.isExecutableImpl ?? defaultIsExecutableFile;
  const execFn = opts.execFileImpl ?? defaultExecFile;
  const home = env.HOME || env.USERPROFILE || os.homedir();

  const tryCandidate = async (
    candidate: string,
    source: AcpBinarySource,
  ): Promise<ResolvedAcpBinary | null> => {
    const cleaned = expandHome(candidate.trim(), home);
    if (!cleaned || !path.isAbsolute(cleaned)) return null;
    if (!(await isExec(cleaned))) return null;
    const real = await realpath(cleaned).catch(() => cleaned);
    const version = await probeAcpVersion(cleaned, profile.versionArgs, env, {
      execFileImpl: execFn,
      platform,
    });
    return { path: cleaned, realPath: real, source, version };
  };

  if (opts.overridePath?.trim()) {
    return tryCandidate(opts.overridePath.trim(), "manual");
  }

  const binaryNames =
    platform === "win32"
      ? profile.binaries.flatMap((name) => [`${name}.exe`, `${name}.cmd`, name])
      : [...profile.binaries];

  // 1. Direct PATH scan
  const pathDirs = (env.PATH || env.Path || "").split(path.delimiter).filter(Boolean);
  const seen = new Set<string>();
  for (const dir of pathDirs) {
    for (const name of binaryNames) {
      const full = path.join(dir, name);
      if (seen.has(full)) continue;
      seen.add(full);
      const found = await tryCandidate(full, "path");
      if (found) return found;
    }
  }

  // 2. Login shell lookup
  for (const name of profile.binaries) {
    const shellHits = await resolveFromLoginShell(name, env, execFn, platform);
    for (const hit of shellHits) {
      if (seen.has(hit)) continue;
      seen.add(hit);
      const found = await tryCandidate(hit, "login-shell");
      if (found) return found;
    }
  }

  // 3. Common install directories (including profile-specific ones)
  const commonDirs = [
    ...(profile.commonDirs?.[platform] ?? []),
    ...(platform === "win32"
      ? [
          ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, "Programs")] : []),
          ...(env.APPDATA ? [path.join(env.APPDATA, "npm")] : []),
          path.join(home, ".local", "bin"),
        ]
      : [
          path.join(home, ".local", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
          path.join(home, ".npm-global", "bin"),
          path.join(home, ".volta", "bin"),
        ]),
  ];
  for (const rawDir of commonDirs) {
    const dir = expandHome(rawDir, home);
    for (const name of binaryNames) {
      const full = path.join(dir, name);
      if (seen.has(full)) continue;
      seen.add(full);
      const found = await tryCandidate(full, "common");
      if (found) return found;
    }
  }

  return null;
}

export interface ProbeAcpAgentOptions {
  binaryPath?: string;
  env?: Record<string, string>;
  platform?: NodeJS.Platform;
  execFileImpl?: AcpExecFileFn;
  isExecutableImpl?: (filePath: string) => Promise<boolean>;
  /** Internal test hook to run a fake ACP stdio process. */
  spawnSpec?: AcpSpawnSpec;
  timeoutMs?: number;
  includeQuotas?: boolean;
}

function isAuthErrorMessage(err: unknown): boolean {
  if (getAcpRpcErrorCode(err) === ACP_AUTH_REQUIRED_CODE) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(?:auth(?:enticat(?:e|ed|ing|ion))?|not logged in|signed out|sign in|log in|unauthenticated|unauthorized|no credentials)\b/i.test(
    msg,
  );
}

/**
 * Probes an ACP agent end-to-end using an ephemeral isolated temp directory (and isolated
 * config dir such as `--gemini-dir` for Antigravity) without sending any LLM prompt or
 * touching user customizations.
 */
export async function probeAcpAgentStatus(
  profile: AcpAgentProfile,
  opts: ProbeAcpAgentOptions = {},
): Promise<AcpDiscoveryStatus> {
  const checkedAt = new Date().toISOString();
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? buildAcpChildEnv(profile, process.env, { platform });
  const execFn = opts.execFileImpl ?? defaultExecFile;

  const resolved = opts.spawnSpec
    ? {
        path: opts.spawnSpec.command,
        realPath: opts.spawnSpec.command,
        source: "manual" as const,
        version: "test",
      }
    : await resolveAcpBinary(profile, {
        ...(opts.binaryPath ? { overridePath: opts.binaryPath } : {}),
        env,
        platform,
        execFileImpl: execFn,
        ...(opts.isExecutableImpl ? { isExecutableImpl: opts.isExecutableImpl } : {}),
      });

  if (!resolved) {
    return AcpDiscoveryStatusSchema.parse({
      agentId: profile.id,
      displayName: profile.displayName,
      found: false,
      binaryPath: opts.binaryPath?.trim() || null,
      realPath: null,
      source: "none",
      version: null,
      compatible: false,
      signedIn: false,
      authStatus: "unknown",
      tierName: null,
      supportsHttpMcp: false,
      supportsFork: false,
      supportsImages: false,
      models: [],
      modes: [],
      diagnostic: opts.binaryPath?.trim()
        ? `指定的 ${profile.displayName} 路径不可执行或不存在：${opts.binaryPath.trim()}`
        : `未检测到本机 ${profile.displayName} CLI（${profile.binaries[0]}），请先安装后点击「重新检测」。`,
      loginCommand: profile.loginCommand,
      checkedAt,
    });
  }

  // Optional `--help` compatibility probe before starting ACP
  if (!opts.spawnSpec && profile.helpArgs && profile.checkCompatibility) {
    let helpText = "";
    try {
      const spec = await resolveAcpExecSpec(resolved.path, profile.helpArgs, platform);
      const res = await execFn(spec.command, spec.args, {
        env,
        timeout: 6_000,
        windowsHide: true,
      });
      helpText = `${res.stdout}\n${res.stderr}`;
    } catch (err) {
      const e = err as { stdout?: unknown; stderr?: unknown };
      helpText = `${typeof e?.stdout === "string" ? e.stdout : ""}\n${typeof e?.stderr === "string" ? e.stderr : ""}`;
    }
    const compat = profile.checkCompatibility(resolved.version, helpText);
    if (!compat.compatible) {
      return AcpDiscoveryStatusSchema.parse({
        agentId: profile.id,
        displayName: profile.displayName,
        found: true,
        binaryPath: resolved.path,
        realPath: resolved.realPath,
        source: resolved.source,
        version: resolved.version,
        compatible: false,
        signedIn: false,
        authStatus: "unknown",
        tierName: null,
        supportsHttpMcp: false,
        supportsFork: false,
        supportsImages: false,
        models: [],
        modes: [],
        diagnostic:
          compat.diagnostic ??
          `本机 ${profile.displayName} 版本过低或不支持所需 ACP 能力，请升级后重试。`,
        loginCommand: profile.loginCommand,
        checkedAt,
      });
    }
  }

  const tempRoot = await mkdtemp(
    path.join(await realpath(resolveHealthyTempDir(env)).catch(() => os.tmpdir()), `pressmake-acp-probe-${profile.id}-`),
  );
  const probeWorkspace = path.join(tempRoot, "ws");
  const isolatedConfigDir = path.join(tempRoot, "cfg");
  const logFilePath = path.join(tempRoot, "probe.log");
  await mkdir(probeWorkspace, { recursive: true, mode: 0o700 });
  await mkdir(isolatedConfigDir, { recursive: true, mode: 0o700 });

  let client: AcpJsonRpcClient | null = null;
  try {
    const launchArgs = await profile.buildLaunchArgs({
      purpose: "probe",
      permissionMode: "default",
      sandbox: false,
      isolatedConfigDir,
      logFilePath,
    });
    const execSpec = opts.spawnSpec
      ? {
          command: opts.spawnSpec.command,
          args: [...(opts.spawnSpec.argsPrefix ?? []), ...launchArgs],
        }
      : await resolveAcpExecSpec(
          platform === "darwin" ? resolved.realPath : resolved.path,
          launchArgs,
          platform,
        );

    const configUpdateRef: { value: Record<string, unknown> | null } = { value: null };
    client = new AcpJsonRpcClient({
      command: execSpec.command,
      args: execSpec.args,
      cwd: probeWorkspace,
      env: { ...env, TMPDIR: tempRoot, TMP: tempRoot, TEMP: tempRoot },
      label: `${profile.displayName} ACP probe`,
      handlers: {
        onNotification: (method, params) => {
          if (method !== "session/update") return;
          const upd =
            params.update && typeof params.update === "object" && !Array.isArray(params.update)
              ? (params.update as Record<string, unknown>)
              : null;
          if (upd?.sessionUpdate === "config_option_update") {
            configUpdateRef.value = upd;
          }
        },
        onServerRequest: async (method) => {
          throw new Error(`Discovery probe refuses host operation: ${method}`);
        },
      },
    });

    const timeoutMs = opts.timeoutMs ?? ACP_PROBE_TIMEOUT_MS;
    const initResult = await client.request<Record<string, unknown>>(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "pressmake", version: "0.1.0" },
      },
      timeoutMs,
    );

    const caps = extractAcpCapabilities(initResult);
    if (caps.protocolVersion !== 1) {
      return AcpDiscoveryStatusSchema.parse({
        agentId: profile.id,
        displayName: profile.displayName,
        found: true,
        binaryPath: resolved.path,
        realPath: resolved.realPath,
        source: resolved.source,
        version: caps.agentVersion ?? resolved.version,
        compatible: false,
        signedIn: false,
        authStatus: "unknown",
        tierName: null,
        supportsHttpMcp: caps.supportsHttpMcp,
        supportsFork: caps.canFork,
        supportsImages: caps.supportsImages,
        models: [],
        modes: [],
        diagnostic: `${profile.displayName} 使用 ACP v${caps.protocolVersion}，Press Make 当前需要 ACP v1。`,
        loginCommand: profile.loginCommand,
        checkedAt,
      });
    }

    let sessionResult: Record<string, unknown>;
    try {
      sessionResult = await client.request<Record<string, unknown>>(
        "session/new",
        { cwd: probeWorkspace, mcpServers: [] },
        timeoutMs,
      );
    } catch (err) {
      if (isAuthErrorMessage(err)) {
        return AcpDiscoveryStatusSchema.parse({
          agentId: profile.id,
          displayName: profile.displayName,
          found: true,
          binaryPath: resolved.path,
          realPath: resolved.realPath,
          source: resolved.source,
          version: caps.agentVersion ?? resolved.version,
          compatible: true,
          signedIn: false,
          authStatus: "signed-out",
          tierName: null,
          supportsHttpMcp: caps.supportsHttpMcp,
          supportsFork: caps.canFork,
          supportsImages: caps.supportsImages,
          models: [],
          modes: [],
          diagnostic: `${profile.displayName} 尚未登录，请在终端运行 \`${profile.loginCommand}\` 完成登录后重新检测。`,
          loginCommand: profile.loginCommand,
          checkedAt,
        });
      }
      throw err;
    }

    const sessionId = typeof sessionResult.sessionId === "string" ? sessionResult.sessionId : "";

    // Some ACP agents push `config_option_update` shortly after `session/new`
    let models = extractAcpModels(sessionResult);
    if (models.length === 0 && !configUpdateRef.value) {
      await new Promise((r) => setTimeout(r, Math.min(ACP_CONFIG_GRACE_MS, 400)));
    }
    const mergedSession: Record<string, unknown> = configUpdateRef.value
      ? { ...sessionResult, ...configUpdateRef.value }
      : sessionResult;
    models = extractAcpModels(mergedSession);
    const choices = parseAcpChoices(mergedSession);
    const modes = choices.mode?.values.map((v) => v.value) ?? [];
    const tierName = profile.extractTierName?.(sessionResult) ?? null;

    // Cleanly close/delete ephemeral probe session before terminating
    if (sessionId) {
      if (caps.canDelete) {
        await client.request("session/delete", { sessionId }, 1_500).catch(() => {});
      } else if (caps.canClose) {
        await client.request("session/close", { sessionId }, 1_500).catch(() => {});
      }
    }

    await client.stop();
    client = null;

    let quotas = undefined;
    if (opts.includeQuotas !== false && !opts.spawnSpec && profile.probeQuotas) {
      quotas = await profile.probeQuotas(resolved.path, env, execFn, platform).catch(() => undefined);
    }

    return AcpDiscoveryStatusSchema.parse({
      agentId: profile.id,
      displayName: profile.displayName,
      found: true,
      binaryPath: resolved.path,
      realPath: resolved.realPath,
      source: resolved.source,
      version: caps.agentVersion ?? resolved.version,
      compatible: true,
      signedIn: true,
      authStatus: "signed-in",
      tierName,
      supportsHttpMcp: caps.supportsHttpMcp,
      supportsFork: caps.canFork,
      supportsImages: caps.supportsImages,
      models,
      modes,
      ...(quotas && quotas.length > 0 ? { quotas } : {}),
      diagnostic: null,
      loginCommand: profile.loginCommand,
      checkedAt,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return AcpDiscoveryStatusSchema.parse({
      agentId: profile.id,
      displayName: profile.displayName,
      found: true,
      binaryPath: resolved.path,
      realPath: resolved.realPath,
      source: resolved.source,
      version: resolved.version,
      compatible: true,
      signedIn: false,
      authStatus: "unknown",
      tierName: null,
      supportsHttpMcp: false,
      supportsFork: false,
      supportsImages: false,
      models: [],
      modes: [],
      diagnostic: `${profile.displayName} ACP 探测失败：${message.slice(0, 260)}`,
      loginCommand: profile.loginCommand,
      checkedAt,
    });
  } finally {
    await client?.stop().catch(() => {});
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}
