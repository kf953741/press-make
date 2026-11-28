import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildMinimalValidGlb,
  createRestrictedWorkspaceOps,
  inspectGlbBuffer,
  inspectGlbFile,
  inspectGlbInWorkspace,
} from "@pressmake/core";
import {
  buildBlenderChildEnv,
  convertBlendToGlb,
  discoverBlenderCli,
  executeUnifiedHostTool,
  parseBlenderVersionOutput,
} from "./index.js";
import { assertBlendHasNoLinkedLibraries } from "./blend-preflight.js";

function glbChunk(type: number, contents: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(contents.length);
  header.writeUInt32LE(type, 4);
  return Buffer.concat([header, contents]);
}

function glbWithChunks(json: Record<string, unknown>, chunks: Buffer[] = [], padding = 0x20): Buffer {
  const content = Buffer.from(JSON.stringify(json));
  const padded = Buffer.concat([content, Buffer.alloc((4 - content.length % 4) % 4, padding)]);
  const header = Buffer.alloc(12);
  header.write("glTF");
  header.writeUInt32LE(2, 4);
  const raw = Buffer.concat([header, glbChunk(0x4e4f534a, padded), ...chunks]);
  raw.writeUInt32LE(raw.length, 8);
  return raw;
}

describe("M4.4 — Pure-Node glTF 2.0 (.glb) inspector, Blender 4+ CLI discovery & safe .blend -> .glb converter", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-m4-glb-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("inspects valid self-contained GLB files, flags external URIs, and rejects malformed or symlinked inputs", async () => {
    const ws = path.join(tmpDir, "ws");
    await mkdir(path.join(ws, "assets"), { recursive: true });

    const validGlb = buildMinimalValidGlb({ name: "SkyGlider", triangles: 4 });
    const glbPath = path.join(ws, "assets", "glider.glb");
    await writeFile(glbPath, validGlb);

    const bufReport = inspectGlbBuffer(validGlb);
    expect(bufReport.valid).toBe(true);
    expect(bufReport.version).toBe(2);
    expect(bufReport.meshCount).toBe(1);
    expect(bufReport.primitiveCount).toBe(1);
    expect(bufReport.materialCount).toBe(1);
    expect(bufReport.vertexCount).toBe(12);
    expect(bufReport.triangleCount).toBe(4);
    expect(bufReport.selfContained).toBe(true);
    expect(bufReport.bounds?.size).toEqual([1, 1, 0]);

    const fileReport = await inspectGlbFile(glbPath);
    expect(fileReport).toEqual(bufReport);

    const wsReport = await inspectGlbInWorkspace(ws, "assets/glider.glb");
    expect(wsReport.path).toBe("assets/glider.glb");
    expect(wsReport.triangleCount).toBe(4);

    // External URI detection
    const extGlb = buildMinimalValidGlb({ name: "ExtRef", triangles: 1, externalUri: "../secret.bin" });
    const extReport = inspectGlbBuffer(extGlb);
    expect(extReport.selfContained).toBe(false);
    expect(extReport.externalUris).toEqual(["../secret.bin"]);
    expect(extReport.warnings.some((w) => /external URI/i.test(w))).toBe(true);

    // Malformed / truncated / bad magic rejected
    expect(() => inspectGlbBuffer(Buffer.from("NOT_A_GLB_FILE_AT_ALL_0000"))).toThrow(/magic/i);
    expect(() => inspectGlbBuffer(validGlb.subarray(0, 12))).toThrow(/truncated/i);
    const badLen = Buffer.from(validGlb);
    badLen.writeUInt32LE(badLen.byteLength + 16, 8);
    expect(() => inspectGlbBuffer(badLen)).toThrow(/length mismatch/i);

    // Traversal & symlink rejected
    await expect(inspectGlbInWorkspace(ws, "../outside.glb")).rejects.toThrow();
    const outside = path.join(tmpDir, "outside.glb");
    await writeFile(outside, validGlb);
    const sym = path.join(ws, "assets", "linked.glb");
    let linked = false;
    try {
      await symlink(outside, sym);
      linked = true;
    } catch {
      // Windows without symlink privilege
    }
    if (linked) {
      await expect(inspectGlbInWorkspace(ws, "assets/linked.glb")).rejects.toThrow();
    }
  });

  it("discovers Blender 4+, enforces --disable-autoexec & minimal env during .blend -> .glb export, and enforces Plan Mode read-only boundary", async () => {
    expect(parseBlenderVersionOutput("Blender 4.3.2\n  build date: 2025-02-01")).toEqual({
      version: "4.3.2",
      major: 4,
      minor: 3,
    });

    const fakeBlenderScript = path.join(tmpDir, "fake-blender.mjs");
    const glbB64 = buildMinimalValidGlb({ name: "ConvertedShip", triangles: 6 }).toString("base64");
    await writeFile(
      fakeBlenderScript,
      `
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log(process.env.FAKE_BLENDER_VER || "Blender 4.3.2");
  process.exit(Number(process.env.FAKE_BLENDER_EXIT ?? 0));
}
if (!args.includes("--background") || !args.includes("--factory-startup") || !args.includes("--disable-autoexec")) {
  console.error("Missing mandatory safety flags: " + JSON.stringify(args));
  process.exit(2);
}
if (process.env.OPENAI_API_KEY) {
  console.error("Secret leaked into Blender child env!");
  process.exit(3);
}
const out = process.env.PM_GLB_OUT;
if (!out) {
  console.error("Missing PM_GLB_OUT");
  process.exit(4);
}
writeFileSync(out, Buffer.from(process.env.FAKE_GLB_B64, "base64"));
`,
      "utf8",
    );

    const okDisc = await discoverBlenderCli({
      spawnSpec: { command: process.execPath, args: [fakeBlenderScript] },
      env: { FAKE_BLENDER_VER: "Blender 4.3.2" },
    });
    expect(okDisc.found).toBe(true);
    expect(okDisc.compatible).toBe(true);
    expect(okDisc.version).toBe("4.3.2");

    const oldDisc = await discoverBlenderCli({
      spawnSpec: { command: process.execPath, args: [fakeBlenderScript] },
      env: { FAKE_BLENDER_VER: "Blender 3.6.5" },
    });
    expect(oldDisc.found).toBe(true);
    expect(oldDisc.compatible).toBe(false);
    await expect(discoverBlenderCli({
      spawnSpec: { command: process.execPath, args: [fakeBlenderScript] },
      env: { FAKE_BLENDER_EXIT: "7" },
    })).resolves.toMatchObject({ compatible: false, diagnostic: expect.stringContaining("code 7") });

    // Ensure minimal env scrubs API keys
    const prevKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-test-must-not-leak";
    try {
      const env = buildBlenderChildEnv();
      expect(env.OPENAI_API_KEY).toBeUndefined();

      const ws = path.join(tmpDir, "blend-ws");
      await mkdir(path.join(ws, "assets"), { recursive: true });
      await writeFile(path.join(ws, "assets", "ship.blend"), "BLENDER-v403", "utf8");

      const conv = await convertBlendToGlb({
        workspaceDir: ws,
        inputRelPath: "assets/ship.blend",
        outputRelPath: "assets/ship.glb",
        spawnSpec: { command: process.execPath, args: [fakeBlenderScript] },
        env: { FAKE_BLENDER_VER: "Blender 4.3.2", FAKE_GLB_B64: glbB64 },
      });
      expect(conv.ok).toBe(true);
      expect(conv.blenderVersion).toBe("4.3.2");
      expect(conv.inspection.triangleCount).toBe(6);
      expect((await readFile(path.join(ws, "assets", "ship.glb"))).byteLength).toBeGreaterThan(64);

      const prior = await readFile(path.join(ws, "assets", "ship.glb"));
      await expect(convertBlendToGlb({
        workspaceDir: ws,
        inputRelPath: "assets/ship.blend",
        outputRelPath: "assets/ship.glb",
        spawnSpec: { command: process.execPath, args: [fakeBlenderScript] },
        env: { FAKE_GLB_B64: buildMinimalValidGlb({ externalUri: "external.bin" }).toString("base64") },
      })).rejects.toThrow(/self-contained GLB/);
      expect(await readFile(path.join(ws, "assets", "ship.glb"))).toEqual(prior);
      expect((await readdir(path.join(ws, "assets"))).sort()).toEqual(["ship.blend", "ship.glb"]);

      // Unified host tools in Plan Mode: inspect_glb & blender_status allowed, blend_to_glb strictly blocked!
      const ops = createRestrictedWorkspaceOps(ws);
      const planInspect = await executeUnifiedHostTool(
        { workspaceDir: ws, ops, mode: "plan" },
        "pressmake_inspect_glb",
        { path: "assets/ship.glb" },
      );
      expect(planInspect.ok).toBe(true);
      expect(planInspect.text).toContain('"triangleCount": 6');

      const planBlocked = await executeUnifiedHostTool(
        { workspaceDir: ws, ops, mode: "plan" },
        "pressmake_blend_to_glb",
        { inputPath: "assets/ship.blend", outputPath: "assets/ship2.glb" },
      );
      expect(planBlocked.ok).toBe(false);
      expect(planBlocked.text).toMatch(/blocked in Plan Mode/i);
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }
  });

  it("enforces shared GLB framing, embedded ranges, UTF-8 padding and chunk limits", async () => {
    const file = path.join(tmpDir, "fixture.glb");
    const gltf = { asset: { version: "2.0" }, buffers: [{ byteLength: 3 }] };
    const bin = glbChunk(0x004e4942, Buffer.alloc(4));
    const extension = glbChunk(0x12345678, Buffer.alloc(0));
    const valid = glbWithChunks(gltf, [bin, extension]);
    await writeFile(file, valid);
    expect(await inspectGlbFile(file)).toEqual(inspectGlbBuffer(valid));
    const nullPadding = glbWithChunks(gltf, [bin]);
    nullPadding[19 + nullPadding.readUInt32LE(12)] = 0;
    const cases = [
      [glbWithChunks(gltf, [bin, glbChunk(0x4e4f534a, Buffer.from("{}  "))]), /multiple JSON/],
      [glbWithChunks(gltf, [extension, bin]), /second chunk/],
      [nullPadding, /NUL/],
      [glbWithChunks(gltf), /embedded GLB BIN/],
      [glbWithChunks({ ...gltf, buffers: [{ byteLength: 5 }] }, [bin]), /embedded GLB BIN/],
      [glbWithChunks({ ...gltf, buffers: [{ byteLength: 3 }, { byteLength: 1 }] }, [bin]), /embedded GLB BIN/],
      [glbWithChunks({ ...gltf, bufferViews: [{ buffer: 0, byteOffset: 2, byteLength: 2 }] }, [bin]), /exceeds/],
      [glbWithChunks({ ...gltf, bufferViews: [{ buffer: 1, byteLength: 2 }] }, [bin]), /exceeds/],
      [glbWithChunks(gltf, [bin, ...Array(31).fill(extension)]), /exceeds 32 chunks/],
    ] as const;
    for (const [bytes, error] of cases) {
      expect(() => inspectGlbBuffer(bytes)).toThrow(error);
      await writeFile(file, bytes);
      await expect(inspectGlbFile(file)).rejects.toThrow(error);
    }
    const abort = new AbortController();
    abort.abort();
    expect(() => inspectGlbBuffer(valid, { signal: abort.signal })).toThrow(/abort/i);
    await expect(inspectGlbFile(file, { signal: abort.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it.skipIf(process.platform === "win32")("skips old PATH candidates but retains their discovery diagnostics", async () => {
    const dirs = [path.join(tmpDir, "old"), path.join(tmpDir, "new")];
    for (const [i, dir] of dirs.entries()) {
      await mkdir(dir);
      await writeFile(path.join(dir, "blender"), `#!/bin/sh\nprintf 'Blender ${i ? "4.3.2" : "3.6.5"}\\n'\n`, { mode: 0o755 });
    }
    const found = await discoverBlenderCli({ env: { PATH: dirs.join(path.delimiter) } });
    expect(found).toMatchObject({ compatible: true, version: "4.3.2", binaryPath: path.join(dirs[1]!, "blender") });
    expect(found.diagnostic).toMatch(/3\.6\.5.*incompatible/);
  });

  it("aborts discovery and cancels conversion with a child inheriting Blender stdout", async () => {
    const helper = path.join(tmpDir, "wait.mjs");
    const ready = path.join(tmpDir, "ready");
    const outside = path.join(tmpDir, "descendant-wrote");
    await writeFile(helper, `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      if (process.argv.includes("--version") && !process.env.HOLD_VERSION) {
        console.log("Blender 5.2.1");
      } else {
        spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'wrote'), 1500)", process.env.PM_TEST_OUTSIDE], { stdio: "inherit", windowsHide: true });
        if (process.env.PM_GLB_OUT) writeFileSync(process.env.PM_GLB_OUT, "partial");
        writeFileSync(process.env.PM_TEST_READY, "ready");
        setInterval(() => {}, 1000);
      }
    `);
    const spawnSpec = { command: process.execPath, args: [helper] };
    const env = { PM_TEST_READY: ready, PM_TEST_OUTSIDE: outside, ...(process.platform === "win32" ? { ELECTRON_RUN_AS_NODE: "1" } : {}) };
    const discoveryAbort = new AbortController();
    const discovery = discoverBlenderCli({ spawnSpec, env: { ...env, HOLD_VERSION: "1" }, signal: discoveryAbort.signal });
    const discoveryRejected = expect(discovery).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(readFile(ready, "utf8")).resolves.toBe("ready"));
    discoveryAbort.abort();
    await discoveryRejected;
    await rm(ready);

    await writeFile(path.join(tmpDir, "ship.blend"), "");
    await writeFile(path.join(tmpDir, "ship.glb"), "previous");
    const conversionAbort = new AbortController();
    const conversion = convertBlendToGlb({
      workspaceDir: tmpDir, inputRelPath: "ship.blend", outputRelPath: "ship.glb",
      spawnSpec, env, signal: conversionAbort.signal,
    });
    const conversionRejected = expect(conversion).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(readFile(ready, "utf8")).resolves.toBe("ready"));
    conversionAbort.abort();
    await conversionRejected;
    expect(await readFile(path.join(tmpDir, "ship.glb"), "utf8")).toBe("previous");
    expect((await readdir(tmpDir)).some((name) => name.startsWith(".pm-glb-"))).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1600));
    await expect(readFile(outside)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preflights legacy and Blender 5 blend block headers without loading linked files", async () => {
    const legacy = Buffer.from("BLENDER-v403");
    const modern = Buffer.from("BLENDER17-01v0501");
    const legacyBlock = Buffer.alloc(24);
    const modernBlock = Buffer.alloc(32);
    legacyBlock.write("DATA", 0);
    legacyBlock.writeInt32LE(4, 4);
    modernBlock.write("DATA", 0);
    modernBlock.writeBigInt64LE(4n, 16);
    const file = path.join(tmpDir, "standalone.blend");
    const end = Buffer.from("ENDB");
    for (const [header, block] of [[legacy, legacyBlock], [modern, modernBlock]] as const) {
      for (const compress of [(bytes: Buffer) => bytes, gzipSync, zstdCompressSync]) {
        const data = Buffer.concat([header, block, Buffer.from("LI\0\0"), end]);
        await writeFile(file, compress(data));
        await expect(assertBlendHasNoLinkedLibraries(file)).resolves.toBeUndefined();
        await writeFile(file, compress(Buffer.concat([header, Buffer.from("LI\0\0"), end])));
        await expect(assertBlendHasNoLinkedLibraries(file)).rejects.toThrow(/cannot verify linked libraries/);
      }
    }
  });

  it("converts an actual standalone blend and refuses out-of-workspace images and linked libraries with installed Blender", async (context) => {
    const blender = await discoverBlenderCli();
    if (!blender.compatible || !blender.realPath) context.skip(blender.diagnostic ?? "Blender is unavailable");
    const ws = path.join(tmpDir, "workspace");
    await mkdir(ws);
    const fixture = [
      "import bpy, os",
      "ws, outer = os.environ['PM_TEST_WS'], os.environ['PM_TEST_OUTER']",
      "outside_library = os.path.join(outer, 'outside.blend')",
      "bpy.ops.wm.save_as_mainfile(filepath=outside_library)",
      "bpy.ops.wm.save_as_mainfile(filepath=os.path.join(ws, 'standalone.blend'), compress=True)",
      "bpy.ops.wm.save_as_mainfile(filepath=os.path.join(ws, 'library.blend'))",
      "bpy.ops.wm.read_factory_settings(use_empty=False)",
      "with bpy.data.libraries.load(os.path.join(ws, 'library.blend'), link=True, relative=True) as (src, dst):",
      "    dst.objects = ['Cube']",
      "bpy.context.collection.objects.link(dst.objects[0])",
      "bpy.ops.wm.save_as_mainfile(filepath=os.path.join(ws, 'inside-library.blend'))",
      "bpy.ops.wm.read_factory_settings(use_empty=False)",
      "with bpy.data.libraries.load(outside_library, link=True) as (src, dst):",
      "    dst.objects = ['Cube']",
      "bpy.context.collection.objects.link(dst.objects[0])",
      "bpy.ops.wm.save_as_mainfile(filepath=os.path.join(ws, 'outside-library.blend'))",
      "bpy.ops.wm.read_factory_settings(use_empty=False)",
      "picture = bpy.data.images.new('External test image', width=8, height=8)",
      "picture.filepath_raw = os.path.join(outer, 'outside.png')",
      "picture.file_format = 'PNG'",
      "picture.save()",
      "image = bpy.data.images.load(picture.filepath_raw)",
      "image.use_fake_user = True",
      "bpy.ops.wm.save_as_mainfile(filepath=os.path.join(ws, 'outside-image.blend'))",
      "image.pack()",
      "bpy.ops.wm.save_as_mainfile(filepath=os.path.join(ws, 'packed-image.blend'))",
    ].join("\n");
    await promisify(execFile)(blender.realPath!, [
      "--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1", "--python-expr", fixture,
    ], {
      cwd: ws, timeout: 30_000,
      env: buildBlenderChildEnv({ PM_TEST_WS: ws, PM_TEST_OUTER: tmpDir }),
    });
    const convert = (name: string) => convertBlendToGlb({
      workspaceDir: ws, inputRelPath: `${name}.blend`, outputRelPath: `${name}.glb`, configuredBlenderPath: blender.realPath!,
    });
    await expect(convert("standalone")).resolves.toMatchObject({
      blenderVersion: blender.version, inspection: { valid: true, selfContained: true, meshCount: 1 },
    });
    await expect(convert("packed-image")).resolves.toMatchObject({ inspection: { valid: true, selfContained: true } });
    const version = parseBlenderVersionOutput(`Blender ${blender.version}`)!;
    const canInspectLinks = version.major > 5 || (version.major === 5 && version.minor >= 2);
    await expect(convert("outside-library")).rejects.toThrow(canInspectLinks ? /External Blender library outside candidate workspace/ : /cannot verify linked libraries/);
    if (canInspectLinks) {
      await expect(convert("inside-library")).resolves.toMatchObject({ inspection: { valid: true, selfContained: true } });
    }
    await expect(convert("outside-image")).rejects.toThrow(/External Blender image outside candidate workspace/);
    expect((await readdir(ws)).filter((name) => /^(\.pm-glb-|outside-.*\.glb$)/.test(name))).toEqual([]);
  }, 60_000);
});
