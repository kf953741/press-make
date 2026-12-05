import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, lstat, readdir, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspectGlbFile, type GlbInspectionReport } from "./glb.js";
import {
  assertNoSymlinkPath,
  ensureParentDirsNoSymlink,
  renameWithWindowsRetry,
  resolveWorkspacePath,
} from "./sandbox.js";
import { assertBlendHasNoLinkedLibraries } from "./blend-preflight.js";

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
    const st = await stat(p);
    if (!st.isFile()) return false;
    await access(p, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function runProcessCollect(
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
    let exitCode: number | null = null;
    let processExited = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let taskkill: ReturnType<typeof spawn> | undefined;

    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };
    const finish = (code: number | null) => {
      if (settled) return;
      cleanup();
      if (timedOut || aborted) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        taskkill?.kill();
        taskkill?.unref();
      }
      resolve({ code, stdout, stderr, timedOut, aborted });
    };
    const killTree = () => {
      if (killTimer) return;
      // Inherited stdout/stderr can outlive Blender. Bound the termination wait.
      killTimer = setTimeout(() => {
        if (processExited) finish(exitCode);
        else child.kill("SIGKILL");
      }, 2_000);
      if (process.platform === "win32" && child.pid) {
        const taskkillExe = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
        taskkill = spawn(taskkillExe, ["/T", "/F", "/PID", String(child.pid)], {
          cwd: opts.cwd,
          env: opts.env,
          stdio: "ignore",
          windowsHide: true,
        });
        taskkill.once("error", () => {
          child.kill();
          if (processExited) finish(exitCode);
        });
        taskkill.once("exit", (code) => {
          taskkill = undefined;
          if (code !== 0 && !processExited) child.kill();
          if (processExited) finish(exitCode);
        });
      } else if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
        if (processExited) finish(exitCode);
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

    const appendCap = (cur: string, chunk: Buffer): string =>
      (cur + chunk.toString("utf8")).slice(-32_000);

    child.stdout.on("data", (d: Buffer) => { stdout = appendCap(stdout, d); });
    child.stderr.on("data", (d: Buffer) => { stderr = appendCap(stderr, d); });

    child.on("error", (err) => {
      if (settled) return;
      cleanup();
      reject(err);
    });
    child.on("exit", (code) => {
      processExited = true;
      exitCode = code;
      if ((timedOut || aborted) && !taskkill) finish(code);
    });
    child.on("close", (code) => {
      if (!taskkill) finish(code);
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
  const binName = process.platform === "win32" ? "blender.exe" : "blender";
  for (const dir of pathEnv.split(sep)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    candidates.push({ path: path.join(trimmed, binName), source: "path" });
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
  signal?: AbortSignal;
}): Promise<BlenderDiscoveryStatus> {
  const signal = opts?.signal;
  signal?.throwIfAborted();
  const candidates = opts?.spawnSpec
    ? [{ path: opts.spawnSpec.command, source: "configured" as const }]
    : await listCandidateBlenderPaths(opts?.configuredPath, opts?.env);
  const env = buildBlenderChildEnv(opts?.env);
  let firstFailure: BlenderDiscoveryStatus | undefined;
  const diagnostics: string[] = [];
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    if (process.platform === "win32" && !candidate.path.toLowerCase().endsWith(".exe")) continue;
    if (!(await isExecutableFile(candidate.path))) continue;
    const real = await realpath(candidate.path).catch(() => null);
    if (!real) continue;
    const base = { found: true, binaryPath: candidate.path, realPath: real, source: candidate.source };
    const args = [...(opts?.spawnSpec?.args ?? []), "--version"];
    try {
      const res = await runProcessCollect(real, args, {
        cwd: os.tmpdir(),
        env,
        timeoutMs: 25_000,
        ...(signal ? { signal } : {}),
      });
      signal?.throwIfAborted();
      const parsed = res.code === 0 && !res.timedOut && !res.aborted
        ? parseBlenderVersionOutput(`${res.stdout}\n${res.stderr}`)
        : null;
      if (parsed && parsed.major >= MIN_BLENDER_MAJOR) {
        return { ...base, compatible: true, version: parsed.version, diagnostic: diagnostics.join("\n") || null };
      }
      const detail = parsed ? `Blender ${parsed.version} is incompatible (requires Blender 4.0+)`
        : res.timedOut ? "Blender --version timed out"
          : res.code !== 0 ? `Blender --version exited with code ${res.code}`
            : "Could not parse Blender version output";
      const diagnostic = `${candidate.path}: ${detail}`;
      diagnostics.push(diagnostic);
      firstFailure ??= { ...base, compatible: false, version: parsed?.version ?? null, diagnostic };
    } catch (err) {
      signal?.throwIfAborted();
      const diagnostic = `${candidate.path}: ${err instanceof Error ? err.message : String(err)}`;
      diagnostics.push(diagnostic);
      firstFailure ??= { ...base, compatible: false, version: null, diagnostic };
    }
  }
  signal?.throwIfAborted();
  if (firstFailure) return { ...firstFailure, diagnostic: diagnostics.join("\n") };
  return {
    found: false,
    compatible: false,
    version: null,
    binaryPath: null,
    realPath: null,
    source: "none",
    diagnostic: opts?.configuredPath
      ? `Configured Blender path is unavailable: ${opts.configuredPath}`
      : "No local Blender 4.0+ CLI found. Install Blender to convert .blend files to .glb.",
  };
}

/** Fixed code with all input, output and workspace paths passed through environment variables. */
const BLEND_TO_GLB_PYTHON = String.raw`
import os
import bpy

root = os.path.normcase(os.path.realpath(os.environ["PM_BLEND_ROOT"]))
blend = os.environ["PM_BLEND_INPUT"]
out = os.environ["PM_GLB_OUT"]

def require_workspace_path(absolute, resource):
    resolved = os.path.realpath(absolute)
    try:
        inside = os.path.commonpath([root, os.path.normcase(resolved)]) == root
    except ValueError:
        inside = False
    if not inside:
        raise RuntimeError(f"External Blender {resource} outside candidate workspace: {absolute}")
    return resolved

# Inspect linked library metadata without opening or importing its datablocks.
pending = [require_workspace_path(blend, "input")]
checked = set()
while pending:
    candidate = pending.pop()
    if candidate in checked:
        continue
    checked.add(candidate)
    if len(checked) > 256:
        raise RuntimeError("Too many linked Blender libraries")
    with bpy.data.libraries.load(candidate) as (source, target):
        dependencies = getattr(source, "libraries", None)
        if dependencies is None:
            if os.environ["PM_BLEND_LEGACY_CHECKED"] != "1":
                raise RuntimeError("Blender cannot inspect linked libraries before opening this blend")
        else:
            for library in dependencies:
                if not library.is_archive:
                    absolute = bpy.path.abspath(library.filepath, start=os.path.dirname(candidate))
                    pending.append(require_workspace_path(absolute, "library"))

if "FINISHED" not in bpy.ops.wm.open_mainfile(filepath=blend, load_ui=False, use_scripts=False):
    raise RuntimeError("Blender could not open the input blend")

for library in bpy.data.libraries:
    if library.filepath and not library.packed_file and not getattr(library, "is_archive", False):
        require_workspace_path(bpy.path.abspath(library.filepath, library=library.parent), "library")

for image in bpy.data.images:
    if image.source in {"GENERATED", "VIEWER"}:
        continue
    if image.source == "TILED":
        packed = {part.tile_number for part in image.packed_files if part.packed_file}
        for tile in image.tiles:
            if tile.number in packed or not image.filepath:
                continue
            index = tile.number - 1001
            filename = image.filepath.replace("<UDIM>", str(tile.number))
            filename = filename.replace("<UVTILE>", f"u{index % 10 + 1}_v{index // 10 + 1}")
            require_workspace_path(bpy.path.abspath(filename, library=image.library), "image")
    elif image.filepath and not image.packed_file:
        require_workspace_path(bpy.path.abspath(image.filepath, library=image.library), "image")

if "FINISHED" not in bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_apply=True):
    raise RuntimeError("Blender GLB export did not finish")
`;
/**
 * Safely converts a workspace `.blend` file into a verified self-contained `.glb` file using
 * `blender --background --factory-startup --disable-autoexec` (preventing untrusted embedded `.blend`
 * Python scripts from auto-executing!), then runs pure-Node glTF 2.0 inspection before atomic publish!
 */
export async function convertBlendToGlb(opts: ConvertBlendToGlbOptions): Promise<ConvertBlendToGlbResult> {
  const startedAt = Date.now();
  opts.signal?.throwIfAborted();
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
  const status = await discoverBlenderCli({
    ...(opts.configuredBlenderPath ? { configuredPath: opts.configuredBlenderPath } : {}),
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.spawnSpec ? { spawnSpec: opts.spawnSpec } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!status.found || !status.compatible || !status.realPath) {
    throw new Error(status.diagnostic ?? "Blender 4.0+ CLI is not available");
  }

  const version = parseBlenderVersionOutput(`Blender ${status.version}`);
  const legacy = Boolean(version && (version.major < 5 || (version.major === 5 && version.minor < 2)));
  if (legacy && !opts.spawnSpec) await assertBlendHasNoLinkedLibraries(resolvedInput, opts.signal);
  opts.signal?.throwIfAborted();
  await ensureParentDirsNoSymlink(canonicalWs, outRel.split("/"));
  const tmpOut = path.join(path.dirname(resolvedOutput), `.pm-glb-${randomUUID()}.glb`);
  const cmd = opts.spawnSpec?.command ?? status.realPath;
  const baseArgs = opts.spawnSpec?.args ?? [];
  const args = [
    ...baseArgs,
    "--background",
    "--factory-startup",
    "--disable-autoexec",
    "--python-exit-code",
    "1",
    "--python-expr",
    BLEND_TO_GLB_PYTHON,
  ];

  try {
    const res = await runProcessCollect(cmd, args, {
      cwd: canonicalWs,
      env: buildBlenderChildEnv({
        ...opts.env,
        PM_BLEND_ROOT: canonicalWs,
        PM_BLEND_INPUT: resolvedInput,
        PM_BLEND_LEGACY_CHECKED: legacy && !opts.spawnSpec ? "1" : "0",
        PM_GLB_OUT: tmpOut,
      }),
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
      const output = `${res.stdout}\n${res.stderr}`.trim();
      const exception = output.split("\n").findLast((line) => /^[\w.]+(?:Error|Exception):\s/.test(line.trim()));
      throw new Error(`Blender exited with code ${res.code}: ${(exception?.trim().slice(0, 600) ?? output.slice(-600))}`);
    }

    opts.signal?.throwIfAborted();
    const inspection = await inspectGlbFile(tmpOut, opts.signal ? { signal: opts.signal } : undefined);
    if (!inspection.valid || !inspection.selfContained) {
      throw new Error("Blender output must be a valid, self-contained GLB");
    }
    await assertNoSymlinkPath(resolvedOutput, { leaf: "file", allowMissing: true });
    opts.signal?.throwIfAborted();
    await renameWithWindowsRetry(tmpOut, resolvedOutput, opts.signal);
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
