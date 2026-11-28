import { spawn } from "node:child_process";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const MAX_GODOT_OUTPUT_CHARS = 40_000;
const WEB_PRESET_NAME = "Web";

export interface GodotProcessResult {
  exitCode: number;
  output: string;
  errors: string[];
  durationMs: number;
}

export interface GodotEditorHandle {
  pid: number | undefined;
  stop: () => void;
}

export function extractGodotErrors(output: string): string[] {
  return output
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:SCRIPT ERROR|ERROR|Parse Error|USER ERROR)\b/.test(line))
    .slice(0, 50)
    .map((line) => line.trim());
}

/** Strips sensitive BYOK keys from Godot child process environments. */
function buildCleanGodotEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (/API_KEY|SECRET|TOKEN|PASSWORD/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export function runGodotProcess(
  executable: string,
  args: string[],
  opts: {
    cwd?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    onProgress?: (line: string) => void;
  } = {},
): Promise<GodotProcessResult> {
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? 120_000;
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      const err = new Error("Godot command cancelled before start");
      err.name = "AbortError";
      reject(err);
      return;
    }
    const child = spawn(executable, args, {
      cwd: opts.cwd,
      env: buildCleanGodotEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    let timedOut = false;
    const append = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      output = (output + text).slice(-MAX_GODOT_OUTPUT_CHARS);
      const last = text.trim().split(/\r?\n/).pop();
      if (last) opts.onProgress?.(last);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);

    const stop = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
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
        errors: extractGodotErrors(output),
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

export async function readGodotExecutableVersion(
  executable: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const res = await runGodotProcess(executable, ["--version"], {
    ...(signal ? { signal } : {}),
    timeoutMs: 15_000,
  });
  return res.output.trim().split(/\r?\n/).pop()?.trim() || null;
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

/**
 * Ensures `export_presets.cfg` contains a single-threaded (`variant/thread_support=false`)
 * Web preset while preserving any user-defined presets!
 */
export async function ensureWebExportPreset(projectDir: string): Promise<void> {
  await assertNoSymlinkSegments(projectDir, "export_presets.cfg");
  const filePath = path.join(projectDir, "export_presets.cfg");
  const existing = await readFile(filePath, "utf8").catch(() => "");
  if (/^name="Web"$/m.test(existing)) return;

  const existingIndices = [...existing.matchAll(/^\[preset\.(\d+)\]$/gm)].map((m) => Number(m[1]));
  const nextIndex = existingIndices.length > 0 ? Math.max(...existingIndices) + 1 : 0;
  const block = [
    `[preset.${nextIndex}]`,
    "",
    `name="${WEB_PRESET_NAME}"`,
    'platform="Web"',
    "runnable=true",
    'export_filter="all_resources"',
    'exclude_filter=".pressmake/*,.godot/*"',
    'export_path="build/web/index.html"',
    "",
    `[preset.${nextIndex}.options]`,
    "",
    "variant/thread_support=false",
    "",
  ].join("\n");
  const nextText = existing.trimEnd() ? `${existing.trimEnd()}\n\n${block}` : block;
  await writeFile(filePath, nextText, "utf8");
}

/**
 * Runs a Godot project headlessly for N frames (default 60) to catch both GDScript parse errors
 * AND `_ready()` / `_process()` runtime errors before full Web export!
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
  const frames = Number.isInteger(opts.frames) && (opts.frames ?? 0) > 0 ? opts.frames! : 60;
  const args = ["--headless", "--path", projectDir, "--quit-after", String(frames)];
  if (opts.scene?.trim()) args.push(opts.scene.trim());
  return runGodotProcess(executable, args, {
    cwd: projectDir,
    ...(opts.signal ? { signal: opts.signal } : {}),
    timeoutMs: opts.timeoutMs ?? 90_000,
    ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
  });
}

/**
 * Dormant Press Make preview bridge injected alongside Godot's exported `index.html`.
 * Stays 100% inert on itch.io/standalone builds; activates ONLY on local preview (`127.0.0.1` + `?pm_bridge=1`)
 * and forwards whitelisted tuning patches & restart commands to GDScript via `window.__PRESSMAKE_GODOT__`!
 */
export const PRESSMAKE_GODOT_WEB_BRIDGE_JS = `
(function(){
  if (typeof window === "undefined") return;
  var host = window.location.hostname;
  var q = new URLSearchParams(window.location.search);
  var isLocal = host === "127.0.0.1" || host === "[::1]" || host === "localhost";
  var pendingPatch = {};
  window.__PRESSMAKE_GODOT_PENDING_PATCH__ = function(){ return JSON.stringify(pendingPatch); };
  window.__PRESSMAKE_GODOT_CLEAR_PATCH__ = function(){ pendingPatch = {}; };
  if (!window.parent || window.parent === window || !isLocal || q.get("pm_bridge") !== "1") return;
  var TRUSTED = "pressmake://workbench";
  var port = null, meta = null, timer = null;
  function pushProj(){
    if (!port) return;
    var snap = window.__PRESSMAKE__ && typeof window.__PRESSMAKE__.getSnapshot === "function" ? window.__PRESSMAKE__.getSnapshot() : null;
    port.postMessage({
      type: "pm:bridge:projection",
      protocolVersion: 1,
      phase: (snap && snap.phase) || "playing",
      tick: (snap && snap.tick) || 0,
      seed: (snap && snap.seed) || 42,
      sceneId: (snap && snap.sceneId) || "main",
      tuningValues: Object.assign({}, pendingPatch),
      objects: (snap && snap.objects) || []
    });
  }
  window.addEventListener("message", function(ev){
    if (!meta || port) return;
    var d = ev.data;
    if (ev.source !== window.parent || ev.origin !== TRUSTED || !ev.ports || ev.ports.length !== 1) return;
    if (!d || d.type !== "pm:bridge:connect" || d.protocolVersion !== 1 || d.nonce !== meta.nonce) return;
    port = ev.ports[0];
    port.onmessage = function(me){
      var msg = me.data;
      if (!msg || msg.protocolVersion !== 1) return;
      if (msg.type === "pm:bridge:tune" && msg.patch && typeof msg.patch === "object") {
        Object.assign(pendingPatch, msg.patch);
        if (window.__PRESSMAKE__ && typeof window.__PRESSMAKE__.applyConfigPatch === "function") {
          try { window.__PRESSMAKE__.applyConfigPatch(msg.patch); } catch(_) {}
        }
        port.postMessage({ type: "pm:bridge:tune_ack", protocolVersion: 1, requestId: msg.requestId, applied: msg.patch, values: Object.assign({}, pendingPatch) });
        pushProj();
      } else if (msg.type === "pm:bridge:restart") {
        if (window.__PRESSMAKE__ && typeof window.__PRESSMAKE__.reset === "function") {
          try { window.__PRESSMAKE__.reset(msg.seed); } catch(_) {}
        }
        pushProj();
      } else if (msg.type === "pm:bridge:teardown") {
        if (timer) clearInterval(timer);
        port.postMessage({ type: "pm:bridge:teardown_ack", protocolVersion: 1 });
        port.close();
        port = null;
      }
    };
    port.start();
    port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, sceneId: "main", seed: 42, phase: "playing" });
    pushProj();
    timer = setInterval(pushProj, 160);
  });
  fetch("/__pm_bridge_nonce", { credentials: "omit", cache: "no-store" })
    .then(function(r){ return r.ok ? r.json() : null; })
    .then(function(b){
      if (!b || b.protocolVersion !== 1 || typeof b.nonce !== "string" || b.parentOrigin !== TRUSTED) return;
      meta = b;
      window.parent.postMessage({ type: "pm:bridge:available", protocolVersion: 1 }, TRUSTED);
    }).catch(function(){});
})();
`.trim();

const exportQueues = new Map<string, Promise<unknown>>();

/**
 * Serialized Godot 4.3+ single-threaded Web export (`--import` -> `--export-release "Web"`),
 * writing `pm-godot-bridge.js` into `outDir` so the exported game connects cleanly to Press Make's
 * live tuning sliders and automated Playtest gate while remaining 100% standalone for itch.io ZIP!
 */
export async function exportGodotWeb(
  executable: string,
  projectDir: string,
  outDir: string,
  opts: {
    signal?: AbortSignal;
    timeoutMs?: number;
    onProgress?: (line: string) => void;
  } = {},
): Promise<GodotProcessResult> {
  const key = path.resolve(projectDir);
  const prev = exportQueues.get(key) ?? Promise.resolve();
  const task = prev
    .catch(() => {})
    .then(async () => {
      opts.signal?.throwIfAborted();
      await ensureWebExportPreset(projectDir);
      await rm(outDir, { recursive: true, force: true });
      await mkdir(outDir, { recursive: true });

      opts.onProgress?.("Importing Godot project resources...");
      await runGodotProcess(executable, ["--headless", "--path", projectDir, "--import"], {
        cwd: projectDir,
        ...(opts.signal ? { signal: opts.signal } : {}),
        timeoutMs: Math.min(opts.timeoutMs ?? 300_000, 300_000),
        ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
      });

      opts.onProgress?.("Exporting Godot single-threaded Web build...");
      const outHtml = path.join(outDir, "index.html");
      const res = await runGodotProcess(
        executable,
        ["--headless", "--path", projectDir, "--export-release", WEB_PRESET_NAME, outHtml],
        {
          cwd: projectDir,
          ...(opts.signal ? { signal: opts.signal } : {}),
          timeoutMs: opts.timeoutMs ?? 480_000,
          ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
        },
      );
      if (res.exitCode !== 0) {
        throw new Error(
          `Godot Web export failed (exit ${res.exitCode}):\n${res.errors.join("\n") || res.output.slice(-3000)}`,
        );
      }

      // Inject dormant Press Make bridge script next to Godot's exported index.html
      await writeFile(path.join(outDir, "pm-godot-bridge.js"), `${PRESSMAKE_GODOT_WEB_BRIDGE_JS}\n`, "utf8");
      const html = await readFile(outHtml, "utf8");
      if (!html.includes("pm-godot-bridge.js")) {
        const injected = html.includes("</head>")
          ? html.replace("</head>", '  <script src="./pm-godot-bridge.js"></script>\n</head>')
          : `${html}\n<script src="./pm-godot-bridge.js"></script>\n`;
        await writeFile(outHtml, injected, "utf8");
      }
      return res;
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

export async function launchGodotEditor(
  executable: string,
  projectDir: string,
): Promise<GodotEditorHandle> {
  const child = spawn(executable, ["--path", projectDir, "--editor"], {
    cwd: projectDir,
    env: buildCleanGodotEnv(),
    stdio: "ignore",
    windowsHide: false,
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", reject);
  });
  return {
    pid: child.pid,
    stop: () => {
      if (child.exitCode === null) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    },
  };
}
