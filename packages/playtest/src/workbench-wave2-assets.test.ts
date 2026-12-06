import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { resolveChromiumBinary } from "./browser.js";

type Request = {
  projectId: string; projectSessionId: string; idempotencyKey?: string; operationId?: string;
  durationSec?: number; query?: string; prompt?: string; expectedRevision?: number; expectedCasVersion?: number; turnToken?: string; assetProfile?: string;
};
type Fixture = {
  projectId: string;
  session: string;
  calls: Array<{ kind: string; request: Request; savedId?: string | null }>;
  release: Record<string, () => void>;
  staleCard?: HTMLButtonElement;
};
interface FixtureWindow extends Window {
  fixture: Fixture;
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
    setActiveTab(tab: "assets"): void;
    syncFromHost(): Promise<unknown>;
  };
}

it("scopes Wave 2 asset controls, stored operation IDs and delayed responses to the current project", async () => {
  const dist = new URL("../../../apps/workbench/dist/", import.meta.url);
  const [index, script, css] = await Promise.all(["index.html", "app.js", "styles.css"].map((file) => readFile(new URL(file, dist))));
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 920 } });
    page.setDefaultTimeout(4500);
    const origin = "http://127.0.0.1:42991";
    const previewOrigin = "http://game.fixture";
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === previewOrigin) return route.fulfill({ body: "<!doctype html><title>Fixture game</title>", contentType: "text/html" });
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/") return route.fulfill({ body: index!, contentType: "text/html" });
      if (url.pathname === "/app.js") return route.fulfill({ body: script!, contentType: "text/javascript" });
      if (url.pathname === "/styles.css") return route.fulfill({ body: css!, contentType: "text/css" });
      return route.abort();
    });
    await page.addInitScript(({ previewOrigin }) => {
      const fixture: Fixture = { projectId: "project-a", session: "session-a", calls: [], release: {} };
      const snapshot = () => ({
        projectSessionId: fixture.session, workspaceDir: `/fixture/${fixture.session}`,
        project: { projectId: fixture.projectId, name: fixture.projectId, engineId: "three-3d", skeletonId: "skyward-drift" },
        pointers: { previewRev: 2, casVersion: 5, updatedAt: new Date().toISOString() },
        syncState: { syncedCasVersion: 5 }, bootstrapState: "ready", config: null, assetsManifest: null,
        constraints: null, preview: null, revisions: [], busyByOtherProcess: false, needsRepair: false, activeTurn: null,
      });
      const wait = (key: string): Promise<void> => new Promise((resolve) => { fixture.release[key] = resolve; });
      const audioResult = (model: string) => ({
        outcome: "completed", provider: "fixture-audio", model, mediaType: "audio/wav",
        bytesBase64: "UklGRg==", sampleRate: 22050, durationSec: 1, costUsd: 0,
      });
      const generateAudio = (kind: string) => async (request: Request) => {
        const savedId = localStorage.getItem(`pressmake.media-operation.${request.projectId}.${kind}`);
        fixture.calls.push({ kind, request, savedId });
        await wait(kind);
        return audioResult(request.projectSessionId);
      };
      Object.assign(window, { fixture, pressmakeDesktop: {
        setWindowTheme: async () => ({}), onStudioEvent() {}, getDesktopInfo: async () => null,
        getAiSettings: async () => ({ activeEngine: "pi-byok", byok: {}, codex: {}, claudeCode: {} }),
        getByokPresets: async () => [], listConfiguredProviders: async () => ["voxa3d", "tripo"], listEngineCatalog: async () => [],
        listManagedProjects: async () => [], getProjectStorageStats: async () => null,
        listProjectSkills: async () => [], getChatHistory: async () => ({ items: [] }),
        getProjectState: async () => snapshot(),
        listWorkspaceFiles: async () => ["assets/loose.jpg", "assets/loose.webp"].map((path) => ({ path, kind: "image", bytes: 123, editable: false })),
        readWorkspaceMediaAsset: async ({ relPath }: { relPath: string }) => ({ path: relPath, kind: "image", bytes: 123 }),
        startPreview: async () => ({
          projectSessionId: fixture.session, baseUrl: previewOrigin + "/", origin: previewOrigin,
          bridgeNonce: "", revision: 2, seed: 1, sceneId: "main",
        }),
        generateSfxAsset: generateAudio("sfx"),
        generateMusicAsset: generateAudio("music"),
        generateModel3dAsset: async (request: Request) => {
          const savedId = localStorage.getItem(`pressmake.media-operation.${request.projectId}.model3d`);
          fixture.calls.push({ kind: "model3d", request, savedId });
          await wait("model3d");
          return { outcome: "completed", provider: "stale-3d", model: "fixture", bytes: 24, glbBase64: "AQIDBA==",
            readiness: { status: "source-only", profile: request.assetProfile, issues: ["missing-humanoid-rig"], actual: { triangles: 240, bytes: 24 } } };
        },
        resumeMediaOperation: async (request: Request) => {
          fixture.calls.push({ kind: "resume", request });
          return { kind: "music", operationId: request.operationId, result: audioResult("recovered-by-id") };
        },
        convertBlendToGlb: async (request: Request) => {
          fixture.calls.push({ kind: "convert", request });
          await wait("convert");
          return { committed: true, revision: { revision: 3 }, assetResult: { outputPath: "assets/stale.glb" } };
        },
        searchAssetLibrary: async (request: Request) => {
          fixture.calls.push({ kind: "search", request });
          if (request.query === "slow") await wait("search");
          return { items: [{ id: "lib0:tile.png", path: `${request.query ?? "first"}.png`, source: "library", kind: "image", bytes: 42 }] };
        },
        useAssetFromLibrary: async (request: Request) => {
          fixture.calls.push({ kind: "use", request });
          await wait("use");
          return { committed: true, revision: { revision: 3 }, assetResult: { targetPath: "assets/stale-library.png", creditsUpdated: true } };
        },
      } });
    }, { previewOrigin });
    await page.goto(`${origin}/?uiMode=developer`);
    await page.evaluate(async () => {
      const ui = (window as unknown as FixtureWindow).__PM_WORKBENCH_TEST__;
      await ui.waitForInit();
      await ui.syncFromHost();
      ui.setActiveTab("assets");
    });
    await page.locator('[data-assets-cat="all"]').click();
    await page.locator("#studio3d-adv-details summary").click();
    const button = (id: string) => page.locator(`#${id}`);
    const calls = () => page.evaluate(() => (window as unknown as FixtureWindow).fixture.calls);
    const waits = () => page.evaluate(() => Object.keys((window as unknown as FixtureWindow).fixture.release).sort());
    const release = (...keys: string[]) => page.evaluate((list) => {
      const fixture = (window as unknown as FixtureWindow).fixture;
      for (const key of list) {
        fixture.release[key]?.();
        delete fixture.release[key];
      }
    }, keys);
    const switchProject = (projectId: string, session: string) => page.evaluate(async ([id, sessionId]) => {
      const w = window as unknown as FixtureWindow;
      w.fixture.projectId = id!;
      w.fixture.session = sessionId!;
      await w.__PM_WORKBENCH_TEST__.syncFromHost();
    }, [projectId, session]);
    const duration = button("ai-audio-duration-input");
    expect(await duration.inputValue()).toBe("2.5");
    expect(await duration.getAttribute("max")).toBe("30");
    const kind = button("ai-audio-kind-select");
    await kind.selectOption("music");
    expect(await duration.inputValue()).toBe("10");
    expect(await duration.getAttribute("min")).toBe("3");
    expect(await duration.getAttribute("max")).toBe("180");
    await kind.selectOption("sfx");
    expect(await duration.inputValue()).toBe("2.5");
    expect(await duration.getAttribute("min")).toBe("0.5");
    await kind.selectOption("music");
    await button("ai-audio-prompt-input").fill("music A");
    await duration.fill("181");
    await button("btn-ai-audio-generate").click();
    expect(await calls()).toHaveLength(0);
    await duration.fill("10");
    await expect.poll(() => page.getByRole("button", { name: "工坊处理" }).count()).toBe(2);
    expect(await page.locator("#assets-ai-audio-section label label, #assets-ai-3d-section label label").count()).toBe(0);

    await button("btn-library-refresh").click();
    const firstCard = page.getByRole("button", { name: "导入当前项目" });
    await firstCard.evaluate((el) => { (window as unknown as FixtureWindow).fixture.staleCard = el as HTMLButtonElement; });
    await button("library-search-input").fill("slow");
    await button("btn-library-refresh").click();
    await button("btn-ai-audio-generate").click();
    const meshPrompt = button("ai-3d-prompt-input");
    const voxaChoice = button("ai-3d-model-select").locator('option[data-provider-id="voxa3d"][data-model-id="textured"]').first();
    await expect.poll(() => voxaChoice.count()).toBe(1);
    const voxaText = (await voxaChoice.textContent())!;
    expect(voxaText).not.toMatch(/Voxa|textured/i);
    await button("ai-3d-model-select").selectOption((await voxaChoice.getAttribute("value"))!);
    await meshPrompt.fill("x".repeat(601));
    expect(await button("ai-3d-prompt-limit").textContent()).toContain("601/600");
    expect(await button("ai-3d-prompt-limit").textContent()).not.toContain("Voxa");
    expect(await meshPrompt.getAttribute("aria-invalid")).toBe("true");
    expect(await button("btn-ai-3d-generate").isDisabled()).toBe(true);
    expect((await calls()).some((x) => x.kind === "model3d")).toBe(false);
    await meshPrompt.fill("x".repeat(599) + "Z");
    expect(await button("btn-ai-3d-generate").isEnabled()).toBe(true);
    await button("btn-ai-3d-generate").click();
    await button("blender-input-path").fill("assets/input.blend");
    await button("blender-output-path").fill("assets/output.glb");
    await button("btn-blender-convert").click();
    await expect.poll(waits).toEqual(["convert", "model3d", "music", "search"]);
    const started = await calls();
    const musicCall = started.find((x) => x.kind === "music")!;
    const meshCall = started.find((x) => x.kind === "model3d")!;
    expect(meshCall.request.prompt).toBe("x".repeat(599) + "Z");
    for (const call of [musicCall, meshCall]) {
      expect(call.request.projectSessionId).toBe("session-a");
      expect(call.request.idempotencyKey).toMatch(/^[\w-]{36}$/);
      expect(call.savedId).toBe(call.request.idempotencyKey);
    }
    expect(started.find((x) => x.kind === "convert")?.request).toMatchObject({
      projectSessionId: "session-a", expectedRevision: 2, expectedCasVersion: 5, turnToken: expect.any(String),
    });

    await switchProject("project-b", "session-b");
    await page.locator('[data-assets-cat="all"]').click();
    await page.evaluate(() => (window as unknown as FixtureWindow).fixture.staleCard?.click());
    expect((await calls()).some((x) => x.kind === "use")).toBe(false);
    expect(await button("ai-3d-operation-id").inputValue()).toBe("");
    await kind.selectOption("sfx");
    await button("ai-audio-prompt-input").fill("coin B");
    await button("btn-ai-audio-generate").click();
    await expect.poll(waits).toContain("sfx");
    await release("convert", "model3d", "music", "search");
    expect(await button("btn-ai-audio-generate").isDisabled()).toBe(true);
    expect(await button("ai-audio-preview-box").isHidden()).toBe(true);
    expect(await button("asset-lightbox-modal").isHidden()).toBe(true);
    expect(await button("blender-status-hint").textContent()).toBe("");
    expect(await button("library-results-list").textContent()).toBe("");

    await release("sfx");
    await expect.poll(() => button("ai-audio-preview-meta").textContent()).toContain("session-b");
    await button("library-search-input").fill("current");
    await button("btn-library-refresh").click();
    await page.getByRole("button", { name: "导入当前项目" }).click();
    await expect.poll(waits).toContain("use");
    expect((await calls()).find((x) => x.kind === "use")?.request).toMatchObject({
      projectSessionId: "session-b", expectedRevision: 2, expectedCasVersion: 5, turnToken: expect.any(String),
    });
    await switchProject("project-a", "reopened-a");
    await page.locator('[data-assets-cat="all"]').click();
    await release("use");
    expect(await button("toast").textContent()).not.toContain("stale-library");
    expect(await button("ai-3d-operation-id").inputValue()).toBe(meshCall.request.idempotencyKey);
    await kind.selectOption("music");
    expect(await button("ai-audio-operation-id").inputValue()).toBe(musicCall.request.idempotencyKey);
    await button("btn-ai-audio-resume").click();
    await expect.poll(() => button("ai-audio-preview-meta").textContent()).toContain("recovered-by-id");
    expect((await calls()).filter((x) => x.kind === "music")).toHaveLength(1);
    expect((await calls()).find((x) => x.kind === "resume")?.request).toMatchObject({
      projectId: "project-a", projectSessionId: "reopened-a", operationId: musicCall.request.idempotencyKey,
    });
    await button("ai-3d-profile-select").selectOption("animated-humanoid");
    await button("ai-3d-prompt-input").fill("animated hero material");
    await button("btn-ai-3d-generate").click();
    await expect.poll(waits).toContain("model3d");
    await release("model3d");
    await expect.poll(() => button("ai-3d-status-hint").textContent()).toContain("仅作源模型（未检测到可用人体骨骼）");
    expect((await calls()).filter(x => x.kind === "model3d").at(-1)?.request.assetProfile).toBe("animated-humanoid");
  } finally {
    await browser.close();
  }
});
