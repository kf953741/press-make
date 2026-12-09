import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  BoundThreeLookSpecSchema,
  type BuiltArtifact,
  type LookPresetId,
  type ProjectMeta,
  type RunLimits,
  type ValidationReport,
} from "@pressmake/protocol";
import { chromiumPlatformArgs, resolveChromiumBinary, resolveRunnerWebglPolicy } from "./browser.js";
import { decodeStandardPngRgba } from "./png.js";
import {
  HOST_AUDIO_SILENCE_PEAK,
  IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN,
  IN_PAGE_READ_HOST_AUDIO_PROBE_FN,
  parseHostAudioObservation,
} from "./representative-audio.js";

interface StudioHostModuleLike {
  initStudioProject: (params: {
    targetDir: string;
    name: string;
    engineId?: string;
    skeletonId?: string;
    initialPrompt?: string;
    lookPreset?: LookPresetId;
    playtestSuiteVersion: string;
  }) => Promise<{ project: ProjectMeta; workspaceDir: string; canonicalWorkspaceDir: string }>;
}

interface ThreeEngineAdapterLike {
  validate(workspaceDir: string, limits: RunLimits): Promise<ValidationReport>;
  build(stagingDir: string, outDir: string, limits: RunLimits): Promise<BuiltArtifact>;
}

interface ThreeEngineModuleLike {
  Three3DEngineAdapter: new () => ThreeEngineAdapterLike;
}

interface StarterSnap {
  seed: number;
  sceneId: string;
  phase: "menu" | "playing" | "cleared" | "failed";
  tick: number;
  metrics: Record<string, number | boolean | string | undefined>;
  objects: Array<{
    objectId: string;
    screenBounds?: { x: number; y: number; w: number; h: number };
  }>;
}

interface DomAuditResult {
  readonly artRecipeAttr: string | null;
  readonly hudTone: string | null;
  readonly overflowX: number;
  readonly minTouchPx: number;
  readonly touchControls: Array<{
    id: string;
    label: string;
    width: number;
    height: number;
    rect: { left: number; top: number; right: number; bottom: number };
  }>;
  readonly minContrastRatio: number;
  readonly contrastIssues: string[];
  readonly overlapIssues: string[];
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DEFAULT_LIMITS: RunLimits = { timeoutMs: 60_000, maxOutputBytes: 32 * 1024 * 1024 };
const BINARY_ASSET_EXT_RE = /\.(?:glb|gltf|png|jpe?g|webp|gif|bmp|hdr|exr|ktx2|mp3|ogg|wav|m4a|flac|woff2?|ttf|otf|bin)$/i;
const STARTER_WEBGL_PROFILE = { engineId: "three-3d", requiresWebGL: true } as const;

function starterChromiumArgs(platform = process.platform, forceSwiftShader = false): string[] {
  const policy = resolveRunnerWebglPolicy(STARTER_WEBGL_PROFILE, forceSwiftShader
    ? { platform: "linux", ci: "true", requireHardware3DEnv: undefined }
    : { platform });
  return [...chromiumPlatformArgs(platform), ...policy.renderingArgs];
}

const tempDirs: string[] = [];
const activeServers: Server[] = [];
const activeBrowsers: Browser[] = [];

async function loadStudioHostModule(): Promise<StudioHostModuleLike> {
  const modUrl = new URL("../../studio-host/dist/index.js", import.meta.url).href;
  return (await import(modUrl)) as StudioHostModuleLike;
}

async function loadThreeEngineModule(): Promise<ThreeEngineModuleLike> {
  const modUrl = new URL("../../engines/three-3d/dist/index.js", import.meta.url).href;
  return (await import(modUrl)) as ThreeEngineModuleLike;
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listFilesRecursive(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

async function measureDirectoryBytes(dir: string): Promise<number> {
  const files = await listFilesRecursive(dir);
  let total = 0;
  for (const file of files) {
    total += (await stat(file)).size;
  }
  return total;
}

function contentTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".html") return "text/html; charset=utf-8";
  if (ext === ".js" || ext === ".mjs") return "application/javascript; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".svg") return "image/svg+xml";
  return "application/octet-stream";
}

async function startArtifactServer(rootDir: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    try {
      const reqPath = (req.url ?? "/").split("?")[0] ?? "/";
      const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
      const resolved = path.resolve(rootDir, rel);
      if (!resolved.startsWith(path.resolve(rootDir))) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      const data = await readFile(resolved);
      res.writeHead(200, { "content-type": contentTypeForPath(resolved) });
      res.end(data);
    } catch {
      res.writeHead(404).end("Not found");
    }
  });
  activeServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function measurePngStats(png: Buffer): {
  uniqueBuckets: number;
  nonBackgroundRatio: number;
  meanWarmth: number;
} {
  const { width, height, pixels, channels } = decodeStandardPngRgba(png);
  const buckets = new Set<number>();
  const bgR = pixels[0] ?? 0;
  const bgG = pixels[1] ?? 0;
  const bgB = pixels[2] ?? 0;
  let diff = 0;
  let total = 0;
  let warmthSum = 0;
  const stepY = Math.max(1, Math.floor(height / 64));
  const stepX = Math.max(1, Math.floor(width / 64));
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const idx = (y * width + x) * channels;
      const r = pixels[idx] ?? 0;
      const g = pixels[idx + 1] ?? 0;
      const b = pixels[idx + 2] ?? 0;
      buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
      if (Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB) > 20) {
        diff += 1;
      }
      warmthSum += r - b;
      total += 1;
    }
  }
  return {
    uniqueBuckets: buckets.size,
    nonBackgroundRatio: total > 0 ? diff / total : 0,
    meanWarmth: total > 0 ? warmthSum / total : 0,
  };
}

function computePngDiffRatio(pngA: Buffer, pngB: Buffer): number {
  const a = decodeStandardPngRgba(pngA);
  const b = decodeStandardPngRgba(pngB);
  expect(a.width).toBe(b.width);
  expect(a.height).toBe(b.height);
  let changed = 0;
  const total = a.width * a.height;
  for (let i = 0; i < total; i += 1) {
    const ia = i * a.channels;
    const ib = i * b.channels;
    const delta =
      Math.abs((a.pixels[ia] ?? 0) - (b.pixels[ib] ?? 0)) +
      Math.abs((a.pixels[ia + 1] ?? 0) - (b.pixels[ib + 1] ?? 0)) +
      Math.abs((a.pixels[ia + 2] ?? 0) - (b.pixels[ib + 2] ?? 0));
    if (delta > 18) changed += 1;
  }
  return total > 0 ? changed / total : 0;
}

async function readSnapshot(page: Page): Promise<StarterSnap> {
  return page.evaluate(() =>
    (window as unknown as { __PRESSMAKE__: { getSnapshot: () => StarterSnap } }).__PRESSMAKE__.getSnapshot(),
  );
}

async function waitForReady(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const hook = (window as unknown as { __PRESSMAKE__?: { isReady?: () => boolean } }).__PRESSMAKE__;
      return Boolean(hook?.isReady?.());
    },
    undefined,
    { timeout: 15_000 },
  );
  await page.waitForTimeout(180);
}

async function readRendererName(page: Page): Promise<string> {
  return page.evaluate(() => {
    const probe = (window as unknown as {
      __PRESSMAKE_SCENE_PROBE__?: { renderer: { getContext(): WebGL2RenderingContext } };
    }).__PRESSMAKE_SCENE_PROBE__;
    const gl = probe?.renderer.getContext();
    if (!gl) throw new Error("Missing Three.js WebGL2 scene probe");
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    return String(gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER));
  });
}

async function expectDisposedScene(page: Page): Promise<void> {
  const disposed = await page.evaluate(() => {
    const host = window as unknown as {
      __PRESSMAKE__?: { isReady(): boolean };
      __PRESSMAKE_SCENE_PROBE__?: { renderer: { info: { memory: { geometries: number; textures: number } } } };
    };
    const renderer = host.__PRESSMAKE_SCENE_PROBE__?.renderer;
    if (!renderer) throw new Error("Missing scene probe before teardown");
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    const readyWhileCached = host.__PRESSMAKE__?.isReady();
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
    return {
      readyWhileCached,
      hookRemoved: host.__PRESSMAKE__ === undefined,
      probeRemoved: host.__PRESSMAKE_SCENE_PROBE__ === undefined,
      ...renderer.info.memory,
    };
  });
  expect(disposed).toEqual({ readyWhileCached: true, hookRemoved: true, probeRemoved: true, geometries: 0, textures: 0 });
}

/**
 * Evaluates rendered DOM WCAG 2.1 contrast, touch target minimums (>= 44 CSS px), horizontal overflow,
 * and zero overlap between visible status/hint elements and core controls.
 */
async function auditHudDom(page: Page): Promise<DomAuditResult> {
  return page.evaluate(() => {
    type Rgba = { r: number; g: number; b: number; a: number };

    const parseCssColors = (raw: string): Rgba[] => {
      const results: Rgba[] = [];
      const re = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/gi;
      let match: RegExpExecArray | null;
      while ((match = re.exec(raw)) !== null) {
        results.push({
          r: Number(match[1]),
          g: Number(match[2]),
          b: Number(match[3]),
          a: match[4] !== undefined ? Number(match[4]) : 1,
        });
      }
      return results;
    };

    const luminance = (c: { r: number; g: number; b: number }): number => {
      const ch = (v: number) => {
        const s = Math.max(0, Math.min(1, v / 255));
        return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
    };

    const ratio = (fg: { r: number; g: number; b: number }, bg: { r: number; g: number; b: number }): number => {
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    const worstCaseRatio = (fg: Rgba, bg: Rgba): number => {
      if (bg.a >= 0.99) return ratio(fg, bg);
      const overBlack = {
        r: bg.r * bg.a,
        g: bg.g * bg.a,
        b: bg.b * bg.a,
      };
      const overWhite = {
        r: bg.r * bg.a + 255 * (1 - bg.a),
        g: bg.g * bg.a + 255 * (1 - bg.a),
        b: bg.b * bg.a + 255 * (1 - bg.a),
      };
      const ink = luminance(fg);
      if (ink >= luminance(overBlack) && ink <= luminance(overWhite)) return 1;
      return Math.min(ratio(fg, overBlack), ratio(fg, overWhite));
    };

    const isVisibleEl = (el: Element): el is HTMLElement => {
      if (!(el instanceof HTMLElement)) return false;
      if (el.hidden) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || Number.parseFloat(cs.opacity) <= 0.01) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0.5 && rect.height > 0.5;
    };

    const resolveEffectiveBgs = (el: HTMLElement): Rgba[] => {
      let cur: HTMLElement | null = el;
      while (cur) {
        const cs = getComputedStyle(cur);
        const gradColors = cs.backgroundImage && cs.backgroundImage !== "none" ? parseCssColors(cs.backgroundImage) : [];
        if (gradColors.length > 0) return gradColors;
        const bgColors = parseCssColors(cs.backgroundColor);
        const bg = bgColors[0];
        if (bg && bg.a >= 0.9) return [bg];
        if (bg && bg.a > 0 && cur.parentElement) {
          return resolveEffectiveBgs(cur.parentElement).map((under) => {
            const a = bg.a + under.a * (1 - bg.a);
            return {
              r: (bg.r * bg.a + under.r * under.a * (1 - bg.a)) / a,
              g: (bg.g * bg.a + under.g * under.a * (1 - bg.a)) / a,
              b: (bg.b * bg.a + under.b * under.a * (1 - bg.a)) / a,
              a,
            };
          });
        }
        cur = cur.parentElement;
      }
      return [{ r: 15, g: 23, b: 42, a: 1 }];
    };

    const rectsOverlap = (a: DOMRect, b: DOMRect): boolean => {
      const tol = 1.5;
      return !(a.right <= b.left + tol || b.right <= a.left + tol || a.bottom <= b.top + tol || b.bottom <= a.top + tol);
    };

    const themedRoot = document.querySelector<HTMLElement>("[data-pm-art-recipe]");
    const contrastIssues: string[] = [];
    let minContrastRatio = 21;

    const textSelectors = [
      "h1",
      "h2",
      "p",
      "button",
      "[data-pm-status]",
      ".top-pill",
      ".hint-banner",
      ".rule-strip",
      ".status-banner",
      ".brand-badge span",
      ".readout-cell small",
      ".readout-cell strong",
      ".action-btn span",
    ].join(",");

    for (const el of Array.from(document.querySelectorAll(textSelectors))) {
      if (!isVisibleEl(el)) continue;
      if (el instanceof HTMLButtonElement && el.disabled) continue;
      if (el.closest("button")?.disabled) continue;
      const text = (el.textContent ?? "").trim();
      if (!text) continue;
      const cs = getComputedStyle(el);
      const fg = parseCssColors(cs.color)[0];
      if (!fg) continue;
      const bgs = resolveEffectiveBgs(el);
      let worst = 21;
      for (const bg of bgs) {
        worst = Math.min(worst, worstCaseRatio(fg, bg));
      }
      if (worst < minContrastRatio) minContrastRatio = worst;
      if (worst < 4.5) {
        contrastIssues.push(
          `${el.tagName.toLowerCase()}#${el.id || el.className} ("${text.slice(0, 24)}"): ratio=${worst.toFixed(2)}`,
        );
      }
    }

    const touchControls: DomAuditResult["touchControls"] = [];
    let minTouchPx = 999;
    for (const btn of Array.from(document.querySelectorAll("button"))) {
      if (!isVisibleEl(btn)) continue;
      const rect = btn.getBoundingClientRect();
      const dim = Math.min(rect.width, rect.height);
      if (dim < minTouchPx) minTouchPx = dim;
      touchControls.push({
        id: btn.id || btn.getAttribute("data-pm-action") || btn.getAttribute("data-action") || btn.className,
        label: (btn.textContent ?? "").trim().slice(0, 20),
        width: Number(rect.width.toFixed(1)),
        height: Number(rect.height.toFixed(1)),
        rect: {
          left: Number(rect.left.toFixed(1)),
          top: Number(rect.top.toFixed(1)),
          right: Number(rect.right.toFixed(1)),
          bottom: Number(rect.bottom.toFixed(1)),
        },
      });
    }

    // Verify hints/status never overlap core interactive buttons, and buttons never overlap each other
    const overlapIssues: string[] = [];
    const hintEls = Array.from(
      document.querySelectorAll("[data-pm-status], .pm-orig-hint, .hint-banner, .top-pill, .status-banner, .rule-strip, .dial-readout"),
    ).filter(isVisibleEl);
    const visibleButtons = Array.from(document.querySelectorAll("button")).filter(isVisibleEl);

    for (const hint of hintEls) {
      const hr = hint.getBoundingClientRect();
      for (const btn of visibleButtons) {
        if (hint.contains(btn) || btn.contains(hint)) continue;
        const br = btn.getBoundingClientRect();
        if (rectsOverlap(hr, br)) {
          overlapIssues.push(`hint(${hint.className || hint.id}) overlaps button(${btn.id || btn.className})`);
        }
      }
    }
    for (let i = 0; i < visibleButtons.length; i += 1) {
      const a = visibleButtons[i]!;
      const ra = a.getBoundingClientRect();
      for (let j = i + 1; j < visibleButtons.length; j += 1) {
        const b = visibleButtons[j]!;
        if (a.contains(b) || b.contains(a)) continue;
        const rb = b.getBoundingClientRect();
        if (rectsOverlap(ra, rb)) {
          overlapIssues.push(`button(${a.id || a.className}) overlaps button(${b.id || b.className})`);
        }
      }
    }

    return {
      artRecipeAttr: themedRoot?.getAttribute("data-pm-art-recipe") ?? null,
      hudTone: themedRoot?.getAttribute("data-pm-hud-tone") ?? null,
      overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
      minTouchPx: minTouchPx === 999 ? 0 : Number(minTouchPx.toFixed(1)),
      touchControls,
      minContrastRatio: Number(minContrastRatio.toFixed(2)),
      contrastIssues,
      overlapIssues,
    };
  });
}

async function attachZeroExternalNetworkGuard(context: BrowserContext): Promise<string[]> {
  const blockedExternalUrls: string[] = [];
  await context.route("**/*", async (route) => {
    const reqUrl = route.request().url();
    if (
      reqUrl.startsWith("http://127.0.0.1:") ||
      reqUrl.startsWith("http://localhost:") ||
      reqUrl.startsWith("data:") ||
      reqUrl.startsWith("blob:")
    ) {
      await route.continue();
      return;
    }
    blockedExternalUrls.push(reqUrl);
    await route.abort("blockedbyclient");
  });
  return blockedExternalUrls;
}

/**
 * Augments a scaffolded `blank` project's `src/main.ts` minimally to add deterministic `KeyW` (success)
 * and `KeyF` (failure) result triggers plus a read-only `window.__PM_WEBGL_MEMORY__` reporter, while
 * keeping 100% of the scaffolded `art-recipe.json`, `createStarterCraftStageMaterials`, HUD, camera,
 * and `createOriginalThreeGame` event audio pipeline untouched.
 */
async function prepareDeterministicStarterFixture(workspaceDir: string): Promise<void> {
  const mainPath = path.join(workspaceDir, "src", "main.ts");
  const original = await readFile(mainPath, "utf8");
  const patched = original.replace(
    `const onKeyDown = (ev: KeyboardEvent) => {`,
    `(window as unknown as { __PM_WEBGL_MEMORY__?: () => { geometries: number; textures: number } }).__PM_WEBGL_MEMORY__ = () => ({
      geometries: activeGame.renderer.info.memory.geometries,
      textures: activeGame.renderer.info.memory.textures,
    });

    const onKeyDown = (ev: KeyboardEvent) => {
      if (!ev.repeat && activeGame.phase === "playing" && ev.code === "KeyW") {
        activeGame.setPhase("cleared", { title: "试炼达成", summary: "节奏共鸣已完成" });
        return;
      }
      if (!ev.repeat && activeGame.phase === "playing" && ev.code === "KeyF") {
        activeGame.setPhase("failed", { title: "校准偏离", summary: "点击重开即可再次校准" });
        return;
      }`,
  );
  if (patched === original) {
    throw new Error("Failed to patch blank/src/main.ts test hook");
  }
  await writeFile(mainPath, patched, "utf8");
}

afterEach(async () => {
  while (activeBrowsers.length > 0) {
    const b = activeBrowsers.pop()!;
    await b.close().catch(() => {});
  }
  while (activeServers.length > 0) {
    const s = activeServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Starter ArtRecipe Playable Visuals, HUD & Procedural Event Audio (Zero Asset Bloat)", () => {
  it("keeps 0 B new binary assets in templates, emits scaffold src/art-recipe.json with explicit-style precedence, and stays well within unpacked bundle budget", async () => {
    // 1. Zero binary assets added to blank or clockwork-puzzle-pilot templates
    for (const templateName of ["blank", "clockwork-puzzle-pilot"]) {
      const templateDir = path.join(REPO_ROOT, "packages/engines/three-3d/templates", templateName);
      const files = await listFilesRecursive(templateDir);
      const binaryFiles = files.filter((f) => BINARY_ASSET_EXT_RE.test(f));
      expect(binaryFiles).toEqual([]);

      const recipePath = path.join(templateDir, "src/art-recipe.json");
      const recipe = JSON.parse(await readFile(recipePath, "utf8")) as {
        family: string;
        palette: { hudSurface: string; hudInk: string };
        cameraComposition: { opening: unknown; coreAction: unknown; climax: unknown };
      };
      expect(recipe.family).toBeTruthy();
      expect(recipe.palette.hudSurface).toMatch(/^#[0-9a-f]{6}$/i);
      expect(recipe.cameraComposition.opening).toBeDefined();
      expect(recipe.cameraComposition.coreAction).toBeDefined();
      expect(recipe.cameraComposition.climax).toBeDefined();
    }

    // Check added presentation module + template art-recipe.json footprint stays tiny (<= 256 KiB budget)
    const presentationBytes = (
      await stat(path.join(REPO_ROOT, "packages/three-runtime/src/craft/starter-presentation.ts"))
    ).size;
    const blankRecipeBytes = (
      await stat(path.join(REPO_ROOT, "packages/engines/three-3d/templates/blank/src/art-recipe.json"))
    ).size;
    const clockworkRecipeBytes = (
      await stat(path.join(REPO_ROOT, "packages/engines/three-3d/templates/clockwork-puzzle-pilot/src/art-recipe.json"))
    ).size;
    expect(presentationBytes + blankRecipeBytes + clockworkRecipeBytes).toBeLessThan(64 * 1024);

    // 2. Real initStudioProject emits src/art-recipe.json for both clockwork-puzzle-pilot and three-3d blank
    const { initStudioProject } = await loadStudioHostModule();
    const { Three3DEngineAdapter } = await loadThreeEngineModule();
    const adapter = new Three3DEngineAdapter();

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pm-r4b-scaffold-"));
    tempDirs.push(tmpRoot);

    const clockworkInit = await initStudioProject({
      targetDir: path.join(tmpRoot, "clockwork"),
      name: "Clockwork Box",
      engineId: "three-3d",
      skeletonId: "clockwork-puzzle-pilot",
      initialPrompt: "做个旋转齿轮打开机关盒的游戏",
      playtestSuiteVersion: "1.0.0",
    });
    const clockworkRecipe = JSON.parse(
      await readFile(path.join(clockworkInit.workspaceDir, "src/art-recipe.json"), "utf8"),
    ) as { family: string };
    expect(clockworkRecipe.family).toBe("tactile-clockwork-diorama");

    // Explicit user style choice overrides conflicting auto-inference cue ("霓虹赛车" would infer arcade/noir, but explicit 温暖粘土 wins!)
    const warmOverrideInit = await initStudioProject({
      targetDir: path.join(tmpRoot, "warm-override"),
      name: "Warm Ceramic Override",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: "做个霓虹夜城极速赛车游戏；画风：温暖粘土。",
      playtestSuiteVersion: "1.0.0",
    });
    const warmRecipe = JSON.parse(
      await readFile(path.join(warmOverrideInit.workspaceDir, "src/art-recipe.json"), "utf8"),
    ) as { family: string };
    expect(warmRecipe.family).toBe("sunlit-craft-ceramic");
    const warmLookSpec = BoundThreeLookSpecSchema.parse(JSON.parse(
      await readFile(path.join(warmOverrideInit.workspaceDir, "src/look-spec.json"), "utf8"),
    ));
    expect(warmLookSpec).toMatchObject({ artMedium: "clay", lighting: "daylight" });
    expect(warmOverrideInit.project).toMatchObject({
      lookPreset: warmLookSpec.presetId,
      worldTheme: warmLookSpec.worldTheme,
      sceneAuditPolicy: { artMedium: "clay", lighting: "daylight" },
    });

    const coolInit = await initStudioProject({
      targetDir: path.join(tmpRoot, "cool-noir"),
      name: "Cool Twilight",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: "做个阳光陶艺庭院小游戏",
      lookPreset: "unbound-neon",
      playtestSuiteVersion: "1.0.0",
    });
    const coolRecipe = JSON.parse(
      await readFile(path.join(coolInit.workspaceDir, "src/art-recipe.json"), "utf8"),
    ) as { family: string };
    expect(coolRecipe.family).toBe("atmospheric-twilight-noir");
    expect(BoundThreeLookSpecSchema.parse(JSON.parse(
      await readFile(path.join(coolInit.workspaceDir, "src/look-spec.json"), "utf8"),
    )).presetId).toBe("unbound-neon");

    // Both projects validate cleanly and build with tight unpacked JS delta
    const warmValidation = await adapter.validate(warmOverrideInit.workspaceDir, DEFAULT_LIMITS);
    expect(warmValidation.ok).toBe(true);
    const warmOutDir = path.join(tmpRoot, "dist-warm");
    await adapter.build(warmOverrideInit.workspaceDir, warmOutDir, DEFAULT_LIMITS);
    const warmBundleBytes = await measureDirectoryBytes(warmOutDir);
    expect(warmBundleBytes).toBeGreaterThan(10_000);
    // Built artifact includes Three.js + runtime (~700-950 KiB); ensure zero bloated embedded binaries
    expect(warmBundleBytes).toBeLessThan(1.5 * 1024 * 1024);
  }, 45_000);

  it("renders two genuinely distinct ArtRecipe palettes with >=4.5:1 HUD contrast, >=44px controls, audible action/result cues, mute silence, and leak-free restarts across Desktop & Mobile Portrait", async () => {
    const { initStudioProject } = await loadStudioHostModule();
    const { Three3DEngineAdapter } = await loadThreeEngineModule();
    const adapter = new Three3DEngineAdapter();

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pm-r4b-chromium-"));
    tempDirs.push(tmpRoot);

    const warmInit = await initStudioProject({
      targetDir: path.join(tmpRoot, "warm"),
      name: "Warm Ceramic Trial",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: "做个阳光庭院守护小游戏；画风：温暖粘土。",
      playtestSuiteVersion: "1.0.0",
    });
    const coolInit = await initStudioProject({
      targetDir: path.join(tmpRoot, "cool"),
      name: "Cool Twilight Trial",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: "做个午夜月光霓虹试炼小游戏；画风：暮光氛围。",
      playtestSuiteVersion: "1.0.0",
    });

    await prepareDeterministicStarterFixture(warmInit.workspaceDir);
    await prepareDeterministicStarterFixture(coolInit.workspaceDir);

    const warmOut = path.join(tmpRoot, "dist-warm");
    const coolOut = path.join(tmpRoot, "dist-cool");
    await adapter.build(warmInit.workspaceDir, warmOut, DEFAULT_LIMITS);
    await adapter.build(coolInit.workspaceDir, coolOut, DEFAULT_LIMITS);

    const warmServer = await startArtifactServer(warmOut);
    const coolServer = await startArtifactServer(coolOut);

    const bin = await resolveChromiumBinary();
    const windowsArgs = starterChromiumArgs("win32");
    expect(windowsArgs).toEqual(expect.arrayContaining(["--enable-unsafe-swiftshader", "--use-angle=swiftshader"]));
    expect(windowsArgs.every((arg) => !arg.startsWith("--disable-webgl"))).toBe(true);
    const browser = await chromium.launch({
      ...(bin.executablePath ? { executablePath: bin.executablePath } : {}),
      headless: true,
      args: starterChromiumArgs(),
    });
    activeBrowsers.push(browser);

    const inspectFixtureDesktop = async (
      url: string,
      expectedFamily: "sunlit-craft-ceramic" | "atmospheric-twilight-noir",
      expectedTone: "light" | "dark",
    ) => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
      await context.addInitScript(IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN);
      const blockedExternal = await attachZeroExternalNetworkGuard(context);
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
      page.on("console", (msg) => {
        if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
      });

      try {
        await page.goto(`${url}?seed=101`, { waitUntil: "domcontentloaded" });
        await waitForReady(page);
        const rendererName = await readRendererName(page);
        if (starterChromiumArgs().includes("--use-angle=swiftshader")) expect(rendererName).toMatch(/SwiftShader/i);

        // Menu HUD audit: WCAG >= 4.5:1, >= 44px start button, zero overlaps, distinct recipe binding
        const menuAudit = await auditHudDom(page);
        expect(menuAudit.artRecipeAttr).toBe(expectedFamily);
        expect(menuAudit.hudTone).toBe(expectedTone);
        expect(menuAudit.overflowX).toBeLessThanOrEqual(1);
        expect(menuAudit.minTouchPx).toBeGreaterThanOrEqual(44);
        expect(menuAudit.contrastIssues).toEqual([]);
        expect(menuAudit.minContrastRatio).toBeGreaterThanOrEqual(4.5);
        expect(menuAudit.overlapIssues).toEqual([]);

        // Untouched center pick hits focal hero cleanly on desktop
        const centerPick = await page.evaluate(() =>
          (window as unknown as {
            __PRESSMAKE__: { pickAtNormalized: (x: number, y: number) => { objectId: string; sceneId: string } | null };
          }).__PRESSMAKE__.pickAtNormalized(0.5, 0.5),
        );
        expect(centerPick).toMatchObject({ objectId: "hero-focus", sceneId: "main" });

        // Trusted click on #btn-start unlocks Web Audio and enters playing phase
        await page.click("#btn-start");
        await page.waitForTimeout(160);

        const playingPng = await page.screenshot({ type: "png" });
        const pngStats = measurePngStats(playingPng);
        expect(pngStats.uniqueBuckets).toBeGreaterThanOrEqual(8);
        expect(pngStats.nonBackgroundRatio).toBeGreaterThanOrEqual(0.05);

        const playingAudit = await auditHudDom(page);
        expect(playingAudit.overflowX).toBeLessThanOrEqual(1);
        expect(playingAudit.minTouchPx).toBeGreaterThanOrEqual(44);
        expect(playingAudit.contrastIssues).toEqual([]);
        expect(playingAudit.minContrastRatio).toBeGreaterThanOrEqual(4.5);
        expect(playingAudit.overlapIssues).toEqual([]);

        // Verify focal hero is coherently framed inside [0, 1] without colliding with HUD controls
        const playingSnap = await readSnapshot(page);
        expect(playingSnap.phase).toBe("playing");
        const heroBounds = playingSnap.objects.find((o) => o.objectId === "hero-focus")?.screenBounds;
        expect(heroBounds).toBeDefined();
        expect(heroBounds!.x).toBeGreaterThan(0.08);
        expect(heroBounds!.x + heroBounds!.w).toBeLessThan(0.92);
        expect(heroBounds!.y).toBeGreaterThan(0.1);
        expect(heroBounds!.y + heroBounds!.h).toBeLessThan(0.86);

        // Action input triggers audible cue verified by BOTH game telemetry AND host AnalyserNode probe
        await page.keyboard.press("Space");
        let peakTelemetry = 0;
        let hostAudio = parseHostAudioObservation(await page.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN));
        for (let i = 0; i < 28; i += 1) {
          await page.waitForTimeout(35);
          const snap = await readSnapshot(page);
          const p = Number(snap.metrics.audioOutputPeak ?? 0);
          const d = Number(snap.metrics.audioPeakDelta ?? 0);
          peakTelemetry = Math.max(peakTelemetry, p, d);
          hostAudio = parseHostAudioObservation(await page.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN));
          if (peakTelemetry > 0.02 && (hostAudio?.peak ?? 0) >= HOST_AUDIO_SILENCE_PEAK && (hostAudio?.runningSamples ?? 0) >= 4) {
            break;
          }
        }
        const afterActionSnap = await readSnapshot(page);
        expect(afterActionSnap.metrics.audioUnlocked).toBe(true);
        expect(afterActionSnap.metrics.audioMuted).toBe(false);
        expect(Number(afterActionSnap.metrics.audioCueCount ?? 0)).toBeGreaterThanOrEqual(1);
        expect(peakTelemetry).toBeGreaterThan(0.02);

        expect(hostAudio).toBeDefined();
        expect(hostAudio!.contextsCreated).toBe(1);
        expect(hostAudio!.runningSamples).toBeGreaterThanOrEqual(4);
        expect(hostAudio!.peak).toBeGreaterThanOrEqual(HOST_AUDIO_SILENCE_PEAK);

        // Success outcome cue + outcome card WCAG contrast & >=44px #btn-restart
        const cuesBeforeWin = Number(afterActionSnap.metrics.audioCueCount ?? 0);
        await page.keyboard.press("KeyW");
        await page.waitForTimeout(140);
        const winSnap = await readSnapshot(page);
        expect(winSnap.phase).toBe("cleared");
        expect(Number(winSnap.metrics.audioCueCount ?? 0)).toBeGreaterThan(cuesBeforeWin);
        const winAudit = await auditHudDom(page);
        expect(winAudit.contrastIssues).toEqual([]);
        expect(winAudit.minContrastRatio).toBeGreaterThanOrEqual(4.5);
        expect(winAudit.minTouchPx).toBeGreaterThanOrEqual(44);
        expect(winAudit.overlapIssues).toEqual([]);

        // Restart cleanly -> failure cue works -> multiple restarts produce zero duplicate cues & zero WebGL leaks
        await page.click("#btn-restart");
        await page.waitForTimeout(100);
        const afterRestartSnap = await readSnapshot(page);
        expect(afterRestartSnap.phase).toBe("playing");
        expect(Number(afterRestartSnap.metrics.audioCueCount ?? 0)).toBe(0);

        await page.keyboard.press("KeyF");
        await page.waitForTimeout(140);
        const failSnap = await readSnapshot(page);
        expect(failSnap.phase).toBe("failed");
        expect(Number(failSnap.metrics.audioCueCount ?? 0)).toBe(1);

        const memBaseline = await page.evaluate(() =>
          (window as unknown as { __PM_WEBGL_MEMORY__: () => { geometries: number; textures: number } }).__PM_WEBGL_MEMORY__(),
        );
        for (let r = 1; r <= 5; r += 1) {
          await page.click("#btn-hud-restart");
          await page.waitForTimeout(80);
          if (r === 1 || r === 3 || r === 5) {
            const memAfterRestarts = await page.evaluate(() =>
              (window as unknown as { __PM_WEBGL_MEMORY__: () => { geometries: number; textures: number } }).__PM_WEBGL_MEMORY__(),
            );
            expect(memAfterRestarts.geometries).toBe(memBaseline.geometries);
            expect(memAfterRestarts.textures).toBe(memBaseline.textures);
          }
        }

        // Single action after 5 restarts produces exactly 1 cue (zero duplicate listeners/cues!)
        await page.keyboard.press("Space");
        await page.waitForTimeout(80);
        const postRestartActionSnap = await readSnapshot(page);
        expect(Number(postRestartActionSnap.metrics.audioCueCount ?? 0)).toBe(1);

        // Mute button guarantees strict zero output (audioOutputPeak === 0, audioPeakDelta === 0)
        await page.click("#btn-mute");
        await page.waitForTimeout(60);
        await page.keyboard.press("Space");
        await page.waitForTimeout(90);
        const mutedSnap = await readSnapshot(page);
        expect(mutedSnap.metrics.audioMuted).toBe(true);
        expect(Number(mutedSnap.metrics.audioOutputPeak ?? -1)).toBe(0);
        expect(Number(mutedSnap.metrics.audioPeakDelta ?? -1)).toBe(0);
        expect(Number(mutedSnap.metrics.audioCueCount ?? 0)).toBe(1);

        expect(blockedExternal).toEqual([]);
        expect(errors).toEqual([]);
        await expectDisposedScene(page);

        return { playingPng, pngStats };
      } finally {
        await context.close();
      }
    };

    const warmDesktop = await inspectFixtureDesktop(warmServer.url, "sunlit-craft-ceramic", "light");
    const coolDesktop = await inspectFixtureDesktop(coolServer.url, "atmospheric-twilight-noir", "dark");

    // Two ArtRecipe bindings render measurably distinct palettes (warm R>B vs cool B>R + >15% pixel diff)
    const paletteDiff = computePngDiffRatio(warmDesktop.playingPng, coolDesktop.playingPng);
    expect(paletteDiff).toBeGreaterThan(0.15);
    expect(warmDesktop.pngStats.meanWarmth).toBeGreaterThan(coolDesktop.pngStats.meanWarmth + 15);

    // Mobile Portrait 390x844 check on BOTH fixtures: >=44px touch targets, zero overlap, coherent framing, audible tap
    for (const { url, family, tone } of [
      { url: warmServer.url, family: "sunlit-craft-ceramic", tone: "light" },
      { url: coolServer.url, family: "atmospheric-twilight-noir", tone: "dark" },
    ] as const) {
      const mobileCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      await mobileCtx.addInitScript(IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN);
      const blockedExternal = await attachZeroExternalNetworkGuard(mobileCtx);
      const page = await mobileCtx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
      page.on("console", (msg) => {
        if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
      });

      try {
        await page.goto(`${url}?seed=202`, { waitUntil: "domcontentloaded" });
        await waitForReady(page);
        const menuAudit = await auditHudDom(page);
        expect(menuAudit.artRecipeAttr).toBe(family);
        expect(menuAudit.hudTone).toBe(tone);
        expect(menuAudit.overflowX).toBeLessThanOrEqual(1);
        expect(menuAudit.minTouchPx).toBeGreaterThanOrEqual(44);
        expect(menuAudit.contrastIssues).toEqual([]);
        expect(menuAudit.overlapIssues).toEqual([]);

        await page.tap("#btn-start");
        await page.waitForTimeout(160);
        const playAudit = await auditHudDom(page);
        expect(playAudit.overflowX).toBeLessThanOrEqual(1);
        expect(playAudit.minTouchPx).toBeGreaterThanOrEqual(44);
        expect(playAudit.contrastIssues).toEqual([]);
        expect(playAudit.overlapIssues).toEqual([]);

        // Hero bounds on portrait stay above bottom touch controls and below top bar
        const snap = await readSnapshot(page);
        const hero = snap.objects.find((o) => o.objectId === "hero-focus")?.screenBounds;
        expect(hero).toBeDefined();
        const heroTopPx = hero!.y * 844;
        const heroBottomPx = (hero!.y + hero!.h) * 844;
        const topControls = playAudit.touchControls.filter((c) => c.rect.top < 200);
        const bottomControls = playAudit.touchControls.filter((c) => c.rect.bottom > 640);
        expect(topControls.length).toBeGreaterThanOrEqual(2);
        expect(bottomControls.length).toBeGreaterThanOrEqual(1);
        for (const topBtn of topControls) {
          expect(heroTopPx).toBeGreaterThan(topBtn.rect.bottom);
        }
        for (const bottomBtn of bottomControls) {
          expect(heroBottomPx).toBeLessThan(bottomBtn.rect.top);
        }

        // Tapping touch action button triggers audible cue on mobile
        await page.tap('[data-pm-action="action"]');
        let mobileHostAudio = parseHostAudioObservation(await page.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN));
        for (let i = 0; i < 28; i += 1) {
          await page.waitForTimeout(35);
          mobileHostAudio = parseHostAudioObservation(await page.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN));
          if ((mobileHostAudio?.peak ?? 0) >= HOST_AUDIO_SILENCE_PEAK) break;
        }
        const afterTap = await readSnapshot(page);
        expect(Number(afterTap.metrics.audioCueCount ?? 0)).toBeGreaterThanOrEqual(1);
        expect(mobileHostAudio?.peak ?? 0).toBeGreaterThanOrEqual(HOST_AUDIO_SILENCE_PEAK);

        expect(blockedExternal).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        await mobileCtx.close();
      }
    }
  }, 90_000);

  it("stays safe under reduced-motion and software WebGL (SwiftShader) and binds clockwork-puzzle-pilot HUD + audio cohesively", async () => {
    const { initStudioProject } = await loadStudioHostModule();
    const { Three3DEngineAdapter } = await loadThreeEngineModule();
    const adapter = new Three3DEngineAdapter();

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pm-r4b-lowcap-"));
    tempDirs.push(tmpRoot);

    const ceramicInit = await initStudioProject({
      targetDir: path.join(tmpRoot, "ceramic"),
      name: "LowCap Ceramic",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: "做个阳光庭院守护小游戏；画风：温暖粘土。",
      playtestSuiteVersion: "1.0.0",
    });
    const clockworkInit = await initStudioProject({
      targetDir: path.join(tmpRoot, "clockwork"),
      name: "Clockwork Craft",
      engineId: "three-3d",
      skeletonId: "clockwork-puzzle-pilot",
      initialPrompt: "做个旋转齿轮打开机关盒的游戏",
      playtestSuiteVersion: "1.0.0",
    });

    const ceramicOut = path.join(tmpRoot, "dist-ceramic");
    const clockworkOut = path.join(tmpRoot, "dist-clockwork");
    await adapter.build(ceramicInit.workspaceDir, ceramicOut, DEFAULT_LIMITS);
    await adapter.build(clockworkInit.workspaceDir, clockworkOut, DEFAULT_LIMITS);

    const ceramicServer = await startArtifactServer(ceramicOut);
    const clockworkServer = await startArtifactServer(clockworkOut);

    const bin = await resolveChromiumBinary();
    const swBrowser = await chromium.launch({
      ...(bin.executablePath ? { executablePath: bin.executablePath } : {}),
      headless: true,
      args: [
        ...starterChromiumArgs(process.platform, true),
        "--enable-webgl",
        "--ignore-gpu-blocklist",
      ],
    });
    activeBrowsers.push(swBrowser);

    // 1. Reduced-motion + software WebGL on blank ceramic fixture
    const ceramicCtx = await swBrowser.newContext({
      viewport: { width: 1280, height: 720 },
      reducedMotion: "reduce",
    });
    await ceramicCtx.addInitScript(IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN);
    const blockedCeramic = await attachZeroExternalNetworkGuard(ceramicCtx);
    const ceramicPage = await ceramicCtx.newPage();
    const ceramicErrors: string[] = [];
    ceramicPage.on("pageerror", (e) => ceramicErrors.push(e.message));
    ceramicPage.on("console", (m) => {
      if (m.type() === "error") ceramicErrors.push(m.text());
    });
    try {
      await ceramicPage.goto(`${ceramicServer.url}?seed=55`, { waitUntil: "domcontentloaded" });
      await waitForReady(ceramicPage);
      expect(await readRendererName(ceramicPage)).toMatch(/SwiftShader/i);
      await ceramicPage.click("#btn-start");
      await ceramicPage.waitForTimeout(180);
      const png = await ceramicPage.screenshot({ type: "png" });
      expect(measurePngStats(png).uniqueBuckets).toBeGreaterThanOrEqual(6);
      await ceramicPage.keyboard.press("Space");
      await ceramicPage.waitForTimeout(220);
      const host = parseHostAudioObservation(await ceramicPage.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN));
      expect(host?.peak ?? 0).toBeGreaterThanOrEqual(HOST_AUDIO_SILENCE_PEAK);
      expect(blockedCeramic).toEqual([]);
      expect(ceramicErrors).toEqual([]);
    } finally {
      await ceramicCtx.close();
    }

    // 2. Clockwork puzzle pilot under SwiftShader + reduced-motion: cohesive ArtRecipe HUD, >=4.5:1 contrast, >=44px controls, preserved 360ms audio headroom
    for (const vp of [
      { width: 1280, height: 720, mobile: false },
      { width: 390, height: 844, mobile: true },
    ]) {
      const cwCtx = await swBrowser.newContext({
        viewport: { width: vp.width, height: vp.height },
        hasTouch: vp.mobile,
        isMobile: vp.mobile,
        reducedMotion: "reduce",
      });
      await cwCtx.addInitScript(IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN);
      const blockedCw = await attachZeroExternalNetworkGuard(cwCtx);
      const page = await cwCtx.newPage();
      const cwErrors: string[] = [];
      page.on("pageerror", (e) => cwErrors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") cwErrors.push(m.text());
      });

      try {
        await page.goto(`${clockworkServer.url}?seed=42`, { waitUntil: "domcontentloaded" });
        await waitForReady(page);
        const menuAudit = await auditHudDom(page);
        expect(menuAudit.artRecipeAttr).toBe("tactile-clockwork-diorama");
        expect(menuAudit.overflowX).toBeLessThanOrEqual(1);
        expect(menuAudit.minTouchPx).toBeGreaterThanOrEqual(44);
        expect(menuAudit.contrastIssues).toEqual([]);
        expect(menuAudit.overlapIssues).toEqual([]);

        if (vp.mobile) await page.tap("#btn-start");
        else await page.click("#btn-start");
        await page.waitForFunction(() => {
          const snap = (window as unknown as { __PRESSMAKE__?: { getSnapshot(): StarterSnap } }).__PRESSMAKE__?.getSnapshot();
          return snap?.phase === "playing" && snap.metrics.audioUnlocked === true;
        }, undefined, { timeout: 5_000, polling: 20 });
        await page.waitForTimeout(180);

        const playAudit = await auditHudDom(page);
        expect(playAudit.overflowX).toBeLessThanOrEqual(1);
        expect(playAudit.minTouchPx).toBeGreaterThanOrEqual(44);
        expect(playAudit.contrastIssues).toEqual([]);
        expect(playAudit.overlapIssues).toEqual([]);
        const quietPeak = Number((await readSnapshot(page)).metrics.audioOutputPeak ?? 0);

        // Trigger real gear turn and verify SwiftShader audio headroom & strict mute silence.
        // Start an in-page 10ms sampler BEFORE the click/tap, sample both the game snapshot and
        // the wide-window host audio probe on every tick, and align the 360ms capture window to
        // movesUsed===1 so slow SwiftShader frames and Playwright IPC latency never miss the peak.
        await page.evaluate(() => {
          const w = window as unknown as {
            __PRESSMAKE__: { getSnapshot(): StarterSnap };
            __PRESSMAKE_HOST_AUDIO_PROBE__?: { read?: () => { peak?: number } };
            __PM_AUDIO_PEAK_CAPTURE__?: Promise<number>;
          };
          w.__PM_AUDIO_PEAK_CAPTURE__ = new Promise<number>((resolve) => {
            let peak = 0;
            let moveObservedAt: number | null = null;
            const startedAt = performance.now();
            const timer = window.setInterval(() => {
              const snap = w.__PRESSMAKE__.getSnapshot();
              peak = Math.max(peak, Number(snap.metrics.audioOutputPeak ?? 0));
              const hostPeak = Number(w.__PRESSMAKE_HOST_AUDIO_PROBE__?.read?.()?.peak ?? 0);
              if (Number.isFinite(hostPeak)) peak = Math.max(peak, hostPeak);
              const now = performance.now();
              if (moveObservedAt === null && Number(snap.metrics.movesUsed ?? 0) >= 1) {
                moveObservedAt = now;
              }
              if ((moveObservedAt !== null && now - moveObservedAt >= 360) || now - startedAt >= 5000) {
                window.clearInterval(timer);
                resolve(peak);
              }
            }, 10);
          });
        });
        if (vp.mobile) await page.tap("#btn-gear-a");
        else await page.click("#btn-gear-a");
        const maxPeak = await page.evaluate(async () => {
          const w = window as unknown as { __PM_AUDIO_PEAK_CAPTURE__?: Promise<number> };
          try {
            return (await w.__PM_AUDIO_PEAK_CAPTURE__) ?? 0;
          } finally {
            delete w.__PM_AUDIO_PEAK_CAPTURE__;
          }
        });
        const host = parseHostAudioObservation(await page.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN));
        expect((await readSnapshot(page)).metrics.movesUsed).toBe(1);
        expect(host?.peak ?? 0).toBeGreaterThanOrEqual(HOST_AUDIO_SILENCE_PEAK);
        expect(Math.max(maxPeak, host?.peak ?? 0) - quietPeak).toBeGreaterThanOrEqual(0.25);

        if (vp.mobile) await page.tap("#btn-mute");
        else await page.click("#btn-mute");
        if (vp.mobile) await page.tap("#btn-gear-b");
        else await page.click("#btn-gear-b");
        await page.waitForFunction(() => {
          const hook = (window as unknown as { __PRESSMAKE__: { getSnapshot(): StarterSnap } }).__PRESSMAKE__;
          return hook.getSnapshot().metrics.movesUsed === 2;
        });
        const mutedSnap = await readSnapshot(page);
        expect(mutedSnap.metrics.audioMuted).toBe(true);
        expect(Number(mutedSnap.metrics.audioOutputPeak ?? -1)).toBe(0);

        expect(blockedCw).toEqual([]);
        expect(cwErrors).toEqual([]);
        await expectDisposedScene(page);
      } finally {
        await cwCtx.close();
      }
    }
  }, 90_000);
});
