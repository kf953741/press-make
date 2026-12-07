import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Route } from "playwright-core";

export const WORKBENCH_DIST_DIR = path.resolve(
  fileURLToPath(new URL("../../../apps/workbench/dist/", import.meta.url)),
);

const WORKBENCH_DIST_MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
};

export interface BuiltWorkbenchAsset {
  body: Buffer;
  contentType: string;
}

export interface BuiltWorkbenchDistLoader {
  readAsset(pathname: string): Promise<BuiltWorkbenchAsset | null>;
  fulfillRoute(
    route: Route,
    pathname: string,
    opts?: { htmlHeaders?: Record<string, string> },
  ): Promise<void>;
}

/**
 * Resolves and caches built files under `apps/workbench/dist/` with the same
 * strict path-containment and MIME rules as Desktop's `pressmake://workbench`
 * protocol handler, so Playwright fixture tests serve nested CSS/JS/media
 * assets cleanly while still aborting missing or out-of-tree paths.
 */
export function createBuiltWorkbenchDistLoader(
  distDir: string = WORKBENCH_DIST_DIR,
): BuiltWorkbenchDistLoader {
  const canonicalDistDir = path.resolve(distDir);
  const cache = new Map<string, Promise<BuiltWorkbenchAsset | null>>();

  const readAsset = (pathname: string): Promise<BuiltWorkbenchAsset | null> => {
    let rawRel: string;
    try {
      rawRel = decodeURIComponent(pathname === "/" ? "/index.html" : pathname).replace(/^\/+/, "");
    } catch {
      return Promise.resolve(null);
    }
    if (!rawRel || rawRel.includes("..") || rawRel.includes("\\") || rawRel.includes("\0")) {
      return Promise.resolve(null);
    }
    const cached = cache.get(rawRel);
    if (cached) return cached;

    const candidate = path.resolve(canonicalDistDir, rawRel);
    const rel = path.relative(canonicalDistDir, candidate);
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return Promise.resolve(null);
    }

    const pending = (async (): Promise<BuiltWorkbenchAsset | null> => {
      try {
        const st = await stat(candidate);
        if (!st.isFile()) return null;
        const ext = path.extname(candidate).toLowerCase();
        const contentType = WORKBENCH_DIST_MIME[ext] ?? "application/octet-stream";
        const body = await readFile(candidate);
        return { body, contentType };
      } catch {
        return null;
      }
    })();
    cache.set(rawRel, pending);
    return pending;
  };

  return {
    readAsset,
    async fulfillRoute(route, pathname, opts) {
      const asset = await readAsset(pathname);
      if (!asset) {
        await route.abort();
        return;
      }
      const isHtml = pathname === "/" || pathname === "/index.html";
      await route.fulfill({
        contentType: asset.contentType,
        ...(isHtml && opts?.htmlHeaders ? { headers: opts.htmlHeaders } : {}),
        body: asset.body,
      });
    },
  };
}
