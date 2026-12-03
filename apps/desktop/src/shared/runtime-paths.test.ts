import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CreateManagedProjectRequestSchema,
  StartDesktopPreviewRequestSchema,
  WORKBENCH_ORIGIN,
} from "./ipc-contract.js";
import {
  resolveBundledArtKitDir,
  resolveBundledKitbashScript,
  resolveDesktopRuntimePaths,
} from "./runtime-paths.js";

describe("@pressmake/desktop shared runtime paths & IPC schemas", () => {
  it("resolves monorepo dev paths and packaged extraResources paths cleanly", () => {
    const devPaths = resolveDesktopRuntimePaths({ isPackaged: false });
    expect(devPaths.isPackaged).toBe(false);
    expect(devPaths.preloadPath).toMatch(/dist[\\/]preload[\\/]index\.cjs$/);
    expect(devPaths.workerEntryPath).toMatch(/dist[\\/]worker[\\/]studio-worker\.js$/);
    expect(devPaths.engineOptions.templatesDir).toMatch(/packages[\\/]engines[\\/]phaser-2d[\\/]templates$/);
    expect(devPaths.studioSkillsDir).toMatch(/packages[\\/]agent[\\/]skills$/);
    expect(devPaths.artKitDir).toMatch(/packages[\\/]core[\\/]assets[\\/]art-kit$/);
    expect(devPaths.kitbashScriptPath).toMatch(/packages[\\/]core[\\/]scripts[\\/]kitbash[\\/]build_kitbash\.py$/);
    expect(resolveBundledArtKitDir({ isPackaged: false })).toBe(devPaths.artKitDir);
    expect(resolveBundledKitbashScript({ isPackaged: false })).toBe(devPaths.kitbashScriptPath);

    const fakeAppRoot = path.resolve("/opt/pressmake/resources/app.asar");
    const fakeMainUrl = pathToFileURL(path.join(fakeAppRoot, "dist", "main.mjs")).href;
    const packagedPaths = resolveDesktopRuntimePaths({
      moduleUrl: fakeMainUrl,
      isPackaged: true,
      resourcesPath: path.resolve("/opt/pressmake/resources"),
    });
    expect(packagedPaths.isPackaged).toBe(true);
    expect(packagedPaths.mcpCliPath).toBeUndefined();
    expect(resolveDesktopRuntimePaths({ isPackaged: true, moduleUrl: fakeMainUrl }).mcpCliPath).toBeUndefined();
    expect(packagedPaths.preloadPath).toMatch(/dist[\\/]preload\.cjs$/);
    expect(packagedPaths.workerEntryPath).toMatch(/pressmake-runtime[\\/]worker[\\/]studio-worker\.mjs$/);
    expect(packagedPaths.engineOptions.templatesDir).toMatch(/pressmake-runtime[\\/]templates$/);
    expect(packagedPaths.engineOptions.nodeModulesDir).toMatch(/pressmake-runtime[\\/]engine-libs$/);
    expect(packagedPaths.studioSkillsDir).toMatch(/pressmake-runtime[\\/]studio-skills$/);
    expect(packagedPaths.artKitDir).toMatch(/pressmake-runtime[\\/]art-kit$/);
    expect(packagedPaths.kitbashScriptPath).toMatch(/pressmake-runtime[\\/]kitbash[\\/]build_kitbash\.py$/);
    expect(
      resolveBundledArtKitDir({
        moduleUrl: fakeMainUrl,
        isPackaged: true,
        resourcesPath: path.resolve("/opt/pressmake/resources"),
      }),
    ).toBe(packagedPaths.artKitDir);
    expect(
      resolveBundledKitbashScript({
        moduleUrl: fakeMainUrl,
        isPackaged: true,
        resourcesPath: path.resolve("/opt/pressmake/resources"),
      }),
    ).toBe(packagedPaths.kitbashScriptPath);
  });

  it("enforces strict desktop IPC schemas and exact workbench origin", () => {
    expect(WORKBENCH_ORIGIN).toBe("pressmake://workbench");
    expect(CreateManagedProjectRequestSchema.parse({})).toEqual({
      name: "Sunlit Cove",
      autoBootstrapV1: false,
    });
    expect(CreateManagedProjectRequestSchema.parse({ skeletonId: "sunlit-cove" })).toEqual({
      name: "Sunlit Cove",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    expect(() =>
      CreateManagedProjectRequestSchema.parse({ name: "Ok", unknownField: 123 }),
    ).toThrow();
    expect(() =>
      StartDesktopPreviewRequestSchema.parse({ frameAncestorsOrigin: "https://evil.example" }),
    ).toThrow();
  });
});
