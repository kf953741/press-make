import { existsSync, readFileSync, watch as watchDirectory } from "node:fs";
import { copyFile, cp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build, context } from "esbuild";

const scriptPath = fileURLToPath(import.meta.url);
const pkgDir = path.resolve(path.dirname(scriptPath), "..");
const srcDir = path.join(pkgDir, "src");
const partialsDir = path.join(srcDir, "partials");
const distDir = path.join(pkgDir, "dist");
const staticFiles = ["index.html", "styles.css"];
const bundleOutputs = ["app.js", "glb-webgl.js"];

const INCLUDE_LINE_RE = /^([ \t]*)<!--\s*@include\s+([^>\s]+?)\s*-->[ \t]*$/gm;
const INCLUDE_INLINE_RE = /<!--\s*@include\s+([^>\s]+?)\s*-->/g;

export function assembleHtmlEntry(
  entryPath = path.join(srcDir, "index.html"),
  { rootDir = srcDir } = {},
) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedEntry = path.resolve(entryPath);

  function resolveFile(filePath, stack) {
    if (stack.has(filePath)) {
      const chain = [...stack, filePath].map((p) => path.relative(resolvedRoot, p)).join(" -> ");
      throw new Error(`Circular HTML @include detected: ${chain}`);
    }
    if (!existsSync(filePath)) {
      throw new Error(`HTML partial not found: ${filePath}`);
    }
    const nextStack = new Set(stack);
    nextStack.add(filePath);
    const raw = readFileSync(filePath, "utf8");

    const includePartial = (relPath) => {
      const targetPath = path.resolve(path.dirname(filePath), relPath);
      if (targetPath !== resolvedRoot && !targetPath.startsWith(`${resolvedRoot}${path.sep}`)) {
        throw new Error(`HTML @include escapes root directory: ${relPath}`);
      }
      return resolveFile(targetPath, nextStack).replace(/\r?\n$/, "");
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

  const output = resolveFile(resolvedEntry, new Set());
  if (/<!--\s*@include\b/.test(output)) {
    throw new Error(`Unresolved HTML @include directive remained after assembling ${resolvedEntry}`);
  }
  return output;
}

export { assembleHtmlEntry as renderHtmlEntry };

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
  await Promise.all(
    files.map(async (file) => {
      if (file === "index.html") {
        const html = assembleHtmlEntry(path.join(srcDir, "index.html"));
        await writeFile(path.join(outDir, "index.html"), html, "utf8");
        return;
      }
      await copyFile(path.join(srcDir, file), path.join(outDir, file));
    }),
  );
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
    await Promise.all([watcher.dispose(), copying]);
  };

  try {
    await copyStaticFiles(outDir);
    staticWatcher = watchDirectory(srcDir, (_event, filename) => {
      // Watch the directory so editors can replace either file by renaming it into place.
      if (filename && !staticFiles.includes(filename)) return;
      scheduleStaticCopy(filename ? [filename] : staticFiles);
    });
    staticWatcher.on("error", (error) => {
      console.error("[workbench] static file watch stopped:", error);
      staticWatcher.close();
    });

    if (existsSync(partialsDir)) {
      partialsWatcher = watchDirectory(partialsDir, (_event, filename) => {
        if (filename && !filename.endsWith(".html")) return;
        scheduleStaticCopy(["index.html"]);
      });
      partialsWatcher.on("error", (error) => {
        console.error("[workbench] partials watch stopped:", error);
        partialsWatcher.close();
      });
    }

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
