import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { assembleHtmlEntry, assertBuiltWorkbenchAssets, watchPartialsTree } from "./build.mjs";

const exec = promisify(execFile);
const script = fileURLToPath(new URL("./build.mjs", import.meta.url));
let outDir: string;

beforeEach(async () => { outDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-workbench-build-")); });
afterEach(async () => { await rm(outDir, { recursive: true, force: true }); });

it("builds production Workbench without sourcemaps, removes prior dev maps, and keeps Three.js lazy", async () => {
  await writeFile(path.join(outDir, "app.js.map"), "stale dev map");
  await writeFile(path.join(outDir, "glb-webgl.js.map"), "stale webgl dev map");
  await writeFile(path.join(outDir, "vfx-webgl.js.map"), "stale vfx dev map");
  await exec(process.execPath, [script, "--outdir", outDir]);

  expect((await readdir(outDir)).sort()).toEqual(["app.js", "cloud-community", "cloud-publish", "creator-craft", "glb-webgl.js", "index.html", "live-growth", "media", "model-switcher", "rail-templates-craft", "session", "slot-adoption", "studio-ux", "styles", "styles.css", "version-history", "vfx-webgl.js", "workshop"]);
  const mediaFiles = (await readdir(path.join(outDir, "media"))).sort();
  expect(mediaFiles).toContain("home-hero-cove.jpg");
  for (const cover of [
    "art-style-sunlit-craft-ceramic.webp",
    "art-style-kinetic-arcade-coastal.webp",
    "art-style-tactile-clockwork-diorama.webp",
    "art-style-atmospheric-twilight-noir.webp",
    "tpl-alpine-drift.webp",
    "tpl-harbor-post-pilot.webp",
    "tpl-forward-plus-3d.webp",
    "tpl-gate-rush.webp",
    "tpl-lantern-hopper.webp",
    "tpl-pixel-dash.webp",
    "tpl-puzzle-room-3d.webp",
    "tpl-reedlight-post.webp",
    "tpl-toy-warehouse-night-race.webp",
    "tpl-unbound-nightline.webp",
  ]) {
    expect(mediaFiles).toContain(cover);
  }
  for (const removed of [
    "tpl-sunlit-cove.png",
    "tpl-neon-survivor.png",
    "tpl-cozy-garden.webp",
    "tpl-skyward-drift.webp",
    "tpl-voxel-arena.png",
    "tpl-sand-kite-rescue.webp",
  ]) {
    expect(mediaFiles).not.toContain(removed);
  }
  expect((await readdir(path.join(outDir, "session"))).sort()).toContain("object-inspector.css");
  expect((await readdir(path.join(outDir, "studio-ux"))).sort()).toContain("studio-ux.css");
  expect((await readdir(path.join(outDir, "cloud-publish"))).sort()).toContain("cloud-publish.css");
  expect((await readdir(path.join(outDir, "cloud-community"))).sort()).toContain("cloud-community.css");
  expect((await readdir(path.join(outDir, "version-history"))).sort()).toContain("version-history-ux.css");
  expect((await readdir(path.join(outDir, "model-switcher"))).sort()).toContain("model-switcher.css");
  expect((await readdir(path.join(outDir, "rail-templates-craft"))).sort()).toContain("rail-templates-craft.css");
  expect((await readdir(path.join(outDir, "creator-craft"))).sort()).toContain("creator-craft.css");
  expect((await readdir(path.join(outDir, "slot-adoption"))).sort()).toContain("slot-adoption.css");
  expect((await readdir(path.join(outDir, "workshop"))).sort()).toContain("workshop-3d.css");
  expect((await readdir(path.join(outDir, "workshop"))).sort()).toContain("vfx-workshop.css");
  expect((await readdir(path.join(outDir, "workshop"))).sort()).toContain("ui-skin-workshop.css");
  expect((await readdir(path.join(outDir, "live-growth"))).sort()).toContain("live-growth.css");
  expect((await readdir(path.join(outDir, "styles"))).sort()).toContain("home-lobby.css");
  const builtIndexHtml = await readFile(path.join(outDir, "index.html"), "utf8");
  expect(builtIndexHtml).toContain("./live-growth/live-growth.css");
  expect(builtIndexHtml).toContain("./workshop/vfx-workshop.css");
  expect(builtIndexHtml).toContain("./styles/home-lobby.css");
  expect(builtIndexHtml).toContain('data-surface="home"');
  const stylesheetLinks = [...builtIndexHtml.matchAll(/<link\s+rel="stylesheet"\s+href="([^"]+)"\s*\/>/g)].map((m) => m[1]);
  expect(stylesheetLinks.at(-1)).toBe("./styles/home-lobby.css");
  const appBundle = await readFile(path.join(outDir, "app.js"), "utf8");
  const webglBundle = await readFile(path.join(outDir, "glb-webgl.js"), "utf8");
  const vfxWebglBundle = await readFile(path.join(outDir, "vfx-webgl.js"), "utf8");

  expect(appBundle).not.toContain("sourceMappingURL=");
  expect(webglBundle).not.toContain("sourceMappingURL=");
  expect(vfxWebglBundle).not.toContain("sourceMappingURL=");
  expect(appBundle).not.toContain("GLTFLoader");
  expect(appBundle).not.toContain("RoomEnvironment");
  expect(appBundle).not.toContain("DracoDecoderModule");
  expect(appBundle).not.toContain("draco_decoder");
  expect(appBundle).not.toContain("PressMakeVfxLabRoot");
  expect(appBundle).not.toContain("VFX recipe must be a JSON object.");
  expect(webglBundle).toContain("__PRESSMAKE_GLB_WEBGL__");
  expect(vfxWebglBundle).toContain("__PRESSMAKE_VFX_WEBGL__");
  expect(vfxWebglBundle).toContain("PressMakeVfxLabRoot");
  expect(vfxWebglBundle).toContain("VFX recipe must be a JSON object.");
  expect(webglBundle).toContain("DracoDecoderModule");
  expect(webglBundle).not.toMatch(/require\s*\(\s*["'](?:fs|path)["']\s*\)/);
  expect(webglBundle).not.toContain("DRACOWorker");
  expect((await readdir(outDir)).some((name) => name.endsWith(".wasm"))).toBe(false);
  await assertBuiltWorkbenchAssets(outDir);
  await rm(path.join(outDir, "vfx-webgl.js"));
  await expect(assertBuiltWorkbenchAssets(outDir)).rejects.toThrow(/vfx-webgl\.js/);
  await writeFile(path.join(outDir, "vfx-webgl.js"), vfxWebglBundle);
  const pixelDashCoverBuf = await readFile(path.join(outDir, "media", "tpl-pixel-dash.webp"));
  await rm(path.join(outDir, "media", "tpl-pixel-dash.webp"));
  await expect(assertBuiltWorkbenchAssets(outDir)).rejects.toThrow(/tpl-pixel-dash\.webp/);
  await writeFile(path.join(outDir, "media", "tpl-pixel-dash.webp"), pixelDashCoverBuf);
  const harborCoverBuf = await readFile(path.join(outDir, "media", "tpl-harbor-post-pilot.webp"));
  await rm(path.join(outDir, "media", "tpl-harbor-post-pilot.webp"));
  await expect(assertBuiltWorkbenchAssets(outDir)).rejects.toThrow(/tpl-harbor-post-pilot\.webp/);
  await writeFile(path.join(outDir, "media", "tpl-harbor-post-pilot.webp"), harborCoverBuf);
  const artThumbBuf = await readFile(path.join(outDir, "media", "art-style-sunlit-craft-ceramic.webp"));
  await rm(path.join(outDir, "media", "art-style-sunlit-craft-ceramic.webp"));
  await expect(assertBuiltWorkbenchAssets(outDir)).rejects.toThrow(/art-style-sunlit-craft-ceramic\.webp/);
  await writeFile(path.join(outDir, "media", "art-style-sunlit-craft-ceramic.webp"), artThumbBuf);
  const homeLobbyCss = await readFile(path.join(outDir, "styles", "home-lobby.css"));
  await rm(path.join(outDir, "styles", "home-lobby.css"));
  await expect(assertBuiltWorkbenchAssets(outDir)).rejects.toThrow(/home-lobby\.css/);
  await writeFile(path.join(outDir, "styles", "home-lobby.css"), homeLobbyCss);
  await rm(path.join(outDir, "live-growth", "live-growth.css"));
  await expect(assertBuiltWorkbenchAssets(outDir)).rejects.toThrow(/live-growth\.css/);
  await rm(path.join(outDir, "workshop", "vfx-workshop.css"));
  await expect(assertBuiltWorkbenchAssets(outDir)).rejects.toThrow(/vfx-workshop\.css/);
  await rm(path.join(outDir, "workshop", "workshop-3d.css"));
  await expect(assertBuiltWorkbenchAssets(outDir)).rejects.toThrow(/workshop-3d\.css/);
  await rm(path.join(outDir, "slot-adoption", "slot-adoption.css"));
  await expect(assertBuiltWorkbenchAssets(outDir)).rejects.toThrow(/slot-adoption\.css/);
  await rm(path.join(outDir, "creator-craft", "creator-craft.css"));
  await expect(assertBuiltWorkbenchAssets(outDir)).rejects.toThrow(/creator-craft\.css/);
});

it("builds the dev Workbench with linked external sourcemaps for its three bundles", async () => {
  await exec(process.execPath, [script, "--sourcemap", "--outdir", outDir]);

  expect(await readFile(path.join(outDir, "app.js"), "utf8")).toContain("//# sourceMappingURL=app.js.map");
  expect(await readFile(path.join(outDir, "glb-webgl.js"), "utf8")).toContain("//# sourceMappingURL=glb-webgl.js.map");
  expect(await readFile(path.join(outDir, "vfx-webgl.js"), "utf8")).toContain("//# sourceMappingURL=vfx-webgl.js.map");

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

it("assembles nested HTML partials recursively while preserving indentation", async () => {
  const rootDir = path.join(outDir, "site");
  const nestedDir = path.join(rootDir, "partials", "modals", "deep");
  await mkdir(nestedDir, { recursive: true });
  await writeFile(
    path.join(rootDir, "index.html"),
    [
      "<html>",
      "  <body>",
      "    <!-- @include partials/modals/shell.html -->",
      "  </body>",
      "</html>",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(rootDir, "partials", "modals", "shell.html"),
    [
      '<section id="modal-shell">',
      "  <!-- @include ./deep/badge.html -->",
      "</section>",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(nestedDir, "badge.html"),
    '<span id="nested-badge">Ready</span>\n',
    "utf8",
  );

  const html = assembleHtmlEntry(path.join(rootDir, "index.html"), { rootDir });
  expect(html).not.toContain("@include");
  expect(html).toContain('    <section id="modal-shell">');
  expect(html).toContain('      <span id="nested-badge">Ready</span>');
  expect(html).toContain("    </section>");
});

it("rejects lexical traversal, symlink escapes (file, directory, entry), and circular includes", async () => {
  const rootDir = path.join(outDir, "root");
  const outsideDir = path.join(outDir, "outside");
  const partialsDir = path.join(rootDir, "partials");
  await mkdir(partialsDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(path.join(outsideDir, "secret.html"), "<p>TOP SECRET</p>\n", "utf8");

  // 1. Lexical traversal outside rootDir
  await writeFile(
    path.join(rootDir, "index-lexical.html"),
    "<div><!-- @include ../outside/secret.html --></div>\n",
    "utf8",
  );
  expect(() =>
    assembleHtmlEntry(path.join(rootDir, "index-lexical.html"), { rootDir }),
  ).toThrow(/escapes root directory/);

  // 2. File symlink inside partials/ pointing outside rootDir
  await symlink(path.join(outsideDir, "secret.html"), path.join(partialsDir, "evil-file.html"));
  await writeFile(
    path.join(rootDir, "index-file-symlink.html"),
    "<div><!-- @include partials/evil-file.html --></div>\n",
    "utf8",
  );
  expect(() =>
    assembleHtmlEntry(path.join(rootDir, "index-file-symlink.html"), { rootDir }),
  ).toThrow(/symlink escapes root directory/);

  // 3. Directory symlink inside partials/ pointing outside rootDir
  await symlink(outsideDir, path.join(partialsDir, "evil-dir"));
  await writeFile(
    path.join(rootDir, "index-dir-symlink.html"),
    "<div><!-- @include partials/evil-dir/secret.html --></div>\n",
    "utf8",
  );
  expect(() =>
    assembleHtmlEntry(path.join(rootDir, "index-dir-symlink.html"), { rootDir }),
  ).toThrow(/symlink escapes root directory/);

  // 4. Entry file itself is a symlink escaping rootDir
  await symlink(path.join(outsideDir, "secret.html"), path.join(rootDir, "entry-link.html"));
  expect(() =>
    assembleHtmlEntry(path.join(rootDir, "entry-link.html"), { rootDir }),
  ).toThrow(/symlink escapes root directory/);

  // 5. Circular include via internal symlink inside rootDir
  await writeFile(
    path.join(partialsDir, "cycle-a.html"),
    "<!-- @include ./cycle-link.html -->\n",
    "utf8",
  );
  await symlink(path.join(partialsDir, "cycle-a.html"), path.join(partialsDir, "cycle-link.html"));
  await writeFile(
    path.join(rootDir, "index-cycle.html"),
    "<!-- @include partials/cycle-a.html -->\n",
    "utf8",
  );
  expect(() =>
    assembleHtmlEntry(path.join(rootDir, "index-cycle.html"), { rootDir }),
  ).toThrow(/Circular HTML @include/);
});

it("watches src/partials recursively and gracefully falls back to per-directory watchers when recursive watch is unavailable", async () => {
  const partialsRoot = path.join(outDir, "partials");
  const nestedSub = path.join(partialsRoot, "modals", "nested");
  await mkdir(nestedSub, { recursive: true });
  await writeFile(path.join(nestedSub, "card.html"), "<div>card</div>\n", "utf8");

  // 1. Recursive mode passes { recursive: true }, notifies on nested .html changes, ignores non-.html
  const recursiveChanges: Array<string | null> = [];
  let recursiveListener: ((event: string, filename: string | null) => void) | undefined;
  const recursiveClose = vi.fn();
  const watchRecursiveMock = vi.fn((_dir: string, opts: unknown, cb: (event: string, filename: string | null) => void) => {
    expect(opts).toEqual({ recursive: true });
    recursiveListener = cb;
    return { on: vi.fn(), close: recursiveClose };
  });

  const handleRecursive = watchPartialsTree(partialsRoot, (name) => recursiveChanges.push(name), {
    watchFn: watchRecursiveMock as never,
  });
  expect(handleRecursive?.mode).toBe("recursive");
  recursiveListener?.("change", "modals/nested/card.html");
  recursiveListener?.("change", "modals/nested/.DS_Store");
  expect(recursiveChanges).toEqual(["modals/nested/card.html"]);
  handleRecursive?.close();
  expect(recursiveClose).toHaveBeenCalledTimes(1);

  // 2. Fallback mode when recursive watch throws ERR_FEATURE_UNAVAILABLE_ON_PLATFORM
  const fallbackChanges: Array<string | null> = [];
  const watchedDirs = new Map<string, { cb: (event: string, filename: string | null) => void; close: ReturnType<typeof vi.fn> }>();
  const watchFallbackMock = vi.fn(
    (
      dir: string,
      optsOrCb: { recursive?: boolean } | ((event: string, filename: string | null) => void),
      maybeCb?: (event: string, filename: string | null) => void,
    ) => {
      if (typeof optsOrCb === "object" && optsOrCb?.recursive) {
        const err = new Error("recursive watch unsupported") as Error & { code: string };
        err.code = "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM";
        throw err;
      }
      const cb = (typeof optsOrCb === "function" ? optsOrCb : maybeCb)!;
      const close = vi.fn();
      watchedDirs.set(dir, { cb, close });
      return { on: vi.fn(), close };
    },
  );

  const handleFallback = watchPartialsTree(partialsRoot, (name) => fallbackChanges.push(name), {
    watchFn: watchFallbackMock as never,
  });
  expect(handleFallback?.mode).toBe("fallback");
  expect(watchedDirs.has(partialsRoot)).toBe(true);
  expect(watchedDirs.has(path.join(partialsRoot, "modals"))).toBe(true);
  expect(watchedDirs.has(nestedSub)).toBe(true);

  watchedDirs.get(nestedSub)!.cb("change", "card.html");
  watchedDirs.get(nestedSub)!.cb("change", "notes.txt");
  expect(fallbackChanges).toEqual(["card.html"]);

  handleFallback?.close();
  for (const entry of watchedDirs.values()) {
    expect(entry.close).toHaveBeenCalledTimes(1);
  }
});
