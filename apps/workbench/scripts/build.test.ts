import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";

const exec = promisify(execFile);
const script = fileURLToPath(new URL("./build.mjs", import.meta.url));
let outDir: string;

beforeEach(async () => { outDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-workbench-build-")); });
afterEach(async () => { await rm(outDir, { recursive: true, force: true }); });

it("builds production Workbench without sourcemaps, removes prior dev maps, and keeps Three.js lazy", async () => {
  await writeFile(path.join(outDir, "app.js.map"), "stale dev map");
  await writeFile(path.join(outDir, "glb-webgl.js.map"), "stale webgl dev map");
  await exec(process.execPath, [script, "--outdir", outDir]);

  expect((await readdir(outDir)).sort()).toEqual(["app.js", "glb-webgl.js", "index.html", "media", "styles.css"]);
  expect((await readdir(path.join(outDir, "media"))).sort()).toContain("home-hero-cove.jpg");
  const appBundle = await readFile(path.join(outDir, "app.js"), "utf8");
  const webglBundle = await readFile(path.join(outDir, "glb-webgl.js"), "utf8");

  expect(appBundle).not.toContain("sourceMappingURL=");
  expect(webglBundle).not.toContain("sourceMappingURL=");
  expect(appBundle).not.toContain("GLTFLoader");
  expect(appBundle).not.toContain("RoomEnvironment");
  expect(webglBundle).toContain("__PRESSMAKE_GLB_WEBGL__");
});

it("builds the dev Workbench with linked external sourcemaps for both bundles", async () => {
  await exec(process.execPath, [script, "--sourcemap", "--outdir", outDir]);

  expect(await readFile(path.join(outDir, "app.js"), "utf8")).toContain("//# sourceMappingURL=app.js.map");
  expect(await readFile(path.join(outDir, "glb-webgl.js"), "utf8")).toContain("//# sourceMappingURL=glb-webgl.js.map");

  const appMap = JSON.parse(await readFile(path.join(outDir, "app.js.map"), "utf8")) as {
    version: number;
    sources: string[];
  };
  expect(appMap.version).toBe(3);
  expect(appMap.sources.some((source) => /(?:^|[\\/])src[\\/]main\.ts$/.test(source))).toBe(true);

  const webglMap = JSON.parse(await readFile(path.join(outDir, "glb-webgl.js.map"), "utf8")) as {
    version: number;
    sources: string[];
  };
  expect(webglMap.version).toBe(3);
  expect(webglMap.sources.some((source) => /(?:^|[\\/])src[\\/]glb-webgl\.ts$/.test(source))).toBe(true);
});
