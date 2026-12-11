import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { stagePhaserPackage } from "./stage-app.mjs";

it("excludes optional Spine runtimes from public packages and retains built-in Phaser code", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-public-phaser-"));
  const source = path.join(root, "source");
  const publicPayload = path.join(root, "public");
  const developmentPayload = path.join(root, "development");
  const commonFiles = ["LICENSE.md", "package.json", "dist/phaser.js", "plugins/camera3d/camera.js"];
  const restrictedFiles = ["plugins/spine/SpinePlugin.js", "plugins/spine4.1/src/runtimes/spine-webgl.js"];
  try {
    for (const file of [...commonFiles, ...restrictedFiles]) {
      const destination = path.join(source, file);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, file);
    }
    await stagePhaserPackage(source, publicPayload, { publicDistribution: true });
    await stagePhaserPackage(source, developmentPayload);
    for (const file of commonFiles) {
      await expect(readFile(path.join(publicPayload, file), "utf8")).resolves.toBe(file);
    }
    for (const file of restrictedFiles) {
      await expect(readFile(path.join(publicPayload, file), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(path.join(developmentPayload, file), "utf8")).resolves.toBe(file);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
