import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  process.exit(0);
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
});
