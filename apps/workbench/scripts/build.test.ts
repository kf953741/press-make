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

it("builds production Workbench without a sourcemap and removes a prior dev map", async () => {
  await writeFile(path.join(outDir, "app.js.map"), "stale dev map");
  await exec(process.execPath, [script, "--outdir", outDir]);

  expect((await readdir(outDir)).sort()).toEqual(["app.js", "index.html", "styles.css"]);
  expect(await readFile(path.join(outDir, "app.js"), "utf8")).not.toContain("sourceMappingURL=");
});

it("builds the dev Workbench with a linked external sourcemap", async () => {
  await exec(process.execPath, [script, "--sourcemap", "--outdir", outDir]);

  expect(await readFile(path.join(outDir, "app.js"), "utf8")).toContain("//# sourceMappingURL=app.js.map");
  const map = JSON.parse(await readFile(path.join(outDir, "app.js.map"), "utf8")) as {
    version: number;
    sources: string[];
  };
  expect(map.version).toBe(3);
  expect(map.sources.some((source) => /(?:^|[\\/])src[\\/]main\.ts$/.test(source))).toBe(true);
});
