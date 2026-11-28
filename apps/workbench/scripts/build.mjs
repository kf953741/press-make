import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, "..");
const srcDir = path.join(pkgDir, "src");
const distDir = path.join(pkgDir, "dist");

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

await build({
  entryPoints: [path.join(srcDir, "main.ts")],
  outfile: path.join(distDir, "app.js"),
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["chrome130"],
  sourcemap: false,
  minify: false,
});

await Promise.all([
  cp(path.join(srcDir, "index.html"), path.join(distDir, "index.html")),
  cp(path.join(srcDir, "styles.css"), path.join(distDir, "styles.css")),
]);

console.log(`Built @pressmake/workbench into ${distDir}`);
