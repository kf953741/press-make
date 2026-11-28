import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ensureParentDirsNoSymlink,
  inspectGlbFile,
  renameWithWindowsRetry,
  resolveWorkspacePath,
  type GlbInspectionReport,
} from "@pressmake/core";

export interface BlenderDiscoveryStatus {
  found: boolean;
  compatible: boolean;
  version: string | null;
  binaryPath: string | null;
  realPath: string | null;
  source: "configured" | "path" | "common" | "none";
  diagnostic: string | null;
}

export interface BlenderSpawnSpec {
  command: string;
  args: string[];
}

export interface ConvertBlendToGlbOptions {
  workspaceDir: string;
  inputRelPath: string;
  outputRelPath: string;
  configuredBlenderPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
  /** Optional test hook to invoke a controlled helper instead of system Blender. */
  spawnSpec?: BlenderSpawnSpec;
}

export interface ConvertBlendToGlbResult {
  ok: true;
  inputPath: string;
  outputPath: string;
  blenderVersion: string | null;
  durationMs: number;
  inspection: GlbInspectionReport;
}

const MIN_BLENDER_MAJOR = 4;

/**
 * Minimal scrubbed environment for Blender CLI invocations — NEVER inherits AI API keys or tokens!
 */
export function buildBlenderChildEnv(extra?: Record<string, string>): Record<string, string> {
  const allow =
    process.platform === "win32"
      ? ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "ComSpec", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP"]
      : ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "DISPLAY", "XDG_RUNTIME_DIR"];
  const env: Record<string, string> = {};
  for (const key of allow) {
    const val = process.env[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  if (extra) {
    Object.assign(env, extra);
  }
  return env;
}

export function parseBlenderVersionOutput(output: string): { version: string; major: number; minor: number } | null {
  const m = /\bBlender\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(output);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = m[3] ? Number(m[3]) : 0;
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
  return { version: `${major}.${minor}.${patch}`, major, minor };
}

async function isExecutableFile(p: string): Promise<boolean> {
  try {
    await access(p);
    const real = await realpath(p);
    const st = await lstat(real);
    return st.isFile();
  } catch {
    return false;
  }
}

async function runProcessCollect(
  command: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal },
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; aborted: boolean }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "Aborted", timedOut: false, aborted: true });
      return;
    }
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const killTree = () => {
      try {
        if (process.platform !== "win32" && child.pid) {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // ignore already exited
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, opts.timeoutMs);

    const onAbort = () => {
      aborted = true;
      killTree();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const appendCap = (cur: string, chunk: Buffer): string => {
      const next = cur + chunk.toString("utf8");
      return next.length > 32_000 ? next.slice(-32_000) : next;
    };

    child.stdout.on("data", (d: Buffer) => {
      stdout = appendCap(stdout, d);
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr = appendCap(stderr, d);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr, timedOut, aborted });
    });
  });
}

async function listCandidateBlenderPaths(configuredPath?: string, env?: Record<string, string>): Promise<
  Array<{ path: string; source: "configured" | "path" | "common" }>
> {
  const candidates: Array<{ path: string; source: "configured" | "path" | "common" }> = [];
  if (configuredPath?.trim()) {
    candidates.push({ path: configuredPath.trim(), source: "configured" });
  }

  const pathEnv = env?.PATH ?? env?.Path ?? process.env.PATH ?? process.env.Path ?? "";
  const sep = process.platform === "win32" ? ";" : ":";
  const binNames = process.platform === "win32" ? ["blender.exe", "blender.cmd"] : ["blender"];
  for (const dir of pathEnv.split(sep)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of binNames) {
      candidates.push({ path: path.join(trimmed, name), source: "path" });
    }
  }

  if (process.platform === "darwin") {
    const home = os.homedir();
    candidates.push(
      { path: "/Applications/Blender.app/Contents/MacOS/Blender", source: "common" },
      { path: path.join(home, "Applications", "Blender.app", "Contents", "MacOS", "Blender"), source: "common" },
      { path: "/opt/homebrew/bin/blender", source: "common" },
      { path: "/usr/local/bin/blender", source: "common" },
    );
  } else if (process.platform === "win32") {
    const pfRoots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(
      (v): v is string => typeof v === "string" && v.length > 0,
    );
    for (const pf of pfRoots) {
      const bfDir = path.join(pf, "Blender Foundation");
      try {
        const entries = (await readdir(bfDir, { withFileTypes: true }))
          .filter((e) => e.isDirectory() && /^blender\s*\d/i.test(e.name))
          .map((e) => e.name)
          .sort()
          .reverse();
        for (const name of entries) {
          candidates.push({ path: path.join(bfDir, name, "blender.exe"), source: "common" });
        }
      } catch {
        // ignore missing dir
      }
    }
  } else {
    candidates.push(
      { path: "/usr/bin/blender", source: "common" },
      { path: "/usr/local/bin/blender", source: "common" },
      { path: "/snap/bin/blender", source: "common" },
    );
  }

  const seen = new Set<string>();
  return candidates.filter((c) => {
    const key = process.platform === "win32" ? c.path.toLowerCase() : c.path;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Discovers an installed Blender 4.0+ CLI across macOS, Windows, and Linux (zero bundled binary size).
 */
export async function discoverBlenderCli(opts?: {
  configuredPath?: string;
  env?: Record<string, string>;
  spawnSpec?: BlenderSpawnSpec;
}): Promise<BlenderDiscoveryStatus> {
  if (opts?.spawnSpec) {
    try {
      const res = await runProcessCollect(opts.spawnSpec.command, [...opts.spawnSpec.args, "--version"], {
        cwd: os.tmpdir(),
        env: buildBlenderChildEnv(opts.env),
        timeoutMs: 10_000,
      });
      const parsed = parseBlenderVersionOutput(`${res.stdout}\n${res.stderr}`);
      if (!parsed) {
        return {
          found: true,
          compatible: false,
          version: null,
          binaryPath: opts.spawnSpec.command,
          realPath: opts.spawnSpec.command,
          source: "configured",
          diagnostic: "Could not parse Blender version output",
        };
      }
      const compatible = parsed.major >= MIN_BLENDER_MAJOR;
      return {
        found: true,
        compatible,
        version: parsed.version,
        binaryPath: opts.spawnSpec.command,
        realPath: opts.spawnSpec.command,
        source: "configured",
        diagnostic: compatible ? null : `Blender ${parsed.version} detected; Blender ${MIN_BLENDER_MAJOR}.0+ is required.`,
      };
    } catch (err) {
      return {
        found: false,
        compatible: false,
        version: null,
        binaryPath: null,
        realPath: null,
        source: "none",
        diagnostic: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const candidates = await listCandidateBlenderPaths(opts?.configuredPath, opts?.env);
  for (const cand of candidates) {
    if (!(await isExecutableFile(cand.path))) continue;
    let realPath: string;
    try {
      realPath = await realpath(cand.path);
    } catch {
      continue;
    }
    try {
      const res = await runProcessCollect(realPath, ["--version"], {
        cwd: os.tmpdir(),
        env: buildBlenderChildEnv(opts?.env),
        timeoutMs: 10_000,
      });
      const parsed = parseBlenderVersionOutput(`${res.stdout}\n${res.stderr}`);
      if (!parsed) continue;
      const compatible = parsed.major >= MIN_BLENDER_MAJOR;
      return {
        found: true,
        compatible,
        version: parsed.version,
        binaryPath: cand.path,
        realPath,
        source: cand.source,
        diagnostic: compatible ? null : `Detected Blender ${parsed.version}; Press Make requires Blender 4.0+.`,
      };
    } catch {
      continue;
    }
  }

  return {
    found: false,
    compatible: false,
    version: null,
    binaryPath: null,
    realPath: null,
    source: "none",
    diagnostic: opts?.configuredPath
      ? `Configured Blender path is unavailable: ${opts.configuredPath}`
      : "No local Blender 4.0+ CLI found. Install Blender 4.x to convert .blend files to .glb.",
  };
}

/**
 * Constant Python snippet passed via `--python-expr`. Output path is passed ONLY through `PM_GLB_OUT`
 * environment variable (zero string interpolation / zero Python code injection!).
 */
const BLEND_TO_GLB_PYTHON = [
  "import os, sys, bpy",
  "out = os.environ.get('PM_GLB_OUT', '')",
  "if not out: raise SystemExit('PM_GLB_OUT missing')",
  "bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', export_apply=True)",
].join("; ");

/**
 * Safely converts a workspace `.blend` file into a verified self-contained `.glb` file using
 * `blender --background --factory-startup --disable-autoexec` (preventing untrusted embedded `.blend`
 * Python scripts from auto-executing!), then runs pure-Node glTF 2.0 inspection before atomic publish!
 */
export async function convertBlendToGlb(opts: ConvertBlendToGlbOptions): Promise<ConvertBlendToGlbResult> {
  const startedAt = Date.now();
  const inRel = opts.inputRelPath.trim();
  const outRel = opts.outputRelPath.trim();
  if (!inRel.toLowerCase().endsWith(".blend")) {
    throw new Error(`Input file must end with .blend (got "${inRel}")`);
  }
  if (!outRel.toLowerCase().endsWith(".glb")) {
    throw new Error(`Output file must end with .glb (got "${outRel}")`);
  }

  const resolvedInput = await resolveWorkspacePath(opts.workspaceDir, inRel);
  const inStat = await lstat(resolvedInput);
  if (inStat.isSymbolicLink() || !inStat.isFile()) {
    throw new Error(`Input .blend must be a regular non-symlink file: ${inRel}`);
  }

  const canonicalWs = await realpath(opts.workspaceDir);
  const resolvedOutput = await resolveWorkspacePath(canonicalWs, outRel, { allowMissingLeaf: true });
  await ensureParentDirsNoSymlink(canonicalWs, outRel.split("/"));
  await mkdir(path.dirname(resolvedOutput), { recursive: true });

  const status = await discoverBlenderCli({
    ...(opts.configuredBlenderPath ? { configuredPath: opts.configuredBlenderPath } : {}),
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.spawnSpec ? { spawnSpec: opts.spawnSpec } : {}),
  });
  if (!status.found || !status.compatible || !status.realPath) {
    throw new Error(status.diagnostic ?? "Blender 4.0+ CLI is not available");
  }

  const tmpOut = path.join(path.dirname(resolvedOutput), `.pm-glb-${randomUUID()}.glb`);
  const cmd = opts.spawnSpec?.command ?? status.realPath;
  const baseArgs = opts.spawnSpec?.args ?? [];
  const args = [
    ...baseArgs,
    "--background",
    "--factory-startup",
    "--disable-autoexec",
    resolvedInput,
    "--python-expr",
    BLEND_TO_GLB_PYTHON,
  ];

  try {
    const res = await runProcessCollect(cmd, args, {
      cwd: canonicalWs,
      env: buildBlenderChildEnv({ ...(opts.env ?? {}), PM_GLB_OUT: tmpOut }),
      timeoutMs: Math.max(5_000, Math.min(300_000, opts.timeoutMs ?? 120_000)),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (res.aborted) {
      const err = new Error("Blender export cancelled");
      err.name = "AbortError";
      throw err;
    }
    if (res.timedOut) {
      throw new Error("Blender .blend -> .glb export timed out");
    }
    if (res.code !== 0) {
      throw new Error(`Blender exited with code ${res.code}: ${(res.stderr || res.stdout).slice(-600)}`);
    }

    const inspection = await inspectGlbFile(tmpOut);
    await renameWithWindowsRetry(tmpOut, resolvedOutput);
    return {
      ok: true,
      inputPath: inRel,
      outputPath: outRel,
      blenderVersion: status.version,
      durationMs: Date.now() - startedAt,
      inspection,
    };
  } catch (err) {
    await rm(tmpOut, { force: true }).catch(() => {});
    throw err;
  }
}
