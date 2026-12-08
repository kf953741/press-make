import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { chromiumPlatformArgs, resolveChromiumBinary } from "./browser.js";
import { createBuiltWorkbenchDistLoader } from "./workbench-dist-fixture.js";

const WORKBENCH_ORIGIN = "http://workbench.lan3d.fixture";
const GAME_ORIGIN = "http://game.lan3d.fixture";
const workbenchDist = createBuiltWorkbenchDistLoader();
const ACTION_TIMEOUT_MS = 15_000;
const SUITE_TIMEOUT_MS = 90_000;

function makeMinimalGlbDataUrl(): string {
  // Minimal valid 1-triangle glTF 2.0 binary (.glb) so inline 3D viewer renders cleanly
  const posBuf = Buffer.alloc(36);
  const verts = [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
  ];
  verts.forEach(([x, y, z], i) => {
    posBuf.writeFloatLE(x!, i * 12);
    posBuf.writeFloatLE(y!, i * 12 + 4);
    posBuf.writeFloatLE(z!, i * 12 + 8);
  });
  const jsonObj = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: posBuf.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: posBuf.length }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
    ],
  };
  let jsonBuf = Buffer.from(JSON.stringify(jsonObj), "utf8");
  const padLen = (4 - (jsonBuf.length % 4)) % 4;
  if (padLen > 0) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(padLen, 0x20)]);
  const totalLen = 12 + 8 + jsonBuf.length + 8 + posBuf.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);
  const jsonHead = Buffer.alloc(8);
  jsonHead.writeUInt32LE(jsonBuf.length, 0);
  jsonHead.writeUInt32LE(0x4e4f534a, 4);
  const binHead = Buffer.alloc(8);
  binHead.writeUInt32LE(posBuf.length, 0);
  binHead.writeUInt32LE(0x004e4942, 4);
  const glb = Buffer.concat([header, jsonHead, jsonBuf, binHead, posBuf]);
  return `data:model/gltf-binary;base64,${glb.toString("base64")}`;
}

const TINY_GLB_DATA_URL = makeMinimalGlbDataUrl();
const TINY_PNG_BUF = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

interface Lan3dQaState {
  readMediaCalls: string[];
  manualPreviewCalls: string[];
  resumeCalls: string[];
  copiedTexts: string[];
  lanMode: "single" | "multi" | "legacy" | "no-nic";
  saveOutcome: "pass" | "fail" | "cancel";
  startLanCalls: Array<{ revision?: number; seed?: number; sceneId?: string }>;
  stopLanCalls: number;
  getLanStatusCalls: number;
  aiCalls: number;
  cloudAuthCalls: number;
  paints: number;
  controlKeyListeners?: Set<EventListenerOrEventListenerObject>;
}

type Lan3dFixtureWindow = typeof window & {
  qaLan3d: Lan3dQaState;
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
    setActiveTab(tab: "assets" | "game"): void;
    syncFromHost(): Promise<unknown>;
  };
};

let browser: Browser;
let page: Page;

beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    args: [...chromiumPlatformArgs(), "--enable-unsafe-swiftshader"],
    ...(executablePath ? { executablePath } : {}),
  });
}, SUITE_TIMEOUT_MS);

afterEach(async () => {
  await page?.close();
});

afterAll(async () => {
  await browser?.close();
});

async function openLan3dWorkbench(opts: {
  lanMode?: Lan3dQaState["lanMode"];
  uiMode?: "creator" | "developer";
  rawOnly?: boolean;
} = {}) {
  page = await browser.newPage({ viewport: { width: 1360, height: 880 } });
  page.setDefaultTimeout(ACTION_TIMEOUT_MS);
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === GAME_ORIGIN) {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><title>Fixture 3D Game</title>",
      });
    }
    if (url.origin !== WORKBENCH_ORIGIN) return route.abort();
    if (url.pathname.startsWith("/media/")) {
      return route.fulfill({ contentType: "image/png", body: TINY_PNG_BUF });
    }
    return workbenchDist.fulfillRoute(route, url.pathname);
  });

  await page.addInitScript(
    ({ gameOrigin, tinyGlbDataUrl, initialLanMode, rawOnly }) => {
      const qaLan3d: Lan3dQaState = {
        readMediaCalls: [],
        manualPreviewCalls: [],
        resumeCalls: [],
        copiedTexts: [],
        lanMode: initialLanMode,
        saveOutcome: "pass",
        startLanCalls: [],
        stopLanCalls: 0,
        getLanStatusCalls: 0,
        aiCalls: 0,
        cloudAuthCalls: 0,
        paints: 0,
      };
      const projectId = "proj-ux-3d";
      const sessionId = "session-ux-3d";
      const V1_HEX = "a".repeat(64);
      const V1_LABEL = "V1DIGESTLABEL0001";
      const V2_HEX = "b".repeat(64);
      const V2_LABEL = "V2DIGESTLABEL0002";
      const now = Date.now();
      let currentRev = 1;
      let currentCas = 3;
      let savedTurnRate = 3.1;
      let draftTurnRate = 3.1;
      let sessionDocRev = 1;
      let creatorDirty = false;
      let activeHostLan: Record<string, unknown> | null = null;
      let lanTokenSeq = 0;

      // Seed 4 completed zombie rows + 1 pending + 1 ready unimported task into localStorage
      localStorage.setItem(
        `pressmake.mediaTaskQueue.${projectId}`,
        JSON.stringify(rawOnly ? [{
          operationId: "z-1", kind: "model3d", label: "后台 3D 模型", status: "completed",
          outputPath: "art-source/char_bear_raw.glb", createdAt: now, updatedAt: now,
        }] : [
          { operationId: "z-1", kind: "model3d", label: "后台 3D 模型", status: "completed", outputPath: "art-source/char_bear_raw.glb", createdAt: now - 5000, updatedAt: now - 5000 },
          { operationId: "active-pending-1", kind: "model3d", label: "可爱机械猫", status: "pending", progressPct: 62, createdAt: now - 1000, updatedAt: now - 1000 },
          { operationId: "ready-new-1", kind: "model3d", label: "后台 3D 模型", status: "ready", outputPath: "art-source/new_raw.glb", createdAt: now - 500, updatedAt: now - 500 },
        ]),
      );
      localStorage.setItem(`pressmake.media-operation.${projectId}.model3d`, "z-1");

      const makeRevision = (rev: number) => ({
        revision: rev,
        projectId,
        parentRevision: rev > 1 ? rev - 1 : null,
        commandId: `cmd-v${rev}`,
        sourceRev: rev === 2 ? V2_HEX : V1_HEX,
        artifactDigestHex: rev === 2 ? V2_HEX : V1_HEX,
        artifactDigestLabel: rev === 2 ? V2_LABEL : V1_LABEL,
        evidenceId: `ev-v${rev}`,
        piActiveLeafId: null,
        createdAt: new Date().toISOString(),
        summary: `v${rev}`,
      });

      const buildSnapshot = () => ({
        projectSessionId: sessionId,
        workspaceDir: "/fixture/plush-brawl-3d",
        project: {
          projectId,
          name: "萌宠大乱斗",
          engineId: "three-3d",
          skeletonId: "skyward-drift",
        },
        pointers: { previewRev: currentRev, casVersion: currentCas, updatedAt: new Date().toISOString() },
        syncState: { syncedCasVersion: currentCas },
        bootstrapState: "ready",
        config: {
          schemaVersion: 1,
          specs: [
            {
              key: "turnRate",
              label: "舵向灵敏度",
              type: "number",
              min: 1.8,
              max: 4.8,
              step: 0.1,
              defaultValue: 3.1,
              unit: "rad/s",
              category: "feel",
            },
          ],
          values: { turnRate: savedTurnRate },
        },
        assetsManifest: {
          version: 1,
          slots: rawOnly ? [] : [
            { slotId: "bear", kind: "model3d", label: "胖胖熊", adoptedPath: "assets/models/char_bear.glb", width: 0, height: 0 },
            { slotId: "cat", kind: "model3d", label: "布丁猫", adoptedPath: "assets/models/char_cat.glb", width: 0, height: 0 },
            { slotId: "duck", kind: "model3d", label: "嘎嘎鸭", adoptedPath: "assets/models/char_duck.glb", width: 0, height: 0 },
            { slotId: "shiba", kind: "model3d", label: "玩家阿柴", adoptedPath: "assets/models/char_shiba.glb", width: 0, height: 0 },
          ],
        },
        constraints: null,
        preview: null,
        revisions: currentRev === 2 ? [makeRevision(1), makeRevision(2)] : [makeRevision(1)],
        busyByOtherProcess: false,
        needsRepair: false,
        activeTurn: null,
      });

      const buildCreatorSessionState = () => ({
        projectId,
        projectSessionId: sessionId,
        projectSessionEpoch: 1,
        baseRevision: currentRev,
        documentRevision: sessionDocRev,
        dirty: creatorDirty,
        canUndo: creatorDirty,
        canRedo: false,
        documentView: {
          specs: buildSnapshot().config.specs,
          values: { turnRate: draftTurnRate },
        },
        entityPatchOverlay: creatorDirty ? { "gear-1": { color: "#ef4444" } } : {},
        entities: [],
        bookmarks: [],
        checkpoints: [],
      });

      const workspaceFiles = [
        { path: "art-source/char_bear_raw.glb", kind: "model3d", bytes: 74_448_896, editable: false,
          collectedMediaOperations: [{ kind: "model3d", operationId: "z-1" }] },
        { path: "art-source/char_cat_raw.glb", kind: "model3d", bytes: 69_730_304, editable: false },
        { path: "art-source/char_duck_raw.glb", kind: "model3d", bytes: 68_052_582, editable: false },
        { path: "art-source/char_shiba_raw.glb", kind: "model3d", bytes: 72_037_171, editable: false },
        { path: "assets/models/char_bear.glb", kind: "model3d", bytes: 1_677_721, editable: false },
        { path: "assets/models/char_cat.glb", kind: "model3d", bytes: 1_572_864, editable: false },
        { path: "assets/models/char_duck.glb", kind: "model3d", bytes: 1_468_006, editable: false },
        { path: "assets/models/char_shiba.glb", kind: "model3d", bytes: 3_670_016, editable: false },
      ].filter((file) => !rawOnly || file.path.startsWith("art-source/"));

      Object.assign(window, {
        qaLan3d,
        pressmakeDesktop: {
          setWindowTheme: async () => ({}),
          onStudioEvent() {},
          onMediaJobReady() { return () => {}; },
          getDesktopInfo: async () => null,
          copyTextToClipboard: async (text: string) => {
            qaLan3d.copiedTexts.push(text);
          },
          getAiSettings: async () => ({ activeEngine: "pi-byok", byok: {}, codex: {}, claudeCode: {} }),
          getByokPresets: async () => [],
          listConfiguredProviders: async () => ["voxa3d"],
          listEngineCatalog: async () => [],
          listManagedProjects: async () => [],
          getProjectStorageStats: async () => null,
          listProjectSkills: async () => [],
          getChatHistory: async () => ({ items: [] }),
          getProjectState: async () => buildSnapshot(),
          getCreatorSessionState: async () => buildCreatorSessionState(),
          dispatchEditCommand: async ({ command }: { command: { operationId: string; patch: Record<string, number | boolean | string> } }) => {
            if (typeof command.patch.turnRate === "number") {
              draftTurnRate = command.patch.turnRate;
            }
            sessionDocRev += 1;
            creatorDirty = draftTurnRate !== savedTurnRate;
            return {
              result: {
                status: "accepted",
                operationId: command.operationId,
                documentRevision: sessionDocRev,
                applyPolicy: "hot_patch",
                normalizedPatch: command.patch,
              },
              snapshot: buildCreatorSessionState(),
            };
          },
          createCreatorCheckpoint: async () => {
            if (qaLan3d.saveOutcome === "fail") {
              return {
                ok: false,
                documentRevision: sessionDocRev,
                committedRevision: null,
                persistedMs: 8,
                snapshot: buildCreatorSessionState(),
                reason: "手机竖屏触控门禁未通过",
              };
            }
            if (qaLan3d.saveOutcome === "cancel") {
              return {
                ok: false,
                documentRevision: sessionDocRev,
                committedRevision: null,
                persistedMs: 4,
                snapshot: buildCreatorSessionState(),
                reason: "本次验证已取消",
              };
            }
            currentRev = 2;
            currentCas += 1;
            savedTurnRate = draftTurnRate;
            creatorDirty = false;
            sessionDocRev += 1;
            return {
              ok: true,
              checkpointId: "cp-v2",
              documentRevision: sessionDocRev,
              committedRevision: 2,
              persistedMs: 12,
              snapshot: buildCreatorSessionState(),
            };
          },
          submitTurn: async () => {
            qaLan3d.aiCalls += 1;
            throw new Error("AI should not be invoked during LAN QR flow");
          },
          cloudGetAuthStatus: async () => {
            qaLan3d.cloudAuthCalls += 1;
            return { signedIn: false, cloudBaseUrl: "https://play.bigsmart.cc" };
          },
          listWorkspaceFiles: async () => workspaceFiles,
          readWorkspaceMediaAsset: async ({ relPath, allowLargeGlb }: { relPath: string; allowLargeGlb?: boolean }) => {
            qaLan3d.readMediaCalls.push(relPath);
            if (relPath.startsWith("art-source/")) {
              if (allowLargeGlb) qaLan3d.manualPreviewCalls.push(relPath);
              return {
                path: relPath,
                kind: "model3d",
                bytes: 74_448_896,
                ...(allowLargeGlb ? { dataUrl: tinyGlbDataUrl } : {}),
                glb: { version: 2, meshCount: 1, triangleCount: 1, materialCount: 1, animationCount: 0, selfContained: true },
              };
            }
            return {
              path: relPath,
              kind: "model3d",
              bytes: 1_677_721,
              mimeType: "model/gltf-binary",
              dataUrl: tinyGlbDataUrl,
              glb: { version: 2, meshCount: 1, triangleCount: 8420, materialCount: 1, animationCount: 0, selfContained: true },
            };
          },
          resumeMediaOperation: async ({ kind, operationId }: { kind: string; operationId: string }) => {
            qaLan3d.resumeCalls.push(operationId);
            return {
              kind,
              operationId,
              result: operationId === "active-pending-1"
                ? { outcome: "pending", progressPct: 74 }
                : { outcome: "completed", bytes: 512, glbBase64: tinyGlbDataUrl.split(",")[1] },
            };
          },
          startPreview: async (req?: { revision?: number }) => {
            const rev = req?.revision ?? currentRev;
            return {
              projectSessionId: sessionId,
              baseUrl: `${gameOrigin}/?rev=${rev}`,
              origin: gameOrigin,
              bridgeNonce: "",
              revision: rev,
              isPrebuiltSample: false,
              artifactDigestHex: rev === 2 ? V2_HEX : V1_HEX,
              artifactDigestLabel: rev === 2 ? V2_LABEL : V1_LABEL,
              seed: 42,
              sceneId: "main",
            };
          },
          startLanPreview: async (req: { revision?: number; seed?: number; sceneId?: string }) => {
            qaLan3d.startLanCalls.push({
              ...(req.revision !== undefined ? { revision: req.revision } : {}),
              ...(req.seed !== undefined ? { seed: req.seed } : {}),
              ...(req.sceneId !== undefined ? { sceneId: req.sceneId } : {}),
            });
            if (qaLan3d.lanMode === "no-nic") {
              throw new Error("LAN preview requires a non-loopback IPv4 network interface");
            }
            const rev = req.revision ?? currentRev;
            const digestLabel = rev === 2 ? V2_LABEL : V1_LABEL;
            const token = `0123456789abcdef0123456789abc${String(++lanTokenSeq).padStart(3, "0")}`;
            const seed = req.seed ?? 42;
            const scene = req.sceneId ?? "main";
            const urlA = `http://192.168.31.239:45123/s/${token}/?seed=${seed}&scene=${scene}`;
            const urlB = `http://10.0.0.18:45123/s/${token}/?seed=${seed}&scene=${scene}`;
            const qrA = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect data-qr="primary" data-rev="${rev}" width="10" height="10" fill="#111"/></svg>`;
            const qrB = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle data-qr="secondary" data-rev="${rev}" cx="5" cy="5" r="4" fill="#222"/></svg>`;
            if (qaLan3d.lanMode === "single") {
              activeHostLan = {
                active: true,
                projectId,
                projectSessionId: sessionId,
                url: urlA,
                allUrls: [urlA],
                hostIp: "192.168.31.239",
                port: 45123,
                revision: rev,
                artifactDigestHex: rev === 2 ? V2_HEX : V1_HEX,
                artifactDigestLabel: digestLabel,
                seed,
                sceneId: scene,
                qrSvg: qrA,
                qrSvgByUrl: { [urlA]: qrA },
                expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
              };
              return activeHostLan;
            }
            activeHostLan = {
              active: true,
              projectId,
              projectSessionId: sessionId,
              url: urlA,
              allUrls: [urlA, urlB],
              hostIp: "192.168.31.239",
              port: 45123,
              revision: rev,
              artifactDigestHex: rev === 2 ? V2_HEX : V1_HEX,
              artifactDigestLabel: digestLabel,
              seed,
              sceneId: scene,
              qrSvg: qrA,
              ...(qaLan3d.lanMode === "multi" ? { qrSvgByUrl: { [urlA]: qrA, [urlB]: qrB } } : {}),
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            };
            return activeHostLan;
          },
          getLanPreviewStatus: async () => {
            qaLan3d.getLanStatusCalls += 1;
            return activeHostLan;
          },
          stopLanPreview: async () => {
            qaLan3d.stopLanCalls += 1;
            activeHostLan = null;
            return { ok: true };
          },
        },
      });
    },
    { gameOrigin: GAME_ORIGIN, tinyGlbDataUrl: TINY_GLB_DATA_URL, initialLanMode: opts.lanMode ?? "single", rawOnly: opts.rawOnly ?? false },
  );

  const query = opts.uiMode === "developer" ? "/?uiMode=developer" : "/";
  await page.goto(`${WORKBENCH_ORIGIN}${query}`);
  await page.evaluate(async () => {
    const ui = (window as unknown as Lan3dFixtureWindow).__PM_WORKBENCH_TEST__;
    await ui.waitForInit();
    await ui.syncFromHost();
  });
  return { page, pageErrors, consoleErrors };
}

describe("Workbench LAN Mobile QR Modal & 3D Assets Workshop UX", () => {
  it("renders creator-visible 1-click Stage LAN QR button, reuses active session, preserves desktop stage, and syncs multi-NIC QR + Copy Link", async () => {
    const { page: p, pageErrors, consoleErrors } = await openLan3dWorkbench({ lanMode: "single", uiMode: "creator" });

    // #btn-lan-preview MUST be directly visible in Creator Mode Stage toolbar (NOT buried in #stage-more-popover!)
    const lanBtn = p.locator("#stage-floating-hud #btn-lan-preview");
    await lanBtn.waitFor({ state: "visible" });
    expect(await lanBtn.isDisabled()).toBe(false);

    // Track desktop stage iframe URL before sharing to verify desktop game state is undisturbed
    const iframeSrcBefore = await p.locator("#stage-frame").getAttribute("src");
    await p.locator("#stage-frame").evaluate((el: HTMLIFrameElement) => {
      el.dataset.desktopStateMarker = "running-v1";
    });

    // 1 single desktop click opens scannable QR modal immediately
    await lanBtn.click();
    const modal = p.locator("#lan-preview-modal");
    await modal.waitFor({ state: "visible" });
    await p.locator("#lan-qr-card").waitFor({ state: "visible" });

    const singleText = (await modal.innerText()).trim();
    expect(singleText).toContain("当前版本 v1");
    expect(singleText).toContain("手机连同一个 Wi-Fi，微信或相机扫码即可试玩");
    expect(singleText).toContain("复制链接");
    expect(singleText).toContain("30 分钟后自动关闭");
    expect(singleText).toContain("后台保持");
    expect(singleText).toContain("停止分享");
    expect(singleText).not.toMatch(/seed=|场景\s+main|一次性只读令牌|一次性会话令牌|主推荐/);
    expect(await p.locator("#lan-alt-ip-details").isVisible()).toBe(false);

    // Explicit revision/seed/scene sent, zero AI and zero Cloud auth calls
    expect(await p.evaluate(() => {
      const qa = (window as unknown as Lan3dFixtureWindow).qaLan3d;
      return { startLanCalls: qa.startLanCalls, aiCalls: qa.aiCalls, cloudAuthCalls: qa.cloudAuthCalls };
    })).toEqual({
      startLanCalls: [{ revision: 1, seed: 42, sceneId: "main" }],
      aiCalls: 0,
      cloudAuthCalls: 0,
    });

    // Copy link works and gives inline feedback
    await p.locator("#btn-lan-copy-url").click();
    await expect.poll(() => p.locator("#btn-lan-copy-url").textContent()).toContain("已复制");
    const firstCopied = await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.copiedTexts[0]);
    expect(firstCopied).toMatch(/^http:\/\/192\.168\.31\.239:45123\/s\/[a-f0-9]{32}\/\?seed=42&scene=main$/);

    // Close via 后台保持 keeps server running & desktop stage untouched; reopening reuses active session
    await p.locator("#btn-lan-close-keep").click();
    await modal.waitFor({ state: "hidden" });
    expect(await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.stopLanCalls)).toBe(0);
    await lanBtn.click();
    await modal.waitFor({ state: "visible" });
    await p.locator("#lan-qr-card").waitFor({ state: "visible" });
    expect(await p.evaluate(() => ({
      starts: (window as unknown as Lan3dFixtureWindow).qaLan3d.startLanCalls.length,
      statusChecks: (window as unknown as Lan3dFixtureWindow).qaLan3d.getLanStatusCalls,
    }))).toEqual({ starts: 1, statusChecks: 1 });

    // Close via × also keeps running in background
    await p.locator("#btn-close-lan-modal").click();
    await modal.waitFor({ state: "hidden" });
    expect(await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.stopLanCalls)).toBe(0);

    // Desktop iframe preserved across share + background + reopen
    expect(await p.locator("#stage-frame").getAttribute("src")).toBe(iframeSrcBefore);
    expect(await p.locator("#stage-frame").getAttribute("data-desktop-state-marker")).toBe("running-v1");

    // Reopen and explicitly stop -> revokes URL & clears QR without disrupting desktop iframe
    await lanBtn.click();
    await p.locator("#lan-qr-card").waitFor({ state: "visible" });
    await p.locator("#btn-lan-stop").click();
    await modal.waitFor({ state: "hidden" });
    expect(await p.locator("#lan-qr-img").getAttribute("src")).toBeNull();
    expect(await p.locator("#lan-url-input").inputValue()).toBe("");
    expect(await p.locator("#stage-frame").getAttribute("src")).toBe(iframeSrcBefore);

    // Reopen in multi-NIC mode
    await p.evaluate(() => {
      (window as unknown as Lan3dFixtureWindow).qaLan3d.lanMode = "multi";
    });
    await lanBtn.click();
    await p.locator("#lan-qr-card").waitFor({ state: "visible" });

    const altDetails = p.locator("#lan-alt-ip-details");
    expect(await altDetails.isVisible()).toBe(true);
    expect(await altDetails.evaluate((el: HTMLDetailsElement) => el.open)).toBe(false);
    expect(await p.locator("#lan-alt-ip-summary").textContent()).toContain("扫码打不开？切换网络地址");

    const qrBefore = await p.locator("#lan-qr-img").getAttribute("src");
    expect(qrBefore).toContain("primary");

    // Expand switcher & pick secondary IP -> QR SVG and Copy Link MUST genuinely stay 1:1 synchronized
    await p.locator("#lan-alt-ip-summary").click();
    expect(await altDetails.evaluate((el: HTMLDetailsElement) => el.open)).toBe(true);
    const secondUrl = await p.locator("#lan-url-select option").nth(1).getAttribute("value");
    expect(secondUrl).toContain("10.0.0.18:45123");
    await p.locator("#lan-url-select").selectOption(secondUrl!);

    const qrAfter = await p.locator("#lan-qr-img").getAttribute("src");
    expect(qrAfter).not.toBe(qrBefore);
    expect(qrAfter).toContain("secondary");
    expect(await modal.innerText()).not.toContain("上方二维码对应主推荐 IP");

    await p.locator("#btn-lan-copy-url").click();
    expect(await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.copiedTexts.at(-1))).toBe(secondUrl);

    // A legacy host cannot provide a matching QR for an alternate URL.
    await p.locator("#btn-lan-stop").click();
    await modal.waitFor({ state: "hidden" });
    await p.evaluate(() => { (window as unknown as Lan3dFixtureWindow).qaLan3d.lanMode = "legacy"; });
    await lanBtn.click();
    await p.locator("#lan-qr-card").waitFor({ state: "visible" });
    expect(await altDetails.isVisible()).toBe(false);
    expect(await p.locator("#lan-qr-img").getAttribute("src")).toBe(qrBefore);

    // Verify 960px compact viewport keeps #btn-lan-preview visible without horizontal overflow
    await p.locator("#btn-lan-stop").click();
    await p.setViewportSize({ width: 960, height: 700 });
    await lanBtn.waitFor({ state: "visible" });
    const overflow960 = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow960).toBeLessThanOrEqual(1);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  }, SUITE_TIMEOUT_MS);

  it("unifies Share menu & Cloud Publish LAN CTA, enforces draft-safe 「保存并生成二维码」 -> v2, and handles gate failure + no-NIC retry", async () => {
    const { page: p, pageErrors, consoleErrors } = await openLan3dWorkbench({ lanMode: "single", uiMode: "creator" });
    const modal = p.locator("#lan-preview-modal");

    // 1) Share menu entry invokes unified preview-stage controller
    await p.locator("#btn-export-zip").click();
    await p.locator("#btn-export-lan-share").click();
    await modal.waitFor({ state: "visible" });
    await p.locator("#lan-qr-card").waitFor({ state: "visible" });
    expect(await p.locator("#lan-version-badge").textContent()).toContain("v1");
    await p.locator("#btn-lan-stop").click();
    await modal.waitFor({ state: "hidden" });

    // 2) Cloud Publish panel LAN CTA invokes the EXACT same preview-stage controller
    await p.evaluate(() => {
      (window as unknown as Lan3dFixtureWindow & { __PM_WORKBENCH_TEST__: { openCloudPublish(): void } })
        .__PM_WORKBENCH_TEST__.openCloudPublish();
    });
    await p.locator("#cloud-publish-modal").waitFor({ state: "visible" });
    await p.locator('[data-cloud-mode="lan-qr"]').click();
    await p.locator('[data-cloud-action="open-lan-share"]').click();
    await p.locator("#cloud-publish-modal").waitFor({ state: "hidden" });
    await modal.waitFor({ state: "visible" });
    await p.locator("#lan-qr-card").waitFor({ state: "visible" });
    expect(await p.locator("#lan-version-badge").textContent()).toContain("v1");
    await p.locator("#btn-lan-stop").click();
    await modal.waitFor({ state: "hidden" });

    const startsBeforeDirty = await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.startLanCalls.length);

    // 3) Dirty live draft edit MUST NOT serve stale v1 QR -> shows 「保存并生成二维码」 with empty QR area
    await p.locator("#quick-turnRate").evaluate((el: HTMLInputElement) => {
      el.value = "4.2";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await expect.poll(() => p.locator("#btn-quick-save").isDisabled()).toBe(false);

    await p.locator("#btn-lan-preview").click();
    await modal.waitFor({ state: "visible" });
    expect(await p.locator("#lan-qr-card").isVisible()).toBe(false);
    expect(await p.locator("#lan-qr-img").getAttribute("src")).toBeNull();
    expect(await p.locator("#btn-lan-primary-action").textContent()).toBe("保存并生成二维码");
    expect(await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.startLanCalls.length)).toBe(startsBeforeDirty);

    // 4) Gate failure during save keeps draft & old playable, leaves QR empty, offers retry
    await p.evaluate(() => {
      (window as unknown as Lan3dFixtureWindow).qaLan3d.saveOutcome = "fail";
    });
    await p.locator("#btn-lan-primary-action").click();
    await expect.poll(() => p.locator("#lan-action-desc").textContent()).toContain("手机竖屏触控门禁未通过");
    expect(await p.locator("#lan-qr-card").isVisible()).toBe(false);
    expect(await p.locator("#lan-qr-img").getAttribute("src")).toBeNull();
    expect(await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.startLanCalls.length)).toBe(startsBeforeDirty);

    // 5) Retry save passes -> promotes & remounts v2 -> generates v2 QR!
    await p.evaluate(() => {
      (window as unknown as Lan3dFixtureWindow).qaLan3d.saveOutcome = "pass";
    });
    await p.locator("#btn-lan-primary-action").click();
    await p.locator("#lan-qr-card").waitFor({ state: "visible" });
    expect(await p.locator("#lan-version-badge").textContent()).toContain("v2");
    expect(await p.locator("#lan-qr-img").getAttribute("src")).toContain('data-rev%3D%222%22');
    expect(await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.startLanCalls.at(-1))).toEqual({
      revision: 2,
      seed: 42,
      sceneId: "main",
    });

    // 6) No usable LAN IPv4 address -> troubleshooting checklist + Retry recovers cleanly
    await p.locator("#btn-lan-stop").click();
    await modal.waitFor({ state: "hidden" });
    await p.evaluate(() => {
      (window as unknown as Lan3dFixtureWindow).qaLan3d.lanMode = "no-nic";
    });
    await p.locator("#btn-lan-preview").click();
    await p.locator("#lan-action-card").waitFor({ state: "visible" });
    expect(await p.locator("#lan-qr-card").isVisible()).toBe(false);
    expect(await p.locator("#lan-troubleshoot-list").isVisible()).toBe(true);
    expect(await p.locator("#lan-action-title").textContent()).toContain("未检测到可用的局域网地址");
    await p.evaluate(() => {
      (window as unknown as Lan3dFixtureWindow).qaLan3d.lanMode = "single";
    });
    await p.locator("#btn-lan-primary-action").click();
    await p.locator("#lan-qr-card").waitFor({ state: "visible" });
    expect(await p.locator("#lan-version-badge").textContent()).toContain("v2");

    expect(await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.aiCalls)).toBe(0);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  }, SUITE_TIMEOUT_MS);

  it("hides 71 MB RAW models, clears completed zombie rows, guards >20 MB files, removes jargon, and fits 960px cleanly", async () => {
    const { page: p, pageErrors, consoleErrors } = await openLan3dWorkbench({ uiMode: "creator" });

    // Switch to Assets tab (three-3d defaults to 3D Models category)
    await p.evaluate(() => {
      (window as unknown as Lan3dFixtureWindow).__PM_WORKBENCH_TEST__.setActiveTab("assets");
    });
    await p.locator("#studio3d-shell").waitFor({ state: "visible" });

    // Wait for shelf to populate with the 4 optimized game models
    const mainShelfButtons = p.locator("#studio3d-shelf-list > button.studio3d-shelf-item");
    await expect.poll(() => mainShelfButtons.count()).toBeGreaterThanOrEqual(4);
    const shelfText = await p.locator("#studio3d-shelf-list").innerText();
    expect(shelfText).toContain("胖胖熊");
    expect(shelfText).toContain("布丁猫");
    expect(shelfText).toContain("嘎嘎鸭");
    expect(shelfText).toContain("玩家阿柴");
    expect(shelfText).not.toContain("char bear raw");

    // Auto-select MUST load the first optimized game model and NEVER read any 71 MB art-source/*_raw.glb
    await expect.poll(() => p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.readMediaCalls)).toEqual([
      "assets/models/char_bear.glb",
    ]);
    expect(await p.locator("#studio3d-viewport-title").textContent()).toBe("胖胖熊");
    expect(await p.locator("#studio3d-size-pill").textContent()).toContain("MB");
    expect(await p.locator("#btn-studio3d-equip").textContent()).toBe("用到游戏里");
    expect(await p.locator("#btn-studio3d-spin").getAttribute("aria-pressed")).toBe("false");
    expect(await p.locator("#btn-studio3d-reset").isVisible()).toBe(true);

    // Real Chromium on-demand render verification: once static GLB finishes loading, idle rAF MUST be 0!
    await expect.poll(() => p.locator("#studio3d-telemetry").textContent()).toContain("1 面");
    const idleRafCount = await p.evaluate(async () => {
      const origRaf = window.requestAnimationFrame.bind(window);
      let calls = 0;
      window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        calls++;
        return origRaf(cb);
      }) as typeof window.requestAnimationFrame;
      await new Promise((r) => setTimeout(r, 280));
      window.requestAnimationFrame = origRaf;
      return calls;
    });
    expect(idleRafCount).toBe(0);

    // Zombie completed rows must be silently removed; only active pending + unimported ready appear
    const taskStrip = p.locator("#studio3d-task-strip");
    await taskStrip.waitFor({ state: "visible" });
    const stripText = await taskStrip.innerText();
    expect(stripText).toContain("正在生成 3D 模型「可爱机械猫」");
    expect(stripText).toContain("新 3D 模型已生成好");
    expect(stripText).toContain("放入项目");
    expect(stripText).toContain("暂不导入");
    expect(stripText).not.toContain("已完成");
    expect(stripText).not.toContain("71.0 MB");

    await taskStrip.getByRole("button", { name: "查看进度" }).click();
    await expect.poll(() => taskStrip.innerText(), { timeout: ACTION_TIMEOUT_MS }).toContain("74%");
    await taskStrip.getByRole("button", { name: "放入项目" }).click();
    await expect.poll(() => taskStrip.innerText()).not.toContain("新 3D 模型已生成好");
    expect(await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.resumeCalls)).toEqual([
      "active-pending-1",
      "ready-new-1",
    ]);

    // Plain-language jargon audit across the entire visible Assets panel
    const visibleAssetsText = await p.locator("#view-assets").innerText();
    expect(visibleAssetsText).not.toContain("恢复 / 拉取结果");
    expect(visibleAssetsText).not.toContain("后台 3D 模型");
    expect(visibleAssetsText).not.toContain("Voxa3D");
    expect(visibleAssetsText).not.toContain("PBR 材质 (textured)");
    expect(visibleAssetsText).not.toContain("Blender 转换");

    // Style selector uses plain Chinese & prompt counter omits vendor name
    const styleOptions = await p.locator("#ai-3d-model-select option").allTextContents();
    expect(styleOptions.some((t) => t.includes("带贴图（推荐）"))).toBe(true);
    expect(styleOptions.some((t) => t.includes("纯白模"))).toBe(true);
    expect(styleOptions.join(" ")).not.toMatch(/Voxa3D|\(textured\)/i);

    await p.locator("#ai-3d-prompt-input").fill("a".repeat(601));
    const limitText = (await p.locator("#ai-3d-prompt-limit").textContent()) ?? "";
    expect(limitText).toContain("601/600");
    expect(limitText).toContain("预设另占");
    expect(limitText).not.toContain("Voxa3D");
    await p.locator("#ai-3d-prompt-input").fill("");

    // Collapsed RAW backup drawer at bottom of shelf -> clicking 71 MB RAW triggers manual guard WITHOUT loading!
    const rawDetails = p.locator("#studio3d-raw-backup-details");
    expect(await rawDetails.evaluate((el: HTMLDetailsElement) => el.open)).toBe(false);
    expect(await rawDetails.locator("summary").textContent()).toContain("高模源文件备份 (4)");
    await rawDetails.locator("summary").click();
    expect(await rawDetails.innerText()).toContain("未压缩源文件，不直接进游戏");

    await rawDetails.locator('button[data-rel-path="art-source/char_bear_raw.glb"]').click();
    const guard = p.locator("#studio3d-large-guard");
    await guard.waitFor({ state: "visible" });
    expect(await guard.innerText()).toContain("71.0 MB · 原始高模文件较大");
    expect(await guard.innerText()).toContain("仍要加载 3D 预览");
    // Must STILL not have fetched the 71 MB file!
    expect(await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.readMediaCalls)).toEqual([
      "assets/models/char_bear.glb",
    ]);

    // Explicit approval reaches the host request and the resulting GLB renders.
    await p.locator("#btn-studio3d-force-load-large").click();
    await expect.poll(() => p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.readMediaCalls)).toEqual([
      "assets/models/char_bear.glb",
      "art-source/char_bear_raw.glb",
    ]);
    await expect.poll(() => p.locator("#studio3d-telemetry").textContent(), { timeout: ACTION_TIMEOUT_MS }).toContain("1 面");
    expect(await guard.isVisible()).toBe(false);
    expect(await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.manualPreviewCalls)).toEqual([
      "art-source/char_bear_raw.glb",
    ]);

    const visibleCanvas = p.locator("#studio3d-viewport-canvas-wrap canvas:visible");
    await visibleCanvas.waitFor();
    await p.evaluate(() => {
      const qa = (window as unknown as Lan3dFixtureWindow).qaLan3d;
      const countPaint = (canvas: HTMLCanvasElement | OffscreenCanvas) => {
        if (canvas instanceof HTMLCanvasElement && canvas.classList.contains("studio3d-inline-canvas")) qa.paints++;
      };
      const fill = CanvasRenderingContext2D.prototype.fillRect;
      CanvasRenderingContext2D.prototype.fillRect = function (...args) {
        countPaint(this.canvas);
        return fill.apply(this, args);
      };
      if (typeof WebGL2RenderingContext !== "undefined") {
        const clear = WebGL2RenderingContext.prototype.clear;
        WebGL2RenderingContext.prototype.clear = function (mask) {
          countPaint(this.canvas);
          return clear.call(this, mask);
        };
      }
    });
    const paints = () => p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.paints);
    const bounds = (await visibleCanvas.boundingBox())!;
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    const beforeDrag = await paints();
    await p.mouse.move(x, y);
    await p.mouse.down();
    await p.mouse.move(x + 48, y + 20, { steps: 5 });
    await p.mouse.up();
    await expect.poll(paints, { timeout: ACTION_TIMEOUT_MS }).toBeGreaterThan(beforeDrag);
    await expect.poll(() => p.evaluate(async () => {
      const qa = (window as unknown as Lan3dFixtureWindow).qaLan3d;
      const before = qa.paints;
      await new Promise((resolve) => setTimeout(resolve, 180));
      return qa.paints - before;
    }), { timeout: ACTION_TIMEOUT_MS }).toBe(0);

    const beforeZoom = await paints();
    await visibleCanvas.hover();
    await p.mouse.wheel(0, -120);
    await expect.poll(paints, { timeout: ACTION_TIMEOUT_MS }).toBeGreaterThan(beforeZoom);
    await p.locator("#btn-studio3d-wire").click();
    await p.locator("#btn-studio3d-reset").click();
    const usesWebGl = await p.locator(".studio3d-inline-canvas.lightbox-glb-webgl-canvas").count() === 1;
    if (usesWebGl) {
      await p.evaluate(() => {
        const listeners = new Set<EventListenerOrEventListenerObject>();
        (window as unknown as Lan3dFixtureWindow).qaLan3d.controlKeyListeners = listeners;
        const add = document.addEventListener.bind(document);
        const remove = document.removeEventListener.bind(document);
        document.addEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
          if (type === "keyup" && (options === true || (typeof options === "object" && options.capture))) {
            listeners.add(listener);
          }
          add(type, listener, options);
        };
        document.removeEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
          if (type === "keyup") listeners.delete(listener);
          remove(type, listener, options);
        };
      });
      await p.keyboard.down("Control");
      expect(await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.controlKeyListeners?.size)).toBe(1);
    }
    await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).__PM_WORKBENCH_TEST__.setActiveTab("game"));
    expect(await p.locator(".studio3d-inline-canvas.lightbox-glb-webgl-canvas").count()).toBe(0);
    if (usesWebGl) {
      expect(await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.controlKeyListeners?.size)).toBe(0);
      await p.keyboard.up("Control");
    }
    const beforeResume = await paints();
    await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).__PM_WORKBENCH_TEST__.setActiveTab("assets"));
    await visibleCanvas.waitFor();
    await expect.poll(paints, { timeout: ACTION_TIMEOUT_MS }).toBeGreaterThan(beforeResume);
    expect(await p.locator("#btn-studio3d-wire").getAttribute("aria-pressed")).toBe("true");

    // Verify 960px narrow viewport has zero horizontal overflow in both dark and light themes
    await p.setViewportSize({ width: 960, height: 700 });
    for (const theme of ["dark", "light"] as const) {
      await p.evaluate((nextTheme) => {
        document.getElementById("appWindow")?.setAttribute("data-theme", nextTheme);
      }, theme);
      const metrics = await p.evaluate(() => {
        const shell = document.getElementById("studio3d-shell")!;
        const pane = document.getElementById("studio3d-viewport-pane")!;
        return {
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          shellOverflow: shell.scrollWidth - shell.clientWidth,
          paneOverflow: pane.scrollWidth - pane.clientWidth,
        };
      });
      expect(metrics.docOverflow, `doc overflow (${theme})`).toBeLessThanOrEqual(1);
      expect(metrics.shellOverflow, `shell overflow (${theme})`).toBeLessThanOrEqual(1);
      expect(metrics.paneOverflow, `pane overflow (${theme})`).toBeLessThanOrEqual(1);
    }

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  }, SUITE_TIMEOUT_MS);

  it("keeps a RAW-only project usable and never recreates an archived legacy task", async () => {
    const { page: p } = await openLan3dWorkbench({ rawOnly: true });
    await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).__PM_WORKBENCH_TEST__.setActiveTab("assets"));
    const details = p.locator("#studio3d-raw-backup-details");
    await details.waitFor();
    expect(await p.locator("#studio3d-shelf-list").innerText()).toContain("此项目只有高模源文件");
    expect(await p.locator("#studio3d-task-strip").isVisible()).toBe(false);
    await expect.poll(() => p.evaluate(() => [
      localStorage.getItem("pressmake.mediaTaskQueue.proj-ux-3d"),
      localStorage.getItem("pressmake.media-operation.proj-ux-3d.model3d"),
    ]), { timeout: ACTION_TIMEOUT_MS }).toEqual(["[]", null]);
    await details.locator("summary").click();
    await details.locator('button[data-rel-path="art-source/char_bear_raw.glb"]').click();
    await p.locator("#studio3d-large-guard").waitFor();
    expect(await p.evaluate(() => (window as unknown as Lan3dFixtureWindow).qaLan3d.readMediaCalls)).toEqual([]);
  }, SUITE_TIMEOUT_MS);
});
