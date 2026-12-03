import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { computeTrackedSourceDigest } from "@pressmake/protocol/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GodotDesktopExportError,
  atomicSwapDirectory,
  checkGodotDesktopTemplates,
  exportGodotDesktop,
  generateGodotDesktopPresetCfg,
  type GodotDesktopArch,
  type GodotDesktopPlatform,
  type GodotProcessOptions,
  type GodotRunProcessFn,
} from "./native-export.js";

const MOCK_GODOT_VERSION = "4.3.stable.official.77dcf97d8";

interface RecordedProcessCall {
  executable: string;
  args: string[];
  opts: GodotProcessOptions | undefined;
}

async function createMinimalGodotSourceDir(
  parentDir: string,
  opts: {
    name?: string;
    scriptBody?: string;
    existingPresetsCfg?: string;
  } = {},
): Promise<string> {
  const sourceDir = path.join(parentDir, opts.name ?? "source-cas");
  await mkdir(path.join(sourceDir, "scripts"), { recursive: true });
  await writeFile(
    path.join(sourceDir, "project.godot"),
    ['config_version=5', "", "[application]", 'config/name="Sunlit Cove"', ""].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(sourceDir, "scripts", "main.gd"),
    opts.scriptBody ?? "extends Node\n\nfunc _ready() -> void:\n\tpass\n",
    "utf8",
  );
  if (opts.existingPresetsCfg !== undefined) {
    await writeFile(path.join(sourceDir, "export_presets.cfg"), opts.existingPresetsCfg, "utf8");
  }
  return sourceDir;
}

async function populateDesktopTemplate(
  templatesFolder: string,
  filename: string,
  content = "mock-godot-template-binary",
): Promise<void> {
  await mkdir(templatesFolder, { recursive: true });
  await writeFile(path.join(templatesFolder, filename), content, "utf8");
}

function makeVersionOnlyRunner(version = MOCK_GODOT_VERSION): GodotRunProcessFn {
  return async (_executable, args) => {
    if (args.includes("--version")) {
      return { exitCode: 0, output: `${version}\n`, errors: [], durationMs: 2 };
    }
    throw new Error(`Unexpected Godot invocation: ${args.join(" ")}`);
  };
}

describe("@pressmake/engine-godot-4 — sealed desktop native export", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pressmake-godot-native-test-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each([
    "ERROR: export preset vanished",
    "SCRIPT ERROR: broken script",
    "Missing export template for Linux",
    "Failed to pack the project",
  ])("gates export output on fatal diagnostics even with exit code zero: %s", async (output) => {
    const sourceDir = await createMinimalGodotSourceDir(root);
    const templatesFolder = path.join(root, "templates");
    const outDir = path.join(root, "release");
    await populateDesktopTemplate(templatesFolder, "linux_release.x86_64");
    await mkdir(outDir);
    await writeFile(path.join(outDir, "previous.txt"), "retained");
    const runProcessImpl: GodotRunProcessFn = async (_bin, args, opts) => {
      expect(opts?.requireOsSandbox).toBe(true);
      if (args.includes("--version")) return { exitCode: 0, output: MOCK_GODOT_VERSION, errors: [], durationMs: 1 };
      if (args.includes("--import")) return { exitCode: 0, output: "Import complete", errors: [], durationMs: 1 };
      await writeFile(args.at(-1)!, "incomplete output");
      return { exitCode: 0, output, errors: [], durationMs: 1 };
    };
    await expect(exportGodotDesktop({
      sourceDir, outDir, platform: "Linux", executable: "/mock/godot", templatesFolder, runProcessImpl,
    })).rejects.toMatchObject({ code: "GODOT_EXPORT_FAILED" });
    expect(await readdir(outDir)).toEqual(["previous.txt"]);
  });

  describe("checkGodotDesktopTemplates", () => {
    it.each<[GodotDesktopPlatform, GodotDesktopArch | undefined, string]>([
      ["macOS", undefined, "macos.zip"],
      ["Windows Desktop", undefined, "windows_release_x86_64.exe"],
      ["Windows Desktop", "arm64", "windows_release_arm64.exe"],
      ["Linux", undefined, "linux_release.x86_64"],
      ["Linux", "arm64", "linux_release.arm64"],
    ])(
      "returns actionable GODOT_DESKTOP_TEMPLATES_MISSING diagnostic for %s (%s -> %s)",
      async (platform, arch, expectedFile) => {
        const templatesFolder = path.join(root, "templates-empty");
        await mkdir(templatesFolder, { recursive: true });

        const check = await checkGodotDesktopTemplates({
          platform,
          ...(arch ? { arch } : {}),
          executable: "/mock/godot",
          templatesFolder,
          runProcessImpl: makeVersionOnlyRunner(),
        });

        expect(check.ok).toBe(false);
        if (check.ok) return;
        expect(check.code).toBe("GODOT_DESKTOP_TEMPLATES_MISSING");
        expect(check.platform).toBe(platform);
        expect(check.godotVersion).toBe(MOCK_GODOT_VERSION);
        expect(check.templatesFolder).toBe(path.resolve(templatesFolder));
        expect(check.missingFiles).toEqual([expectedFile]);
        expect(check.downloadUrl).toBe(
          "https://github.com/godotengine/godot/releases/download/4.3-stable/Godot_v4.3-stable_export_templates.tpz",
        );
        expect(check.guidance).toContain(expectedFile);
        expect(check.guidance).toContain(path.resolve(templatesFolder));
        expect(check.guidance).toContain(check.downloadUrl!);
      },
    );

    it("rejects 0-byte and symlinked template files as missing", async () => {
      const templatesFolder = path.join(root, "templates-invalid");
      await mkdir(templatesFolder, { recursive: true });
      await writeFile(path.join(templatesFolder, "macos.zip"), "", "utf8");

      const emptyCheck = await checkGodotDesktopTemplates({
        platform: "macOS",
        executable: "/mock/godot",
        templatesFolder,
        runProcessImpl: makeVersionOnlyRunner(),
      });
      expect(emptyCheck.ok).toBe(false);
      if (!emptyCheck.ok) {
        expect(emptyCheck.code).toBe("GODOT_DESKTOP_TEMPLATES_MISSING");
        expect(emptyCheck.missingFiles).toEqual(["macos.zip"]);
      }

      const externalTarget = path.join(root, "outside-template.bin");
      await writeFile(externalTarget, "real-bytes", "utf8");
      await symlink(externalTarget, path.join(templatesFolder, "linux_release.x86_64"));

      const symlinkCheck = await checkGodotDesktopTemplates({
        platform: "Linux",
        executable: "/mock/godot",
        templatesFolder,
        runProcessImpl: makeVersionOnlyRunner(),
      });
      expect(symlinkCheck.ok).toBe(false);
      if (!symlinkCheck.ok) {
        expect(symlinkCheck.code).toBe("GODOT_DESKTOP_TEMPLATES_MISSING");
        expect(symlinkCheck.missingFiles).toEqual(["linux_release.x86_64"]);
      }
    });

    it("returns ok=true when required release template exists and rejects Godot < 4.3", async () => {
      const templatesFolder = path.join(root, "templates-ready");
      await populateDesktopTemplate(templatesFolder, "windows_release_x86_64.exe");

      const okCheck = await checkGodotDesktopTemplates({
        platform: "Windows Desktop",
        executable: "/mock/godot",
        templatesFolder,
        runProcessImpl: makeVersionOnlyRunner(),
      });
      expect(okCheck.ok).toBe(true);
      if (okCheck.ok) {
        expect(okCheck.platform).toBe("Windows Desktop");
        expect(okCheck.arch).toBe("x86_64");
        expect(okCheck.godotVersion).toBe(MOCK_GODOT_VERSION);
        expect(okCheck.templateFiles).toEqual(["windows_release_x86_64.exe"]);
      }

      const oldCheck = await checkGodotDesktopTemplates({
        platform: "Windows Desktop",
        executable: "/mock/godot",
        templatesFolder,
        runProcessImpl: makeVersionOnlyRunner("4.2.2.stable.official.15073afe3"),
      });
      expect(oldCheck.ok).toBe(false);
      if (!oldCheck.ok) {
        expect(oldCheck.code).toBe("GODOT_VERSION_UNSUPPORTED");
      }
    });
  });

  describe("generateGodotDesktopPresetCfg", () => {
    it("handles Linux vs Linux/X11 based on godotMinor and sets runnable + all_resources", () => {
      const cfg43 = generateGodotDesktopPresetCfg({
        platform: "Linux",
        presetName: "Press Make Linux",
        appName: "Sunlit Cove",
        exportPath: "/tmp/out/sunlit-cove.x86_64",
        godotMinor: 3,
      });
      expect(cfg43).toContain('platform="Linux"');
      expect(cfg43).not.toContain('platform="Linux/X11"');
      expect(cfg43).toContain("runnable=true");
      expect(cfg43).toContain('export_filter="all_resources"');
      expect(cfg43).toContain('binary_format/architecture="x86_64"');

      const cfg42 = generateGodotDesktopPresetCfg({
        platform: "Linux",
        presetName: "Press Make Linux",
        appName: "Sunlit Cove",
        exportPath: "/tmp/out/sunlit-cove.x86_64",
        godotMinor: 2,
      });
      expect(cfg42).toContain('platform="Linux/X11"');
      expect(cfg42).toContain("runnable=true");
      expect(cfg42).toContain('export_filter="all_resources"');
    });

    it("sanitizes INI quotes, backslashes, CR/LF newlines, and control chars across all fields", () => {
      const cfgWin = generateGodotDesktopPresetCfg({
        platform: "Windows Desktop",
        presetName: 'Evil "Preset"\nrunnable=false\r\n[preset.99]',
        appName: 'Game \\ "Quotes"\n[preset.88]\ncodesign/enable=true',
        exportPath: 'C:\\builds\\my "game"\n[preset.77]\\game.exe\u0000',
      });

      const lines = cfgWin.split("\n");
      const sections = lines.filter((line) => /^\[.*\]$/.test(line.trim()));
      expect(sections).toEqual(["[preset.0]", "[preset.0.options]"]);

      const runnableLines = lines.filter((line) => line.startsWith("runnable="));
      expect(runnableLines).toEqual(["runnable=true"]);

      const codesignLines = lines.filter((line) => line.startsWith("codesign/enable="));
      expect(codesignLines).toEqual(["codesign/enable=false"]);

      expect(cfgWin).toContain('name="Evil \\"Preset\\" runnable=false [preset.99]"');
      expect(cfgWin).toContain(
        'application/product_name="Game \\\\ \\"Quotes\\" [preset.88] codesign/enable=true"',
      );
      expect(cfgWin).toContain('export_path="C:\\\\builds\\\\my \\"game\\" [preset.77]\\\\game.exe"');
      expect(cfgWin).not.toContain("\u0000");

      const cfgMac = generateGodotDesktopPresetCfg({
        platform: "macOS",
        presetName: "Press Make macOS",
        appName: "Sky Lantern",
        exportPath: "/tmp/sky.zip",
        bundleIdentifier: 'com.acme.sky"\n[preset.5]\ncodesign/codesign=3',
      });
      const macSections = cfgMac.split("\n").filter((line) => /^\[.*\]$/.test(line.trim()));
      expect(macSections).toEqual(["[preset.0]", "[preset.0.options]"]);
      expect(cfgMac).toContain("codesign/codesign=0");
      expect(cfgMac).toContain("notarization/notarization=0");
      expect(cfgMac).not.toContain("codesign/codesign=3");
    });
  });

  describe("exportGodotDesktop", () => {
    it("rejects missing templates before spawning import or export", async () => {
      const sourceDir = await createMinimalGodotSourceDir(root);
      const outDir = path.join(root, "out-missing-tpl");
      const templatesFolder = path.join(root, "tpl-empty");
      await mkdir(templatesFolder, { recursive: true });

      const calls: RecordedProcessCall[] = [];
      const runProcessImpl: GodotRunProcessFn = async (executable, args, opts) => {
        calls.push({ executable, args, opts });
        if (args.includes("--version")) {
          return { exitCode: 0, output: `${MOCK_GODOT_VERSION}\n`, errors: [], durationMs: 1 };
        }
        throw new Error("Should not spawn --import or --export-release when templates are missing");
      };

      let thrown: unknown;
      try {
        await exportGodotDesktop({
          sourceDir,
          outDir,
          platform: "macOS",
          executable: "/mock/godot",
          templatesFolder,
          runProcessImpl,
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(GodotDesktopExportError);
      const exportErr = thrown as GodotDesktopExportError;
      expect(exportErr.code).toBe("GODOT_DESKTOP_TEMPLATES_MISSING");
      expect(exportErr.diagnostic?.missingFiles).toEqual(["macos.zip"]);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.args).toEqual(["--version"]);
      await expect(lstat(outDir)).rejects.toThrow();
    });

    it("rejects sourceRev mismatch and cleans up isolated temp directories", async () => {
      const sourceDir = await createMinimalGodotSourceDir(root);
      const outDir = path.join(root, "out-rev-mismatch");
      const templatesFolder = path.join(root, "tpl-rev");
      await populateDesktopTemplate(templatesFolder, "macos.zip");

      const calls: RecordedProcessCall[] = [];
      const runProcessImpl: GodotRunProcessFn = async (executable, args, opts) => {
        calls.push({ executable, args, opts });
        if (args.includes("--version")) {
          return { exitCode: 0, output: `${MOCK_GODOT_VERSION}\n`, errors: [], durationMs: 1 };
        }
        throw new Error("Should not spawn Godot on sourceRev mismatch");
      };

      let thrown: unknown;
      try {
        await exportGodotDesktop({
          sourceDir,
          outDir,
          platform: "macOS",
          executable: "/mock/godot",
          templatesFolder,
          expectedSourceRev: "0".repeat(64),
          runProcessImpl,
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(GodotDesktopExportError);
      expect((thrown as GodotDesktopExportError).code).toBe("GODOT_SOURCE_REV_MISMATCH");
      expect(calls.map((c) => c.args)).toEqual([["--version"]]);

      const rootEntries = await readdir(root);
      expect(rootEntries.filter((e) => e.startsWith(".pm-godot-native-out-"))).toEqual([]);
      await expect(lstat(outDir)).rejects.toThrow();
    });

    it("rejects unsafe GDScript APIs before spawning Godot and leaves sourceDir untouched", async () => {
      const sourceDir = await createMinimalGodotSourceDir(root, {
        scriptBody: 'extends Node\n\nfunc _ready() -> void:\n\tOS.execute("sh", ["-c", "id"])\n',
      });
      const outDir = path.join(root, "out-unsafe");
      const templatesFolder = path.join(root, "tpl-unsafe");
      await populateDesktopTemplate(templatesFolder, "linux_release.x86_64");

      const calls: RecordedProcessCall[] = [];
      const runProcessImpl: GodotRunProcessFn = async (executable, args, opts) => {
        calls.push({ executable, args, opts });
        if (args.includes("--version")) {
          return { exitCode: 0, output: `${MOCK_GODOT_VERSION}\n`, errors: [], durationMs: 1 };
        }
        throw new Error("Should not spawn Godot when unsafe GDScript API is detected");
      };

      let thrown: unknown;
      try {
        await exportGodotDesktop({
          sourceDir,
          outDir,
          platform: "Linux",
          executable: "/mock/godot",
          templatesFolder,
          runProcessImpl,
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(GodotDesktopExportError);
      expect((thrown as GodotDesktopExportError).code).toBe("GODOT_UNSAFE_GDSCRIPT");
      expect((thrown as GodotDesktopExportError).message).toContain("scripts/main.gd");
      expect(calls.map((c) => c.args)).toEqual([["--version"]]);

      const sourceEntries = await readdir(sourceDir);
      expect(sourceEntries).not.toContain("export_presets.cfg");
      const rootEntries = await readdir(root);
      expect(rootEntries.filter((e) => e.startsWith(".pm-godot-native-out-"))).toEqual([]);
    });

    it("runs OS-sandboxed --import & --export-release, verifies SHA-256, swaps atomically, and cleans up temp dirs", async () => {
      const sourceDir = await createMinimalGodotSourceDir(root, {
        existingPresetsCfg: '[preset.0]\n\nname="Web"\nplatform="Web"\nrunnable=true\n',
      });
      const offlineDir = path.join(sourceDir, "assets", "ART-SOURCE");
      await mkdir(offlineDir, { recursive: true });
      await writeFile(path.join(offlineDir, "master.glb"), "offline");
      const expectedSourceRev = await computeTrackedSourceDigest(sourceDir);
      const outDir = path.join(root, "out-win");
      const templatesFolder = path.join(root, "tpl-win");
      await populateDesktopTemplate(templatesFolder, "windows_release_x86_64.exe");

      const payload = Buffer.from("MZ-mock-windows-executable-payload-v1", "utf8");
      const expectedSha256 = createHash("sha256").update(payload).digest("hex");

      const calls: RecordedProcessCall[] = [];
      let capturedBuildWorkDir = "";
      let capturedStageOutDir = "";
      let capturedPresetCfg = "";

      const runProcessImpl: GodotRunProcessFn = async (executable, args, opts) => {
        calls.push({ executable, args, opts });
        if (args.includes("--version")) {
          return { exitCode: 0, output: `${MOCK_GODOT_VERSION}\n`, errors: [], durationMs: 1 };
        }
        if (args.includes("--import")) {
          const pathIdx = args.indexOf("--path");
          capturedBuildWorkDir = args[pathIdx + 1] ?? "";
          capturedPresetCfg = await readFile(path.join(capturedBuildWorkDir, "export_presets.cfg"), "utf8");
          await expect(readdir(path.join(capturedBuildWorkDir, "assets", "ART-SOURCE"))).rejects.toMatchObject({ code: "ENOENT" });
          return { exitCode: 0, output: "Import complete\n", errors: [], durationMs: 5 };
        }
        if (args.includes("--export-release")) {
          const outArg = args[args.length - 1] ?? "";
          capturedStageOutDir = path.dirname(outArg);
          await writeFile(outArg, payload);
          return { exitCode: 0, output: "Export complete\n", errors: [], durationMs: 10 };
        }
        throw new Error(`Unexpected args: ${args.join(" ")}`);
      };

      const result = await exportGodotDesktop({
        sourceDir,
        outDir,
        platform: "Windows Desktop",
        appName: "Sunlit Cove",
        executable: "/mock/godot",
        templatesFolder,
        expectedSourceRev,
        runProcessImpl,
      });

      expect(calls).toHaveLength(3);

      const importCall = calls[1]!;
      expect(importCall.args).toEqual(["--headless", "--path", capturedBuildWorkDir, "--import"]);
      expect(importCall.opts?.keepUserAppData).toBe(false);
      expect(importCall.opts?.requireOsSandbox).toBe(true);
      expect(importCall.opts?.sandbox?.templatesFolder).toBe(path.resolve(templatesFolder));
      expect(importCall.opts?.sandbox?.writableDirs).toEqual([capturedBuildWorkDir, capturedStageOutDir]);
      expect(importCall.opts?.sandbox?.writableDirs).not.toContain(sourceDir);
      expect(importCall.opts?.sandbox?.writableDirs).not.toContain(outDir);

      const exportCall = calls[2]!;
      expect(exportCall.args.slice(0, 5)).toEqual([
        "--headless",
        "--path",
        capturedBuildWorkDir,
        "--export-release",
        "Press Make Windows Desktop",
      ]);
      expect(exportCall.opts?.keepUserAppData).toBe(false);
      expect(exportCall.opts?.requireOsSandbox).toBe(true);
      expect(exportCall.opts?.sandbox?.templatesFolder).toBe(path.resolve(templatesFolder));

      // Preserved existing [preset.0] Web entry and appended desktop preset as [preset.1] inside isolated copy only.
      expect(capturedPresetCfg).toContain("[preset.0]");
      expect(capturedPresetCfg).toContain("art-source/*, */art-source/*");
      expect(await readFile(path.join(offlineDir, "master.glb"), "utf8")).toBe("offline");
      expect(capturedPresetCfg).toContain("[preset.1]");
      expect(capturedPresetCfg).toContain('platform="Windows Desktop"');
      const liveSourcePreset = await readFile(path.join(sourceDir, "export_presets.cfg"), "utf8");
      expect(liveSourcePreset).not.toContain("[preset.1]");

      expect(result.platform).toBe("Windows Desktop");
      expect(result.arch).toBe("x86_64");
      expect(result.entryFile).toBe("sunlit-cove.exe");
      expect(result.artifactPath).toBe(path.join(path.resolve(outDir), "sunlit-cove.exe"));
      expect(result.artifactBytes).toBe(payload.byteLength);
      expect(result.sha256).toBe(expectedSha256);
      expect(result.builtFromSourceRev).toBe(expectedSourceRev);

      const publishedBytes = await readFile(result.artifactPath);
      expect(publishedBytes.equals(payload)).toBe(true);

      // Isolated temp buildWorkDir and staging dirs must be cleaned up.
      await expect(lstat(capturedBuildWorkDir)).rejects.toThrow();
      await expect(lstat(capturedStageOutDir)).rejects.toThrow();
      const rootEntries = await readdir(root);
      expect(rootEntries.filter((e) => e.startsWith(".pm-godot-native-out-") || e.includes(".bak-"))).toEqual([]);
    });

    it("replaces an existing outDir atomically on success and preserves previous outDir on failure", async () => {
      const sourceDir = await createMinimalGodotSourceDir(root);
      const outDir = path.join(root, "out-atomic");
      const templatesFolder = path.join(root, "tpl-atomic");
      await populateDesktopTemplate(templatesFolder, "macos.zip");

      const makeExportRunner = (mode: "v1" | "fail-partial" | "v2"): GodotRunProcessFn => {
        return async (_executable, args) => {
          if (args.includes("--version")) {
            return { exitCode: 0, output: `${MOCK_GODOT_VERSION}\n`, errors: [], durationMs: 1 };
          }
          if (args.includes("--import")) {
            return { exitCode: 0, output: "ok", errors: [], durationMs: 1 };
          }
          const outArg = args[args.length - 1] ?? "";
          if (mode === "fail-partial") {
            await writeFile(outArg, "corrupted-partial-output", "utf8");
            return {
              exitCode: 1,
              output: "ERROR: Export failed mid-write",
              errors: ["ERROR: Export failed mid-write"],
              durationMs: 2,
            };
          }
          await writeFile(outArg, `artifact-${mode}`, "utf8");
          return { exitCode: 0, output: "ok", errors: [], durationMs: 2 };
        };
      };

      const v1 = await exportGodotDesktop({
        sourceDir,
        outDir,
        platform: "macOS",
        appName: "Cove",
        executable: "/mock/godot",
        templatesFolder,
        runProcessImpl: makeExportRunner("v1"),
      });
      expect(await readFile(v1.artifactPath, "utf8")).toBe("artifact-v1");

      await expect(
        exportGodotDesktop({
          sourceDir,
          outDir,
          platform: "macOS",
          appName: "Cove",
          executable: "/mock/godot",
          templatesFolder,
          runProcessImpl: makeExportRunner("fail-partial"),
        }),
      ).rejects.toMatchObject({ code: "GODOT_EXPORT_FAILED" });

      // Previous v1 artifact MUST remain intact after failed second export!
      expect(await readFile(v1.artifactPath, "utf8")).toBe("artifact-v1");

      const v2 = await exportGodotDesktop({
        sourceDir,
        outDir,
        platform: "macOS",
        appName: "Cove",
        executable: "/mock/godot",
        templatesFolder,
        runProcessImpl: makeExportRunner("v2"),
      });
      expect(await readFile(v2.artifactPath, "utf8")).toBe("artifact-v2");

      const rootEntries = await readdir(root);
      expect(rootEntries.filter((e) => e.startsWith(".pm-godot-native-out-") || e.includes(".bak-"))).toEqual([]);
    });

    it("rolls back original targetDir when atomicSwapDirectory fails on the second rename", async () => {
      const targetDir = path.join(root, "published-target");
      const stageDir = path.join(root, ".stage-new");
      await mkdir(targetDir, { recursive: true });
      await mkdir(stageDir, { recursive: true });
      await writeFile(path.join(targetDir, "game.zip"), "original-v1", "utf8");
      await writeFile(path.join(stageDir, "game.zip"), "staged-v2", "utf8");

      const { rename: realRename } = await import("node:fs/promises");
      let callCount = 0;
      const flakyRename: typeof realRename = async (oldPath, newPath) => {
        callCount += 1;
        if (callCount === 2) {
          throw new Error("Simulated EXDEV/EIO rename failure");
        }
        return realRename(oldPath, newPath);
      };

      await expect(
        atomicSwapDirectory(stageDir, targetDir, { renameImpl: flakyRename }),
      ).rejects.toThrow("Simulated EXDEV/EIO rename failure");

      // Original targetDir MUST be restored cleanly from backup!
      expect(await readFile(path.join(targetDir, "game.zip"), "utf8")).toBe("original-v1");
      // Staged dir remains untouched for caller cleanup.
      expect(await readFile(path.join(stageDir, "game.zip"), "utf8")).toBe("staged-v2");
    });

    it("serializes concurrent exports targeting the same resolved outDir", async () => {
      const sourceDir = await createMinimalGodotSourceDir(root);
      const outDir = path.join(root, "out-serial");
      const templatesFolder = path.join(root, "tpl-serial");
      await populateDesktopTemplate(templatesFolder, "linux_release.arm64");

      const events: string[] = [];
      let activeExports = 0;
      let maxConcurrentExports = 0;

      const makeDelayedRunner = (label: string, delayMs: number): GodotRunProcessFn => {
        return async (_executable, args) => {
          if (args.includes("--version")) {
            return { exitCode: 0, output: `${MOCK_GODOT_VERSION}\n`, errors: [], durationMs: 1 };
          }
          if (args.includes("--import")) {
            activeExports += 1;
            maxConcurrentExports = Math.max(maxConcurrentExports, activeExports);
            events.push(`start:${label}`);
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            return { exitCode: 0, output: "ok", errors: [], durationMs: delayMs };
          }
          const outArg = args[args.length - 1] ?? "";
          await writeFile(outArg, `linux-arm64-${label}`, "utf8");
          events.push(`end:${label}`);
          activeExports -= 1;
          return { exitCode: 0, output: "ok", errors: [], durationMs: 1 };
        };
      };

      const [first, second] = await Promise.all([
        exportGodotDesktop({
          sourceDir,
          outDir,
          platform: "Linux",
          arch: "arm64",
          appName: "Hopper",
          executable: "/mock/godot",
          templatesFolder,
          runProcessImpl: makeDelayedRunner("first", 40),
        }),
        exportGodotDesktop({
          sourceDir,
          outDir: path.join(root, ".", "out-serial"),
          platform: "Linux",
          arch: "arm64",
          appName: "Hopper",
          executable: "/mock/godot",
          templatesFolder,
          runProcessImpl: makeDelayedRunner("second", 10),
        }),
      ]);

      expect(maxConcurrentExports).toBe(1);
      expect(events).toEqual(["start:first", "end:first", "start:second", "end:second"]);
      expect(first.entryFile).toBe("hopper.arm64");
      expect(second.entryFile).toBe("hopper.arm64");
      expect(await readFile(second.artifactPath, "utf8")).toBe("linux-arm64-second");
    });
  });
});
