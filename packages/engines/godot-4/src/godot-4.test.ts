import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, truncate, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { brotliDecompressSync, crc32, deflateRawSync } from "node:zlib";
import { AssetsManifestSchema, GameConfigSchema } from "@pressmake/protocol";
import { computeTrackedSourceDigest, sha256FileStreaming } from "@pressmake/protocol/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Godot4EngineAdapter,
  PRESSMAKE_GODOT_WEB_BRIDGE_JS,
  diagnoseGodotBuild,
  ensureWebExportPreset,
  exportGodotWeb,
  extractGodotErrors,
  findGodotExecutable,
  getGodotTemplatesFolder,
  getGodotTemplatesUrl,
  hasGodotWebTemplates,
  installGodotWebTemplates,
  parseGodotVersion,
  precompressGodotWebArtifacts,
  runGodotHeadless,
  runGodotProcess,
  scanGodotScriptsForUnsafeApis,
} from "./index.js";

import { GodotSandboxUnavailableError, stripOfflineArtSourceDir, versionFromGodotProbe } from "./runner.js";

function buildTestZip(entries: Array<{ name: string; data: Buffer; deflate?: boolean; corruptCrc?: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const payload = e.deflate ? deflateRawSync(e.data) : e.data;
    const method = e.deflate ? 8 : 0;
    const realCrc = crc32(e.data) >>> 0;
    const recordedCrc = e.corruptCrc ? (realCrc ^ 0xffffffff) >>> 0 : realCrc;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(recordedCrc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(recordedCrc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + payload.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

describe("@pressmake/engine-godot-4 — cross-platform discovery, HTTP Range 17MB templates & scaffold", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pressmake-godot4-test-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("preserves replacement tokens, quotes, and backslashes in scaffolded project titles", async () => {
    const adapter = new Godot4EngineAdapter();
    const project = path.join(root, "escaped-title");
    const title = 'Sky $& $$ $1 "Lantern" \\ Path';
    await adapter.scaffold(project, "lantern-hopper", title);
    const pg = await readFile(path.join(project, "project.godot"), "utf8");
    const titleLines = pg.split("\n").filter((line) => line.startsWith("config/name="));
    expect(titleLines).toEqual([`config/name=${JSON.stringify(title)}`]);
    const constraints = JSON.parse(await readFile(path.join(project, "design-constraints.json"), "utf8"));
    expect(constraints.gameTitle).toBe(title);
  });

  async function makeExe(...parts: string[]): Promise<string> {
    const p = path.join(root, ...parts);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, "#!/bin/sh\necho ok\n", "utf8");
    await chmod(p, 0o755);
    return p;
  }

  it("parses Godot version strings, diagnoses <4.3 / .mono / custom builds, and computes official template URLs", () => {
    const stable = parseGodotVersion("4.3.stable.official.77dcf97d8");
    expect(stable).toMatchObject({ number: "4.3", major: 4, minor: 3, status: "stable", mono: false, official: true, folder: "4.3.stable" });
    expect(diagnoseGodotBuild(stable)).toBeNull();
    expect(getGodotTemplatesUrl(stable!)).toBe(
      "https://github.com/godotengine/godot/releases/download/4.3-stable/Godot_v4.3-stable_export_templates.tpz",
    );

    const beta = parseGodotVersion("4.4.beta1.official.abc123");
    expect(diagnoseGodotBuild(beta)).toBeNull();
    expect(getGodotTemplatesUrl(beta!)).toContain("/godotengine/godot-builds/releases/download/4.4-beta1/");

    expect(diagnoseGodotBuild(parseGodotVersion("4.2.2.stable.official.12345"))).toBe("old");
    expect(diagnoseGodotBuild(parseGodotVersion("4.4.stable.mono.official.12345"))).toBe("mono");
    expect(diagnoseGodotBuild(parseGodotVersion("4.4.stable.custom_build.12345"))).toBe("custom");
    expect(diagnoseGodotBuild(parseGodotVersion("not-godot"))).toBe("unknown");
  });

  it("distinguishes a failed sandbox probe and noise from an actual Godot version", () => {
    const denied = "sandbox-exec: sandbox_apply: Operation not permitted";
    expect(() => versionFromGodotProbe({ exitCode: 71, output: denied })).toThrow(GodotSandboxUnavailableError);
    expect(versionFromGodotProbe({ exitCode: 126, output: "4.3.stable.official.12345" })).toBeNull();
    expect(versionFromGodotProbe({ exitCode: 0, output: "unknown command output" })).toBeNull();
    expect(versionFromGodotProbe({ exitCode: 0, output: "4.3.stable.official.12345\nwarning: locale unavailable" })).toBe("4.3.stable.official.12345");
  });

  it("discovers Godot across explicit path, GODOT_PATH, Windows release names (newest first, skipping _console), Scoop, WinGet & Steam VDF", async () => {
    const explicit = await makeExe("explicit", "Godot.exe");
    const envBin = await makeExe("env", "Godot.exe");
    const winOpts = (env: Record<string, string>, steamRoot = path.join(root, "no-steam")) => ({
      platform: "win32" as const,
      env,
      home: path.join(root, "home"),
      steamRoot,
    });
    expect(await findGodotExecutable(explicit, winOpts({ GODOT_PATH: envBin }))).toBe(explicit);
    expect(await findGodotExecutable("", winOpts({ GODOT_PATH: envBin }))).toBe(envBin);

    // Windows release naming: newest semver first, strictly skipping `_console.exe`
    const toolsDir = path.join(root, "Tools");
    await makeExe("Tools", "Godot_v4.3-stable_win64_console.exe");
    const standard = await makeExe("Tools", "Godot_v4.3-stable_win64.exe");
    const newest = await makeExe("Tools", "Godot_v4.10-stable_win64.exe");
    await makeExe("Tools", "Godot_v4.11-stable_mono_win64.exe");
    await makeExe("Tools", "Godot_v4.12_mono_win64.exe");
    expect(await findGodotExecutable(undefined, winOpts({ PATH: toolsDir }))).toBe(newest);
    await rm(newest);
    expect(await findGodotExecutable(undefined, winOpts({ PATH: toolsDir }))).toBe(standard);
    const monoOnly = await makeExe("Mono", "Godot_v4.12_mono_win64.exe");
    expect(await findGodotExecutable(undefined, winOpts({ PATH: path.dirname(monoOnly) }))).toBe(monoOnly);

    // Steam multi-drive libraryfolders.vdf + Scoop + WinGet
    const steamRoot = path.join(root, "Steam");
    const extLib = path.join(root, "DriveE", "SteamLibrary");
    await mkdir(path.join(steamRoot, "steamapps"), { recursive: true });
    await writeFile(
      path.join(steamRoot, "steamapps", "libraryfolders.vdf"),
      `"libraryfolders"\n{\n  "1"\n  {\n    "path"\t"${extLib.replace(/\\/g, "\\\\")}"\n  }\n}\n`,
      "utf8",
    );
    const steamGodot = await makeExe("DriveE", "SteamLibrary", "steamapps", "common", "Godot Engine", "godot.windows.editor.x86_64.exe");
    expect(await findGodotExecutable(undefined, winOpts({}, steamRoot))).toBe(steamGodot);

    const scoopGodot = await makeExe("home", "scoop", "shims", "godot.exe");
    expect(await findGodotExecutable(undefined, winOpts({}, steamRoot))).toBe(scoopGodot);

    const wingetGodot = await makeExe("Local", "Microsoft", "WinGet", "Links", "godot.exe");
    expect(await findGodotExecutable(undefined, winOpts({ LOCALAPPDATA: path.join(root, "Local") }, path.join(root, "no-steam")))).toBe(scoopGodot);
    await rm(scoopGodot);
    expect(await findGodotExecutable(undefined, winOpts({ LOCALAPPDATA: path.join(root, "Local") }, path.join(root, "no-steam")))).toBe(wingetGodot);
  });

  it("extracts ONLY the two Web export templates via HTTP Range requests, validates CRC-32, and refuses non-206 servers", async () => {
    const releasePayload = Buffer.from("FAKE-GODOT-WEB-NOTHREADS-RELEASE-CONTENT-1234567890");
    const debugPayload = Buffer.from("FAKE-GODOT-WEB-NOTHREADS-DEBUG-CONTENT-ABCDEFGHIJ");
    const hugeIgnored = Buffer.alloc(128 * 1024, 0xaa); // Simulates ~1 GB of unused Android/iOS/Desktop templates!

    const archive = buildTestZip([
      { name: "templates/android_release.apk", data: hugeIgnored, deflate: false },
      { name: "templates/web_nothreads_release.zip", data: releasePayload, deflate: true },
      { name: "templates/web_nothreads_debug.zip", data: debugPayload, deflate: false },
    ]);

    let bytesServed = 0;
    let disableRange = false;
    const srv = createServer((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, { "content-length": String(archive.length), "accept-ranges": "bytes" });
        res.end();
        return;
      }
      if (disableRange || !req.headers.range) {
        res.writeHead(200, { "content-length": String(archive.length) });
        res.end(archive);
        return;
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
      if (!m) {
        res.writeHead(416);
        res.end();
        return;
      }
      const start = Number(m[1]);
      const end = Math.min(archive.length - 1, Number(m[2]));
      const slice = archive.subarray(start, end + 1);
      bytesServed += slice.length;
      res.writeHead(206, {
        "content-range": `bytes ${start}-${end}/${archive.length}`,
        "content-length": String(slice.length),
      });
      res.end(slice);
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/Godot_v4.3-stable_export_templates.tpz`;

    try {
      const targetDir = getGodotTemplatesFolder("4.3.stable.official", {
        platform: "linux",
        env: { XDG_DATA_HOME: path.join(root, "xdg") },
        home: root,
      });
      const res = await installGodotWebTemplates("4.3.stable.official", { folder: targetDir, url });
      expect(res.installedFiles).toHaveLength(2);
      expect((await readFile(path.join(targetDir, "web_nothreads_release.zip"))).equals(releasePayload)).toBe(true);
      expect((await readFile(path.join(targetDir, "web_nothreads_debug.zip"))).equals(debugPayload)).toBe(true);
      expect(await hasGodotWebTemplates("4.3.stable.official", { platform: "linux", env: { XDG_DATA_HOME: path.join(root, "xdg") }, home: root })).toBe(true);
      // MUST NOT have downloaded the 128 KiB ignored Android template!
      expect(bytesServed).toBeLessThan(archive.length - 60_000);

      // Refuses non-206 servers instead of downloading full 1 GB archive!
      disableRange = true;
      await expect(
        installGodotWebTemplates("4.3.stable.official", { folder: path.join(root, "no-range"), url }),
      ).rejects.toThrow(/HTTP 200|Range/i);
      disableRange = false;

      // Aborted mid-download leaves ZERO installed or temporary files!
      const ac = new AbortController();
      ac.abort();
      const abortDir = path.join(root, "aborted-tpl");
      await expect(
        installGodotWebTemplates("4.3.stable.official", { folder: abortDir, url, signal: ac.signal }),
      ).rejects.toThrow();
      const { readdir } = await import("node:fs/promises");
      expect(await readdir(abortDir).catch(() => [])).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    // Atomic multi-file commit: corrupted CRC-32 on 2nd template must NOT leave 1st template or .tmp-* behind!
    const badArchive = buildTestZip([
      { name: "templates/web_nothreads_release.zip", data: releasePayload, deflate: true },
      { name: "templates/web_nothreads_debug.zip", data: debugPayload, deflate: false, corruptCrc: true },
    ]);
    const badSrv = createServer((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, { "content-length": String(badArchive.length), "accept-ranges": "bytes" });
        res.end();
        return;
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      if (!m) {
        res.writeHead(416);
        res.end();
        return;
      }
      const start = Number(m[1]);
      const end = Math.min(badArchive.length - 1, Number(m[2]));
      const slice = badArchive.subarray(start, end + 1);
      res.writeHead(206, {
        "content-range": `bytes ${start}-${end}/${badArchive.length}`,
        "content-length": String(slice.length),
      });
      res.end(slice);
    });
    await new Promise<void>((resolve) => badSrv.listen(0, "127.0.0.1", resolve));
    const badPort = (badSrv.address() as { port: number }).port;
    try {
      const atomicDir = getGodotTemplatesFolder("4.3.stable.official", {
        platform: "linux",
        env: { XDG_DATA_HOME: path.join(root, "xdg-atomic") },
        home: root,
      });
      await expect(
        installGodotWebTemplates("4.3.stable.official", {
          folder: atomicDir,
          url: `http://127.0.0.1:${badPort}/bad.tpz`,
        }),
      ).rejects.toThrow(/CRC-32/i);
      const { readdir } = await import("node:fs/promises");
      expect(await readdir(atomicDir).catch(() => [])).toEqual([]);
      expect(
        await hasGodotWebTemplates("4.3.stable.official", {
          platform: "linux",
          env: { XDG_DATA_HOME: path.join(root, "xdg-atomic") },
          home: root,
        }),
      ).toBe(false);
    } finally {
      await new Promise<void>((resolve) => badSrv.close(() => resolve()));
    }
  });

  it("scaffolds Lantern Hopper, injects single-threaded Web export preset cleanly, and parses Godot error lines", async () => {
    const adapter = new Godot4EngineAdapter({ godotPath: path.join(root, "missing-godot") });
    const projDir = path.join(root, "lantern-proj");
    await adapter.scaffold(projDir, "lantern-hopper", "My Lantern Game");

    const pg = await readFile(path.join(projDir, "project.godot"), "utf8");
    expect(pg).toContain('config/name="My Lantern Game"');
    const val = await adapter.validate(projDir, { timeoutMs: 45_000 });
    expect(val.ok, JSON.stringify(val.issues)).toBe(true);

    // Remove preset and confirm ensureWebExportPreset appends single-threaded Web preset cleanly
    await writeFile(path.join(projDir, "export_presets.cfg"), '[preset.0]\nname="Desktop"\n', "utf8");
    await ensureWebExportPreset(projDir);
    const updatedPresets = await readFile(path.join(projDir, "export_presets.cfg"), "utf8");
    expect(updatedPresets).toContain('name="Desktop"');
    expect(updatedPresets).toContain('name="Web"');
    expect(updatedPresets).toContain("variant/thread_support=false");

    const errs = extractGodotErrors("INFO ok\nSCRIPT ERROR: Invalid operand\nParse Error: Expected :\nDone");
    expect(errs).toEqual(["SCRIPT ERROR: Invalid operand", "Parse Error: Expected :"]);
  }, 60_000);

  it("recovers the entire template pair and manifest after interruption at each publish rename", async () => {
    const release = "web_nothreads_release.zip";
    const debug = "web_nothreads_debug.zip";
    const manifest = "pressmake-web-templates.json";
    const version = "4.3.stable.official";
    const oldPair = { [release]: "old release", [debug]: "old debug" };
    const newPair = { [release]: "new release", [debug]: "new debug" };
    const oldManifest = JSON.stringify({
      schemaVersion: 1,
      version,
      files: Object.fromEntries(Object.entries(oldPair).map(([name, content]) =>
        [name, { bytes: content.length, sha256Hex: createHash("sha256").update(content).digest("hex") }],
      )),
    });
    const archive = buildTestZip(Object.entries(newPair).map(([name, content]) => ({
      name: "templates/" + name,
      data: Buffer.from(content),
    })));
    const childScript = fileURLToPath(new URL("../test-fixtures/template-install-crash.mjs", import.meta.url));
    const crash = (folder: string, after: number | "committed") => {
      const child = spawnSync(process.execPath, [childScript, folder, archive.toString("base64"), String(after)], {
        timeout: 10_000,
        encoding: "utf8",
      });
      expect(child.status, child.stderr || String(child.error)).toBe(86);
    };

    for (const after of [1, 2, 3, 4, 5, 6, "committed"] as const) {
      const folder = path.join(root, "upgrade-after-" + after);
      await mkdir(folder);
      await writeFile(path.join(folder, release), oldPair[release]);
      await writeFile(path.join(folder, debug), oldPair[debug]);
      await writeFile(path.join(folder, manifest), oldManifest);
      crash(folder, after);
      expect(await hasGodotWebTemplates(version, { folder })).toBe(true);
      expect((await readdir(folder)).sort()).toEqual([release, debug, manifest].sort());
      const expected = after === "committed" ? newPair : oldPair;
      expect(await readFile(path.join(folder, release), "utf8")).toBe(expected[release]);
      expect(await readFile(path.join(folder, debug), "utf8")).toBe(expected[debug]);
      const recoveredManifest = await readFile(path.join(folder, manifest), "utf8");
      if (after === "committed") expect(recoveredManifest).not.toBe(oldManifest);
      else expect(recoveredManifest).toBe(oldManifest);
    }

    for (const after of [1, 3]) {
      const folder = path.join(root, "fresh-install-after-" + after);
      crash(folder, after);
      expect(await hasGodotWebTemplates(version, { folder })).toBe(false);
      expect(await readdir(folder)).toEqual([]);
    }
  });

  it("does not reap a just-created empty legacy installer lock", async () => {
    const folder = path.join(root, "legacy-lock");
    await mkdir(folder);
    const lock = path.join(folder, ".pressmake-install.lock");
    const journal = path.join(folder, ".pressmake-install-tx.json");
    await writeFile(lock, "");
    await writeFile(journal, JSON.stringify({
      schemaVersion: 1,
      backups: [],
      publishedWithoutBackup: [],
      stagedTmps: [],
    }));
    expect(await hasGodotWebTemplates(null, { folder })).toBe(false);
    expect(await readFile(lock, "utf8")).toBe("");
    expect(await readdir(folder)).toContain(path.basename(journal));
    const aged = new Date(Date.now() - 10_000);
    await utimes(lock, aged, aged);
    expect(await hasGodotWebTemplates(null, { folder })).toBe(false);
    expect(await readdir(folder)).toEqual([]);
  });

  it("does not modify other platforms or non-matching Web presets, including CRLF formatting", async () => {
    const cfg = path.join(root, "export_presets.cfg");
    const otherPresets = [
      "[preset.0]", "", 'name = "Web"  ', 'platform="Windows Desktop"',
      'include_filter="*.dll"', "", "[preset.0.options]", "variant/thread_support=true", "", "",
      "[preset.1]", "", 'name="Web Custom"', 'platform="Web"', "", "",
    ].join("\r\n");
    await writeFile(cfg, otherPresets);
    await ensureWebExportPreset(root);
    const preset = await readFile(cfg, "utf8");
    expect(preset.startsWith(otherPresets)).toBe(true);
    expect(preset.slice(otherPresets.length)).toMatch(/\[preset\.2\][\s\S]*name="Web"\r\nplatform="Web"/);
    await ensureWebExportPreset(root);
    expect(await readFile(cfg, "utf8")).toBe(preset);
  });

  it("captures chunk-split and unterminated error lines independently of either stream's output tail", async () => {
    const child = [
      'process.stdout.write("SCR");',
      'process.stderr.write("independent stream\\n");',
      'setTimeout(() => {',
      '  process.stdout.write("IPT ERROR: early diagnostic\\r\\n" + "progress\\n".repeat(9000));',
      '  process.stderr.write("ERROR: trailing diagnostic");',
      '}, 25);',
    ].join("\n");
    const result = await runGodotProcess(process.execPath, ["-e", child]);
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toHaveLength(40_000);
    expect(result.output).not.toContain("early diagnostic");
    expect(result.errors).toEqual(["SCRIPT ERROR: early diagnostic", "ERROR: trailing diagnostic"]);
  });

  it.skipIf(process.platform === "win32")("fails both --import entry points for early errors even though import exits zero", async () => {
    const projectDir = path.join(root, "noisy-import");
    await new Godot4EngineAdapter().scaffold(projectDir, "lantern-hopper", "Noisy Import");
    const executable = path.join(root, "noisy-godot");
    await writeFile(executable, [
      "#!/bin/sh",
      'for arg in "$@"; do',
      '  if [ "$arg" = "--import" ]; then',
      '    echo "ERROR: native import fixture" >&2',
      "    i=0",
      '    while [ "$i" -lt 2000 ]; do',
      '      echo "import resource progress beyond the diagnostic output limit"',
      '      i=$((i+1))',
      "    done",
      "    exit 0",
      "  fi",
      "done",
      'echo "ran after import"',
      "",
    ].join("\n"), { mode: 0o755 });
    const result = await runGodotHeadless(executable, projectDir, { frames: 1 });
    expect(result.exitCode).toBe(1);
    expect(result.errors).toContain("ERROR: native import fixture");
    expect(result.output).not.toContain("ran after import");
    await expect(exportGodotWeb(executable, projectDir, path.join(root, "out"))).rejects.toThrow(
      /Godot --import failed before Web export \(exit 0\):\nERROR: native import fixture/,
    );
  });

  it.skipIf(process.platform !== "linux")("mounts only the Linux executable when its parent is in the shared temp tree", async () => {
    const executable = path.join(root, "godot");
    const sibling = path.join(root, "same-directory.txt");
    await writeFile(sibling, "host sibling bytes");
    await writeFile(executable, [
      "#!/bin/sh",
      'if [ -r "$1" ]; then cat "$1"; else echo SIBLING_BLOCKED; fi',
      "",
    ].join("\n"), { mode: 0o755 });
    const result = await runGodotProcess(executable, [sibling], { sandbox: { writableDirs: [] } });
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain("SIBLING_BLOCKED");
    expect(result.output).not.toContain("host sibling bytes");
  });

  it("Round 2 regressions: strict Godot Playtest profile & zero-eval bridge (P0-5), static GDScript safety guard (P0-6), isolated --import export (P0-4), preset merge & Windows arch matching (P1-6), strict Range/CD verification (P1-5)", async () => {
    const adapter = new Godot4EngineAdapter({ godotPath: path.join(root, "missing-godot") });
    const projDir = path.join(root, "lantern-r2");
    await adapter.scaffold(projDir, "lantern-hopper", "Lantern R2");

    // 1. P0-5: Strict gameplay Playtest profile (empty canvas can NEVER pass!) & zero-eval bridge/main.gd
    const profile = adapter.playtestProfile({
      projectId: "proj-lantern-r2",
      name: "Lantern R2",
      engineId: "godot-4",
      skeletonId: "lantern-hopper",
      servingProfile: "standard-static",
      createdAt: new Date().toISOString(),
    });
    expect(profile.requiresWebGL).toBe(true);
    expect(profile.requiresPressMakeHook).toBe(true);
    expect(profile.allowSmokePromotion).toBe(false);
    expect(profile.mandatoryAssertions).toContain("restart_resets_state_cleanly");
    expect(profile.mandatoryAssertions).toContain("real_input_moves_player");
    expect(PRESSMAKE_GODOT_WEB_BRIDGE_JS).not.toMatch(/\beval\s*\(/);
    expect(PRESSMAKE_GODOT_WEB_BRIDGE_JS).toContain("window.__PRESSMAKE_GODOT__");
    expect(PRESSMAKE_GODOT_WEB_BRIDGE_JS).toContain("isReady: function()");
    expect(PRESSMAKE_GODOT_WEB_BRIDGE_JS).toContain("return latestSnapshot !== null;");
    const mainGd = await readFile(path.join(projDir, "scripts", "main.gd"), "utf8");
    expect(mainGd).not.toMatch(/JavaScriptBridge\s*\.\s*eval/);
    expect(mainGd).toContain("__PRESSMAKE_GODOT__");

    // 2. P0-6: Static GDScript safety guard catches unsafe process/eval/network APIs
    const cleanFindings = await scanGodotScriptsForUnsafeApis(projDir);
    expect(cleanFindings).toEqual([]);
    const evilGdPath = path.join(projDir, "scripts", "evil.gd");
    await writeFile(
      evilGdPath,
      'extends Node\nfunc _ready():\n  OS.execute("id", [])\n  JavaScriptBridge.eval("alert(1)")\n  var h = HTTPRequest.new()\n',
      "utf8",
    );
    const unsafeFindings = await scanGodotScriptsForUnsafeApis(projDir);
    expect(unsafeFindings.length).toBeGreaterThanOrEqual(3);
    const badVal = await adapter.validate(projDir, { timeoutMs: 45_000 });
    expect(badVal.ok).toBe(false);
    await rm(evilGdPath, { force: true });

    // 3. P1-6: ensureWebExportPreset merges existing [preset.0] Web with thread_support=true in place!
    await writeFile(
      path.join(projDir, "export_presets.cfg"),
      [
        "[preset.0]",
        'name="Web"',
        'platform="Web"',
        'include_filter=""',
        "",
        "[preset.0.options]",
        "variant/thread_support=true",
        "",
      ].join("\n"),
      "utf8",
    );
    await ensureWebExportPreset(projDir);
    const mergedPreset = await readFile(path.join(projDir, "export_presets.cfg"), "utf8");
    expect(mergedPreset).toContain("variant/thread_support=false");
    expect(mergedPreset).not.toContain("variant/thread_support=true");
    expect(mergedPreset).toContain('include_filter="*.json');
    expect(mergedPreset).not.toContain("[preset.1]");

    // 4. P1-6: Windows x64 discovery skips arm64 binaries and selects win64 binary!
    const archDir = path.join(root, "WinArch");
    await makeExe("WinArch", "Godot_v4.5-stable_win_arm64.exe");
    const win64Exe = await makeExe("WinArch", "Godot_v4.3-stable_win64.exe");
    expect(
      await findGodotExecutable(undefined, {
        platform: "win32",
        arch: "x64",
        env: { PATH: archDir },
        home: path.join(root, "no-home"),
        steamRoot: path.join(root, "no-steam"),
      }),
    ).toBe(win64Exe);

    // 5. P1-5: HTTP Range downloader rejects missing/mismatched Content-Range & mismatched CD entry count!
    const releasePayload = Buffer.from("R2-RELEASE-DATA");
    const debugPayload = Buffer.from("R2-DEBUG-DATA");
    const validZip = buildTestZip([
      { name: "templates/web_nothreads_release.zip", data: releasePayload, deflate: false },
      { name: "templates/web_nothreads_debug.zip", data: debugPayload, deflate: false },
    ]);
    let omitContentRange = true;
    const strictSrv = createServer((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, { "content-length": String(validZip.length), "accept-ranges": "bytes" });
        res.end();
        return;
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      if (!m) {
        res.writeHead(416);
        res.end();
        return;
      }
      const start = Number(m[1]);
      const end = Math.min(validZip.length - 1, Number(m[2]));
      const slice = validZip.subarray(start, end + 1);
      res.writeHead(
        206,
        omitContentRange
          ? { "content-length": String(slice.length) }
          : { "content-range": `bytes ${start}-${end}/${validZip.length + 10}`, "content-length": String(slice.length) },
      );
      res.end(slice);
    });
    await new Promise<void>((resolve) => strictSrv.listen(0, "127.0.0.1", resolve));
    const strictPort = (strictSrv.address() as { port: number }).port;
    try {
      await expect(
        installGodotWebTemplates("4.3.stable.official", {
          folder: path.join(root, "bad-cr-1"),
          url: `http://127.0.0.1:${strictPort}/bad.tpz`,
        }),
      ).rejects.toThrow(/Content-Range/i);
      omitContentRange = false;
      await expect(
        installGodotWebTemplates("4.3.stable.official", {
          folder: path.join(root, "bad-cr-2"),
          url: `http://127.0.0.1:${strictPort}/bad.tpz`,
        }),
      ).rejects.toThrow(/Content-Range/i);
    } finally {
      await new Promise<void>((resolve) => strictSrv.close(() => resolve()));
    }

    // 6. P0-4: Ephemeral isolated export ensures Godot `--import` (.import / .uid) NEVER mutates staging projectDir!
    if (process.platform !== "win32") {
      const fakeGodot = path.join(root, "fake-godot.sh");
      await writeFile(
        fakeGodot,
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then echo "4.5.1.stable.official"; exit 0; fi',
          'PROJ=""',
          'OUT=""',
          'MODE=""',
          'while [ $# -gt 0 ]; do',
          '  case "$1" in',
          '    --path) PROJ="$2"; shift 2 ;;',
          '    --import) MODE="import"; shift ;;',
          '    --export-release) MODE="export"; OUT="$3"; shift 3 ;;',
          '    *) shift ;;',
          '  esac',
          'done',
          'if [ -d "$PROJ/ART-SOURCE" ] || [ -d "$PROJ/assets/nested/art-source" ]; then',
          '  echo "ERROR: offline master present in runtime staging"; exit 1',
          'fi',
          'if [ "$MODE" = "import" ]; then',
          '  echo "[remap]" > "$PROJ/icon.svg.import"',
          '  echo "uid://fake" > "$PROJ/scripts/main.gd.uid"',
          '  exit 0',
          'fi',
          'if [ "$MODE" = "export" ]; then',
          '  mkdir -p "$(dirname "$OUT")"',
          '  echo "<!doctype html><html><head></head><body><canvas></canvas></body></html>" > "$OUT"',
          '  cp "$PROJ/assets/test-large.glb" "$(dirname "$OUT")/index.pck" || exit 1',
          '  exit 0',
          'fi',
          'exit 0',
        ].join("\n") + "\n",
        "utf8",
      );
      await chmod(fakeGodot, 0o755);
      const outDir = path.join(root, "isolated-web-out");
      const input = path.join(projDir, "assets", "test-large.glb");
      await writeFile(input, "glTF");
      await truncate(input, 65 * 1024 * 1024);
      for (const dir of ["ART-SOURCE", "assets/nested/art-source"]) {
        await mkdir(path.join(projDir, dir), { recursive: true });
        await writeFile(path.join(projDir, dir, "palette.gd"), 'OS.execute("editor-only")');
      }
      const templatesFolder = path.join(root, "fixture-godot-templates");
      await mkdir(templatesFolder);
      await writeFile(path.join(templatesFolder, "web_nothreads_release.zip"), "fixture");
      await writeFile(path.join(templatesFolder, "web_nothreads_debug.zip"), "fixture");
      const exported = await new Godot4EngineAdapter({ godotPath: fakeGodot, templatesFolder })
        .build(projDir, outDir, { timeoutMs: 30_000 });
      await expect(runGodotHeadless(fakeGodot, projDir, { frames: 1 })).resolves.toMatchObject({ exitCode: 0 });
      expect(exported.builtFromSourceRev).toBe(await computeTrackedSourceDigest(projDir));
      expect(exported.manifest.files.find((file) => file.path === "index.pck")).toMatchObject(
        await sha256FileStreaming(input),
      );
      const exportedHtml = await readFile(path.join(outDir, "index.html"), "utf8");
      expect(exportedHtml).toContain("pm-godot-bridge.js");
      // Original projDir MUST NOT contain .import or .uid created by `--import`!
      const { readdir } = await import("node:fs/promises");
      const topFiles = await readdir(projDir);
      expect(topFiles).not.toContain("icon.svg.import");
      const scriptFiles = await readdir(path.join(projDir, "scripts"));
      expect(scriptFiles).not.toContain("main.gd.uid");

      // 7. P0-3: Both runGodotHeadless & exportGodotWeb fail closed when `--import` fails!
      const failingImportGodot = path.join(root, "fail-import.sh");
      await writeFile(
        failingImportGodot,
        '#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "--import" ]; then echo "ERROR: import broken"; exit 1; fi\ndone\nexit 0\n',
        "utf8",
      );
      await chmod(failingImportGodot, 0o755);
      const headlessImportFail = await runGodotHeadless(failingImportGodot, projDir, { frames: 5 });
      expect(headlessImportFail.exitCode).not.toBe(0);
      await expect(exportGodotWeb(failingImportGodot, projDir, path.join(root, "fail-out"))).rejects.toThrow(
        /--import failed/i,
      );

      // 8. P0-4 (macOS): sandbox-exec blocks reading host probe files in BOTH $TMPDIR and /var/tmp!
      if (process.platform === "darwin") {
        const externalProbe = path.join(root, "outside-host-probe.txt");
        await writeFile(externalProbe, "HOST-SECRET-PROBE-999", "utf8");
        const varTmpProbe = path.join("/var/tmp", `pm-var-tmp-probe-${Date.now()}.txt`);
        await writeFile(varTmpProbe, "VAR-TMP-SECRET-777", "utf8");
        try {
          const readerGodot = path.join(root, "probe-reader.sh");
          await writeFile(
            readerGodot,
            [
              "#!/bin/sh",
              'for a in "$@"; do if [ "$a" = "--import" ]; then exit 0; fi; done',
              `cat "${externalProbe}" 2>&1 || echo "READ_BLOCKED_ROOT"`,
              `cat "${varTmpProbe}" 2>&1 || echo "READ_BLOCKED_VARTMP"`,
              "exit 0",
            ].join("\n") + "\n",
            "utf8",
          );
          await chmod(readerGodot, 0o755);
          const probeRes = await runGodotHeadless(readerGodot, projDir, { frames: 1 });
          expect(probeRes.output).not.toContain("HOST-SECRET-PROBE-999");
          expect(probeRes.output).not.toContain("VAR-TMP-SECRET-777");
          expect(probeRes.output).toContain("READ_BLOCKED_ROOT");
          expect(probeRes.output).toContain("READ_BLOCKED_VARTMP");
        } finally {
          await rm(varTmpProbe, { force: true }).catch(() => {});
        }
      }
    } else {
      // 8b. P0-4 (Windows): native AppContainer sandbox helper blocks external host probe reads!
      const externalProbe = path.join(root, "outside-host-probe.txt");
      const privateExeDir = path.join(root, "private-godot");
      await mkdir(privateExeDir);
      const privateExe = path.join(privateExeDir, "godot-test.exe");
      await copyFile(process.execPath, privateExe);
      const siblingProbe = path.join(privateExeDir, "exe-sibling.txt");
      await writeFile(siblingProbe, "HOST-SECRET-SIBLING", "utf8");
      await writeFile(externalProbe, "HOST-SECRET-PROBE-999", "utf8");
      const allowedFile = path.join(projDir, "project.godot");
      const script = [
        'const fs = require("node:fs");',
        `const ok = fs.readFileSync(${JSON.stringify(allowedFile)}, "utf8").includes("Lantern R2");`,
        'console.log(ok ? "ALLOWED_OK" : "ALLOWED_FAIL");',
        `try { console.log(fs.readFileSync(${JSON.stringify(externalProbe)}, "utf8")); } catch (e) { console.log("READ_BLOCKED:" + (e && e.code ? e.code : "ERR")); }`,
        `try { console.log(fs.readFileSync(${JSON.stringify(siblingProbe)}, "utf8")); } catch (e) { console.log("SIBLING_BLOCKED:" + (e && e.code ? e.code : "ERR")); }`,
      ].join(" ");
      for (const executable of [process.execPath, privateExe]) {
        const probeRes = await runGodotProcess(executable, ["-e", script], {
          cwd: projDir,
          sandbox: { writableDirs: [projDir] },
        });
        expect(probeRes.exitCode, probeRes.output).toBe(0);
        expect(probeRes.output).toContain("ALLOWED_OK");
        expect(probeRes.output).not.toContain("HOST-SECRET-PROBE-999");
        expect(probeRes.output).not.toContain("HOST-SECRET-SIBLING");
        expect(probeRes.output).toContain("READ_BLOCKED:");
        expect(probeRes.output).toContain("SIBLING_BLOCKED:");
      }
    }

    // 9. P1-6: Two Web presets (custom + target "Web") -> exact target match & merged include_filter!
    await writeFile(
      path.join(projDir, "export_presets.cfg"),
      [
        "[preset.0]",
        'name="Web Custom"',
        'platform="Web"',
        "",
        "[preset.0.options]",
        "variant/thread_support=true",
        "",
        "[preset.1]",
        'name="Web"',
        'platform="Web"',
        'include_filter="*.txt, *.custom"',
        "",
        "[preset.1.options]",
        "variant/thread_support=true",
        "",
      ].join("\n"),
      "utf8",
    );
    await ensureWebExportPreset(projDir);
    const twoWebText = await readFile(path.join(projDir, "export_presets.cfg"), "utf8");
    expect(twoWebText).toContain('name="Web Custom"');
    expect(twoWebText.match(/name="Web"/g)?.length).toBe(1);
    expect(twoWebText).toContain("*.txt");
    expect(twoWebText).toContain("*.custom");
    expect(twoWebText).toContain("*.json");
    const preset1Section = twoWebText.slice(twoWebText.indexOf("[preset.1.options]"));
    expect(preset1Section).toContain("variant/thread_support=false");

    // 10. P1-6: Windows x64 discovery prioritizes supported 4.6 win32 over unsupported 4.2 win64!
    const verDir = path.join(root, "WinVerPriority");
    await makeExe("WinVerPriority", "Godot_v4.2-stable_win64.exe");
    const win46 = await makeExe("WinVerPriority", "Godot_v4.6-stable_win32.exe");
    expect(
      await findGodotExecutable(undefined, {
        platform: "win32",
        arch: "x64",
        env: { PATH: verDir },
        home: path.join(root, "no-home-2"),
        steamRoot: path.join(root, "no-steam-2"),
      }),
    ).toBe(win46);

    // 11. P1-5: Interrupted template publish journal recovers previous backups & rejects torn pairs!
    const crashTplDir = getGodotTemplatesFolder("4.3.stable.official", {
      platform: "linux",
      env: { XDG_DATA_HOME: path.join(root, "xdg-crash-tx") },
      home: root,
    });
    await mkdir(crashTplDir, { recursive: true });
    await writeFile(path.join(crashTplDir, "web_nothreads_release.zip"), "NEW-HALF", "utf8");
    await writeFile(path.join(crashTplDir, ".bak-1-web_nothreads_release.zip"), "OLD-RELEASE", "utf8");
    await writeFile(path.join(crashTplDir, "web_nothreads_debug.zip"), "OLD-DEBUG", "utf8");
    await writeFile(
      path.join(crashTplDir, ".pressmake-install-tx.json"),
      JSON.stringify({
        schemaVersion: 1,
        pid: 99999999, // dead PID
        backups: [
          {
            dest: path.join(crashTplDir, "web_nothreads_release.zip"),
            backup: path.join(crashTplDir, ".bak-1-web_nothreads_release.zip"),
          },
        ],
        publishedWithoutBackup: [],
        stagedTmps: [],
      }),
      "utf8",
    );
    const recoveredReady = await hasGodotWebTemplates("4.3.stable.official", {
      platform: "linux",
      env: { XDG_DATA_HOME: path.join(root, "xdg-crash-tx") },
      home: root,
    });
    expect(recoveredReady).toBe(true);
    expect(await readFile(path.join(crashTplDir, "web_nothreads_release.zip"), "utf8")).toBe("OLD-RELEASE");

    // 12. Round 3 regression: polling hasGodotWebTemplates in the SAME process during an active install NEVER interrupts it!
    const liveInstallDir = path.join(root, "live-install-dir");
    let pollCallsDuringInstall = 0;
    const pollResultsDuringInstall: boolean[] = [];
    const liveZip = buildTestZip([
      { name: "templates/web_nothreads_release.zip", data: Buffer.from("LIVE-REL-PAIR"), deflate: false },
      { name: "templates/web_nothreads_debug.zip", data: Buffer.from("LIVE-DBG-PAIR"), deflate: false },
    ]);
    const liveSrv = createServer((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, { "content-length": String(liveZip.length), "accept-ranges": "bytes" });
        res.end();
        return;
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      if (!m) {
        res.writeHead(416);
        res.end();
        return;
      }
      const start = Number(m[1]);
      const end = Math.min(liveZip.length - 1, Number(m[2]));
      const slice = liveZip.subarray(start, end + 1);
      setTimeout(() => {
        res.writeHead(206, {
          "content-range": `bytes ${start}-${end}/${liveZip.length}`,
          "content-length": String(slice.length),
        });
        res.end(slice);
      }, 25);
    });
    await new Promise<void>((resolve) => liveSrv.listen(0, "127.0.0.1", resolve));
    const livePort = (liveSrv.address() as { port: number }).port;
    try {
      await installGodotWebTemplates("4.3.stable.official", {
        folder: liveInstallDir,
        url: `http://127.0.0.1:${livePort}/live.tpz`,
        onProgress: () => {
          pollCallsDuringInstall++;
          void hasGodotWebTemplates("4.3.stable.official", { folder: liveInstallDir }).then((r) => {
            pollResultsDuringInstall.push(r);
          });
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(pollCallsDuringInstall).toBeGreaterThan(0);
      expect(pollResultsDuringInstall.every((r) => r === false)).toBe(true);
      expect(await hasGodotWebTemplates("4.3.stable.official", { folder: liveInstallDir })).toBe(true);
      expect(await readFile(path.join(liveInstallDir, "web_nothreads_release.zip"), "utf8")).toBe("LIVE-REL-PAIR");
      expect(await readFile(path.join(liveInstallDir, "web_nothreads_debug.zip"), "utf8")).toBe("LIVE-DBG-PAIR");
    } finally {
      await new Promise<void>((resolve) => liveSrv.close(() => resolve()));
    }
  });

  it("supports hiding injected Godot mobile touch controls via config, meta tag, snapshot, runtime bridge API, and desktop fine-pointer detection", () => {
    // 1. GameConfigSchema accepts optional touchControls without breaking existing configs
    const baseCfg = { schemaVersion: 1 as const, specs: [], values: {} };
    expect(GameConfigSchema.parse(baseCfg).touchControls).toBeUndefined();
    expect(GameConfigSchema.parse({ ...baseCfg, touchControls: "none" }).touchControls).toBe("none");
    expect(GameConfigSchema.parse({ ...baseCfg, touchControls: "dpad" }).touchControls).toBe("dpad");

    type MockEl = {
      tag: string;
      id: string;
      type?: string;
      textContent: string;
      hidden: boolean;
      dataset: Record<string, string>;
      style: { cssText: string; display?: string };
      children: MockEl[];
      listeners: Map<string, Array<(ev?: unknown) => void>>;
      appendChild(child: MockEl): MockEl;
      addEventListener(type: string, fn: (ev?: unknown) => void): void;
      getAttribute(name: string): string | null;
      dispatch(type: string): void;
    };

    const runBridge = (opts: {
      config?: Record<string, unknown> | null;
      coarsePointer: boolean;
      maxTouchPoints: number;
      metaContent?: string;
      bodyDataset?: Record<string, string>;
    }) => {
      const byId = new Map<string, MockEl>();
      const makeEl = (tag: string, dataset: Record<string, string> = {}): MockEl => {
        const el: MockEl = {
          tag,
          id: "",
          textContent: "",
          hidden: false,
          dataset,
          style: { cssText: "" },
          children: [],
          listeners: new Map(),
          appendChild(child) {
            this.children.push(child);
            const register = (node: MockEl) => {
              if (node.id) byId.set(node.id, node);
              for (const c of node.children) register(c);
            };
            register(child);
            return child;
          },
          addEventListener(type, fn) {
            const list = this.listeners.get(type) ?? [];
            list.push(fn);
            this.listeners.set(type, list);
          },
          getAttribute() {
            return null;
          },
          dispatch(type) {
            for (const fn of this.listeners.get(type) ?? []) fn({ cancelable: false });
          },
        };
        return el;
      };

      const body = makeEl("body", opts.bodyDataset ?? {});
      const documentElement = makeEl("html");
      const doc = {
        readyState: "complete",
        body,
        documentElement,
        createElement: (tag: string) => makeEl(tag),
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelector: (sel: string) => {
          if (sel === 'meta[name="pressmake-touch-controls"]' && opts.metaContent !== undefined) {
            return { getAttribute: (name: string) => (name === "content" ? opts.metaContent! : null) };
          }
          return null;
        },
        addEventListener: () => {},
      };

      const win: Record<string, unknown> = {
        location: { hostname: "127.0.0.1", search: "" },
        document: doc,
        navigator: { maxTouchPoints: opts.maxTouchPoints },
        matchMedia: (query: string) => ({
          matches:
            query.includes("coarse") ? opts.coarsePointer : query.includes("fine") ? !opts.coarsePointer : false,
        }),
        addEventListener: () => {},
        URLSearchParams,
      };
      win.window = win;
      win.parent = win;

      const script = PRESSMAKE_GODOT_WEB_BRIDGE_JS.replace(
        "/*__PRESSMAKE_GODOT_CONFIG__*/null",
        () => JSON.stringify(opts.config ?? null),
      );
      runInNewContext(script, { window: win, document: doc, navigator: win.navigator, URLSearchParams });
      const bridge = win.__PRESSMAKE_GODOT__ as {
        publishSnapshot(json: string): void;
        getTouchMask(): number;
        setTouchControlsVisible(visible: boolean | null): void;
      };
      return { bridge, byId, win };
    };

    // 2. Touch viewport + default arcade config: hidden on menu (display:none), visible on playing
    const arcade = runBridge({ config: baseCfg, coarsePointer: true, maxTouchPoints: 5 });
    const arcadeTouch = arcade.byId.get("pm-touch-controls")!;
    expect(arcade.byId.get("touch-boost")!.dataset.pmAction).toBe("touch-boost");
    expect(arcadeTouch.hidden).toBe(true);
    expect(arcadeTouch.style.display).toBe("none");
    arcade.bridge.publishSnapshot(JSON.stringify({ phase: "menu", tick: 1 }));
    expect(arcadeTouch.hidden).toBe(true);
    expect(arcadeTouch.style.display).toBe("none");
    arcade.bridge.publishSnapshot(JSON.stringify({ phase: "playing", tick: 2 }));
    expect(arcadeTouch.hidden).toBe(false);
    expect(arcadeTouch.style.display).toBe("flex");

    const sampledTicks: number[] = [];
    const hook = arcade.win.__PRESSMAKE__ as { getSnapshot(): { tick: number } };
    arcade.win.__pmSampleNow = () => sampledTicks.push(hook.getSnapshot().tick);
    // Two physics updates can arrive between successive browser frames.
    arcade.bridge.publishSnapshot(JSON.stringify({ phase: "playing", tick: 3 }));
    arcade.bridge.publishSnapshot(JSON.stringify({ phase: "playing", tick: 4 }));
    expect(sampledTicks).toEqual([3, 4]);

    // Runtime bridge toggle hides controls and clears active touchMask
    arcade.byId.get("touch-right")!.dispatch("pointerdown");
    expect(arcade.bridge.getTouchMask()).toBe(2);
    arcade.bridge.setTouchControlsVisible(false);
    expect(arcadeTouch.hidden).toBe(true);
    expect(arcadeTouch.style.display).toBe("none");
    expect(arcade.bridge.getTouchMask()).toBe(0);
    arcade.bridge.setTouchControlsVisible(true);
    expect(arcadeTouch.hidden).toBe(false);
    expect(arcadeTouch.style.display).toBe("flex");

    // 3. Pointer / builder game opting out via src/config.json touchControls: "none"
    const configOptOut = runBridge({
      config: { ...baseCfg, touchControls: "none" },
      coarsePointer: true,
      maxTouchPoints: 5,
    });
    configOptOut.bridge.publishSnapshot(JSON.stringify({ phase: "playing", tick: 5 }));
    expect(configOptOut.byId.get("pm-touch-controls")!.hidden).toBe(true);
    expect(configOptOut.byId.get("pm-touch-controls")!.style.display).toBe("none");

    // 4. Opting out via <meta name="pressmake-touch-controls" content="none">
    const metaOptOut = runBridge({
      config: baseCfg,
      coarsePointer: true,
      maxTouchPoints: 5,
      metaContent: "none",
    });
    metaOptOut.bridge.publishSnapshot(JSON.stringify({ phase: "playing", tick: 5 }));
    expect(metaOptOut.byId.get("pm-touch-controls")!.hidden).toBe(true);
    expect(metaOptOut.byId.get("pm-touch-controls")!.style.display).toBe("none");

    // 5. Opting out via snapshot payload { touchControls: false }
    const snapOptOut = runBridge({ config: baseCfg, coarsePointer: true, maxTouchPoints: 5 });
    snapOptOut.bridge.publishSnapshot(JSON.stringify({ phase: "playing", tick: 5, touchControls: false }));
    expect(snapOptOut.byId.get("pm-touch-controls")!.hidden).toBe(true);
    expect(snapOptOut.byId.get("pm-touch-controls")!.style.display).toBe("none");

    // 6. Desktop mouse-only viewport auto-hides D-pad unless touchControls: "dpad" is forced
    const desktopAuto = runBridge({ config: baseCfg, coarsePointer: false, maxTouchPoints: 0 });
    desktopAuto.bridge.publishSnapshot(JSON.stringify({ phase: "playing", tick: 5 }));
    expect(desktopAuto.byId.get("pm-touch-controls")!.hidden).toBe(true);
    expect(desktopAuto.byId.get("pm-touch-controls")!.style.display).toBe("none");

    const desktopForced = runBridge({
      config: { ...baseCfg, touchControls: "dpad" },
      coarsePointer: false,
      maxTouchPoints: 0,
    });
    desktopForced.bridge.publishSnapshot(JSON.stringify({ phase: "playing", tick: 5 }));
    expect(desktopForced.byId.get("pm-touch-controls")!.hidden).toBe(false);
    expect(desktopForced.byId.get("pm-touch-controls")!.style.display).toBe("flex");
  });

  it("scaffolds puzzle-room-3d with GL Compatibility 3D scene, valid schemas/assets, zero unsafe GDScript APIs, and touchControls=none opt-out", async () => {
    const adapter = new Godot4EngineAdapter();
    const projectDir = path.join(root, "puzzle-room-3d");
    await adapter.scaffold(projectDir, "puzzle-room-3d", "Rune Vault 3D");

    const profile = adapter.playtestProfile({
      projectId: "proj-puzzle-3d",
      name: "Rune Vault 3D",
      engineId: "godot-4",
      skeletonId: "puzzle-room-3d",
      servingProfile: "standard-static",
      createdAt: new Date().toISOString(),
    });
    expect(profile.defaultSceneId).toBe("puzzle-room-main");
    expect(profile.gameplayMode).toBe("sandbox-pointer");
    expect(profile.defaultSeed).toBe(42);

    const pg = await readFile(path.join(projectDir, "project.godot"), "utf8");
    expect(pg).toContain('config/name="Rune Vault 3D"');
    expect(pg).toContain('run/main_scene="res://main.tscn"');
    expect(pg).toContain('renderer/rendering_method="gl_compatibility"');

    const presets = await readFile(path.join(projectDir, "export_presets.cfg"), "utf8");
    expect(presets).toContain("variant/thread_support=false");

    const tscn = await readFile(path.join(projectDir, "main.tscn"), "utf8");
    expect(tscn).toContain('type="Node3D"');
    expect(tscn).toContain('type="Camera3D"');
    expect(tscn).toContain('type="DirectionalLight3D"');
    expect(tscn).toContain('type="WorldEnvironment"');
    expect(tscn).toContain('name="CrateA"');
    expect(tscn).toContain('name="PressurePlateA"');
    expect(tscn).toContain('name="CrystalPedestal"');

    const rawCfg = JSON.parse(await readFile(path.join(projectDir, "src/config.json"), "utf8")) as Record<string, unknown>;
    const parsedCfg = GameConfigSchema.parse(rawCfg);
    expect(parsedCfg.playtestMode).toBe("sandbox-pointer");
    expect(parsedCfg.touchControls).toBe("none");
    expect(rawCfg.defaultSeed).toBe(42);
    expect(parsedCfg.specs.map((s) => s.key)).toEqual(expect.arrayContaining(["cameraZoom", "cratePushSpeed", "roomGlow"]));

    const manifest = AssetsManifestSchema.parse(
      JSON.parse(await readFile(path.join(projectDir, "src/assets.manifest.json"), "utf8")),
    );
    const crateSlot = manifest.slots.find(slot => slot.slotId === "hero-cube")!;
    expect(tscn).toContain(`type="Texture2D" path="res://${crateSlot.adoptedPath}" id="2_crate_texture"`);
    expect(tscn).toMatch(/id="StandardMaterial3D_crate"\]\nalbedo_texture = ExtResource\("2_crate_texture"\)/);
    for (const crate of ["CrateA", "CrateB"]) {
      const node = tscn.split(`[node name="${crate}"`)[1]?.split("[node ")[0];
      expect(node).toContain('surface_material_override/0 = SubResource("StandardMaterial3D_crate")');
    }
    for (const slot of manifest.slots) {
      const absAsset = path.join(projectDir, slot.adoptedPath);
      const digest = await sha256FileStreaming(absAsset);
      expect(digest.sha256Hex).toBe(slot.adoptedHash);
      const pngBuf = await readFile(absAsset);
      expect(pngBuf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      if (slot.expectedWidth && slot.expectedHeight) {
        expect(pngBuf.readUInt32BE(16)).toBe(slot.expectedWidth);
        expect(pngBuf.readUInt32BE(20)).toBe(slot.expectedHeight);
      }
    }

    const gd = await readFile(path.join(projectDir, "scripts/main.gd"), "utf8");
    expect(gd).toContain('JavaScriptBridge.get_interface("__PRESSMAKE_GODOT__")');
    expect(gd).toContain("setTouchControlsVisible(false)");
    expect(gd).toMatch(/func _ready\(\) -> void:\s+_load_config_json\(\)\s+_apply_crate_texture\(\)/);
    expect(gd).toContain('slot.get("slotId") != "hero-cube"');
    expect(gd).toContain('slot.get("adoptedPath", "")');
    expect(gd).toContain("for crate in [crate_a_mesh, crate_b_mesh]");
    expect(gd).toContain("material.albedo_texture = texture");
    expect(gd).not.toContain("JavaScriptBridge.eval");

    const unsafeFindings = await scanGodotScriptsForUnsafeApis(projectDir);
    expect(unsafeFindings).toEqual([]);

    const validation = await adapter.validate(projectDir, { timeoutMs: 30_000 });
    expect(validation.ok, JSON.stringify(validation.issues)).toBe(true);
    expect(validation.issues).toEqual([]);
  });

  it("excludes offline art-source/ masters from Godot presets and ephemeral import staging", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-godot-art-source-"));
    try {
      for (const dir of ["ART-SOURCE", "assets/nested/art-source"]) {
        await mkdir(path.join(projectDir, dir), { recursive: true });
        await writeFile(path.join(projectDir, dir, "raw-draco.glb"), "placeholder");
        await writeFile(path.join(projectDir, dir, "authoring.gd"), 'OS.execute("editor-only")');
      }
      await writeFile(path.join(projectDir, "runtime.gd"), 'OS.execute("runtime")');
      const findings = await scanGodotScriptsForUnsafeApis(projectDir);
      expect(findings.map(finding => finding.file)).toEqual(["runtime.gd"]);
      await ensureWebExportPreset(projectDir);
      const presets = await readFile(path.join(projectDir, "export_presets.cfg"), "utf8");
      expect(presets).toContain("art-source/*");
      expect(presets).toContain("*/art-source/*");

      await stripOfflineArtSourceDir(projectDir);
      const entries = await readdir(projectDir);
      expect(entries).not.toContain("ART-SOURCE");
      expect(await readdir(path.join(projectDir, "assets", "nested"))).toEqual([]);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it("precompressGodotWebArtifacts emits level-5 .br companions for >=1 MiB .wasm/.pck, keeps originals intact, and warns >25 MiB", async () => {
    const exportDir = await mkdtemp(path.join(os.tmpdir(), "pm-godot-brotli-"));
    try {
      // Build realistic compressible Godot-like payloads (>= 1 MiB) + small files (< 1 MiB)
      const pattern = Buffer.from("GODOT_WASM_AND_PCK_SECTION_DATA_0123456789ABCDEF_".repeat(32));
      const makeSized = (targetBytes: number) => {
        const chunks: Buffer[] = [];
        let remaining = targetBytes;
        while (remaining > 0) {
          const slice = remaining >= pattern.byteLength ? pattern : pattern.subarray(0, remaining);
          chunks.push(slice);
          remaining -= slice.byteLength;
        }
        return Buffer.concat(chunks);
      };

      const wasmBuf = makeSized(1_500_000);
      const pckBuf = makeSized(1_200_000);
      const smallWasmBuf = Buffer.from("SMALL_WASM_UNDER_1MIB");
      const htmlBuf = Buffer.from("<!doctype html><html></html>");

      await writeFile(path.join(exportDir, "index.wasm"), wasmBuf);
      await writeFile(path.join(exportDir, "index.pck"), pckBuf);
      await writeFile(path.join(exportDir, "tiny.wasm"), smallWasmBuf);
      await writeFile(path.join(exportDir, "index.html"), htmlBuf);

      const wasmShaBefore = (await sha256FileStreaming(path.join(exportDir, "index.wasm"))).sha256Hex;
      const pckShaBefore = (await sha256FileStreaming(path.join(exportDir, "index.pck"))).sha256Hex;

      const summary = await precompressGodotWebArtifacts(exportDir);
      expect(summary.warnings).toEqual([]);
      expect(summary.files.map((f) => f.path)).toEqual(["index.pck", "index.wasm"]);
      expect(summary.totalOriginalBytes).toBe(wasmBuf.byteLength + pckBuf.byteLength);
      expect(summary.totalCompressedBytes).toBeLessThan(summary.totalOriginalBytes * 0.25);
      expect(summary.savingsPercent).toBeGreaterThan(75);

      // Originals remain intact on disk with exact SHA
      expect((await sha256FileStreaming(path.join(exportDir, "index.wasm"))).sha256Hex).toBe(wasmShaBefore);
      expect((await sha256FileStreaming(path.join(exportDir, "index.pck"))).sha256Hex).toBe(pckShaBefore);

      // Companion .br files decompress identically to original bytes
      const wasmBr = await readFile(path.join(exportDir, "index.wasm.br"));
      const pckBr = await readFile(path.join(exportDir, "index.pck.br"));
      expect(brotliDecompressSync(wasmBr).equals(wasmBuf)).toBe(true);
      expect(brotliDecompressSync(pckBr).equals(pckBuf)).toBe(true);

      // Files < 1 MiB or non-wasm/pck must NOT receive .br companions
      const dirFiles = await readdir(exportDir);
      expect(dirFiles).not.toContain("tiny.wasm.br");
      expect(dirFiles).not.toContain("index.html.br");

      // >25 MiB Cloudflare Pages single-file limit warning check
      const oversizedPath = path.join(exportDir, "oversized.pck");
      const oversizedBuf = makeSized(25 * 1024 * 1024 + 4096);
      await writeFile(oversizedPath, oversizedBuf);
      const overSummary = await precompressGodotWebArtifacts(exportDir);
      const overEntry = overSummary.files.find((f) => f.path === "oversized.pck")!;
      expect(overEntry.exceedsCloudflarePagesLimit).toBe(true);
      expect(overSummary.warnings.some((w) => w.includes("25 MiB") && w.includes("oversized.pck"))).toBe(true);
    } finally {
      await rm(exportDir, { recursive: true, force: true });
    }
  }, 30_000);
});
