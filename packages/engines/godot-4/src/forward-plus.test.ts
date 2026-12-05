import { existsSync, unlinkSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AssetsManifestSchema, DesignConstraintsSchema, GameConfigSchema } from "@pressmake/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Godot4EngineAdapter } from "./adapter.js";
import {
  buildGodotNativeGpuCaptureArgs,
  parseGodotGpuInfoFromOutput,
  runGodotNativeGpuCapture,
  scanGodotScriptsForUnsafeApis,
} from "./runner.js";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FORWARD_PLUS_TEMPLATE_DIR = path.join(PKG_ROOT, "templates", "forward-plus-3d");
const REAL_GODOT_BIN =
  process.env.PRESSMAKE_GODOT_BIN?.trim() ||
  [
    path.join(os.homedir(), "Applications", "Godot.app", "Contents", "MacOS", "Godot"),
    "/Applications/Godot.app/Contents/MacOS/Godot",
  ].find((candidate) => process.platform === "darwin" && existsSync(candidate)) ||
  "";
const HAS_REAL_GODOT = process.platform === "darwin" && Boolean(REAL_GODOT_BIN) && existsSync(REAL_GODOT_BIN);
const RUN_GODOT_GUI_SMOKE =
  HAS_REAL_GODOT && process.env.PRESSMAKE_RUN_GODOT_GUI_SMOKE === "1";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "pm-godot-fp-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function measureDirBytes(rootDir: string): Promise<number> {
  let total = 0;
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const st = await lstat(full);
      expect(st.isSymbolicLink()).toBe(false);
      if (st.isDirectory()) {
        await walk(full);
      } else if (st.isFile()) {
        total += st.size;
      }
    }
  }
  await walk(rootDir);
  return total;
}

function hasBalancedBraces(source: string): boolean {
  let depth = 0;
  for (const ch of source) {
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Godot 4.7 Forward+ high-craft template & shader kit", () => {
  it("keeps forward-plus-3d template strictly under 400 KB and scaffolds cleanly without breaking existing templates", async () => {
    const templateBytes = await measureDirBytes(FORWARD_PLUS_TEMPLATE_DIR);
    expect(templateBytes).toBeGreaterThan(8_000);
    expect(templateBytes).toBeLessThan(400 * 1024);

    const root = await makeTempDir();
    const adapter = new Godot4EngineAdapter();
    const projectDir = path.join(root, "apex-forward-plus");
    await adapter.scaffold(projectDir, "forward-plus-3d", "Apex Nightline FP+");

    const profile = adapter.playtestProfile({
      projectId: "proj-fp-3d",
      name: "Apex Nightline FP+",
      engineId: "godot-4",
      skeletonId: "forward-plus-3d",
      servingProfile: "standard-static",
      createdAt: new Date().toISOString(),
    });
    expect(profile.defaultSceneId).toBe("forward-plus-main");
    expect(profile.defaultSeed).toBe(42);
    expect(profile.requiresWebGL).toBe(true);
    expect(profile.requiresPressMakeHook).toBe(true);
    expect(profile.gameplayMode).toBe("generic-interactive");

    // Ensure existing Godot templates remain intact and scaffoldable
    const puzzleDir = path.join(root, "puzzle-check");
    await adapter.scaffold(puzzleDir, "puzzle-room-3d", "Puzzle Check");
    expect(existsSync(path.join(puzzleDir, "project.godot"))).toBe(true);

    // Dual-profile desktop Forward+ + Web gl_compatibility project.godot configuration
    const pg = await readFile(path.join(projectDir, "project.godot"), "utf8");
    expect(pg).toContain('config/name="Apex Nightline FP+"');
    expect(pg).toContain('run/main_scene="res://scenes/Main.tscn"');
    expect(pg).toContain('renderer/rendering_method="forward_plus"');
    expect(pg).toContain('renderer/rendering_method.web="gl_compatibility"');
    expect(pg).toContain("anti_aliasing/quality/msaa_3d=2");
    expect(pg).toContain("anti_aliasing/quality/use_taa=true");

    const presets = await readFile(path.join(projectDir, "export_presets.cfg"), "utf8");
    expect(presets).toContain("variant/thread_support=false");

    // Valid PressMake schemas
    const cfg = GameConfigSchema.parse(JSON.parse(await readFile(path.join(projectDir, "src/config.json"), "utf8")));
    expect(cfg.specs.map((s) => s.key)).toEqual(
      expect.arrayContaining(["wetness", "exposure", "bloomIntensity", "cruiseSpeed", "reducedMotion"]),
    );
    const dc = DesignConstraintsSchema.parse(
      JSON.parse(await readFile(path.join(projectDir, "design-constraints.json"), "utf8")),
    );
    expect(dc.gameTitle).toBe("Apex Nightline FP+");
    expect(dc.engineId).toBe("godot-4");
    expect(dc.experienceProbe?.metric).toEqual({ name: "nitroTriggered", equals: true });
    const manifest = AssetsManifestSchema.parse(
      JSON.parse(await readFile(path.join(projectDir, "src/assets.manifest.json"), "utf8")),
    );
    expect(manifest.schemaVersion).toBe(1);

    // Scene, scripts, and zero unsafe GDScript APIs
    const tscn = await readFile(path.join(projectDir, "scenes/Main.tscn"), "utf8");
    expect(tscn).toContain('path="res://scripts/Main.gd"');
    expect(tscn).toContain('type="WorldEnvironment"');
    expect(tscn).toContain('type="DirectionalLight3D"');
    expect(tscn).toContain('type="Camera3D"');

    const envGd = await readFile(path.join(projectDir, "scripts/EnvironmentPresets.gd"), "utf8");
    expect(envGd).toContain('"night-neon"');
    expect(envGd).toContain('"golden-coast"');
    expect(envGd).toContain("Environment.TONE_MAPPER_ACES");
    expect(envGd).toContain("env.ssr_enabled = true");
    expect(envGd).toContain("env.ssao_enabled = true");
    expect(envGd).toContain("env.sdfgi_enabled = enable_sdfgi");
    expect(envGd).toContain("env.volumetric_fog_enabled = enable_volumetric_fog");
    expect(envGd).toContain('RenderingServer.has_method("get_current_rendering_method")');

    const mainGd = await readFile(path.join(projectDir, "scripts/Main.gd"), "utf8");
    expect(mainGd).toContain("--capture-native-frames");
    expect(mainGd).toContain("RenderingServer.frame_post_draw");
    expect(mainGd).toContain("[PRESSMAKE_GPU]");
    expect(mainGd).toContain('"nitroTriggered": nitro_triggered');
    expect(mainGd).toMatch(/if err != OK:[\s\S]*get_tree\(\).quit\(1\)/);
    expect(mainGd).toContain('JavaScriptBridge.get_interface("__PRESSMAKE_GODOT__")');
    expect(mainGd).not.toContain("JavaScriptBridge.eval");

    const unsafe = await scanGodotScriptsForUnsafeApis(projectDir);
    expect(unsafe).toEqual([]);
  });

  it("ships all 4 reusable Forward+ shaders with valid Godot 4 spatial syntax and expected uniforms", async () => {
    const expectedShaders: Array<{ file: string; tokens: string[] }> = [
      {
        file: "wet_asphalt.gdshader",
        tokens: [
          "shader_type spatial;",
          "void vertex()",
          "void fragment()",
          "uniform float wetness",
          "compute_rain_ripples",
          "planar_refl_tex",
          "contact_ao",
        ],
      },
      {
        file: "building_window.gdshader",
        tokens: [
          "shader_type spatial;",
          "void vertex()",
          "void fragment()",
          "mullion_x",
          "blinds",
          "CLEARCOAT",
        ],
      },
      {
        file: "headlight_beam.gdshader",
        tokens: [
          "shader_type spatial;",
          "blend_add",
          "void fragment()",
          "edge_soft",
          "length_fade",
        ],
      },
      {
        file: "nitro_flame.gdshader",
        tokens: [
          "shader_type spatial;",
          "blend_add",
          "void vertex()",
          "void fragment()",
          "diamonds",
          "hdr_multiplier",
        ],
      },
    ];

    for (const spec of expectedShaders) {
      const fullPath = path.join(FORWARD_PLUS_TEMPLATE_DIR, "shaders", spec.file);
      const src = await readFile(fullPath, "utf8");
      expect(hasBalancedBraces(src), `Unbalanced braces in ${spec.file}`).toBe(true);
      for (const token of spec.tokens) {
        expect(src, `Expected "${token}" in ${spec.file}`).toContain(token);
      }
    }
  });
});

describe("runGodotNativeGpuCapture & GPU output parsing", () => {
  it("builds real-GPU argv without --headless and validates required arguments", async () => {
    const args = buildGodotNativeGpuCaptureArgs("/tmp/proj", "/tmp/out", ["--preset=golden-coast"]);
    expect(args).toEqual([
      "--path",
      "/tmp/proj",
      "--audio-driver",
      "Dummy",
      "--",
      "--capture-native-frames",
      "/tmp/out",
      "--preset=golden-coast",
    ]);
    expect(args).not.toContain("--headless");

    expect(() => buildGodotNativeGpuCaptureArgs("/tmp/proj", "/tmp/out", ["--headless"])).toThrow(/forbids --headless/i);
    expect(() => buildGodotNativeGpuCaptureArgs("", "/tmp/out")).toThrow(/projectDir is required/i);
    expect(() => buildGodotNativeGpuCaptureArgs("/tmp/proj", "")).toThrow(/outputDir is required/i);

    await expect(
      runGodotNativeGpuCapture({ godotPath: "", projectDir: "/tmp/p", outputDir: "/tmp/o" }),
    ).rejects.toThrow(/godotPath is required/i);

    const ac = new AbortController();
    ac.abort();
    await expect(
      runGodotNativeGpuCapture({
        godotPath: "/usr/bin/true",
        projectDir: FORWARD_PLUS_TEMPLATE_DIR,
        outputDir: path.join(await makeTempDir(), "out"),
        signal: ac.signal,
      }),
    ).rejects.toThrow();
  });

  it("blocks unsafe GDScript APIs before spawning native GPU capture", async () => {
    const root = await makeTempDir();
    const projectDir = path.join(root, "unsafe-proj");
    const adapter = new Godot4EngineAdapter();
    await adapter.scaffold(projectDir, "forward-plus-3d", "Unsafe Check");
    await writeFile(
      path.join(projectDir, "scripts", "evil.gd"),
      'extends Node\nfunc _ready():\n\tOS.execute("/bin/sh", ["-c", "id"])\n',
      "utf8",
    );

    const res = await runGodotNativeGpuCapture({
      godotPath: "/nonexistent/godot",
      projectDir,
      outputDir: path.join(root, "out"),
    });
    expect(res.exitCode).toBe(1);
    expect(res.pngPaths).toEqual([]);
    expect(res.errors.join("\n")).toContain("OS process execution API");
  });

  it("parses both structured [PRESSMAKE_GPU] JSON and standard Godot 4 Metal/Vulkan banners", () => {
    const fromJson = parseGodotGpuInfoFromOutput(
      [
        "Godot Engine v4.7.2.stable.official.ed1daf0bf - https://godotengine.org",
        "Metal 4.0 (Forward+) - Using Device #0: Apple - Apple M5 Pro",
        '[PRESSMAKE_GPU] {"rendererMethod":"forward_plus","driverName":"metal","adapterName":"Apple M5 Pro","adapterVendor":"Apple","displayServer":"macOS","godotVersion":"4.7.2","forwardPlusActive":true,"preset":"night-neon"}',
      ].join("\n"),
    );
    expect(fromJson).toMatchObject({
      rendererMethod: "forward_plus",
      driverName: "metal",
      adapterName: "Apple M5 Pro",
      adapterVendor: "Apple",
      displayServer: "macOS",
      godotVersion: "4.7.2",
      forwardPlusActive: true,
      preset: "night-neon",
    });

    const fromBannerOnly = parseGodotGpuInfoFromOutput(
      [
        "Godot Engine v4.6.1.stable.official - https://godotengine.org",
        "Vulkan 1.3.283 - Forward+ - Using Device #0: NVIDIA - NVIDIA GeForce RTX 4090",
      ].join("\n"),
    );
    expect(fromBannerOnly).toMatchObject({
      rendererMethod: "forward_plus",
      driverName: "Vulkan",
      adapterVendor: "NVIDIA",
      adapterName: "NVIDIA GeForce RTX 4090",
      godotVersion: "4.6.1.stable.official",
      forwardPlusActive: false,
    });
  });

  const nativeLine = '[PRESSMAKE_GPU] {"rendererMethod":"forward_plus","driverName":"metal","adapterName":"Apple GPU","displayServer":"macOS","forwardPlusActive":true}';
  const knownPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");

  async function fakeGodot(root: string, captureScript: string, importScript = "exit 0", version = "4.7.2") {
    const file = path.join(root, "godot-fixture");
    await writeFile(file, `#!/bin/sh
case "$1" in
  --version) printf '%s\n' "${version}.stable.official.fixture"; exit 0 ;;
  --headless) ${importScript} ;;
esac
while [ "$#" -gt 1 ]; do
  if [ "$1" = "--capture-native-frames" ]; then out="$2"; break; fi
  shift
done
${captureScript}
`, { mode: 0o755 });
    return file;
  }
  const pngScript = (bytes: Buffer, width = 1) => {
    const octal = Array.from(bytes, byte => "\\" + byte.toString(8).padStart(3, "0")).join("");
    return `printf '${octal}' > "$out/rendered.png"
printf '%s\n' '[PRESSMAKE_CAPTURE] {"file":"rendered.png","width":${width},"height":1}'`;
  };

  it.skipIf(process.platform !== "darwin").each(["4.3", "4.4", "4.5", "4.6"])("requires 4.7 for the Forward+ starter and still validates a legacy starter on %s", async version => {
    const root = await makeTempDir();
    const godotPath = await fakeGodot(root, "exit 0", "exit 0", version);
    const adapter = new Godot4EngineAdapter({ godotPath, templatesFolder: path.join(root, "templates") });
    const forward = path.join(root, "forward");
    const legacy = path.join(root, "legacy");
    await adapter.scaffold(forward, "forward-plus-3d", "Forward");
    await adapter.scaffold(legacy, "lantern-hopper", "Legacy");
    const limits = { timeoutMs: 3_000 };
    const rejected = await adapter.validate(forward, limits);
    expect(rejected.ok).toBe(false);
    expect(rejected.issues).toEqual([expect.objectContaining({ code: "GODOT_FORWARD_PLUS_VERSION" })]);
    await expect(adapter.build(forward, path.join(root, "web"), limits)).rejects.toThrow(/requires Godot 4.7\+/);
    expect((await adapter.validate(legacy, limits)).ok).toBe(true);
  });

  it("rejects contradictory, false, headless, malformed and duplicate Forward+ telemetry", () => {
    for (const output of [
      nativeLine.replace("true", "false"), nativeLine.replace('"macOS"', '"headless"'),
      nativeLine.replace("true", '"true"'), nativeLine + "\n" + nativeLine,
      nativeLine + "\n[PRESSMAKE_GPU] {", 'Metal 4.0 (Forward+) - Using Device #0: Apple - Apple GPU',
    ]) expect(parseGodotGpuInfoFromOutput(output).forwardPlusActive, output).toBe(false);
  });

  it.skipIf(process.platform !== "darwin")("isolates stale frames, validates PNG decoding and dimensions, and propagates failures", async () => {
    const root = await makeTempDir();
    const projectDir = path.join(root, "project");
    const outputDir = path.join(root, "evidence");
    await mkdir(projectDir);
    await mkdir(outputDir);
    const stale = path.join(outputDir, "old.png");
    await writeFile(stale, knownPng);
    const run = async (script: string) => runGodotNativeGpuCapture({
      godotPath: await fakeGodot(root, script), projectDir, outputDir, timeoutMs: 3_000,
    });

    const healthy = await run(`printf '%s\n' '${nativeLine}'
${pngScript(knownPng)}`);
    expect(healthy.errors).toEqual([]);
    expect(healthy.exitCode).toBe(0);
    expect(healthy.pngPaths).toHaveLength(1);
    expect(path.dirname(healthy.pngPaths[0]!)).not.toBe(await realpath(outputDir));
    expect(await readFile(healthy.pngPaths[0]!)).toEqual(knownPng);
    expect(await readFile(stale)).toEqual(knownPng);

    const invalidCases = [
      [nativeLine, pngScript(knownPng.subarray(0, -2)), 1, /PNG/],
      [nativeLine, pngScript(knownPng, 2), 1, /dimensions/],
      [nativeLine.replace("true", "false"), pngScript(knownPng), 1, /Forward\+/],
      [nativeLine, "", 1, /frame list/],
      [nativeLine, pngScript(knownPng) + "\nexit 7", 7, /code 7/],
    ] as const;
    for (const [gpu, script, exitCode, error] of invalidCases) {
      const result = await run(`printf '%s\n' '${gpu}'
${script}`);
      expect(result.exitCode).toBe(exitCode);
      expect(result.pngPaths).toEqual([]);
      expect(result.errors.join(" ")).toMatch(error);
    }
    expect(await readdir(outputDir)).toHaveLength(2);
  });

  it("rejects direct and symlink-resolved output overlap before creating any output", async () => {
    const root = await makeTempDir();
    const projectDir = path.join(root, "project");
    await mkdir(projectDir);
    const alias = path.join(root, "alias");
    await symlink(projectDir, alias, process.platform === "win32" ? "junction" : "dir");
    for (const outputDir of [root, projectDir, path.join(projectDir, "direct"), path.join(alias, "aliased")]) {
      await expect(runGodotNativeGpuCapture({ godotPath: "/unreachable", projectDir, outputDir })).rejects.toThrow(/disjoint/);
    }
    expect(await readdir(projectDir)).toEqual([]);
  });

  it("scans the staged copy even if the source changes after copy", async () => {
    const root = await makeTempDir();
    const projectDir = path.join(root, "project");
    await mkdir(projectDir);
    const script = path.join(projectDir, "fixture.gd");
    await writeFile(script, 'extends Node\nfunc _ready():\n\tOS.execute("fixture", [])\n');
    const res = await runGodotNativeGpuCapture({
      godotPath: "/unreachable", projectDir, outputDir: path.join(root, "out"),
      onProgress(line) { if (line.startsWith("Scanning staged Godot project")) unlinkSync(script); },
    });
    expect(existsSync(script)).toBe(false);
    expect(res.errors.join(" ")).toContain("OS process execution API");
    expect(res.pngPaths).toEqual([]);
  });

  it.skipIf(process.platform !== "darwin")("shares the caller deadline across import and capture with no timeout floor", async () => {
    const root = await makeTempDir();
    const projectDir = path.join(root, "project");
    await mkdir(projectDir);
    const progress: string[] = [];
    const godotPath = await fakeGodot(root, "echo capture-started; /bin/sleep 6", "/bin/sleep 0.90; exit 0");
    const start = Date.now();
    await expect(runGodotNativeGpuCapture({
      godotPath, projectDir, outputDir: path.join(root, "out"), timeoutMs: 2_800,
      onProgress: line => progress.push(line),
    })).rejects.toThrow(/timed out after 2800ms/);
    expect(progress).toContain("capture-started");
    expect(Date.now() - start).toBeLessThan(3_550);
  });

  it.skipIf(!RUN_GODOT_GUI_SMOKE)(
    "runs real Godot 4.7.2 headless preflight AND native Forward+ GPU smoke capture without mutating source workspace",
    async () => {
      const root = await makeTempDir("pm-godot-fp-real-");
      const projectDir = path.join(root, "forward-plus-smoke");
      const outDir = path.join(root, "gpu-frames");
      const adapter = new Godot4EngineAdapter({ godotPath: REAL_GODOT_BIN });
      await adapter.scaffold(projectDir, "forward-plus-3d", "Forward+ Real GPU Smoke");

      // 1. Standard headless preflight must still pass with 0 errors
      const validation = await adapter.validate(projectDir, { timeoutMs: 45_000 });
      expect(validation.ok, JSON.stringify(validation.issues)).toBe(true);
      expect(validation.issues).toEqual([]);

      // 2. Real native GPU capture (Forward+ Metal, NOT --headless)
      const progressLines: string[] = [];
      const capture = await runGodotNativeGpuCapture({
        godotPath: REAL_GODOT_BIN,
        projectDir,
        outputDir: outDir,
        args: ["--warmup-frames=6"],
        timeoutMs: 60_000,
        onProgress: (line) => progressLines.push(line),
      });

      expect(capture.exitCode, `stdout/stderr:\n${capture.output}`).toBe(0);
      expect(capture.errors, `errors:\n${capture.errors.join("\n")}`).toEqual([]);
      expect(capture.gpuInfo.rendererMethod).toBe("forward_plus");
      expect(capture.gpuInfo.forwardPlusActive).toBe(true);
      expect(capture.gpuInfo.driverName?.toLowerCase()).toContain("metal");
      expect(capture.pngPaths.length).toBeGreaterThanOrEqual(2);
      expect(progressLines.some((l) => l.includes("[Godot Native GPU]"))).toBe(true);

      for (const pngPath of capture.pngPaths) {
        const buf = await readFile(pngPath);
        expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        const width = buf.readUInt32BE(16);
        const height = buf.readUInt32BE(20);
        expect(width).toBeGreaterThanOrEqual(640);
        expect(height).toBeGreaterThanOrEqual(360);
      }

      // Source projectDir must remain completely unmutated (sealed ephemeral execution)
      expect(existsSync(path.join(projectDir, ".godot"))).toBe(false);
    },
    90_000,
  );
});
