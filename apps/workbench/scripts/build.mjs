import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, watch as watchDirectory } from "node:fs";
import { copyFile, cp, lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build, context } from "esbuild";

const scriptPath = fileURLToPath(import.meta.url);
const pkgDir = path.resolve(path.dirname(scriptPath), "..");
const srcDir = path.join(pkgDir, "src");
const partialsDir = path.join(srcDir, "partials");
const craftCoversSrc = path.join(srcDir, "rail-templates-craft", "covers");
const distDir = path.join(pkgDir, "dist");
const staticFiles = [
  "index.html",
  "styles.css",
  "session/object-inspector.css",
  "studio-ux/studio-ux.css",
  "cloud-publish/cloud-publish.css",
  "cloud-community/cloud-community.css",
  "version-history/version-history-ux.css",
  "model-switcher/model-switcher.css",
  "rail-templates-craft/rail-templates-craft.css",
  "creator-craft/creator-craft.css",
  "slot-adoption/slot-adoption.css",
  "workshop/workshop-3d.css",
  "workshop/vfx-workshop.css",
  "workshop/ui-skin-workshop.css",
  "live-growth/live-growth.css",
  "styles/home-lobby.css",
];
const bundleOutputs = ["app.js", "glb-webgl.js", "vfx-webgl.js"];
const artStyleThumbFiles = [
  "media/art-style-sunlit-craft-ceramic.webp",
  "media/art-style-kinetic-arcade-coastal.webp",
  "media/art-style-tactile-clockwork-diorama.webp",
  "media/art-style-atmospheric-twilight-noir.webp",
];

const INCLUDE_LINE_RE = /^([ \t]*)<!--\s*@include\s+([^>\s]+?)\s*-->[ \t]*$/gm;
const INCLUDE_INLINE_RE = /<!--\s*@include\s+([^>\s]+?)\s*-->/g;
const DRACO_ASSET_RE = /[\\/]draco[\\/]gltf[\\/](?:draco_wasm_wrapper\.js|draco_decoder\.wasm)$/;

function createDracoWrapperPlugin() {
  const require = createRequire(import.meta.url);
  const trustedDir = realpathSync(path.dirname(require.resolve("three/addons/libs/draco/gltf/draco_wasm_wrapper.js")));
  return {
    name: "workbench-draco-wasm-wrapper",
    setup(builder) {
      builder.onLoad({ filter: DRACO_ASSET_RE }, (args) => {
        const file = path.basename(args.path);
        const expected = path.join(trustedDir, file);
        if (path.relative(expected, args.path) !== "") return;
        if (path.relative(expected, realpathSync(expected)) !== "") {
          throw new Error(`Draco asset resolves outside its expected path: ${file}`);
        }
        if (file === "draco_decoder.wasm") return { contents: readFileSync(expected), loader: "binary" };
        const rawSource = readFileSync(expected, "utf8");
        const browserSource = rawSource
          .replace(/\brequire\s*\(\s*["']fs["']\s*\)/g, "void 0")
          .replace(/\brequire\s*\(\s*["']path["']\s*\)/g, "void 0");
        const contents = [
          "const __pmDracoFactory = ((module, exports, define, require, process, __filename, __dirname) => {",
          browserSource,
          "return typeof DracoDecoderModule === 'function' ? DracoDecoderModule : (module.exports && (module.exports.default || module.exports));",
          "})({ exports: {} }, {}, undefined, undefined, undefined, undefined, undefined);",
          "export default __pmDracoFactory;",
          "export { __pmDracoFactory as DracoDecoderModule };",
        ].join("\n");
        return {
          contents,
          loader: "js",
          resolveDir: path.dirname(args.path),
        };
      });
    },
  };
}

function isStrictlyInsideDir(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

export function assembleHtmlEntry(
  entryPath = path.join(srcDir, "index.html"),
  { rootDir = srcDir } = {},
) {
  const resolvedRoot = path.resolve(rootDir);
  if (!existsSync(resolvedRoot)) {
    throw new Error(`HTML root directory not found: ${resolvedRoot}`);
  }
  const realRoot = realpathSync(resolvedRoot);
  const resolvedEntry = path.resolve(entryPath);
  if (!isStrictlyInsideDir(resolvedRoot, resolvedEntry)) {
    throw new Error(`HTML entry escapes root directory: ${entryPath}`);
  }
  if (!existsSync(resolvedEntry)) {
    throw new Error(`HTML partial not found: ${resolvedEntry}`);
  }
  const realEntry = realpathSync(resolvedEntry);
  if (!isStrictlyInsideDir(realRoot, realEntry)) {
    throw new Error(`HTML entry symlink escapes root directory: ${entryPath}`);
  }

  function resolveFile(lexicalPath, realPath, stack) {
    if (stack.has(realPath)) {
      const chain = [...stack, realPath].map((p) => path.relative(realRoot, p)).join(" -> ");
      throw new Error(`Circular HTML @include detected: ${chain}`);
    }
    const nextStack = new Set(stack);
    nextStack.add(realPath);
    const raw = readFileSync(realPath, "utf8");

    const includePartial = (relPath) => {
      const targetPath = path.resolve(path.dirname(lexicalPath), relPath);
      if (!isStrictlyInsideDir(resolvedRoot, targetPath)) {
        throw new Error(`HTML @include escapes root directory: ${relPath}`);
      }
      if (!existsSync(targetPath)) {
        throw new Error(`HTML partial not found: ${targetPath}`);
      }
      const realTargetPath = realpathSync(targetPath);
      if (!isStrictlyInsideDir(realRoot, realTargetPath)) {
        throw new Error(`HTML @include symlink escapes root directory: ${relPath}`);
      }
      return resolveFile(targetPath, realTargetPath, nextStack).replace(/\r?\n$/, "");
    };

    const withLineIncludes = raw.replace(INCLUDE_LINE_RE, (_match, indent, relPath) => {
      const content = includePartial(relPath);
      if (!indent) return content;
      return content
        .split("\n")
        .map((line) => (line.length > 0 ? `${indent}${line}` : line))
        .join("\n");
    });

    return withLineIncludes.replace(INCLUDE_INLINE_RE, (_match, relPath) => includePartial(relPath));
  }

  const output = resolveFile(resolvedEntry, realEntry, new Set());
  if (/<!--\s*@include\b/.test(output)) {
    throw new Error(`Unresolved HTML @include directive remained after assembling ${resolvedEntry}`);
  }
  return output;
}

export { assembleHtmlEntry as renderHtmlEntry };

export function watchPartialsTree(dir, onHtmlChange, { watchFn = watchDirectory } = {}) {
  if (!existsSync(dir)) return null;

  const handleEvent = (event, filename) => {
    const name = typeof filename === "string" ? filename : filename ? String(filename) : "";
    if (name && !name.endsWith(".html") && event !== "rename") return;
    onHtmlChange(name || null);
  };

  try {
    const watcher = watchFn(dir, { recursive: true }, handleEvent);
    watcher.on?.("error", (error) => {
      console.error("[workbench] partials watch stopped:", error);
      watcher.close();
    });
    return {
      mode: "recursive",
      close: () => watcher.close(),
    };
  } catch (error) {
    const code = error && typeof error === "object" ? error.code : undefined;
    if (code && !["ERR_FEATURE_UNAVAILABLE_ON_PLATFORM", "ENOSYS", "EINVAL", "ENOTSUP"].includes(code)) {
      throw error;
    }
  }

  // Graceful fallback on platforms without recursive fs.watch: watch dir and all nested subdirectories.
  const watchers = new Map();
  const realRoot = realpathSync(dir);

  const attachDir = (targetDir) => {
    let realTarget;
    try {
      realTarget = realpathSync(targetDir);
    } catch {
      return;
    }
    if (realTarget !== realRoot && !isStrictlyInsideDir(realRoot, realTarget)) return;
    if (watchers.has(realTarget)) return;

    const onChange = (event, filename) => {
      const name = typeof filename === "string" ? filename : filename ? String(filename) : "";
      if (event === "rename" && name) {
        const changedPath = path.resolve(realTarget, name);
        for (const [watched, nested] of watchers) {
          if (watched === changedPath || isStrictlyInsideDir(changedPath, watched)) {
            nested.close();
            watchers.delete(watched);
          }
        }
        scanTree(path.join(targetDir, name));
      }
      handleEvent(event, filename);
    };
    let w;
    try {
      w = watchFn(targetDir, onChange);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return;
      throw err;
    }
    w.on?.("error", (err) => {
      console.error("[workbench] partials watch stopped:", err);
      w.close();
      if (watchers.get(realTarget) === w) watchers.delete(realTarget);
    });
    watchers.set(realTarget, w);
  };

  const scanTree = (currentDir) => {
    let entries;
    try {
      if (!lstatSync(currentDir).isDirectory()) return;
      const realPath = realpathSync(currentDir);
      if (realPath !== realRoot && !isStrictlyInsideDir(realRoot, realPath)) return;
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    attachDir(currentDir);
    for (const entry of entries) {
      if (entry.isDirectory()) {
        scanTree(path.join(currentDir, entry.name));
      }
    }
  };

  scanTree(dir);

  return {
    mode: "fallback",
    close: () => {
      for (const w of watchers.values()) w.close();
      watchers.clear();
    },
  };
}

function sharedBuildOptions(outDir, sourcemap) {
  return {
    outdir: outDir,
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["chrome130"],
    sourcemap,
    minify: false,
  };
}

function appBuildOptions(outDir, sourcemap) {
  return {
    ...sharedBuildOptions(outDir, sourcemap),
    entryPoints: {
      app: path.join(srcDir, "main.ts"),
    },
  };
}

function glbWebGlBuildOptions(outDir, sourcemap) {
  return {
    ...sharedBuildOptions(outDir, sourcemap),
    entryPoints: {
      "glb-webgl": path.join(srcDir, "glb-webgl.ts"),
    },
    plugins: [createDracoWrapperPlugin()],
  };
}

function vfxWebGlBuildOptions(outDir, sourcemap) {
  const { outdir: _omitOutdir, ...rest } = sharedBuildOptions(outDir, sourcemap);
  return {
    ...rest,
    stdin: {
      contents: [
        'import { CanvasTexture, Color, DoubleSide, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, RepeatWrapping, RingGeometry, Scene, SRGBColorSpace, WebGLRenderer } from "three";',
        'import { sanitizeVfxRecipe } from "@pressmake/protocol/vfx-recipe";',
        'import { createVfxLabManager } from "@pressmake/three-runtime/vfx-presets";',
        'globalThis.__PRESSMAKE_VFX_WEBGL__ = {',
        '  THREE: { CanvasTexture, Color, DoubleSide, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, RepeatWrapping, RingGeometry, Scene, SRGBColorSpace, WebGLRenderer },',
        '  createVfxLabManager, sanitizeVfxRecipe,',
        '};',
      ].join("\n"),
      resolveDir: srcDir,
      loader: "ts",
      sourcefile: "vfx-webgl-entry.ts",
    },
    outfile: path.join(outDir, "vfx-webgl.js"),
  };
}

async function copyStaticFiles(outDir, files = staticFiles) {
  await Promise.all(
    files.map(async (file) => {
      if (file === "index.html") {
        const html = assembleHtmlEntry(path.join(srcDir, "index.html"));
        await writeFile(path.join(outDir, "index.html"), html, "utf8");
        return;
      }
      const dest = path.join(outDir, file);
      await mkdir(path.dirname(dest), { recursive: true });
      await copyFile(path.join(srcDir, file), dest);
    }),
  );
  const mediaSrc = path.join(srcDir, "media");
  if (existsSync(mediaSrc)) {
    await cp(mediaSrc, path.join(outDir, "media"), { recursive: true, force: true });
  }
  const mediaOut = path.join(outDir, "media");
  await mkdir(mediaOut, { recursive: true });
  await Promise.all((await listCraftCovers()).map((name) =>
    copyFile(path.join(craftCoversSrc, name), path.join(mediaOut, name))));
}

async function listCraftCovers() {
  const covers = (await readdir(craftCoversSrc)).filter((name) => name.endsWith(".webp"));
  if (covers.length === 0) throw new Error("Missing Wave 1 template cover sources");
  return covers;
}

export async function assertBuiltWorkbenchAssets(outDir) {
  const coverFiles = (await listCraftCovers()).map((name) => path.join("media", name));
  // Match actual entry names as the ASAR renderer's URLs retain their case on every platform.
  const filesByDir = new Map();
  for (const file of [...staticFiles, ...bundleOutputs, ...coverFiles, ...artStyleThumbFiles]) {
    const missing = () => new Error(`Missing or empty Workbench asset ${file} in ${outDir}; run pnpm build first`);
    let current = outDir;
    for (const segment of path.normalize(file).split(path.sep)) {
      if (!filesByDir.has(current)) filesByDir.set(current, await readdir(current).catch(() => []));
      if (!filesByDir.get(current).includes(segment)) throw missing();
      current = path.join(current, segment);
    }
    const st = await lstat(current);
    if (!st.isFile() || st.size === 0) throw missing();
  }
}

async function prepareOutput(outDir, sourcemap) {
  await mkdir(outDir, { recursive: true });
  if (!sourcemap) {
    await Promise.all(
      bundleOutputs.map((file) => rm(path.join(outDir, `${file}.map`), { force: true })),
    );
  }
}

export async function watchWorkbench({ outDir = distDir, sourcemap = false } = {}) {
  await prepareOutput(outDir, sourcemap);

  const createWatchBundle = async (label, options) => {
    let startedAt = 0;
    let completeFirstBuild;
    const firstBuild = new Promise((resolve) => { completeFirstBuild = resolve; });
    const ctx = await context({
      ...options,
      plugins: [
        ...(options.plugins ?? []),
        {
          name: `workbench-rebuild-log-${label}`,
          setup(builder) {
            builder.onStart(() => { startedAt = performance.now(); });
            builder.onEnd(({ errors }) => {
              if (errors.length === 0) {
                console.log(`[workbench] rebuilt ${label} in ${Math.round(performance.now() - startedAt)}ms`);
              }
              completeFirstBuild(errors.length === 0);
            });
          },
        },
      ],
    });
    return { ctx, firstBuild };
  };

  const [appWatcher, webglWatcher, vfxWatcher] = await Promise.all([
    createWatchBundle("app", appBuildOptions(outDir, sourcemap)),
    createWatchBundle("glb-webgl", glbWebGlBuildOptions(outDir, sourcemap)),
    createWatchBundle("vfx-webgl", vfxWebGlBuildOptions(outDir, sourcemap)),
  ]);

  let staticWatcher;
  let partialsWatcher;
  let timer;
  let copying = Promise.resolve();
  const changed = new Set();
  const scheduleStaticCopy = (files) => {
    for (const file of files) changed.add(file);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const batch = [...changed];
      changed.clear();
      copying = copying.then(async () => {
        const now = performance.now();
        await copyStaticFiles(outDir, batch);
        console.log(`[workbench] copied ${batch.join(", ")} in ${Math.round(performance.now() - now)}ms`);
      }).catch((error) => console.error("[workbench] static copy failed:", error));
    }, 60);
  };
  const stop = async () => {
    clearTimeout(timer);
    staticWatcher?.close();
    partialsWatcher?.close();
    await Promise.all([appWatcher.ctx.dispose(), webglWatcher.ctx.dispose(), vfxWatcher.ctx.dispose(), copying]);
  };

  try {
    await copyStaticFiles(outDir);
    staticWatcher = watchDirectory(srcDir, { recursive: true }, (_event, filename) => {
      // Nested stylesheets are separate static assets and may be replaced via rename.
      const relPath = filename?.replaceAll("\\", "/");
      if (relPath && !staticFiles.includes(relPath)) return;
      scheduleStaticCopy(relPath ? [relPath] : staticFiles);
    });
    staticWatcher.on("error", (error) => {
      console.error("[workbench] static file watch stopped:", error);
      staticWatcher.close();
    });

    if (existsSync(partialsDir)) {
      partialsWatcher = watchPartialsTree(partialsDir, () => {
        scheduleStaticCopy(["index.html"]);
      });
    }

    await Promise.all([appWatcher.ctx.watch(), webglWatcher.ctx.watch(), vfxWatcher.ctx.watch()]);
    const results = await Promise.all([appWatcher.firstBuild, webglWatcher.firstBuild, vfxWatcher.firstBuild]);
    if (results.some((ok) => !ok)) throw new Error("Initial Workbench build failed");
    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  const { values } = parseArgs({
    options: {
      watch: { type: "boolean" },
      sourcemap: { type: "boolean", default: false },
      outdir: { type: "string", default: distDir },
    },
  });
  const outDir = path.resolve(values.outdir);
  if (values.watch) {
    const stop = await watchWorkbench({ outDir, sourcemap: values.sourcemap });
    const shutdown = () => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void stop();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } else {
    if (outDir === distDir) await rm(outDir, { recursive: true, force: true });
    await prepareOutput(outDir, values.sourcemap);
    await Promise.all([
      build(appBuildOptions(outDir, values.sourcemap)),
      build(glbWebGlBuildOptions(outDir, values.sourcemap)),
      build(vfxWebGlBuildOptions(outDir, values.sourcemap)),
    ]);
    await copyStaticFiles(outDir);
    console.log(`Built @pressmake/workbench into ${outDir}`);
  }
}
