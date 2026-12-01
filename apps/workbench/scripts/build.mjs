import { existsSync, watch as watchDirectory } from "node:fs";
import { copyFile, cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build, context } from "esbuild";

const scriptPath = fileURLToPath(import.meta.url);
const pkgDir = path.resolve(path.dirname(scriptPath), "..");
const srcDir = path.join(pkgDir, "src");
const distDir = path.join(pkgDir, "dist");
const staticFiles = ["index.html", "styles.css"];
const bundleOutputs = ["app.js", "glb-webgl.js"];

function buildOptions(outDir, sourcemap) {
  return {
    entryPoints: {
      app: path.join(srcDir, "main.ts"),
      "glb-webgl": path.join(srcDir, "glb-webgl.ts"),
    },
    outdir: outDir,
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["chrome130"],
    sourcemap,
    minify: false,
  };
}

async function copyStaticFiles(outDir, files = staticFiles) {
  await Promise.all(files.map((file) =>
    copyFile(path.join(srcDir, file), path.join(outDir, file)),
  ));
  const mediaSrc = path.join(srcDir, "media");
  if (existsSync(mediaSrc)) {
    await cp(mediaSrc, path.join(outDir, "media"), { recursive: true, force: true });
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

  let startedAt = 0;
  let completeFirstBuild;
  const firstBuild = new Promise((resolve) => { completeFirstBuild = resolve; });
  const watcher = await context({
    ...buildOptions(outDir, sourcemap),
    plugins: [{
      name: "workbench-rebuild-log",
      setup(builder) {
        builder.onStart(() => { startedAt = performance.now(); });
        builder.onEnd(({ errors }) => {
          if (errors.length === 0) {
            console.log(`[workbench] rebuilt in ${Math.round(performance.now() - startedAt)}ms`);
          }
          completeFirstBuild(errors.length === 0);
        });
      },
    }],
  });

  let staticWatcher;
  let timer;
  let copying = Promise.resolve();
  const changed = new Set();
  const stop = async () => {
    clearTimeout(timer);
    staticWatcher?.close();
    await Promise.all([watcher.dispose(), copying]);
  };

  try {
    await copyStaticFiles(outDir);
    staticWatcher = watchDirectory(srcDir, (_event, filename) => {
      // Watch the directory so editors can replace either file by renaming it into place.
      if (filename && !staticFiles.includes(filename)) return;
      for (const file of filename ? [filename] : staticFiles) changed.add(file);
      clearTimeout(timer);
      timer = setTimeout(() => {
        const files = [...changed];
        changed.clear();
        copying = copying.then(async () => {
          const now = performance.now();
          await copyStaticFiles(outDir, files);
          console.log(`[workbench] copied ${files.join(", ")} in ${Math.round(performance.now() - now)}ms`);
        }).catch((error) => console.error("[workbench] static copy failed:", error));
      }, 60);
    });
    staticWatcher.on("error", (error) => {
      console.error("[workbench] static file watch stopped:", error);
      staticWatcher.close();
    });

    await watcher.watch();
    if (!await firstBuild) throw new Error("Initial Workbench build failed");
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
    await build(buildOptions(outDir, values.sourcemap));
    await copyStaticFiles(outDir);
    console.log(`Built @pressmake/workbench into ${outDir}`);
  }
}
