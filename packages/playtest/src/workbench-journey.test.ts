import { STUDIO_ENGINE_CATALOG } from "@pressmake/protocol";
import type {
  AiSettings,
  FailedCandidateBaseline,
  FailedPlaytestDiagnosis,
  TuningParamSpec,
  UserPromptImageAttachment,
} from "@pressmake/protocol";
import { chromium, type Locator, type Page } from "playwright-core";
import { expect, it } from "vitest";
import { resolveChromiumBinary } from "./browser.js";
import { createBuiltWorkbenchDistLoader } from "./workbench-dist-fixture.js";

const workbenchDist = createBuiltWorkbenchDistLoader();
const WORKBENCH_ORIGIN = "http://workbench.journey";
const STAGE_ORIGIN = "http://127.0.0.1:43127";
const REFERENCE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=",
  "base64",
);
const PROMPT = "给小船加一道蓝色尾迹";
const DIAGNOSIS = "触屏试玩时船只无法转向";
const COMPLETION = "已修复触屏转向并添加蓝色尾迹";
const GAME_ERROR = "Preview simulation: sprite not found";
const SEED = 73;
const SCENE = "cove-main";
const SPECS: TuningParamSpec[] = [
  {
    key: "turnRate", label: "舵向灵敏度", type: "number", category: "feel",
    min: 1.8, max: 4.8, step: 0.1, defaultValue: 3.1, unit: "rad/s",
  },
  {
    key: "boostMultiplier", label: "冲刺倍率", type: "number", category: "feel",
    min: 1.25, max: 2.2, step: 0.05, defaultValue: 1.65, unit: "x",
  },
];

type TuningValues = Record<string, number | boolean>;
type CreateRequest = {
  name: string;
  engineId: string;
  skeletonId: string;
  autoBootstrapV1: boolean;
  initialPrompt?: string;
  preparationId?: string;
  originalRecovery?: { creationId: string; verifyOnly?: boolean; projectId?: string };
};
type EnhanceRequest = {
  prompt: string;
  scope?: "first-playable" | "prepare-original";
  requestId?: string;
};
type TurnRequest = {
  prompt: string;
  originalPrompt?: string;
  turnToken: string;
  expectedRevision: number;
  expectedCasVersion: number;
  userAttachments?: UserPromptImageAttachment[];
  resumeFromCandidateSourceRev?: string;
  resumeCandidateBaseline?: FailedCandidateBaseline;
  resumeFailureContext?: { stage: string; summary: string; details: string[] };
};
type ExportFormat = "web" | "standard" | "mraid" | "source";
type Activity =
  | { kind: "create"; request: CreateRequest }
  | { kind: "enhance"; request: EnhanceRequest }
  | { kind: "cancel-enhance"; requestId?: string }
  | { kind: "open"; projectDir: string }
  | { kind: "preview"; revision: number | null; seed: number; sceneId: string; values: TuningValues }
  | { kind: "tune"; expectedRevision: number; expectedCasVersion: number; tuningPatch: TuningValues }
  | { kind: "turn"; request: TurnRequest }
  | { kind: "export"; format: ExportFormat; revision: number; ctaUrl?: string }
  | { kind: "draft"; expectedBaseRevision: number; expectedBaseCasVersion: number }
  | { kind: "stop-draft" }
  | { kind: "bootstrap" };

const gameHtml = /* html */ `<!doctype html>
  <html lang="en">
    <head>
      <meta charset="utf-8">
      <title>Creator journey preview</title>
      <style>
        body { margin: 0; background: #12526f; color: white; font: 14px system-ui; }
        .hud { padding: 10px; display: grid; gap: 5px; }
        .boat { position: absolute; left: 40%; top: 40%; width: 20%; height: 20%;
          display: grid; place-items: center; background: #ffe3a0; color: #201a12; }
      </style>
      <script src="./game.js" defer></script>
    </head>
    <body>
      <div class="hud">
        <output id="game-revision"></output>
        <output id="game-run"></output>
        <output id="game-tuning"></output>
        <div>
          <button id="play">Play</button>
          <button id="move">Move</button>
          <button id="delay">Delay tuning</button>
          <button id="apply" disabled>Apply tuning</button>
          <button id="log-error">Log error</button>
        </div>
      </div>
      <div class="boat">Boat</div>
    </body>
  </html>`;

function gameScript(preview: Extract<Activity, { kind: "preview" }>): string {
  return `
    const preview = ${JSON.stringify(preview)};
    const workbenchOrigin = ${JSON.stringify(WORKBENCH_ORIGIN)};
    const gameError = ${JSON.stringify(GAME_ERROR)};
    const boat = {
      sceneId: preview.sceneId, objectId: "hero-boat", label: "Boat", kind: "player",
      screenBounds: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 },
    };
    const node = (id) => document.getElementById(id);
    let port;
    let phase = "menu";
    let moves = 0;
    let delayNextTune = false;
    let pendingTune;
    const tuning = { ...preview.values };
    function render() {
      node("game-revision").textContent = preview.revision === null ? "Draft" : "Revision " + preview.revision;
      node("game-run").textContent = phase + " / moves: " + moves;
      node("game-tuning").textContent = "Turn " + tuning.turnRate + " / boost " + tuning.boostMultiplier;
    }
    function project() {
      port?.postMessage({
        type: "pm:bridge:projection", protocolVersion: 1, sceneId: preview.sceneId, seed: preview.seed,
        phase, tick: moves, score: moves, ringsPassed: 0, totalRings: 0, hull: 1, maxHull: 1,
        boostCharge: 0, objects: [boat], viewport: { cssWidth: innerWidth, cssHeight: innerHeight, dpr: devicePixelRatio },
      });
    }
    function applyTune({ patch, reqId }) {
      Object.assign(tuning, patch);
      render();
      port.postMessage({ type: "pm:bridge:tuned", reqId, appliedKeys: Object.keys(patch), tuning });
    }
    function onRequest({ data }) {
      const { type, reqId, normX, normY, objectId } = data;
      if (type === "pm:bridge:tune") {
        if (delayNextTune) {
          delayNextTune = false;
          pendingTune = data;
          node("apply").disabled = false;
        } else {
          applyTune(data);
        }
      } else if (type === "pm:bridge:pick") {
        const hit = normX >= 0.4 && normX <= 0.6 && normY >= 0.4 && normY <= 0.6;
        port.postMessage({ type: "pm:bridge:picked", reqId, normX, normY, object: hit ? boat : null });
      } else if (type === "pm:bridge:select") {
        port.postMessage({ type: "pm:bridge:selected", reqId, selectedObjectId: objectId });
      } else if (type === "pm:bridge:teardown") {
        port.postMessage({ type: "pm:bridge:torn_down", reqId });
      }
    }
    window.addEventListener("message", ({ data, origin, ports }) => {
      if (origin !== workbenchOrigin || data?.type !== "pm:bridge:connect") return;
      port?.close();
      port = ports[0];
      port.onmessage = onRequest;
      port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce: data.nonce });
      project();
    });
    node("play").addEventListener("click", () => { phase = "playing"; render(); project(); });
    node("move").addEventListener("click", () => {
      if (phase === "playing") { moves++; render(); project(); }
    });
    node("delay").addEventListener("click", () => { delayNextTune = true; });
    node("apply").addEventListener("click", () => {
      if (!pendingTune) return;
      applyTune(pendingTune);
      pendingTune = null;
      node("apply").disabled = true;
    });
    const consoleError = console.error.bind(console);
    console.error = (message) => {
      consoleError(message);
      parent.postMessage({ type: "pm:preview:console", level: "error", message }, workbenchOrigin);
    };
    node("log-error").addEventListener("click", () => console.error(gameError));
    render();
  `;
}

/** Test double for preload/host I/O only. Workbench decisions are driven by the DOM and the preview bridge. */
async function installFixtureHost(page: Page, activity: Activity[], waitForBootstrap: () => Promise<void> = async () => {}, connected = false): Promise<void> {
  await page.exposeFunction("recordCreatorActivity", (call: Activity) => { activity.push(call); });
  await page.exposeFunction("waitForFixtureBootstrap", waitForBootstrap);
  await page.addInitScript((fixture) => {
    if (location.origin !== fixture.workbenchOrigin) return;
    const record = (window as unknown as {
      recordCreatorActivity(call: Activity): Promise<void>;
    }).recordCreatorActivity;
    const scope = { projectId: "journey-project", projectSessionId: "journey-session" };
    const values: TuningValues = Object.fromEntries(fixture.specs.map((spec) => [spec.key, spec.defaultValue]));
    type Revision = { revision: number; parentRevision: number | null; summary: string; sourceRev: string; createdAt: string };
    const revisions: Revision[] = [];
    const savedValues = new Map<number, TuningValues>();
    let created: CreateRequest | undefined;
    let settings: AiSettings = {
      activeEngine: "pi-byok",
      byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
      codex: { enabled: false, imageGenerationEnabled: false, webSearchMode: "cached", projectPermissions: {} },
    };
    let seq = 0;
    type StudioEvent = { type: string; text?: string };
    let onEvent: ((envelope: typeof scope & { seq: number; turnToken: string; event: StudioEvent }) => void) | undefined;

    function snapshot() {
      if (!created) return null;
      const revision = revisions.length;
      return {
        projectSessionId: scope.projectSessionId,
        project: { ...created, projectId: scope.projectId },
        workspaceDir: "/fixture/creator-journey",
        pointers: { previewRev: revision || null, casVersion: revision, updatedAt: new Date().toISOString() },
        syncState: { syncedCasVersion: revision, pendingSyncSourceRev: null },
        bootstrapState: revision === 0 ? "draft" : "ready",
        revisions: [...revisions],
        config: { schemaVersion: 1, specs: fixture.specs, values: { ...values } },
        assetsManifest: {
          schemaVersion: 1,
          slots: [{ slotId: "hero-boat", label: "Boat", kind: "sprite", adoptedPath: "assets/hero-boat.png" }],
        },
        constraints: null, preview: null, busyByOtherProcess: false, needsRepair: false, activeTurn: null,
        costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalUsd: 0 },
      };
    }

    function commit(summary: string) {
      const revision = revisions.length + 1;
      const entry = {
        revision, parentRevision: revision === 1 ? null : revision - 1,
        sourceRev: String(revision).padStart(64, "0"), summary, createdAt: new Date().toISOString(),
      };
      revisions.push(entry);
      savedValues.set(revision, { ...values });
      return { committed: true, revision: entry };
    }

    async function exportRevision(format: ExportFormat, req: { revision: number; ctaUrl?: string }) {
      await record({
        kind: "export", format, revision: req.revision,
        ...(req.ctaUrl ? { ctaUrl: req.ctaUrl } : {}),
      });
      return {
        fileCount: 1, zipBytes: 1024, outZipPath: "/fixture/game.zip", htmlBytes: 1024, gzipBytes: 256,
        budgetTier: "fits-2mib", embeddedAssetCount: 1, outHtmlPath: "/fixture/game.html", playableAdMode: format,
      };
    }

    Object.defineProperty(window, "pressmakeDesktop", { value: {
      setWindowTheme: async ({ theme }: { theme: string }) => ({ ok: true, theme }),
      getDesktopInfo: async () => null,
      getAiSettings: async () => settings,
      saveAiSettings: async (patch: Partial<AiSettings>) => (settings = { ...settings, ...patch }),
      getByokPresets: async () => [],
      listConfiguredProviders: async () => fixture.connected ? ["openai"] : [],
      probeCodexStatus: async () => ({
        found: true, compatible: true, signedIn: true, binaryPath: "/fixture/bin/codex",
        models: [{ id: "fixture-model", displayName: "Fixture model" }], discoveredMcpServers: [],
      }),
      probeClaudeCodeStatus: async () => null,
      listEngineCatalog: async () => [],
      listManagedProjects: async () => [],
      getProjectState: async () => snapshot(),
      listProjectSkills: async () => [],
      listWorkspaceFiles: async () => [],
      getProjectStorageStats: async () => null,
      readWorkspaceMediaAsset: async () => ({ kind: "image", dataUrl: fixture.png, bytes: 68, width: 1, height: 1 }),
      onStudioEvent(callback: NonNullable<typeof onEvent>) { onEvent = callback; },
      createManagedProject: async (request: CreateRequest) => {
        await record({ kind: "create", request });
        created = request;
        return snapshot();
      },
      getRevisionEvidence: async ({ revision }: { revision: number }) => ({
        revision: revisions[revision - 1], evidence: { assertions: [] },
        frames: ["01-desktop-menu", "02-desktop-before-input", "03-desktop-action", "04-mobile-restart",
          "02-mobile-before-input", "03-mobile-action"].map(name => ({ name: name + ".png", dataUrl: fixture.png })),
      }),
      ensureV1Bootstrapped: async () => {
        await record({ kind: "bootstrap" });
        await (window as unknown as { waitForFixtureBootstrap(): Promise<void> }).waitForFixtureBootstrap();
        return commit("Template ready");
      },
      startPreview: async (req: { revision?: number; seed?: number; sceneId?: string }) => {
        const revision = req.revision ?? (revisions.length || null);
        const seed = req.seed ?? fixture.seed;
        const sceneId = req.sceneId ?? fixture.scene;
        await record({
          kind: "preview", revision, seed, sceneId,
          values: revision === null ? { ...values } : (savedValues.get(revision) ?? { ...values }),
        });
        return {
          projectSessionId: scope.projectSessionId, revision, seed, sceneId,
          baseUrl: fixture.stageOrigin + (revision === null ? "/draft" : "/v" + revision),
          origin: fixture.stageOrigin, bridgeNonce: "creator-journey-nonce", isPrebuiltSample: revision === null,
        };
      },
      startDraftPreview: async (request: { expectedBaseRevision: number; expectedBaseCasVersion: number }) => {
        await record({ kind: "draft", expectedBaseRevision: request.expectedBaseRevision, expectedBaseCasVersion: request.expectedBaseCasVersion });
        const baseRevision = revisions.length;
        return {
          isDraft: true, draftId: "draft-test", draftGeneration: 1, baseRevision,
          projectSessionId: scope.projectSessionId, seed: fixture.seed, sceneId: fixture.scene,
          baseUrl: fixture.stageOrigin + "/v" + baseRevision, origin: fixture.stageOrigin,
          bridgeNonce: "creator-journey-nonce", frameAncestorsOrigin: location.origin,
        };
      },
      stopDraftPreview: async () => {
        await record({ kind: "stop-draft" });
        return { ok: true, stoppedActiveDraft: true };
      },
      getRevisionSummary: async ({ revision }: { revision: number }) => ({ configValues: savedValues.get(revision) }),
      captureStageFrame: async () => ({ dataUrl: null }),
      submitTuningSave: async (req: { expectedRevision: number; expectedCasVersion: number; tuningPatch: TuningValues }) => {
        const { expectedRevision, expectedCasVersion, tuningPatch } = req;
        await record({ kind: "tune", expectedRevision, expectedCasVersion, tuningPatch });
        Object.assign(values, tuningPatch);
        return commit("Tuning saved");
      },
      submitAgentTurn: async (request: TurnRequest) => {
        await record({ kind: "turn", request });
        const emit = (event: StudioEvent) => onEvent?.({ ...scope, seq: ++seq, turnToken: request.turnToken, event });
        emit({ type: "turn_started" });
        emit({ type: "assistant_delta", text: "检查试玩输入…" });
        if (request.expectedRevision === 2) {
          const failedDiagnosis: FailedPlaytestDiagnosis = {
            stage: "playtest", headlineZh: "移动端试玩失败", summaryZh: fixture.diagnosis,
            itemsZh: ["触屏输入后仍为直行"], rawReasons: ["mobile.turning"], failedAssertions: [],
            consoleErrors: [], pageErrors: [], frames: [],
            candidateSourceRev: "a".repeat(64),
            baseline: {
              attemptId: "creator-diagnosis",
              baseSourceRev: revisions.at(-1)!.sourceRev,
              baseRevision: revisions.length,
              baseCasVersion: revisions.length,
            },
          };
          return { committed: false, errorCode: "PLAYTEST_FAILED", failedDiagnosis };
        }
        const result = commit(fixture.completion);
        emit({ type: "turn_committed" });
        return { ...result, assistantMessage: fixture.completion };
      },
      pickExportZipPath: async () => ({ canceled: false, path: "/fixture/game.zip" }),
      pickExportHtmlPath: async () => ({ canceled: false, path: "/fixture/game.html" }),
      exportRevisionZip: (req: { revision: number }) => exportRevision("web", req),
      exportSourceZip: (req: { revision: number }) => exportRevision("source", req),
      exportSingleFileHtml: (req: { revision: number; playableAdMode: "standard" | "mraid"; ctaUrl?: string }) =>
        exportRevision(req.playableAdMode, req),
    } });
  }, {
    workbenchOrigin: WORKBENCH_ORIGIN, stageOrigin: STAGE_ORIGIN, specs: SPECS, connected,
    png: "data:image/png;base64," + REFERENCE_PNG.toString("base64"), seed: SEED, scene: SCENE,
    diagnosis: DIAGNOSIS, completion: COMPLETION,
  });
}

async function routeBuiltWorkbench(page: Page, activity: Activity[]): Promise<void> {
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === WORKBENCH_ORIGIN) {
      return workbenchDist.fulfillRoute(route, url.pathname);
    }
    if (url.origin === STAGE_ORIGIN) {
      const match = /^\/(draft|v\d+)\/(game\.js)?$/.exec(url.pathname);
      if (match) {
        const revision = match[1] === "draft" ? null : Number(match[1]!.slice(1));
        const preview = activity.findLast((call) => call.kind === "preview" && call.revision === revision);
        if (preview?.kind === "preview") {
          return match[2]
            ? route.fulfill({ contentType: "text/javascript", body: gameScript(preview) })
            : route.fulfill({ contentType: "text/html", body: gameHtml });
        }
      }
    }
    return route.abort();
  });
}

async function dragSlider(page: Page, slider: Locator, fraction: number): Promise<number> {
  await slider.scrollIntoViewIfNeeded();
  const box = await slider.boundingBox();
  if (!box) throw new Error("Expected a visible live tuning slider");
  const read = (name: string) => slider.getAttribute(name).then(Number);
  const [min, max, initial] = await Promise.all([read("min"), read("max"), slider.inputValue().then(Number)]);
  const y = box.y + box.height / 2;
  const thumbLeft = box.x + box.width * ((initial - min) / (max - min));
  await page.mouse.move(thumbLeft, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * fraction, y, { steps: 5 });
  await page.mouse.up();
  const value = Number(await slider.inputValue());
  expect(value).not.toBe(initial);
  return value;
}

it("completes a creator journey through the built Workbench using Chromium UI and a live preview bridge", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    ...(executablePath ? { executablePath } : {}),
  });
  try {
    const page = await browser.newPage({ viewport: { width: 960, height: 620 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(8000);
    const activity: Activity[] = [];
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => { pageErrors.push(error.message); });
    await Promise.all([routeBuiltWorkbench(page, activity), installFixtureHost(page, activity)]);
    await page.goto(WORKBENCH_ORIGIN);

    const welcome = page.locator("#welcome-overlay");
    const heading = welcome.getByRole("heading", { name: "今天想做什么游戏？" });
    const firstQuickCard = welcome.locator('article[data-quick-skeleton="harbor-post-pilot"]');
    await heading.waitFor();
    await firstQuickCard.waitFor();
    expect(await welcome.locator("#welcome-quick-templates .welcome-quick-card").count()).toBe(4);
    const [welcomeBounds, titleBounds, quickBounds] = await Promise.all(
      [welcome, heading, firstQuickCard].map((el) => el.boundingBox()),
    );
    expect(titleBounds!.y).toBeGreaterThanOrEqual(welcomeBounds!.y);
    expect(quickBounds!.y).toBeLessThan(Math.min(620, welcomeBounds!.y + welcomeBounds!.height));
    const webTemplateCount = (id?: string) => STUDIO_ENGINE_CATALOG
      .filter(engine => (id ? engine.engineId === id : engine.engineId !== "godot-4"))
      .reduce((n, engine) => n + engine.templates.length, 0) + (!id || id === "three-3d" ? 1 : 0);
    const templateCount = (id?: string) => STUDIO_ENGINE_CATALOG
      .filter(engine => !id || engine.engineId === id)
      .reduce((n, engine) => n + engine.templates.length, 0) + (!id || id === "three-3d" ? 1 : 0);
    // In Creator Mode (default), Godot 4 is hidden as an optional plugin; Web 2D + 3D templates (incl. Harbor Post) are shown first.
    await welcome.getByRole("button", { name: `全部 ${webTemplateCount()} 套 ›` }).waitFor();
    // Enable Godot 4 optional plugin + switch to Developer Mode via real Settings to exercise the full journey (incl. Godot & Code Explorer).
    await page.locator("#btn-rail-ai-settings").click();
    await page.locator('[data-settings-tab="studio"]').click();
    await page.locator("#studio-dev-mode-switch").click();
    await page.locator("#chk-plugin-godot4").check();
    await page.locator("#btn-close-ai-modal").click();
    const gallery = welcome.getByRole("button", { name: `全部 ${templateCount()} 套 ›` });
    await gallery.waitFor();
    await gallery.click();
    const templates = page.locator("#new-proj-template-grid .template-card");
    await expect.poll(() => templates.count()).toBe(templateCount());
    await page.getByRole("button", { name: `Godot 4 (${templateCount("godot-4")})`, exact: true }).click();
    await expect.poll(() => templates.count()).toBe(templateCount("godot-4"));
    await templates.filter({ hasText: "符文密室 3D" }).waitFor();
    await templates.filter({ hasText: "霓虹夜行 3D" }).waitFor();
    await page.getByRole("button", { name: `Three.js 3D (${templateCount("three-3d")})`, exact: true }).click();
    await expect.poll(() => templates.count()).toBe(templateCount("three-3d"));
    await page.getByRole("button", { name: `Phaser 2D (${templateCount("phaser-2d")})`, exact: true }).click();
    await expect.poll(() => templates.count()).toBe(templateCount("phaser-2d"));
    await templates.filter({ hasText: "疗愈庭院" }).waitFor();
    await templates.filter({ hasText: "阳光海湾 · Sunlit Cove" }).click();
    await page.locator("#btn-confirm-new-proj").click();
    const stage = page.frameLocator("#stage-frame");
    const revisionLabel = page.locator("#verBtnLabel");
    const turnRate = page.locator('#quick-sliders input[data-quick-key="turnRate"]');
    await expect.poll(() => stage.locator("#game-revision").textContent(), { timeout: 8000 }).toBe("Draft");
    expect(activity.filter(call => call.kind === "bootstrap")).toHaveLength(0);
    await page.locator("#btn-export-zip").click();
    await page.locator("#btn-export-verify-template").click();
    await expect.poll(() => stage.locator("#game-revision").textContent(), { timeout: 8000 }).toBe("Revision 1");
    expect(activity.filter(call => call.kind === "bootstrap")).toHaveLength(1);
    await expect.poll(() => turnRate.isEnabled()).toBe(true);
    expect(activity.find((call) => call.kind === "create")).toMatchObject({
      request: { name: "Sunlit Cove", engineId: "phaser-2d", skeletonId: "sunlit-cove", autoBootstrapV1: false },
    });
    expect(await welcome.isVisible()).toBe(false);
    expect(await revisionLabel.textContent()).toBe("v1");

    const dragged = await dragSlider(page, turnRate, 0.8);
    await expect.poll(() => stage.locator("#game-tuning").textContent()).toBe(`Turn ${dragged} / boost 1.65`);
    const composer = page.locator("#composer-input");
    const send = page.locator("#btn-composer-send");
    const naturalTuning = "把冲刺倍率调到 1.95";
    await stage.getByRole("button", { name: "Delay tuning" }).click();
    await composer.fill(naturalTuning);
    await send.click();
    const applyTuning = stage.getByRole("button", { name: "Apply tuning" });
    await expect.poll(() => applyTuning.isEnabled()).toBe(true);
    expect(await composer.inputValue()).toBe(naturalTuning);
    expect(await page.getByText(/已即时热调/).count()).toBe(0);
    await applyTuning.click();
    await page.getByText(/已即时热调：冲刺倍率 → 1.95x/).waitFor();
    expect(await composer.inputValue()).toBe("");
    expect(await stage.locator("#game-tuning").textContent()).toBe(`Turn ${dragged} / boost 1.95`);
    await page.getByRole("button", { name: "保存为 v2", exact: true }).click();
    await expect.poll(() => revisionLabel.textContent()).toBe("v2");
    await expect.poll(() => stage.locator("#game-revision").textContent()).toBe("Revision 2");
    expect(activity.find((call) => call.kind === "tune")).toMatchObject({
      expectedRevision: 1, expectedCasVersion: 1, tuningPatch: { turnRate: dragged, boostMultiplier: 1.95 },
    });

    await composer.fill(PROMPT);
    const fileChooser = page.waitForEvent("filechooser");
    await page.locator("#btn-composer-attach").click();
    await (await fileChooser).setFiles({ name: "blue-wake.png", mimeType: "image/png", buffer: REFERENCE_PNG });
    const attachment = page.locator("#composer-attachments-row img");
    await attachment.waitFor();
    const retainedImage = await attachment.getAttribute("src");
    await send.click();
    const blocked = page.locator(".msg-agent").filter({ hasText: "尚未连接 AI 引擎" });
    await blocked.waitFor();
    expect(await composer.inputValue()).toBe(PROMPT);
    expect(await attachment.getAttribute("src")).toBe(retainedImage);
    expect(activity.filter((call) => call.kind === "turn")).toHaveLength(0);

    await blocked.getByRole("button", { name: "连接 AI 引擎" }).click();
    await page.locator('[data-overview-engine="codex-cli"]').click();
    await page.locator("#chk-codex-enabled").check();
    await expect.poll(() => page.locator("#btn-agent-set-default").textContent()).toContain("当前默认引擎");
    await page.locator("#btn-ai-save-apply").click();
    await page.locator("#ai-settings-modal").waitFor({ state: "hidden" });
    expect(await composer.inputValue()).toBe(PROMPT);
    expect(await attachment.getAttribute("src")).toBe(retainedImage);
    await send.click();
    const failure = page.locator(".failure-diagnosis-card");
    await failure.getByText(DIAGNOSIS, { exact: true }).waitFor();
    await failure.getByRole("button", { name: "带上报错让 AI 定向续修" }).waitFor();
    expect(await composer.inputValue()).toBe("");
    expect(activity.find((call) => call.kind === "turn")).toMatchObject({
      request: { prompt: PROMPT, expectedRevision: 2, userAttachments: [{ name: "blue-wake.png" }] },
    });

    await expect.poll(() => turnRate.isEnabled()).toBe(true);
    await dragSlider(page, turnRate, 0.35);
    await page.getByRole("button", { name: "保存为 v3", exact: true }).click();
    await expect.poll(() => revisionLabel.textContent()).toBe("v3");
    await expect.poll(() => stage.locator("#game-revision").textContent()).toBe("Revision 3");
    const retry = failure.getByRole("button", { name: "基于当前 v3 重新修改" });
    await retry.waitFor();
    expect(await failure.getByText(DIAGNOSIS, { exact: true }).isVisible()).toBe(true);

    // Publish compositor hit-test regions after the iframe remount and toolbar relayout.
    await page.screenshot();
    await stage.getByRole("button", { name: "Play", exact: true }).click();
    await stage.getByRole("button", { name: "Move", exact: true }).click();
    const more = page.locator("#btn-stage-more");
    const diagnostics = page.locator("#btn-diagnostics-toggle");
    await more.click();
    await diagnostics.press("Enter");
    await expect.poll(() => page.locator("#diag-phase").textContent()).toBe("playing");
    await more.click();
    await diagnostics.press("Enter");

    const mountsBeforeTurn = activity.filter((call) => call.kind === "preview").length;
    await retry.click();
    const completed = page.locator(".msg-agent").filter({ has: page.getByText(COMPLETION, { exact: true }) });
    await completed.getByText("v4 已可试玩，当前这局正在继续。").waitFor();
    const attempt = activity.findLast((call) => call.kind === "turn");
    expect(attempt).toMatchObject({
      request: {
        expectedRevision: 3, expectedCasVersion: 3,
        prompt: expect.stringContaining(PROMPT),
        resumeFailureContext: { stage: "playtest", summary: DIAGNOSIS },
      },
    });
    expect(attempt?.request).not.toHaveProperty("resumeFromCandidateSourceRev");
    expect(attempt?.request).not.toHaveProperty("resumeCandidateBaseline");
    expect(activity.filter((call) => call.kind === "preview")).toHaveLength(mountsBeforeTurn);
    expect(await revisionLabel.textContent()).toBe("v3");
    expect(await stage.locator("#game-run").textContent()).toBe("playing / moves: 1");
    await stage.getByRole("button", { name: "Move", exact: true }).click();
    expect(await stage.locator("#game-run").textContent()).toBe("playing / moves: 2");
    for (const label of ["试玩 v4", "同起点对比", "撤回"]) {
      expect(await completed.getByRole("button", { name: label, exact: true }).isVisible()).toBe(true);
    }

    await completed.getByRole("button", { name: "同起点对比", exact: true }).click();
    const a = page.getByRole("button", { name: "A · v3", exact: true });
    const b = page.getByRole("button", { name: "B · v4", exact: true });
    await expect.poll(() => page.locator("#ab-seed-label").textContent()).toContain(`seed=${SEED}`);
    await expect.poll(() => stage.locator("#game-run").textContent()).toBe("menu / moves: 0");
    await b.click();
    await expect.poll(() => revisionLabel.textContent()).toBe("v4");
    await a.click();
    await expect.poll(() => revisionLabel.textContent()).toBe("v3");
    expect(activity.filter((call) => call.kind === "preview").slice(-3).map(({ revision, seed, sceneId }) =>
      [revision, seed, sceneId],
    )).toEqual([[3, SEED, SCENE], [4, SEED, SCENE], [3, SEED, SCENE]]);

    const ctaUrl = "https://example.com/blue-wake";
    for (const [index, [format, selector]] of ([
      ["web", "#btn-export-itch-zip"],
      ["standard", "#btn-export-single-html"],
      ["mraid", "#btn-export-mraid-html"],
      ["source", "#btn-export-menu-source-zip"],
    ] as const).entries()) {
      await page.locator("#btn-export-zip").click();
      await expect.poll(() => page.locator("#export-target-label").textContent()).toBe("导出目标：A 侧 · v3");
      const exportButton = page.locator(selector);
      if (format === "mraid") {
        expect(await exportButton.isVisible()).toBe(false);
        await page.locator("#export-advanced-details summary").click();
        await page.locator("#export-mraid-cta-input").fill(ctaUrl);
      }
      await exportButton.click();
      const exports = () => activity.filter((call) => call.kind === "export");
      await expect.poll(() => exports().length).toBe(index + 1);
      expect(exports().at(-1)).toMatchObject({ format, revision: 3, ...(format === "mraid" ? { ctaUrl } : {}) });
    }

    await page.getByRole("button", { name: "退出对比" }).click();
    await expect.poll(() => revisionLabel.textContent()).toBe("v4");
    const moreTools = page.locator("#stage-more-popover");
    expect(await moreTools.isVisible()).toBe(false);
    await more.click();
    expect(await more.getAttribute("aria-expanded")).toBe("true");
    expect(await page.locator("#tb-ws-right #btn-lan-preview").isVisible()).toBe(true);
    for (const name of ["抓拍封面", "录制", "控制台", "诊断", "设置"]) {
      expect(await moreTools.getByRole("button", { name, exact: true }).isVisible()).toBe(true);
    }
    await more.click();
    expect(await moreTools.isVisible()).toBe(false);
    await stage.getByRole("button", { name: "Log error", exact: true }).click();
    const badge = page.locator("#stage-more-err-badge");
    await badge.waitFor();
    expect(await badge.textContent()).toBe("1");
    await more.click();
    await page.locator("#btn-console-toggle").press("Enter");
    await page.locator("#stage-console-drawer").getByText(GAME_ERROR, { exact: true }).waitFor();
    await more.click();
    await page.locator("#btn-console-toggle").press("Enter");

    await page.getByRole("button", { name: "指点画面", exact: true }).click();
    await page.locator("#pick-overlay").click();
    await expect.poll(() => page.locator("#selection-chip-text").textContent()).toBe("已选中：Boat (hero-boat)");
    await page.locator("#btn-sel-tune").click();
    const tuningTarget = page.locator("#full-tune-list .creator-target-focus:focus");
    await tuningTarget.getByText("舵向灵敏度", { exact: true }).waitFor();
    await page.locator('[data-tab="game"]').click();
    await page.getByRole("button", { name: "换素材", exact: true }).click();
    await page.locator('[data-asset-slot-id="hero-boat"].creator-target-focus').waitFor();
    expect(await page.locator('[data-assets-cat="visual"]').getAttribute("aria-selected")).toBe("true");
    await page.locator('[data-tab="code"]').click();
    await page.locator("#btn-code-preview").click();
    await page.locator("#draft-preview-bar").waitFor();
    await expect.poll(() => page.locator("#draft-preview-status").textContent()).toBe("草稿预览 · 未保存");
    expect(activity.find(call => call.kind === "draft")).toMatchObject({
      expectedBaseRevision: 4, expectedBaseCasVersion: 4,
    });
    expect(await page.locator("#view-game iframe").count()).toBe(1);

    const frameBox = page.locator("#stage-frame-box");
    const aspect = async () => {
      const size = await frameBox.boundingBox();
      return size ? size.width / size.height : 0;
    };
    expect(await aspect()).toBeCloseTo(16 / 9, 2);
    for (const [preset, ratio] of [["square-1x1", 1], ["mobile-landscape", 667 / 375]] as const) {
      await more.click();
      await diagnostics.press("Enter");
      await page.locator("#diag-stage-preset-select").selectOption(preset);
      await page.locator("#btn-stage-fullscreen").click();
      await page.locator("#btn-exit-fullscreen").waitFor();
      expect(await aspect()).toBeCloseTo(ratio, 2);
      await page.locator("#btn-exit-fullscreen").click();
      // The diagnostic drawer remains selected when returning from fullscreen.
      if (await page.locator("#diag-stage-preset-select").isVisible()) {
        await more.click();
        await diagnostics.press("Enter");
      }
    }

    await page.locator("#btn-stop-draft-preview").click();
    await page.locator("#draft-preview-bar").waitFor({ state: "hidden" });
    await expect.poll(() => stage.locator("#game-revision").textContent()).toBe("Revision 4");
    expect(activity.some(call => call.kind === "stop-draft")).toBe(true);
    expect(pageErrors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 60_000);

it("restores a cancelled Home reference from IndexedDB after reload and degrades explicitly when it is missing", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1080, height: 700 } });
    page.setDefaultTimeout(5000);
    const activity: Activity[] = [];
    await Promise.all([
      routeBuiltWorkbench(page, activity),
      installWelcomeOriginalFixtureHost(page, activity, { hangEnhance: true }),
    ]);
    await page.goto(WORKBENCH_ORIGIN);
    const prompt = "做一个 2D 像素风霓虹屋顶跳跃游戏";
    const input = page.locator("#inp-welcome-hero-idea");
    await input.fill(prompt);
    const file = { name: "keep-home-reference.png", mimeType: "image/png", buffer: REFERENCE_PNG };
    const fileInput = page.locator("#home-composer-tools-slot #inp-composer-file");
    const attachments = page.locator("#home-attachments-slot .composer-att-chip");
    await fileInput.setInputFiles(file);
    await attachments.waitFor();
    await fileInput.setInputFiles(file);
    await page.getByText("这张参考图已添加", { exact: true }).waitFor();
    expect(await attachments.count()).toBe(1);
    await page.locator("#btn-welcome-hero-create").click();
    await expect.poll(() => activity.filter((entry) => entry.kind === "enhance").length).toBe(1);
    await page.locator("#btn-welcome-original-cancel").click();
    const recovery = page.locator("#welcome-original-recovery");
    await page.reload();
    await recovery.waitFor();
    await recovery.locator('[data-welcome-recovery-action="restore_input"]').click();
    await attachments.waitFor();
    expect(await input.inputValue()).toBe(prompt);
    expect(await attachments.locator("img").getAttribute("src")).toBe(`data:image/png;base64,${REFERENCE_PNG.toString("base64")}`);
    expect(activity.filter((entry) => entry.kind === "enhance")).toHaveLength(1);
    expect(activity.filter((entry) => entry.kind === "create" || entry.kind === "turn")).toEqual([]);

    await page.evaluate(() => new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase("pressmake-welcome-attachments-v1");
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    }));
    await page.reload();
    await recovery.locator('[data-welcome-recovery-action="restore_input"]').click();
    await recovery.locator('[data-welcome-recovery-action="continue_without_images"]').waitFor();
    await recovery.locator('[data-welcome-recovery-action="reattach_images"]').click();
    await expect.poll(() => input.inputValue()).toBe(prompt);
    expect(await attachments.count()).toBe(0);
    expect(activity.filter((entry) => entry.kind === "enhance")).toHaveLength(1);
  } finally {
    await browser.close();
  }
});

it("keeps a new 3D brief original and sends it to project storage through preload", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage();
    const activity: Activity[] = [];
    await Promise.all([routeBuiltWorkbench(page, activity), installFixtureHost(page, activity)]);
    await page.goto(WORKBENCH_ORIGIN);
    await page.locator("#btn-welcome-start").click();
    const prompt = "做一个在沙丘里滑沙救人的 3D 游戏";
    await page.locator("#inp-new-proj-prompt").fill(prompt);
    expect(await page.locator('[data-starter-mode="blank"]').getAttribute("aria-pressed")).toBe("true");
    await page.locator("#btn-confirm-new-proj").click();
    await expect.poll(() => activity.find(call => call.kind === "create")?.request).toEqual({
      name: "My 3D Game", engineId: "three-3d", skeletonId: "blank", initialPrompt: prompt, autoBootstrapV1: false,
    });
  } finally { await browser.close(); }
});

it.each(["blank", "template"] as const)("keeps the explicit %s starter and prefills the new composer once", async mode => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  try {
    const page = await browser.newPage();
    const activity: Activity[] = [];
    await Promise.all([routeBuiltWorkbench(page, activity), installFixtureHost(page, activity, () => promise)]);
    await page.goto(WORKBENCH_ORIGIN);
    await page.locator("#btn-welcome-start").click();
    if (mode === "blank") {
      await page.locator("#new-proj-template-grid .pm-arcade-blank-card").click();
    }
    const idea = page.locator("#inp-new-proj-prompt");
    const prompt = "做一个在沙丘里滑沙救人的 3D 游戏";
    await idea.fill(prompt);
    if (mode === "template") {
      await page.locator('[data-starter-mode="template"]').click();
      await page.locator('[data-skeleton-id="sunlit-cove"]').click();
      await idea.fill(prompt + "，加上风筝");
      expect(await page.locator('[data-skeleton-id="sunlit-cove"]').getAttribute("aria-pressed")).toBe("true");
    } else {
      expect(await page.locator('[data-starter-mode="blank"]').getAttribute("aria-pressed")).toBe("true");
    }
    const expectedDraft = await idea.inputValue();
    await page.locator("#btn-confirm-new-proj").click();
    await expect.poll(() => activity.find(call => call.kind === "create")?.request).toEqual({
      name: mode === "blank" ? "My 3D Game" : "Sunlit Cove",
      engineId: mode === "blank" ? "three-3d" : "phaser-2d",
      skeletonId: mode === "blank" ? "blank" : "sunlit-cove", autoBootstrapV1: false,
      ...(mode === "blank" ? { initialPrompt: expectedDraft } : {}),
    });
    const composer = page.locator("#composer-input");
    await expect.poll(() => composer.inputValue()).toBe(expectedDraft);
    await composer.fill("");
    resolve();
    if (mode === "template") {
      const stage = page.frameLocator("#stage-frame");
      await expect.poll(() => stage.locator("#game-revision").textContent()).toBe("Draft");
      await stage.getByRole("button", { name: "Play", exact: true }).press("Enter");
      await stage.getByRole("button", { name: "Move", exact: true }).press("Enter");
      await expect.poll(() => stage.locator("#game-run").textContent()).toBe("playing / moves: 1");
      expect(activity.filter(call => call.kind === "bootstrap")).toHaveLength(0);
      const slider = page.locator('#quick-sliders input[data-quick-key="turnRate"]');
      const value = await dragSlider(page, slider, 0.8);
      await page.getByRole("button", { name: "保存为 v1", exact: true }).click();
      await expect.poll(() => stage.locator("#game-revision").textContent()).toBe("Revision 1");
      expect(activity.find(call => call.kind === "tune")).toMatchObject({
        expectedRevision: 0, expectedCasVersion: 0, tuningPatch: { turnRate: value },
      });
      expect(activity.filter(call => call.kind === "bootstrap")).toHaveLength(0);
    }
    expect(await composer.inputValue()).toBe("");
  } finally {
    resolve();
    await browser.close();
  }
});

it("starts the original AI turn once when a connected creator submits a brief", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage();
    const activity: Activity[] = [];
    await Promise.all([routeBuiltWorkbench(page, activity), installFixtureHost(page, activity, undefined, true)]);
    await page.goto(WORKBENCH_ORIGIN);
    await page.locator("#btn-welcome-start").click();
    await page.locator("#new-proj-template-grid .pm-arcade-blank-card").click();
    const prompt = "做一个小型 3D 雕塑工作室";
    await page.locator("#inp-new-proj-prompt").fill(prompt);
    await page.getByRole("button", { name: "创建并开始生成", exact: true }).click();
    await expect.poll(() => activity.filter(c => c.kind === "turn").map(c => c.request.prompt)).toEqual([prompt]);
    expect(activity.find(c => c.kind === "create")?.request).toMatchObject({ engineId: "three-3d", skeletonId: "blank", initialPrompt: prompt });
    await page.locator(".proof-line:not(.rev-diff-btn)").first().click();
    await page.getByRole("button", { name: "用试玩画面打磨" }).click();
    await expect.poll(() => activity.filter(c => c.kind === "turn").at(1)?.request.userAttachments?.map(a => a.name)).toEqual([
      "02-desktop-before-input.png", "03-desktop-action.png", "02-mobile-before-input.png", "03-mobile-action.png",
    ]);
  } finally { await browser.close(); }
});

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx]!;
}

async function installWelcomeOriginalFixtureHost(
  page: Page,
  activity: Activity[],
  opts: {
    hostInstanceId?: string;
    delayMs?: number;
    emitDelta?: boolean;
    hangEnhance?: boolean;
    holdAfterDelta?: boolean;
    initialProjects?: Array<{
      projectId: string;
      name: string;
      engineId: "phaser-2d" | "three-3d";
      skeletonId: string;
      workspaceDir: string;
      previewRev: number | null;
      creatorRequest?: string;
      firstPlayablePrompt?: string;
    }>;
  } = {},
): Promise<void> {
  await page.exposeFunction("recordCreatorActivity", (call: Activity) => {
    activity.push(call);
  });
  await page.addInitScript(
    (fixture) => {
      if (location.origin !== fixture.workbenchOrigin) return;
      const record = (window as unknown as {
        recordCreatorActivity(call: Activity): Promise<void>;
      }).recordCreatorActivity;
      const scope = { projectId: "welcome-orig-proj", projectSessionId: "welcome-orig-sess" };
      const values: TuningValues = Object.fromEntries(fixture.specs.map((spec) => [spec.key, spec.defaultValue]));
      type Revision = { revision: number; parentRevision: number | null; summary: string; sourceRev: string; createdAt: string };
      const storedProjects = new Map<
        string,
        {
          projectId: string;
          name: string;
          engineId: "phaser-2d" | "three-3d";
          skeletonId: string;
          workspaceDir: string;
          revisions: Revision[];
          preparedOriginal?: true;
          creatorRequest?: string;
          firstPlayablePrompt?: string;
        }
      >();
      for (const proj of fixture.initialProjects) {
        const revs: Revision[] = proj.previewRev
          ? [{ revision: proj.previewRev, parentRevision: null, summary: "Sealed v1", sourceRev: "1".padStart(64, "0"), createdAt: new Date().toISOString() }]
          : [];
        storedProjects.set(proj.workspaceDir, {
          projectId: proj.projectId,
          name: proj.name,
          engineId: proj.engineId,
          skeletonId: proj.skeletonId,
          workspaceDir: proj.workspaceDir,
          revisions: revs,
          preparedOriginal: true,
          ...(proj.creatorRequest ? { creatorRequest: proj.creatorRequest } : {}),
          ...(proj.firstPlayablePrompt ? { firstPlayablePrompt: proj.firstPlayablePrompt } : {}),
        });
      }
      let activeDir: string | null = null;
      let settings: AiSettings = {
        activeEngine: "pi-byok",
        byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
        codex: { enabled: false, imageGenerationEnabled: false, webSearchMode: "cached", projectPermissions: {} },
      };
      let seq = 0;
      let onEvent:
        | ((envelope: { projectId: string | null; projectSessionId: string | null; seq: number; turnToken?: string; event: Record<string, unknown> }) => void)
        | undefined;
      const cancelledRequestIds = new Set<string>();
      const preparedPlans = new Map<string, { expandedPrompt: string; engineId: "phaser-2d" | "three-3d"; title: string; prompt: string }>();

      function snapshot() {
        if (!activeDir) return null;
        const proj = storedProjects.get(activeDir);
        if (!proj) return null;
        const revision = proj.revisions.length;
        return {
          projectSessionId: `${scope.projectSessionId}-${proj.projectId}`,
          project: {
            projectId: proj.projectId,
            name: proj.name,
            engineId: proj.engineId,
            skeletonId: proj.skeletonId,
            ...(proj.preparedOriginal ? { preparedOriginal: true as const } : {}),
            createdAt: new Date().toISOString(),
          },
          workspaceDir: proj.workspaceDir,
          pointers: { previewRev: revision || null, casVersion: revision + 1, updatedAt: new Date().toISOString() },
          syncState: { syncedCasVersion: revision + 1, pendingSyncSourceRev: null },
          bootstrapState: revision === 0 ? "uninitialized" : "ready",
          revisions: [...proj.revisions],
          config: { schemaVersion: 1, specs: fixture.specs, values: { ...values } },
          assetsManifest: { schemaVersion: 1, slots: [] },
          constraints: proj.creatorRequest
            ? {
                creatorRequest: proj.creatorRequest,
                ...(proj.firstPlayablePrompt ? { firstPlayablePrompt: proj.firstPlayablePrompt } : {}),
              }
            : null,
          preview: null,
          busyByOtherProcess: false,
          needsRepair: false,
          activeTurn: null,
          costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalUsd: 0 },
        };
      }

      Object.defineProperty(window, "pressmakeDesktop", {
        value: {
          setWindowTheme: async ({ theme }: { theme: string }) => ({ ok: true, theme }),
          getDesktopInfo: async () => ({
            appVersion: "0.1.0",
            electronVersion: "35.0.0",
            chromiumVersion: "136.0.0",
            nodeVersion: "22.0.0",
            platform: "darwin",
            arch: "arm64",
            isPackaged: false,
            workbenchOrigin: fixture.workbenchOrigin,
            managedProjectsRoot: "/fixture/managed",
            encryptionAvailable: true,
          }),
          getHostStatus: async () => ({ hostInstanceId: fixture.hostInstanceId }),
          getAiSettings: async () => settings,
          saveAiSettings: async (patch: Partial<AiSettings>) => (settings = { ...settings, ...patch }),
          getByokPresets: async () => [],
          listConfiguredProviders: async () => ["openai"],
          probeCodexStatus: async () => null,
          probeClaudeCodeStatus: async () => null,
          listEngineCatalog: async () => [],
          listManagedProjects: async () =>
            [...storedProjects.values()].map((p) => ({
              projectId: p.projectId,
              name: p.name,
              engineId: p.engineId,
              skeletonId: p.skeletonId,
              workspaceDir: p.workspaceDir,
              updatedAt: new Date().toISOString(),
              previewRev: p.revisions.length || null,
            })),
          getProjectState: async () => snapshot(),
          getChatHistory: async () => ({ items: [], adapterKind: "mock", revision: 0 }),
          listProjectSkills: async () => [],
          listWorkspaceFiles: async () => [],
          getProjectStorageStats: async () => null,
          onStudioEvent(callback: NonNullable<typeof onEvent>) {
            onEvent = callback;
          },
          planFastFirstPlayable: async () => ({
            schemaVersion: 1,
            localPlayable: { eligible: false },
          }),
          enhancePrompt: async (request: EnhanceRequest) => {
            await record({ kind: "enhance", request });
            if (fixture.hangEnhance) {
              return await new Promise((_resolve, reject) => {
                const check = setInterval(() => {
                  if (request.requestId && cancelledRequestIds.has(request.requestId)) {
                    clearInterval(check);
                    const err = new Error("已取消 Prompt 扩写");
                    err.name = "AbortError";
                    reject(err);
                  }
                }, 20);
              });
            }
            const half = Math.max(10, Math.floor(fixture.delayMs / 2));
            await new Promise((r) => setTimeout(r, half));
            if (request.requestId && cancelledRequestIds.has(request.requestId)) {
              const err = new Error("已取消 Prompt 扩写");
              err.name = "AbortError";
              throw err;
            }
            const releaseResult = fixture.holdAfterDelta
              ? new Promise<void>((resolve) => window.addEventListener("release-plan-fixture", () => resolve(), { once: true }))
              : undefined;
            if (fixture.emitDelta && request.requestId) {
              onEvent?.({
                projectId: null,
                projectSessionId: null,
                seq: ++seq,
                turnToken: request.requestId,
                event: {
                  type: "enhance_prompt_delta",
                  requestId: request.requestId,
                  delta: '{"expandedPrompt":"first-delta"}',
                  totalChars: 32,
                },
              });
            }
            await Promise.all([new Promise((r) => setTimeout(r, half)), releaseResult]);
            if (request.requestId && cancelledRequestIds.has(request.requestId)) {
              const err = new Error("已取消 Prompt 扩写");
              err.name = "AbortError";
              throw err;
            }
            const is2d = /2d|像素|横版/i.test(request.prompt);
            const engineId = is2d ? "phaser-2d" : "three-3d";
            const title = is2d ? "Neon Rooftop 2D" : "Aurora Mech 3D";
            const preparationId = is2d
              ? "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
              : "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
            const expandedPrompt = `Sealed first-playable plan for ${title}`;
            preparedPlans.set(preparationId, { expandedPrompt, engineId, title, prompt: request.prompt });
            return {
              originalPrompt: request.prompt,
              enhancedPrompt: expandedPrompt,
              preparationId,
              engineId,
              direction: { title },
            };
          },
          cancelEnhancePrompt: async (req?: { requestId?: string }) => {
            if (req?.requestId) cancelledRequestIds.add(req.requestId);
            await record({ kind: "cancel-enhance", ...(req?.requestId ? { requestId: req.requestId } : {}) });
            return { cancelled: 1 };
          },
          createManagedProject: async (request: CreateRequest) => {
            const prep = request.preparationId ? preparedPlans.get(request.preparationId) : undefined;
            const slug = request.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "sunlit-cove";
            const dir = `/fixture/managed/${slug}-${request.originalRecovery?.creationId ?? request.preparationId ?? Date.now().toString(36)}`;
            const existing = storedProjects.get(dir);
            if (existing) {
              if (!existing.preparedOriginal || existing.engineId !== request.engineId ||
                  existing.creatorRequest !== request.initialPrompt ||
                  (request.originalRecovery?.projectId && existing.projectId !== request.originalRecovery.projectId)) {
                throw new Error("Existing project does not match the prepared original");
              }
              await record({ kind: "open", projectDir: dir });
            } else {
              if (request.originalRecovery?.verifyOnly || (request.preparationId && !prep)) {
                throw new Error("Prepared project could not be verified");
              }
              await record({ kind: "create", request });
              await new Promise((r) => setTimeout(r, 15));
              storedProjects.set(dir, {
                projectId: `proj-${storedProjects.size + 1}`,
                name: request.name,
                engineId: request.engineId as "phaser-2d" | "three-3d",
                skeletonId: request.skeletonId,
                workspaceDir: dir,
                revisions: [],
                ...(request.preparationId ? { preparedOriginal: true as const } : {}),
                ...(request.initialPrompt ? { creatorRequest: request.initialPrompt } : {}),
                ...(prep ? { firstPlayablePrompt: prep.expandedPrompt } : {}),
              });
            }
            activeDir = dir;
            return snapshot();
          },
          openProject: async ({ projectDir }: { projectDir: string }) => {
            await record({ kind: "open", projectDir });
            if (!storedProjects.has(projectDir)) throw new Error(`Missing project ${projectDir}`);
            activeDir = projectDir;
            return snapshot();
          },
          closeProject: async () => {
            activeDir = null;
            return { ok: true };
          },
          startPreview: async (req: { revision?: number; seed?: number; sceneId?: string }) => {
            const proj = activeDir ? storedProjects.get(activeDir) : null;
            const revision = req.revision ?? (proj?.revisions.length || null);
            const seed = req.seed ?? fixture.seed;
            const sceneId = req.sceneId ?? fixture.scene;
            await record({ kind: "preview", revision, seed, sceneId, values: { ...values } });
            return {
              projectSessionId: `${scope.projectSessionId}-${proj?.projectId ?? "none"}`,
              revision,
              seed,
              sceneId,
              baseUrl: fixture.stageOrigin + (revision === null ? "/draft" : "/v" + revision),
              origin: fixture.stageOrigin,
              bridgeNonce: "creator-journey-nonce",
              isPrebuiltSample: revision === null,
            };
          },
          submitAgentTurn: async (request: TurnRequest) => {
            await record({ kind: "turn", request });
            const proj = activeDir ? storedProjects.get(activeDir) : null;
            if (!proj) throw new Error("No active project");
            const revNum = proj.revisions.length + 1;
            const entry = {
              revision: revNum,
              parentRevision: revNum === 1 ? null : revNum - 1,
              sourceRev: String(revNum).padStart(64, "0"),
              summary: "First playable committed",
              createdAt: new Date().toISOString(),
            };
            proj.revisions.push(entry);
            const sessionId = `${scope.projectSessionId}-${proj.projectId}`;
            onEvent?.({ projectId: proj.projectId, projectSessionId: sessionId, seq: ++seq, turnToken: request.turnToken, event: { type: "turn_started" } });
            onEvent?.({ projectId: proj.projectId, projectSessionId: sessionId, seq: ++seq, turnToken: request.turnToken, event: { type: "turn_committed" } });
            return { committed: true, revision: entry, assistantMessage: "首版可玩原型已完成" };
          },
          captureStageFrame: async () => ({ dataUrl: null }),
        },
      });
    },
    {
      workbenchOrigin: WORKBENCH_ORIGIN,
      stageOrigin: STAGE_ORIGIN,
      specs: SPECS,
      seed: SEED,
      scene: SCENE,
      hostInstanceId: opts.hostInstanceId ?? "fixture-host-1",
      delayMs: opts.delayMs ?? 120,
      emitDelta: opts.emitDelta ?? true,
      hangEnhance: opts.hangEnhance ?? false,
      holdAfterDelta: opts.holdAfterDelta ?? false,
      initialProjects: opts.initialProjects ?? [],
    },
  );
}

it("R5-A: shows same-frame feedback, hands off 2D and 3D original prompts, cancels, and opens sealed v1 without another turn", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    ...(executablePath ? { executablePath } : {}),
  });
  try {
    // 1. Original 2D AND 3D full journey with fixed-delay provider + streaming delta + real gameplay input
    for (const tc of [
      { prompt: "做一个 2D 像素风霓虹屋顶跳跃游戏", expectedEngine: "phaser-2d", expectedTitle: "Neon Rooftop 2D" },
      { prompt: "做一个 3D 极光雪山机甲竞速游戏", expectedEngine: "three-3d", expectedTitle: "Aurora Mech 3D" },
    ] as const) {
      const page = await browser.newPage({ viewport: { width: 1080, height: 700 }, reducedMotion: "reduce" });
      page.setDefaultTimeout(8000);
      const activity: Activity[] = [];
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await Promise.all([
        routeBuiltWorkbench(page, activity),
        installWelcomeOriginalFixtureHost(page, activity, { delayMs: 140, holdAfterDelta: true }),
      ]);
      await page.goto(WORKBENCH_ORIGIN);
      await page.evaluate(() =>
        (window as unknown as { __PM_WORKBENCH_TEST__?: { waitForInit?: () => Promise<void> } }).__PM_WORKBENCH_TEST__?.waitForInit?.(),
      );

      const input = page.locator("#inp-welcome-hero-idea");
      const status = page.locator("#welcome-original-status");
      const statusText = page.locator("#welcome-original-status-text");
      const cancelBtn = page.locator("#btn-welcome-original-cancel");

      // Attach a reference image on Home via the shared #inp-composer-file slot for the 2D test case
      if (tc.expectedEngine === "phaser-2d") {
        await page.locator("#home-composer-tools-slot #inp-composer-file").setInputFiles({
          name: "home-ref.png",
          mimeType: "image/png",
          buffer: Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr1kAAAAASUVORK5CYII=",
            "base64",
          ),
        });
        await page.locator("#home-attachments-slot .composer-att-chip").waitFor({ state: "visible" });
      }

      await input.fill(tc.prompt);
      // Rapid double-submit via click + synchronous second form submit must deduplicate to strictly 1 prepare-original
      await page.locator("#btn-welcome-hero-create").click();
      await page.evaluate(() => {
        document.getElementById("welcome-hero-form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      await status.waitFor({ state: "visible" });
      expect(await status.getAttribute("role")).toBe("status");
      expect(await cancelBtn.isVisible()).toBe(true);

      // First valid delta updates status text honestly to "模型已开始返回" without fake percentages
      await expect.poll(() => statusText.textContent(), { timeout: 4000 }).toContain("模型已开始返回");
      expect(await statusText.textContent()).not.toContain("%");
      await page.evaluate(() => window.dispatchEvent(new Event("release-plan-fixture")));

      // Completes with strictly 1 prepare-original, 1 createManagedProject (correct engine), 1 submitAgentTurn (sealed firstPlayablePrompt)
      const stage = page.frameLocator("#stage-frame");
      await expect.poll(() => stage.locator("#game-revision").textContent(), { timeout: 8000 }).toBe("Revision 1");
      expect(activity.filter((a) => a.kind === "enhance")).toHaveLength(1);
      expect(activity.filter((a) => a.kind === "create")).toHaveLength(1);
      expect(activity.find((a) => a.kind === "create")).toMatchObject({
        request: { engineId: tc.expectedEngine, skeletonId: "blank", name: tc.expectedTitle },
      });
      const turns = activity.filter((a) => a.kind === "turn");
      expect(turns).toHaveLength(1);
      expect(turns[0]!.request.prompt).toContain(`Sealed first-playable plan for ${tc.expectedTitle}`);
      if (tc.expectedEngine === "phaser-2d") {
        expect(turns[0]!.request.userAttachments?.map((a) => a.name)).toEqual(["home-ref.png"]);
      }

      // Real stage input changes live game state!
      await stage.getByRole("button", { name: "Play", exact: true }).click();
      await stage.getByRole("button", { name: "Move", exact: true }).click();
      await expect.poll(() => stage.locator("#game-run").textContent()).toBe("playing / moves: 1");
      expect(pageErrors).toEqual([]);
      await page.close();
    }

    // 2. v1 restart recovery: zero automatic outbound calls on boot; clicking "打开试玩" opens v1 directly with 0 AI calls!
    const recoveryPage = await browser.newPage({ viewport: { width: 1080, height: 700 }, reducedMotion: "reduce" });
    const recoveryActivity: Activity[] = [];
    const savedDir = "/fixture/managed/aurora-mech-3d-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    await Promise.all([
      routeBuiltWorkbench(recoveryPage, recoveryActivity),
      installWelcomeOriginalFixtureHost(recoveryPage, recoveryActivity, {
        initialProjects: [
          {
            projectId: "proj-v1-sealed",
            name: "Aurora Mech 3D",
            engineId: "three-3d",
            skeletonId: "blank",
            workspaceDir: savedDir,
            previewRev: 1,
            creatorRequest: "做一个 3D 极光雪山机甲竞速游戏",
            firstPlayablePrompt: "Sealed first-playable plan for Aurora Mech 3D",
          },
        ],
      }),
    ]);
    await recoveryPage.addInitScript((dir) => {
      localStorage.setItem(
        "pressmake.welcomeOriginalDraft.v1",
        JSON.stringify({
          schemaVersion: 1,
          rawPrompt: "做一个 3D 极光雪山机甲竞速游戏",
          decoratedPrompt: "做一个 3D 极光雪山机甲竞速游戏",
          style: null,
          stage: "handed_off",
          createdAtMs: Date.now() - 5000,
          updatedAtMs: Date.now() - 2000,
          expiresAtMs: Date.now() + 24 * 60 * 60 * 1000,
          preparationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          engineId: "three-3d",
          projectName: "Aurora Mech 3D",
          projectId: "proj-v1-sealed",
          workspaceDir: dir,
        }),
      );
    }, savedDir);
    await recoveryPage.goto(WORKBENCH_ORIGIN);
    await recoveryPage.evaluate(() =>
      (window as unknown as { __PM_WORKBENCH_TEST__?: { waitForInit?: () => Promise<void> } }).__PM_WORKBENCH_TEST__?.waitForInit?.(),
    );
    const recoveryCard = recoveryPage.locator("#welcome-original-recovery");
    await recoveryCard.waitFor({ state: "visible" });
    await expect.poll(() => recoveryCard.getAttribute("data-recovery-stage")).toBe("v1");
    // Zero automatic outbound AI, create, open, or turn calls on restart!
    expect(recoveryActivity.filter((a) => a.kind === "enhance" || a.kind === "create" || a.kind === "open" || a.kind === "turn")).toHaveLength(0);

    const currentHomeIdea = "Keep this unrelated idea in Home";
    await recoveryPage.locator("#inp-welcome-hero-idea").fill(currentHomeIdea);
    await recoveryCard.locator('[data-welcome-recovery-action="open_project"]').click();
    const recoveryStage = recoveryPage.frameLocator("#stage-frame");
    await expect.poll(() => recoveryStage.locator("#game-revision").textContent(), { timeout: 8000 }).toBe("Revision 1");
    expect(recoveryActivity.filter((a) => a.kind === "enhance" || a.kind === "create" || a.kind === "turn")).toHaveLength(0);
    expect(recoveryActivity.filter((a) => a.kind === "open")).toHaveLength(1);
    await recoveryPage.locator("#btn-rail-home").click();
    expect(await recoveryPage.locator("#inp-welcome-hero-idea").inputValue()).toBe(currentHomeIdea);
    await recoveryPage.close();

    // 3. Assert same-frame DOM updates and sample frame latency on a warmed page.
    const timingPage = await browser.newPage({ viewport: { width: 1080, height: 700 }, reducedMotion: "reduce" });
    const timingActivity: Activity[] = [];
    await Promise.all([
      routeBuiltWorkbench(timingPage, timingActivity),
      installWelcomeOriginalFixtureHost(timingPage, timingActivity, { hangEnhance: true }),
    ]);
    await timingPage.goto(WORKBENCH_ORIGIN);
    await timingPage.evaluate(() =>
      (window as unknown as { __PM_WORKBENCH_TEST__?: { waitForInit?: () => Promise<void> } }).__PM_WORKBENCH_TEST__?.waitForInit?.(),
    );
    await timingPage.locator("#inp-welcome-hero-idea").waitFor({ state: "visible" });

    const samples = await timingPage.evaluate(async () => {
      const input = document.getElementById("inp-welcome-hero-idea") as HTMLInputElement;
      const form = document.getElementById("welcome-hero-form") as HTMLFormElement;
      const submitBtn = document.getElementById("btn-welcome-hero-create") as HTMLButtonElement;
      const status = document.getElementById("welcome-original-status") as HTMLElement;
      const cancelBtn = document.getElementById("btn-welcome-original-cancel") as HTMLButtonElement;

      const submitLatencies: number[] = [];
      const cancelLatencies: number[] = [];

      for (let i = 0; i < 24; i += 1) {
        input.value = `做一个极光轨道解谜游戏 样本 ${i + 1}`;
        const t0 = performance.now();
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        if (status.classList.contains("hidden") || status.getAttribute("role") !== "status" ||
            !status.getBoundingClientRect().height || cancelBtn.classList.contains("hidden")) {
          throw new Error("Welcome feedback was not visible in the submit event");
        }
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        submitLatencies.push(performance.now() - t0);

        // On half the samples, let prepare-original enter in-flight "preparing" before cancelling so IPC cancel is also exercised.
        if (i % 2 === 1) {
          await new Promise<void>((resolve) => {
            const waitPrep = () => {
              if (status.getAttribute("data-stage") === "preparing") resolve();
              else setTimeout(waitPrep, 2);
            };
            waitPrep();
          });
        }

        const c0 = performance.now();
        cancelBtn.click();
        if (submitBtn.disabled || input.disabled || input.getAttribute("aria-busy") !== "false" ||
            !cancelBtn.classList.contains("hidden") || status.getAttribute("data-stage") !== "cancelled") {
          throw new Error("Welcome input did not unlock in the cancel event");
        }
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        cancelLatencies.push(performance.now() - c0);
      }
      return { submitLatencies, cancelLatencies };
    });

    const sortedSubmit = [...samples.submitLatencies].sort((a, b) => a - b);
    const sortedCancel = [...samples.cancelLatencies].sort((a, b) => a - b);
    const submitP50 = percentile(sortedSubmit, 0.5);
    const submitP95 = percentile(sortedSubmit, 0.95);
    const cancelP50 = percentile(sortedCancel, 0.5);
    const cancelP95 = percentile(sortedCancel, 0.95);
    console.info(
      `[R5-A timing n=${sortedSubmit.length}] submit->status p50=${submitP50.toFixed(2)}ms p95=${submitP95.toFixed(2)}ms | cancel->editable p50=${cancelP50.toFixed(2)}ms p95=${cancelP95.toFixed(2)}ms`,
    );
    expect(sortedSubmit.length).toBeGreaterThanOrEqual(20);
    // Hosted CI gates the same-frame behavior above. Enforce frame scheduling latency
    // in the isolated benchmark, where shared-runner frame throttling is out of scope.
    if (process.env.PM_R5A_REQUIRE_TIMING === "1") {
      expect(submitP95).toBeLessThanOrEqual(100);
      expect(cancelP95).toBeLessThanOrEqual(100);
    }
    expect(timingActivity.filter((a) => a.kind === "cancel-enhance").length).toBeGreaterThanOrEqual(12);
    expect(timingActivity.filter((a) => a.kind === "create" || a.kind === "turn")).toHaveLength(0);
    await timingPage.close();
  } finally {
    await browser.close();
  }
}, 60_000);
