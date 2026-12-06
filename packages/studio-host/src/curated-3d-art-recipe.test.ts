import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { chromiumPlatformArgs, resolveChromiumBinary } from "@pressmake/playtest";
import {
  ART_RECIPE_FAMILY_IDS,
  GameSnapshotSchema,
  StagePatchAckSchema,
} from "@pressmake/protocol";

const ORIGIN = "http://127.0.0.1:31929";
const NONCE = "curated-3d-art-recipe-bridge-nonce";
const three = new Three3DEngineAdapter();
const softwareWebgl = process.env.CI === "true";

const CURATED_THREE_TEMPLATES = [
  "toy-warehouse-night-race",
  "reedlight-post",
  "sand-kite-rescue",
  "skyward-drift",
  "voxel-arena",
] as const;

let browser: Browser;

beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    ...(executablePath ? { executablePath } : {}),
    args: [
      ...chromiumPlatformArgs(), "--enable-unsafe-swiftshader",
      ...(softwareWebgl ? ["--use-gl=angle", "--use-angle=swiftshader"] : []),
    ],
  });
});

afterAll(async () => {
  await browser?.close();
});

describe("Curated 3D Templates — Live world-art-recipe Switching & Restore", () => {
  it.each([...CURATED_THREE_TEMPLATES])(
    "%s exposes world-art-recipe in live bridge projection, switches all 4 art recipes with strict StagePatchAck, and restores original",
    async (template) => {
      const temp = await mkdtemp(path.join(os.tmpdir(), `pm-art-3d-${template}-`));
      const page = await browser.newPage({ viewport: { width: 720, height: 440 } });
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      try {
        await page.addInitScript(() => {
          const requestFrame = window.requestAnimationFrame.bind(window);
          let frozenAt: number | undefined;
          window.requestAnimationFrame = (callback) => requestFrame((now) => callback(frozenAt ?? now));
          Object.assign(window, {
            freezeArtTestFrames: () => { frozenAt = performance.now(); },
            resumeArtTestFrames: () => { frozenAt = undefined; },
          });
        });
        const projectDir = path.join(temp, "workspace");
        const outDir = path.join(temp, "artifact");
        await three.scaffold(projectDir, template, `Live Art Test ${template}`);
        const validation = await three.validate(projectDir, { timeoutMs: 45_000 });
        expect(validation.ok, `${template} validate failed: ${JSON.stringify(validation.issues)}`).toBe(true);

        const artifact = await three.build(projectDir, outDir, { timeoutMs: 45_000 });
        const files = new Map(artifact.manifest.files.map((file) => [`/${file.path}`, file]));
        const entry = artifact.manifest.entry;

        await page.route(`${ORIGIN}/**`, async (route) => {
          const pathname = new URL(route.request().url()).pathname;
          if (pathname === "/host") {
            return route.fulfill({
              contentType: "text/html",
              body: `<iframe title="Game" src="/${entry}?pm_bridge=1&seed=42" width="640" height="360"></iframe>`,
            });
          }
          if (pathname === "/__pm_bridge_nonce") {
            return route.fulfill({
              json: { protocolVersion: 1, nonce: NONCE, parentOrigin: "pressmake://workbench" },
            });
          }
          const entryFile = files.get(pathname);
          if (!entryFile) return route.fulfill({ status: 404 });
          return route.fulfill({
            contentType: entryFile.contentType ?? "application/octet-stream",
            body: await readFile(path.join(outDir, entryFile.path)),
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
        expect(frame, `Expected iframe matching ${frameUrlRe}`).toBeTruthy();
        await frame!.waitForLoadState("domcontentloaded", { timeout: 60_000 });

        const bridgeTimeoutMs = softwareWebgl ? 60_000 : 30_000;
        const result = await frame!.evaluate(
          ({ nonce, families, timeoutMs }) =>
            new Promise<{
              initialProjection: Record<string, unknown>;
              originalPixels: number[];
              renderer: string | null;
              resumedTick: number;
              frozenTick: number;
              patches: Array<{
                target: string;
                reply: Record<string, unknown>;
                projectedArtId: unknown;
                pixels: number[];
              }>;
              restored: {
                reply: Record<string, unknown>;
                projectedArtId: unknown;
                pixels: number[];
              };
            }>((resolve, reject) => {
              let port: MessagePort | null = null;
              let lastProjection: Record<string, unknown> | null = null;
              let reqCounter = 0;
              const pending = new Map<string, (msg: Record<string, unknown>) => void>();

              const finishErr = (err: Error) => {
                clearInterval(retry);
                clearTimeout(overallTimer);
                port?.close();
                reject(err);
              };

              const sendReq = (payload: Record<string, unknown>, expectedType: string, label: string) =>
                new Promise<Record<string, unknown>>((res, rej) => {
                  if (!port) return rej(new Error("Port disconnected"));
                  const reqId = `art-req-${++reqCounter}`;
                  const t = setTimeout(() => {
                    pending.delete(reqId);
                    rej(new Error(`Timed out waiting for ${expectedType} (${label})`));
                  }, 10_000);
                  pending.set(reqId, (msg) => {
                    if (msg.type !== expectedType) return;
                    clearTimeout(t);
                    res(msg);
                  });
                  port.postMessage({ ...payload, reqId });
                });

              const sendPatch = (artRecipeId: string, rev: number, opId: string) =>
                sendReq(
                  {
                    type: "pm:bridge:patch_object",
                    objectId: "world-art-recipe",
                    patch: { artRecipeId },
                    documentRevision: rev,
                    operationId: opId,
                    applyPolicy: "live",
                  },
                  "pm:bridge:object_patched",
                  artRecipeId,
                );

              const waitTwoFrames = () => new Promise<void>((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
              });
              const afterRendering = <T>(read: () => T) => waitTwoFrames().then(read);
              const hooks = () => window as unknown as {
                freezeArtTestFrames(): void;
                resumeArtTestFrames(): void;
                __PRESSMAKE__: { getSnapshot(): { tick: number } };
              };
              const canvas = () => Array.from(document.querySelectorAll("canvas"))
                .filter((el) => el.clientWidth > 0 && el.clientHeight > 0)
                .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0]!;
              const sample = document.createElement("canvas");
              sample.width = 48;
              sample.height = 27;
              const ctx = sample.getContext("2d", { willReadFrequently: true })!;
              const readPixels = () => {
                ctx.clearRect(0, 0, sample.width, sample.height);
                ctx.drawImage(canvas(), 0, 0, sample.width, sample.height);
                return Array.from(ctx.getImageData(0, 0, sample.width, sample.height).data);
              };
              let startedFlow = false;
              const runFlow = async () => {
                if (startedFlow || !lastProjection) return;
                startedFlow = true;
                clearInterval(retry);
                const initialProjection = lastProjection;
                await sendReq({ type: "pm:bridge:restart", seed: 42, autoPlay: true }, "pm:bridge:restarted", "restart");
                await waitTwoFrames();
                const gl = canvas().getContext("webgl2");
                const debugInfo = gl?.getExtension("WEBGL_debug_renderer_info");
                const renderer = debugInfo ? String(gl?.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)) : null;
                hooks().freezeArtTestFrames();
                await waitTwoFrames();
                const originalPixels = await afterRendering(readPixels);
                const frozenTick = hooks().__PRESSMAKE__.getSnapshot().tick;

                const patches: Array<{
                  target: string;
                  reply: Record<string, unknown>;
                  projectedArtId: unknown;
                  pixels: number[];
                }> = [];

                let rev = 1;
                for (const family of families) {
                  const reply = await sendPatch(family, rev, `op-${family}-${rev}`);
                  const pixels = await afterRendering(readPixels);
                  const objects = ((lastProjection?.objects as Array<Record<string, unknown>>) ?? []);
                  const artObj = objects.find((o) => o.objectId === "world-art-recipe");
                  patches.push({
                    target: family,
                    reply,
                    projectedArtId: (artObj?.props as Record<string, unknown> | undefined)?.artRecipeId,
                    pixels,
                  });
                  rev += 1;
                }

                const restoreReply = await sendPatch("original", rev, `op-restore-${rev}`);
                const restoredPixels = await afterRendering(readPixels);
                const restoredObjects = ((lastProjection?.objects as Array<Record<string, unknown>>) ?? []);
                const restoredArtObj = restoredObjects.find((o) => o.objectId === "world-art-recipe");

                hooks().resumeArtTestFrames();
                const resumedTick = await afterRendering(() => hooks().__PRESSMAKE__.getSnapshot().tick);
                clearTimeout(overallTimer);
                port?.close();
                resolve({
                  initialProjection,
                  originalPixels,
                  renderer,
                  resumedTick,
                  frozenTick,
                  patches,
                  restored: {
                    reply: restoreReply,
                    projectedArtId: (restoredArtObj?.props as Record<string, unknown> | undefined)?.artRecipeId,
                    pixels: restoredPixels,
                  },
                });
              };

              const connect = () => {
                if (startedFlow) return;
                port?.close();
                const ch = new MessageChannel();
                port = ch.port1;
                port.onmessage = ({ data }) => {
                  const msg = data as Record<string, unknown> | null;
                  if (!msg || typeof msg !== "object") return;
                  if (msg.type === "pm:bridge:projection") {
                    lastProjection = msg;
                    const objects = Array.isArray(msg.objects) ? msg.objects : [];
                    if (!startedFlow && objects.some((o: Record<string, unknown>) => o.objectId === "world-art-recipe")) {
                      void runFlow().catch((e) => finishErr(e instanceof Error ? e : new Error(String(e))));
                    }
                    return;
                  }
                  if (typeof msg.reqId === "string") {
                    const cb = pending.get(msg.reqId);
                    if (cb) {
                      pending.delete(msg.reqId);
                      cb(msg);
                    }
                  }
                };
                port.start();
                window.dispatchEvent(
                  new MessageEvent("message", {
                    data: { type: "pm:bridge:connect", protocolVersion: 1, nonce },
                    origin: "pressmake://workbench",
                    source: window.parent,
                    ports: [ch.port2],
                  }),
                );
              };

              const retry = setInterval(connect, 250);
              const overallTimer = setTimeout(
                () => finishErr(new Error("Timed out waiting for world-art-recipe bridge projection")),
                timeoutMs,
              );
              connect();
            }),
          { nonce: NONCE, families: [...ART_RECIPE_FAMILY_IDS], timeoutMs: bridgeTimeoutMs },
        );

        if (softwareWebgl) expect(result.renderer).toMatch(/swiftshader/i);
        expect(result.resumedTick).toBeGreaterThan(result.frozenTick);
        const rgbDifference = (a: number[], b: number[]) =>
          a.reduce((sum, value, i) => i % 4 === 3 ? sum : sum + Math.abs(value - b[i]!), 0) / (a.length * 0.75);
        expect(result.originalPixels.some((value, i) => i % 4 === 3 && value > 0)).toBe(true);
        expect(rgbDifference(result.originalPixels, result.restored.pixels), `${template} failed to restore the authored colors`)
          .toBeLessThan(3);
        for (const [index, style] of result.patches.entries()) {
          for (const previous of [result.originalPixels, ...result.patches.slice(0, index).map((patch) => patch.pixels)]) {
            expect(rgbDifference(style.pixels, previous), `${template} ${style.target} rendered almost identically`).toBeGreaterThan(3);
          }
        }

        // 1. Initial projection exposes world-art-recipe with artRecipeId live editable prop
        const initialObjects = (result.initialProjection.objects as Array<Record<string, unknown>>) ?? [];
        const artObj = initialObjects.find((o) => o.objectId === "world-art-recipe");
        expect(artObj, `${template} missing world-art-recipe in bridge projection`).toBeDefined();
        expect(artObj?.kind).toBe("art_recipe");
        expect(artObj?.pickable).toBe(false);
        expect((artObj?.props as Record<string, unknown>)?.artRecipeId).toBe("original");
        const editableProps = (artObj?.editableProps as Array<Record<string, unknown>>) ?? [];
        const artProp = editableProps.find((p) => p.key === "artRecipeId");
        expect(artProp).toMatchObject({
          key: "artRecipeId",
          type: "string",
          group: "material",
          applyPolicy: "live",
          defaultValue: "original",
        });
        expect(artProp?.options).toEqual(["original", ...ART_RECIPE_FAMILY_IDS]);

        // 2. All 4 art recipes apply live with strict StagePatchAck and updated projection
        expect(result.patches).toHaveLength(4);
        for (const [idx, step] of result.patches.entries()) {
          expect(step.reply.ok, `${template} patch ${step.target} failed: ${JSON.stringify(step.reply)}`).toBe(true);
          expect(step.reply.objectId).toBe("world-art-recipe");
          expect(step.reply.appliedKeys).toEqual(["artRecipeId"]);
          expect(step.reply.props).toEqual({ artRecipeId: step.target });
          const parsedAck = StagePatchAckSchema.safeParse(step.reply.ack);
          expect(parsedAck.success, `${template} invalid StagePatchAck: ${JSON.stringify(step.reply.ack)}`).toBe(true);
          expect(step.reply.ack).toMatchObject({
            ok: true,
            operationId: `op-${step.target}-${idx + 1}`,
            appliedRevision: idx + 1,
            entityId: "world-art-recipe",
            appliedProps: { artRecipeId: step.target },
            applyPolicy: "live",
          });
          expect(step.projectedArtId).toBe(step.target);
        }

        // 3. Restoring "original" succeeds with strict StagePatchAck and reverts projection
        expect(result.restored.reply.ok).toBe(true);
        expect(StagePatchAckSchema.safeParse(result.restored.reply.ack).success).toBe(true);
        expect(result.restored.reply.ack).toMatchObject({
          ok: true,
          operationId: "op-restore-5",
          appliedRevision: 5,
          entityId: "world-art-recipe",
          appliedProps: { artRecipeId: "original" },
          applyPolicy: "live",
        });
        expect(result.restored.projectedArtId).toBe("original");

        // 4. Playtest snapshot contract stays 100% intact (no schema regression)
        const telemetry = await frame!.evaluate(() =>
          (window as unknown as { __PRESSMAKE__: { getSnapshot(): unknown } }).__PRESSMAKE__.getSnapshot(),
        );
        expect(GameSnapshotSchema.safeParse(telemetry)).toMatchObject({ success: true });

        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);
      } finally {
        await page.close();
        await rm(temp, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
