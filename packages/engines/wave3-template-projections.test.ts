import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parseStageProjectionSnapshot } from "../../apps/workbench/src/bridge-client.js";
import { resolveChromiumBinary } from "../playtest/src/browser.js";
import { GameSnapshotSchema } from "../protocol/src/playtest.js";
import { Godot4EngineAdapter } from "./godot-4/src/adapter.js";
import { Phaser2DEngineAdapter } from "./phaser-2d/src/adapter.js";
import { Three3DEngineAdapter } from "./three-3d/src/adapter.js";

const requirePlaytest = createRequire(new URL("../playtest/package.json", import.meta.url));
const { chromium } = requirePlaytest("playwright-core") as typeof import("../playtest/node_modules/playwright-core/index.js");
const ORIGIN = "http://127.0.0.1:31927";
const NONCE = "wave3-template-bridge-nonce";
const phaser = new Phaser2DEngineAdapter();
const three = new Three3DEngineAdapter();
const godot = new Godot4EngineAdapter();

let browser: Awaited<ReturnType<typeof chromium.launch>>;
beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({
    headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}),
    args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
  });
});
afterAll(async () => { await browser?.close(); });

it.for([
  { template: "sunlit-cove", actor: "hero-sailboat", adapter: phaser },
  { template: "cozy-garden", actor: "scene-root", adapter: phaser },
  { template: "neon-survivor", actor: "hero-drone", adapter: phaser },
  { template: "gate-rush", actor: "hero-squad", adapter: phaser },
  { template: "pixel-dash", actor: "hero-fox", adapter: phaser },
  { template: "skyward-drift", actor: "hero-glider", adapter: three },
  { template: "voxel-arena", actor: "hero-mech", adapter: three },
  { template: "lantern-hopper", actor: "hero-lantern", adapter: godot },
  { template: "puzzle-room-3d", actor: "hero-explorer", adapter: godot },
])("$template publishes bounded hierarchy and real metadata from its built game", async ({ template, actor, adapter }, context) => {
  if (adapter === godot) {
    const status = await godot.detectEnvironment();
    if (!status.available) context.skip(true, status.details);
  }
  const temp = await mkdtemp(path.join(os.tmpdir(), "pressmake-wave3-template-"));
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  try {
    const projectDir = path.join(temp, "workspace");
    const out = path.join(temp, "artifact");
    await adapter.scaffold(projectDir, template, "Wave 3 Preview Fixture");
    const artifact = await adapter.build(projectDir, out, { timeoutMs: 30_000 });
    const files = new Map(artifact.manifest.files.map((file) => [`/${file.path}`, file]));
    const entry = artifact.manifest.entry;
    await page.route(`${ORIGIN}/**`, async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/host") return route.fulfill({
        contentType: "text/html",
        body: `<iframe title="Game" src="/${entry}?pm_bridge=1&seed=42" width="850" height="480"></iframe>`,
      });
      if (pathname === "/__pm_bridge_nonce") return route.fulfill({
        json: { protocolVersion: 1, nonce: NONCE, parentOrigin: "pressmake://workbench" },
      });
      const entryFile = files.get(pathname);
      if (!entryFile) return route.fulfill({ status: 404 });
      return route.fulfill({
        contentType: entryFile.contentType ?? "application/octet-stream",
        body: await readFile(path.join(out, entryFile.path)),
      });
    });
    await page.goto(`${ORIGIN}/host`, { waitUntil: "domcontentloaded", timeout: 90_000 });
    await page.locator("iframe").waitFor({ state: "attached", timeout: 30_000 });
    const frameUrlRe = new RegExp(`/${entry}\\?`);
    let frame = page.frame({ url: frameUrlRe });
    const frameDeadline = Date.now() + 30_000;
    while (!frame && Date.now() < frameDeadline) {
      await page.waitForTimeout(100);
      frame = page.frame({ url: frameUrlRe });
    }
    expect(frame, `Expected preview iframe matching ${frameUrlRe}`).toBeTruthy();
    await frame!.waitForLoadState("domcontentloaded", { timeout: 60_000 });
    const projectionTimeoutMs = process.env.CI ? 45_000 : 15_000;
    const projection = await frame!.evaluate(({ nonce, timeoutMs }) => new Promise<unknown>((resolve, reject) => {
      let receiving: MessagePort | null = null;
      const cleanup = () => {
        clearInterval(retry);
        clearTimeout(timeout);
        receiving?.close();
      };
      const connect = () => {
        receiving?.close();
        const { port1, port2 } = new MessageChannel();
        receiving = port1;
        port1.onmessage = ({ data }) => {
          if (data?.type !== "pm:bridge:projection" || !data.objects?.length) return;
          cleanup();
          resolve(data);
        };
        // This fixture supplies the same authenticated envelope as the desktop
        // parent while exercising the artifact in a real browser document.
        window.dispatchEvent(new MessageEvent("message", {
          data: { type: "pm:bridge:connect", protocolVersion: 1, nonce },
          origin: "pressmake://workbench", source: window.parent, ports: [port2],
        }));
      };
      const retry = setInterval(connect, 250);
      const timeout = setTimeout(() => { cleanup(); reject(new Error("No preview bridge projection")); }, timeoutMs);
      connect();
    }), { nonce: NONCE, timeoutMs: projectionTimeoutMs });
    const telemetry = await frame!.evaluate(() => (window as unknown as {
      __PRESSMAKE__: { getSnapshot(): unknown };
    }).__PRESSMAKE__.getSnapshot());
    expect(GameSnapshotSchema.safeParse(telemetry)).toMatchObject({ success: true });
    const parsed = parseStageProjectionSnapshot(projection);
    expect(parsed?.objects.length).toBeLessThanOrEqual(128);
    const root = parsed?.objects.find((node) => node.objectId === "scene-root");
    const children = parsed?.objects.filter((node) => node.parentId === root?.objectId);
    expect(root).toMatchObject({ kind: "scene", visible: true, props: expect.any(Object) });
    expect(children?.length).toBeGreaterThan(0);
    const child = actor === "scene-root" ? children?.[0] : children?.find((node) => node.objectId === actor);
    expect(child).toMatchObject({
      parentId: "scene-root",
      worldPos: { x: expect.any(Number), y: expect.any(Number) },
      visible: expect.any(Boolean),
      props: expect.any(Object),
    });
    if (adapter !== phaser && template !== "lantern-hopper") {
      expect(child?.worldPos?.z).toEqual(expect.any(Number));
    }
    if (template === "voxel-arena" || template === "neon-survivor") {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      await frame!.locator("#btn-start").click();
      const combat = await frame!.evaluate(async () => {
        const hook = (window as unknown as {
          __PRESSMAKE__: { step(ticks: number, input: { boost: boolean }): void; getSnapshot(): unknown };
        }).__PRESSMAKE__;
        hook.step(2, { boost: true });
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        return hook.getSnapshot();
      });
      const state = GameSnapshotSchema.parse(combat);
      expect(state.phase).toBe("playing");
      expect(state.recentEvents).toContain(template === "voxel-arena" ? "pulse_burst" : "boost");
      expect(errors).toEqual([]);
    }
  } finally {
    await page.close();
    await rm(temp, { recursive: true, force: true });
  }
}, 120_000);
