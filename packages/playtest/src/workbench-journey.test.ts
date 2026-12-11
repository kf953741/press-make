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
  instantOriginal?: { creationId: string; verifyOnly?: boolean; projectId?: string; expectedManagedRoot?: string };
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
type RenameActivityRequest = {
  projectId: string;
  projectSessionId?: string;
  workspaceDir?: string;
  name: string;
  expectedName?: string;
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
  | { kind: "cancel-turn"; projectId?: string; projectSessionId?: string; turnToken?: string }
  | { kind: "rename"; request: RenameActivityRequest }
  | { kind: "export"; format: ExportFormat; revision: number; ctaUrl?: string }
  | { kind: "draft"; expectedBaseRevision: number; expectedBaseCasVersion: number; candidateId?: string }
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
        const preview =
          activity.findLast((call) => call.kind === "preview" && call.revision === revision) ??
          (revision === null && activity.some((call) => call.kind === "draft")
            ? {
                kind: "preview" as const,
                revision: null,
                seed: SEED,
                sceneId: SCENE,
                values: Object.fromEntries(SPECS.map((spec) => [spec.key, spec.defaultValue])),
              }
            : undefined);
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
    const firstQuickCard = welcome.locator('article[data-quick-skeleton="reedlight-post"]');
    await heading.waitFor();
    await firstQuickCard.waitFor();
    expect(await welcome.locator('article[data-quick-skeleton="harbor-post-pilot"]').count()).toBe(0);
    expect(await welcome.locator("#welcome-quick-templates .welcome-quick-card").count()).toBe(4);
    const [welcomeBounds, titleBounds, quickBounds] = await Promise.all(
      [welcome, heading, firstQuickCard].map((el) => el.boundingBox()),
    );
    expect(titleBounds!.y).toBeGreaterThanOrEqual(welcomeBounds!.y);
    expect(quickBounds!.y).toBeLessThan(Math.min(620, welcomeBounds!.y + welcomeBounds!.height));
    const webTemplateCount = (id?: string) => STUDIO_ENGINE_CATALOG
      .filter(engine => (id ? engine.engineId === id : engine.engineId !== "godot-4"))
      .reduce((n, engine) => n + engine.templates.length, 0);
    const templateCount = (id?: string) => STUDIO_ENGINE_CATALOG
      .filter(engine => !id || engine.engineId === id)
      .reduce((n, engine) => n + engine.templates.length, 0);
    // In Creator Mode (default), Godot 4 is hidden as an optional plugin; Web 2D + 3D templates (with Reedlight Post first) are shown.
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

it("restores a cancelled workspace-entry Home reference from IndexedDB after reload and degrades explicitly when it is missing", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1080, height: 700 } });
    page.setDefaultTimeout(8000);
    const activity: Activity[] = [];
    await Promise.all([
      routeBuiltWorkbench(page, activity),
      installWelcomeOriginalFixtureHost(page, activity, {
        hangEnhance: true,
        holdTurn: true,
        persistProjectsInSession: true,
      }),
    ]);
    await page.goto(WORKBENCH_ORIGIN);
    await page.evaluate(() =>
      (window as unknown as { __PM_WORKBENCH_TEST__?: { waitForInit?: () => Promise<void> } }).__PM_WORKBENCH_TEST__?.waitForInit?.(),
    );
    const prompt = "做一个 2D 像素风霓虹屋顶跳跃游戏";
    const input = page.locator("#inp-welcome-hero-idea");
    await input.fill(prompt);
    const file = { name: "keep-home-reference.png", mimeType: "image/png", buffer: REFERENCE_PNG };
    const fileInput = page.locator("#home-composer-tools-slot #inp-composer-file");
    const homeAttachments = page.locator("#home-attachments-slot .composer-att-chip");
    await fileInput.setInputFiles(file);
    await homeAttachments.waitFor();
    await fileInput.setInputFiles(file);
    await page.getByText("这张参考图已添加", { exact: true }).waitFor();
    expect(await homeAttachments.count()).toBe(1);

    // Item 95: enters workspace immediately (0 enhance, 1 create, 1 turn carrying the reference PNG).
    await page.locator("#btn-welcome-hero-create").click();
    await expect.poll(() => page.evaluate(() => document.getElementById("appWindow")?.getAttribute("data-surface"))).toBe("workspace");
    await expect.poll(() => activity.filter((entry) => entry.kind === "turn").length).toBe(1);
    expect(activity.filter((entry) => entry.kind === "enhance")).toHaveLength(0);
    expect(activity.filter((entry) => entry.kind === "create")).toHaveLength(1);
    expect(activity.find((entry) => entry.kind === "turn")?.request.userAttachments?.map((a) => a.name)).toEqual([
      "keep-home-reference.png",
    ]);

    // Cancel the running first turn inside the workspace; draft text & image are restored cleanly.
    const cancelTurnBtn = page.locator("#btn-cancel-turn");
    await cancelTurnBtn.waitFor({ state: "visible" });
    await cancelTurnBtn.click();
    await expect.poll(() => activity.filter((entry) => entry.kind === "cancel-turn").length).toBe(1);
    await expect.poll(() => page.locator("#composer-input").inputValue()).toBe(prompt);
    const wsAttachments = page.locator("#composer-attachments-row .composer-att-chip");
    await wsAttachments.waitFor({ state: "visible" });

    // Reload: Home recovery card offers v0 reopen with 0 automatic outbound calls; reopening restores IDB image!
    await page.reload();
    await page.evaluate(() =>
      (window as unknown as { __PM_WORKBENCH_TEST__?: { waitForInit?: () => Promise<void> } }).__PM_WORKBENCH_TEST__?.waitForInit?.(),
    );
    const recovery = page.locator("#welcome-original-recovery");
    await recovery.waitFor({ state: "visible" });
    expect(await recovery.getAttribute("data-recovery-stage")).toBe("v0");
    expect(await recovery.getAttribute("data-recovery-schema")).toBe("2");
    expect(activity.filter((entry) => entry.kind === "turn")).toHaveLength(1);
    expect(activity.filter((entry) => entry.kind === "enhance")).toHaveLength(0);

    await recovery.locator('[data-welcome-recovery-action="open_project"]').click();
    await expect.poll(() => page.evaluate(() => document.getElementById("appWindow")?.getAttribute("data-surface"))).toBe("workspace");
    await wsAttachments.waitFor({ state: "visible" });
    expect(await page.locator("#composer-input").inputValue()).toBe(prompt);
    expect(await wsAttachments.locator("img").getAttribute("src")).toBe(
      `data:image/png;base64,${REFERENCE_PNG.toString("base64")}`,
    );
    expect(activity.filter((entry) => entry.kind === "turn")).toHaveLength(1);
    expect(activity.filter((entry) => entry.kind === "enhance")).toHaveLength(0);

    // Delete underlying IndexedDB attachment payload -> reload -> reopen degrades explicitly without silent auto-send!
    await page.evaluate(() => new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase("pressmake-welcome-attachments-v1");
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    }));
    await page.reload();
    await page.evaluate(() =>
      (window as unknown as { __PM_WORKBENCH_TEST__?: { waitForInit?: () => Promise<void> } }).__PM_WORKBENCH_TEST__?.waitForInit?.(),
    );
    await recovery.waitFor({ state: "visible" });
    await recovery.locator('[data-welcome-recovery-action="open_project"]').click();
    await expect.poll(() => page.evaluate(() => document.getElementById("appWindow")?.getAttribute("data-surface"))).toBe("workspace");
    await page.getByText("上次附带的参考图未能恢复。请重新添加参考图，或选择仅用文字继续。", { exact: true }).first().waitFor();
    await page.getByRole("button", { name: "仅用文字继续", exact: true }).click();
    expect(await page.locator("#composer-input").inputValue()).toBe(prompt);
    expect(await wsAttachments.count()).toBe(0);
    expect(activity.filter((entry) => entry.kind === "turn")).toHaveLength(1);
    expect(activity.filter((entry) => entry.kind === "enhance")).toHaveLength(0);
  } finally {
    await browser.close();
  }
}, 45_000);

it("creates a blank 3D project directly from the simplified New Project Modal without an idea input", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage();
    const activity: Activity[] = [];
    await Promise.all([routeBuiltWorkbench(page, activity), installFixtureHost(page, activity)]);
    await page.goto(WORKBENCH_ORIGIN);
    await page.locator("#btn-welcome-start").click();
    await page.locator('[data-starter-mode="blank"]').click();
    expect(await page.locator("#inp-new-proj-prompt").count()).toBe(0);
    expect(await page.locator('[data-starter-mode="blank"]').getAttribute("aria-pressed")).toBe("true");
    await page.locator("#new-proj-engine-grid .engine-card", { hasText: "Three.js 3D" }).click();
    await page.locator("#btn-confirm-new-proj").click();
    await expect.poll(() => activity.find(call => call.kind === "create")?.request).toEqual({
      name: "My 3D Game", engineId: "three-3d", skeletonId: "blank", autoBootstrapV1: false,
    });
  } finally { await browser.close(); }
});

it.each(["blank", "template"] as const)("keeps the explicit %s starter and enters the workspace cleanly", async mode => {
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
      expect(await page.locator('[data-starter-mode="blank"]').getAttribute("aria-pressed")).toBe("true");
      await page.locator("#new-proj-engine-grid .engine-card", { hasText: "Three.js 3D" }).click();
    } else {
      await page.locator('[data-starter-mode="template"]').click();
      await page.locator('[data-skeleton-id="sunlit-cove"]').click();
      expect(await page.locator('[data-skeleton-id="sunlit-cove"]').getAttribute("aria-pressed")).toBe("true");
    }
    await page.locator("#btn-confirm-new-proj").click();
    await expect.poll(() => activity.find(call => call.kind === "create")?.request).toEqual({
      name: mode === "blank" ? "My 3D Game" : "Sunlit Cove",
      engineId: mode === "blank" ? "three-3d" : "phaser-2d",
      skeletonId: mode === "blank" ? "blank" : "sunlit-cove", autoBootstrapV1: false,
    });
    const composer = page.locator("#composer-input");
    await expect.poll(() => composer.inputValue()).toBe("");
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

it("starts the original AI turn once when a connected creator creates a blank project and submits a brief in studio", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage();
    const activity: Activity[] = [];
    await Promise.all([routeBuiltWorkbench(page, activity), installFixtureHost(page, activity, undefined, true)]);
    await page.goto(WORKBENCH_ORIGIN);
    await page.locator("#btn-welcome-start").click();
    await page.locator("#new-proj-template-grid .pm-arcade-blank-card").click();
    await page.locator("#new-proj-engine-grid .engine-card", { hasText: "Three.js 3D" }).click();
    await page.getByRole("button", { name: "创建空白项目", exact: true }).click();
    await expect.poll(() => activity.find(c => c.kind === "create")?.request).toMatchObject({ engineId: "three-3d", skeletonId: "blank" });
    expect(activity.filter(c => c.kind === "turn")).toHaveLength(0);
    const prompt = "做一个小型 3D 雕塑工作室";
    await page.locator("#composer-input").fill(prompt);
    await page.locator("#btn-composer-send").click();
    await expect.poll(() => activity.filter(c => c.kind === "turn").map(c => c.request.prompt)).toEqual([prompt]);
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
    connected?: boolean;
    holdTurn?: boolean;
    holdTurnMs?: number | null;
    holdBeforeTurnAccepted?: boolean;
    emitEarlyTurnEvents?: boolean;
    emitLateAfterCancel?: boolean;
    persistProjectsInSession?: boolean;
    initialProjects?: Array<{
      projectId: string;
      name: string;
      engineId: "phaser-2d" | "three-3d";
      skeletonId: string;
      workspaceDir: string;
      previewRev: number | null;
      creatorRequest?: string;
      firstPlayablePrompt?: string;
      preparedOriginal?: boolean;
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
      type StoredProject = {
        projectId: string;
        name: string;
        engineId: "phaser-2d" | "three-3d";
        skeletonId: string;
        workspaceDir: string;
        revisions: Revision[];
        preparedOriginal?: true;
        creatorRequest?: string;
        firstPlayablePrompt?: string;
      };
      const SESSION_STORAGE_KEY = "__pm_fixture_welcome_projects_v1__";
      const storedProjects = new Map<string, StoredProject>();
      const persistStoredProjects = () => {
        if (!fixture.persistProjectsInSession) return;
        try {
          sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify([...storedProjects.entries()]));
        } catch {
          // ignore
        }
      };
      if (fixture.persistProjectsInSession) {
        try {
          const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
          if (raw) {
            const parsed = JSON.parse(raw) as Array<[string, StoredProject]>;
            for (const [k, v] of parsed) storedProjects.set(k, v);
          }
        } catch {
          // ignore
        }
      }
      for (const proj of fixture.initialProjects) {
        if (storedProjects.has(proj.workspaceDir)) continue;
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
          ...(proj.preparedOriginal !== false ? { preparedOriginal: true as const } : {}),
          ...(proj.creatorRequest ? { creatorRequest: proj.creatorRequest } : {}),
          ...(proj.firstPlayablePrompt ? { firstPlayablePrompt: proj.firstPlayablePrompt } : {}),
        });
      }
      persistStoredProjects();

      let activeDir: string | null = null;
      let activeTurnState: {
        attemptId: string;
        turnToken: string;
        projectId: string;
        projectSessionId: string;
        cancel: () => void;
      } | null = null;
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
        const sessionId = `${scope.projectSessionId}-${proj.projectId}`;
        return {
          projectSessionId: sessionId,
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
          activeTurn: activeTurnState && activeTurnState.projectId === proj.projectId
            ? {
                attemptId: activeTurnState.attemptId,
                kind: "create" as const,
                startedAt: new Date().toISOString(),
                status: "running" as const,
                turnToken: activeTurnState.turnToken,
              }
            : null,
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
          listConfiguredProviders: async () => (fixture.connected ? ["openai"] : []),
          probeCodexStatus: async () => null,
          probeClaudeCodeStatus: async () => null,
          listEngineCatalog: async () => [],
          listManagedProjects: async () => {
            const items = [...storedProjects.values()].map((p) => ({
              projectId: p.projectId,
              name: p.name,
              engineId: p.engineId,
              skeletonId: p.skeletonId,
              workspaceDir: p.workspaceDir,
              updatedAt: new Date().toISOString(),
              previewRev: p.revisions.length || null,
            }));
            const winFlag = window as unknown as { __PM_FIXTURE_HOLD_NEXT_LIST__?: boolean };
            if (winFlag.__PM_FIXTURE_HOLD_NEXT_LIST__) {
              winFlag.__PM_FIXTURE_HOLD_NEXT_LIST__ = false;
              await new Promise<void>((resolve) => {
                window.addEventListener("release-stale-list-fixture", () => resolve(), { once: true });
              });
            }
            return items;
          },
          getProjectState: async () => snapshot(),
          getChatHistory: async () => {
            const proj = activeDir ? storedProjects.get(activeDir) : null;
            return { items: [], adapterKind: "mock", revision: proj?.revisions.length ?? 0 };
          },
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
            const idSuffix = request.instantOriginal?.creationId ?? request.originalRecovery?.creationId ?? request.preparationId ?? Date.now().toString(36);
            const dir = `/fixture/managed/${slug}-${idSuffix}`;
            const existing = storedProjects.get(dir);
            if (existing) {
              if (request.instantOriginal) {
                const idMatches = !request.instantOriginal.projectId || existing.projectId === request.instantOriginal.projectId;
                const promptMatches = Boolean(request.instantOriginal.projectId) || existing.creatorRequest === request.initialPrompt;
                if (existing.engineId !== request.engineId || !idMatches || !promptMatches) {
                  throw new Error("Instant original identity mismatch [INSTANT_PROJECT_MISMATCH]");
                }
              } else if (!existing.preparedOriginal || existing.engineId !== request.engineId ||
                  existing.creatorRequest !== request.initialPrompt ||
                  (request.originalRecovery?.projectId && existing.projectId !== request.originalRecovery.projectId)) {
                throw new Error("Existing project does not match the prepared original");
              }
              await record({ kind: "open", projectDir: dir });
            } else {
              if (request.instantOriginal?.verifyOnly) {
                throw new Error("Instant original project absent [INSTANT_PROJECT_ABSENT]");
              }
              if (request.originalRecovery?.verifyOnly || (request.preparationId && !prep)) {
                throw new Error("Prepared project could not be verified");
              }
              await record({ kind: "create", request });
              await new Promise((r) => setTimeout(r, 8));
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
              persistStoredProjects();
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
          renameProject: async (request: RenameActivityRequest) => {
            await record({ kind: "rename", request });
            if (request.projectSessionId) {
              const proj = activeDir ? storedProjects.get(activeDir) : null;
              if (!proj || proj.projectId !== request.projectId) {
                throw new Error("Active project session mismatch");
              }
              if (request.expectedName !== undefined && proj.name !== request.expectedName) {
                const err = new Error(`项目名称已变更为「${proj.name}」，请刷新确认后重试。`) as Error & { code?: string };
                err.code = "RENAME_NAME_CONFLICT";
                throw err;
              }
              proj.name = request.name;
              persistStoredProjects();
              return snapshot();
            }
            if (!request.workspaceDir) throw new Error("Missing workspaceDir for inactive rename");
            const proj = storedProjects.get(request.workspaceDir);
            if (!proj || proj.projectId !== request.projectId) {
              throw new Error("Inactive project not found");
            }
            if (request.expectedName !== undefined && proj.name !== request.expectedName) {
              const err = new Error(`项目名称已变更为「${proj.name}」，请刷新确认后重试。`) as Error & { code?: string };
              err.code = "RENAME_NAME_CONFLICT";
              throw err;
            }
            proj.name = request.name;
            persistStoredProjects();
            return {
              projectId: proj.projectId,
              workspaceDir: proj.workspaceDir,
              name: proj.name,
              updatedAt: new Date().toISOString(),
            };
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
          startDraftPreview: async (request: {
            expectedBaseRevision: number;
            expectedBaseCasVersion: number;
            candidateId?: string;
          }) => {
            await record({
              kind: "draft",
              expectedBaseRevision: request.expectedBaseRevision,
              expectedBaseCasVersion: request.expectedBaseCasVersion,
              ...(request.candidateId ? { candidateId: request.candidateId } : {}),
            });
            const proj = activeDir ? storedProjects.get(activeDir) : null;
            const baseRevision = proj?.revisions.length || null;
            return {
              isDraft: true,
              draftId: request.candidateId ?? "draft-test",
              draftGeneration: 1,
              baseRevision,
              projectSessionId: `${scope.projectSessionId}-${proj?.projectId ?? "none"}`,
              seed: fixture.seed,
              sceneId: fixture.scene,
              baseUrl: `${fixture.stageOrigin}/draft`,
              origin: fixture.stageOrigin,
              bridgeNonce: "creator-journey-nonce",
              frameAncestorsOrigin: location.origin,
              artifactDigestHex: "c".repeat(64),
            };
          },
          stopDraftPreview: async () => {
            await record({ kind: "stop-draft" });
            return { ok: true, stoppedActiveDraft: true };
          },
          settleDraftPreview: async () => ({ ok: true }),
          cancelActiveTurn: async (req?: { projectId?: string; projectSessionId?: string; turnToken?: string }) => {
            await record({
              kind: "cancel-turn",
              ...(req?.projectId ? { projectId: req.projectId } : {}),
              ...(req?.projectSessionId ? { projectSessionId: req.projectSessionId } : {}),
              ...(req?.turnToken ? { turnToken: req.turnToken } : {}),
            });
            if (activeTurnState) {
              const target = activeTurnState;
              target.cancel();
              return { outcome: "cancelled" };
            }
            return { outcome: "no_active_turn" };
          },
          submitAgentTurn: async (request: TurnRequest) => {
            const registration = fixture.holdBeforeTurnAccepted
              ? new Promise<void>((resolve) => window.addEventListener("accept-turn-fixture", () => resolve(), { once: true }))
              : Promise.resolve();
            await record({ kind: "turn", request });
            await registration;
            const proj = activeDir ? storedProjects.get(activeDir) : null;
            if (!proj) throw new Error("No active project");
            const sessionId = `${scope.projectSessionId}-${proj.projectId}`;
            const attemptId = `attempt-${++seq}`;
            onEvent?.({
              projectId: proj.projectId,
              projectSessionId: sessionId,
              seq: ++seq,
              turnToken: request.turnToken,
              event: { type: "turn_started", attemptId },
            });
            if (fixture.holdTurn) {
              return await new Promise((resolve) => {
                let settled = false;
                let timer: ReturnType<typeof setTimeout> | undefined;
                const finishCancelled = () => {
                  if (settled) return;
                  settled = true;
                  if (timer) clearTimeout(timer);
                  activeTurnState = null;
                  onEvent?.({
                    projectId: proj.projectId,
                    projectSessionId: sessionId,
                    seq: ++seq,
                    turnToken: request.turnToken,
                    event: { type: "turn_failed", code: "CANCELLED", message: "已取消本轮生成" },
                  });
                  resolve({ committed: false, errorCode: "CANCELLED", errorMessage: "已取消本轮生成" });
                  if (fixture.emitLateAfterCancel) {
                    setTimeout(() => {
                      onEvent?.({
                        projectId: proj.projectId,
                        projectSessionId: sessionId,
                        seq: ++seq,
                        turnToken: request.turnToken,
                        event: { type: "assistant_delta", text: "LATE_FENCED_SHOULD_NOT_APPEAR" },
                      });
                      onEvent?.({
                        projectId: proj.projectId,
                        projectSessionId: sessionId,
                        seq: ++seq,
                        turnToken: request.turnToken,
                        event: {
                          type: "candidate_preview_ready",
                          candidateId: "22222222-2222-4222-8222-222222222222",
                          artifactDigestHex: "f".repeat(64),
                          verified: true,
                        },
                      });
                    }, 30);
                  }
                };
                const finishCommitted = () => {
                  if (settled) return;
                  settled = true;
                  if (timer) clearTimeout(timer);
                  activeTurnState = null;
                  const revNum = proj.revisions.length + 1;
                  const entry = {
                    revision: revNum,
                    parentRevision: revNum === 1 ? null : revNum - 1,
                    sourceRev: String(revNum).padStart(64, "0"),
                    summary: "First playable committed",
                    createdAt: new Date().toISOString(),
                  };
                  proj.revisions.push(entry);
                  persistStoredProjects();
                  onEvent?.({
                    projectId: proj.projectId,
                    projectSessionId: sessionId,
                    seq: ++seq,
                    turnToken: request.turnToken,
                    event: { type: "turn_committed" },
                  });
                  resolve({ committed: true, revision: entry, assistantMessage: "首版可玩原型已完成" });
                };
                activeTurnState = {
                  attemptId,
                  turnToken: request.turnToken,
                  projectId: proj.projectId,
                  projectSessionId: sessionId,
                  cancel: finishCancelled,
                };
                window.addEventListener("release-turn-fixture", () => finishCommitted(), { once: true });
                if (fixture.emitEarlyTurnEvents) {
                  setTimeout(() => {
                    if (settled) return;
                    onEvent?.({
                      projectId: proj.projectId,
                      projectSessionId: sessionId,
                      seq: ++seq,
                      turnToken: request.turnToken,
                      event: { type: "assistant_delta", text: "正在搭建写实 F1 赛道与车辆物理…" },
                    });
                    onEvent?.({
                      projectId: proj.projectId,
                      projectSessionId: sessionId,
                      seq: ++seq,
                      turnToken: request.turnToken,
                      event: {
                        type: "candidate_preview_ready",
                        candidateId: "11111111-1111-4111-8111-111111111112",
                        artifactDigestHex: "c".repeat(64),
                        verified: true,
                      },
                    });
                  }, 40);
                }
                if (fixture.holdTurnMs !== null) {
                  timer = setTimeout(() => finishCommitted(), fixture.holdTurnMs);
                }
              });
            }
            const revNum = proj.revisions.length + 1;
            const entry = {
              revision: revNum,
              parentRevision: revNum === 1 ? null : revNum - 1,
              sourceRev: String(revNum).padStart(64, "0"),
              summary: "First playable committed",
              createdAt: new Date().toISOString(),
            };
            proj.revisions.push(entry);
            persistStoredProjects();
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
      connected: opts.connected ?? true,
      holdTurn: opts.holdTurn ?? false,
      holdTurnMs: opts.holdTurnMs === undefined ? 47_000 : opts.holdTurnMs,
      holdBeforeTurnAccepted: opts.holdBeforeTurnAccepted ?? false,
      emitEarlyTurnEvents: opts.emitEarlyTurnEvents ?? false,
      emitLateAfterCancel: opts.emitLateAfterCancel ?? false,
      persistProjectsInSession: opts.persistProjectsInSession ?? false,
      initialProjects: opts.initialProjects ?? [],
    },
  );
}

it("Item 95: enters workspace < 1000ms with 0 prepare-original, survives 47s turn stall with scoped delta/candidate & real cancel + terminal fence, and renames safely in titlebar & Hub", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    ...(executablePath ? { executablePath } : {}),
  });
  try {
    // 1. Instant 2D (with reference PNG) AND F1 3D creation -> < 1000ms workspace paint, 0 enhance calls, real gameplay input!
    const workspaceEntrySamplesMs: number[] = [];
    for (const tc of [
      { prompt: "做一个 2D 像素风霓虹屋顶跳跃游戏", expectedEngine: "phaser-2d", expectedTitle: "2D 像素风霓虹屋顶跳跃游戏", attachImage: true },
      { prompt: "帮我做个写实f1赛车游戏", expectedEngine: "three-3d", expectedTitle: "写实 F1 赛车游戏", attachImage: false },
    ] as const) {
      const page = await browser.newPage({ viewport: { width: 1080, height: 700 }, reducedMotion: "reduce" });
      page.setDefaultTimeout(8000);
      const activity: Activity[] = [];
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await Promise.all([
        routeBuiltWorkbench(page, activity),
        // Hang enhancePrompt forever: if the new path ever calls prepare-original, this test will fail!
        installWelcomeOriginalFixtureHost(page, activity, { hangEnhance: true }),
      ]);
      await page.goto(WORKBENCH_ORIGIN);
      await page.evaluate(() =>
        (window as unknown as { __PM_WORKBENCH_TEST__?: { waitForInit?: () => Promise<void> } }).__PM_WORKBENCH_TEST__?.waitForInit?.(),
      );

      if (tc.attachImage) {
        await page.locator("#home-composer-tools-slot #inp-composer-file").setInputFiles({
          name: "home-ref.png",
          mimeType: "image/png",
          buffer: REFERENCE_PNG,
        });
        await page.locator("#home-attachments-slot .composer-att-chip").waitFor({ state: "visible" });
      }

      await page.locator("#inp-welcome-hero-idea").fill(tc.prompt);

      // Measure real tWorkspace - t0 via rAF until workspace surface, non-hidden/inert panes, and derived project name are painted.
      const workspaceMs = await page.evaluate(async (expectedTitle: string) => {
        const t0 = performance.now();
        document.getElementById("btn-welcome-hero-create")?.click();
        // Rapid double-submit in same tick must deduplicate to strictly 1 create & 1 turn.
        document.getElementById("welcome-hero-form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        return await new Promise<number>((resolve, reject) => {
          const deadline = performance.now() + 5000;
          const check = () => {
            const appWin = document.getElementById("appWindow");
            const ws = document.getElementById("creator-workspace");
            const topName = document.getElementById("top-project-name")?.textContent?.trim();
            const chatRect = document.querySelector("#creator-workspace .chat-pane")?.getBoundingClientRect();
            const stageRect = document.getElementById("stage-pane")?.getBoundingClientRect();
            if (
              appWin?.getAttribute("data-surface") === "workspace" &&
              ws &&
              !ws.hidden &&
              !ws.hasAttribute("inert") &&
              topName === expectedTitle &&
              (chatRect?.width ?? 0) > 100 &&
              (stageRect?.width ?? 0) > 100
            ) {
              resolve(performance.now() - t0);
              return;
            }
            if (performance.now() > deadline) {
              reject(new Error(`Timed out waiting for workspace paint (surface=${appWin?.getAttribute("data-surface")}, topName=${topName})`));
              return;
            }
            requestAnimationFrame(check);
          };
          requestAnimationFrame(check);
        });
      }, tc.expectedTitle);

      workspaceEntrySamplesMs.push(workspaceMs);
      expect(workspaceMs).toBeLessThan(1000);

      // Wait for first turn commit and verify real gameplay input on stage!
      const stage = page.frameLocator("#stage-frame");
      await expect.poll(() => stage.locator("#game-revision").textContent(), { timeout: 8000 }).toBe("Revision 1");
      expect(activity.filter((a) => a.kind === "enhance")).toHaveLength(0);
      expect(activity.filter((a) => a.kind === "create")).toHaveLength(1);
      expect(activity.find((a) => a.kind === "create")).toMatchObject({
        request: {
          engineId: tc.expectedEngine,
          skeletonId: "blank",
          name: tc.expectedTitle,
          autoBootstrapV1: false,
          instantOriginal: { creationId: expect.stringMatching(/^[0-9a-f-]{36}$/i) },
        },
      });
      const turns = activity.filter((a) => a.kind === "turn");
      expect(turns).toHaveLength(1);
      expect(turns[0]!.request.prompt).toContain(tc.prompt);
      expect(turns[0]!.request.originalPrompt).toBe(tc.prompt);
      if (tc.attachImage) {
        expect(turns[0]!.request.userAttachments?.map((a) => a.name)).toEqual(["home-ref.png"]);
      }

      // Publish compositor hit-test regions after the iframe mounts from newly unhidden workspace.
      await page.screenshot();
      await stage.getByRole("button", { name: "Play", exact: true }).click();
      await stage.getByRole("button", { name: "Move", exact: true }).click();
      await expect.poll(() => stage.locator("#game-run").textContent()).toBe("playing / moves: 1");
      expect(pageErrors).toEqual([]);
      await page.close();
    }
    const sortedWs = [...workspaceEntrySamplesMs].sort((a, b) => a - b);
    console.info(
      `[Item 95 browser workspace entry n=${sortedWs.length}] samples=${sortedWs.map((v) => `${v.toFixed(1)}ms`).join(", ")} max=${sortedWs.at(-1)!.toFixed(1)}ms p95=${percentile(sortedWs, 0.95).toFixed(1)}ms`,
    );

    // 2. 47s provider stall in workspace + scoped early delta & verifiable candidate preview + in-flight active/inactive rename + stale list protection + real cancel + terminal fence!
    const stallPage = await browser.newPage({ viewport: { width: 1080, height: 700 }, reducedMotion: "reduce" });
    stallPage.setDefaultTimeout(8000);
    const stallActivity: Activity[] = [];
    const stallErrors: string[] = [];
    stallPage.on("pageerror", (error) => stallErrors.push(error.message));
    const inactiveDir = "/fixture/managed/harbor-other-11111111-1111-4111-8111-111111111111";
    await Promise.all([
      routeBuiltWorkbench(stallPage, stallActivity),
      installWelcomeOriginalFixtureHost(stallPage, stallActivity, {
        hangEnhance: true,
        holdTurn: true,
        holdTurnMs: null,
        emitEarlyTurnEvents: true,
        emitLateAfterCancel: true,
        initialProjects: [
          {
            projectId: "proj-inactive-hub",
            name: "旧海港草稿",
            engineId: "phaser-2d",
            skeletonId: "sunlit-cove",
            workspaceDir: inactiveDir,
            previewRev: 1,
            preparedOriginal: false,
          },
        ],
      }),
    ]);
    await stallPage.goto(WORKBENCH_ORIGIN);
    await stallPage.evaluate(() =>
      (window as unknown as { __PM_WORKBENCH_TEST__?: { waitForInit?: () => Promise<void> } }).__PM_WORKBENCH_TEST__?.waitForInit?.(),
    );

    await stallPage.locator("#inp-welcome-hero-idea").fill("帮我做个写实f1赛车游戏");
    await stallPage.locator("#btn-welcome-hero-create").click();
    await expect.poll(() => stallPage.evaluate(() => document.getElementById("appWindow")?.getAttribute("data-surface"))).toBe("workspace");
    await expect.poll(() => stallPage.locator("#top-project-name").textContent()).toBe("写实 F1 赛车游戏");
    expect(stallActivity.filter((a) => a.kind === "enhance")).toHaveLength(0);

    // Scoped early delta + verifiable candidate preview mount while the 47s turn is still stalled!
    await stallPage.getByText("正在搭建写实 F1 赛道与车辆物理…", { exact: false }).waitFor({ state: "visible" });
    const observedProviderStallAt = performance.now();
    await expect.poll(() => stallActivity.filter((a) => a.kind === "draft" && a.candidateId === "11111111-1111-4111-8111-111111111112").length).toBe(1);
    const stallStage = stallPage.frameLocator("#stage-frame");
    await expect.poll(() => stallStage.locator("#game-revision").textContent(), { timeout: 6000 }).toBe("Draft");

    // Active-turn Titlebar rename: Escape cancel, IME Enter ignored, literal <img> + emoji + F1 + spaces, double-trigger dedup, and stale listManagedProjects protection!
    const complexName = "摩纳哥夜赛 F1 🏎️ <img>  特辑";
    await stallPage.locator("#btn-rename-project-top").click();
    const titlebarInput = stallPage.locator("#inp-rename-project-top");
    await titlebarInput.waitFor({ state: "visible" });
    await titlebarInput.fill("临时放弃名字");
    await titlebarInput.press("Escape");
    await expect.poll(() => stallPage.locator("#tb-rename-editor").isHidden()).toBe(true);
    expect(await stallPage.locator("#top-project-name").textContent()).toBe("写实 F1 赛车游戏");
    expect(stallActivity.filter((a) => a.kind === "rename")).toHaveLength(0);

    await stallPage.locator("#btn-rename-project-top").click();
    await titlebarInput.fill(complexName);
    // Simulate IME Enter (keyCode 229) -> must NOT submit rename.
    await titlebarInput.evaluate((el) => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true }));
    });
    await stallPage.waitForTimeout(40);
    expect(stallActivity.filter((a) => a.kind === "rename")).toHaveLength(0);

    // Hold the workbench's REAL refreshManagedProjects() list response (with OLD name) BEFORE committing rename so it arrives stale AFTER rename completes!
    await stallPage.evaluate(() => {
      (window as unknown as { __PM_FIXTURE_HOLD_NEXT_LIST__?: boolean }).__PM_FIXTURE_HOLD_NEXT_LIST__ = true;
      void (window as unknown as { __PM_WORKBENCH_TEST__?: { refreshManagedProjects?: () => Promise<void> } })
        .__PM_WORKBENCH_TEST__?.refreshManagedProjects?.();
    });
    // Rapid double-trigger (Enter + click Save in same turn) must send strictly 1 rename IPC!
    await stallPage.evaluate(() => {
      const inp = document.getElementById("inp-rename-project-top");
      const btn = document.getElementById("btn-rename-project-save");
      inp?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      btn?.click();
    });
    await expect.poll(() => stallPage.locator("#top-project-name").textContent()).toBe(complexName);
    expect(stallActivity.filter((a) => a.kind === "rename")).toHaveLength(1);
    expect(stallActivity.find((a) => a.kind === "rename")?.request).toMatchObject({
      name: complexName,
      expectedName: "写实 F1 赛车游戏",
    });
    // Literal <img> must be rendered as textContent with 0 injected <img> nodes, and document.title updated!
    // Note: HTML spec collapses runs of ASCII whitespace in document.title getter.
    expect(await stallPage.locator("#top-project-name img").count()).toBe(0);
    expect(await stallPage.title()).toBe(`${complexName.replace(/\s+/g, " ")} — Press Make`);

    // Release delayed stale listManagedProjects response -> must NOT revert the renamed project title in topbar OR Hub!
    await stallPage.evaluate(() => window.dispatchEvent(new Event("release-stale-list-fixture")));
    await stallPage.waitForTimeout(80);
    expect(await stallPage.locator("#top-project-name").textContent()).toBe(complexName);

    // Projects Hub: verify active card kept complexName AND rename the INACTIVE project card without switching away from the active project or cancelling its running turn!
    await stallPage.locator("#btn-open-project-top").click();
    const hubModal = stallPage.locator("#projects-hub-modal");
    await expect.poll(() => hubModal.evaluate((el) => el.classList.contains("open"))).toBe(true);
    expect(await stallPage.locator("#hub-project-grid .proj-card.active .proj-card-title").textContent()).toBe(complexName);
    expect(await stallPage.locator("#hub-project-grid .proj-card.active .proj-card-title img").count()).toBe(0);
    const inactiveCard = stallPage.locator(`[data-hub-project-dir="${inactiveDir}"]`);
    await inactiveCard.getByRole("button", { name: "重命名", exact: true }).click();
    const hubRenameInput = inactiveCard.locator(".proj-rename-row input");
    await hubRenameInput.fill("海港灯塔 2D ⚓");
    await hubRenameInput.press("Enter");
    await expect.poll(() => inactiveCard.locator(".proj-card-title").textContent()).toBe("海港灯塔 2D ⚓");
    expect(stallActivity.filter((a) => a.kind === "rename")).toHaveLength(2);
    expect(stallActivity.filter((a) => a.kind === "rename")[1]!.request).toEqual({
      projectId: "proj-inactive-hub",
      workspaceDir: inactiveDir,
      name: "海港灯塔 2D ⚓",
      expectedName: "旧海港草稿",
    });
    await stallPage.locator("#btn-close-hub-modal").click();
    // Active project & running turn are completely undisturbed!
    expect(await stallPage.locator("#top-project-name").textContent()).toBe(complexName);
    expect(await stallPage.locator("#btn-cancel-turn").isVisible()).toBe(true);

    // Real cancel during the 47s stall + terminal fence drops late assistant_delta & candidate_preview_ready!
    while (performance.now() - observedProviderStallAt < 47_000) {
      expect(await stallPage.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
      expect(await stallPage.locator("#btn-cancel-turn").isVisible()).toBe(true);
      const remainingMs = 47_000 - (performance.now() - observedProviderStallAt);
      if (remainingMs > 0) await stallPage.waitForTimeout(Math.min(1000, remainingMs + 1));
    }
    console.info(`[Item 95 browser provider stall] ${Math.round(performance.now() - observedProviderStallAt)}ms before cancellation`);
    const draftsBeforeCancel = stallActivity.filter((a) => a.kind === "draft").length;
    await stallPage.locator("#btn-cancel-turn").click();
    await expect.poll(() => stallActivity.filter((a) => a.kind === "cancel-turn").length).toBe(1);
    await expect.poll(() => stallPage.locator("#btn-cancel-turn").isHidden()).toBe(true);
    // Wait past the fixture's 30ms late-event injection window.
    await stallPage.waitForTimeout(160);
    expect(await stallPage.locator("body").textContent()).not.toContain("LATE_FENCED_SHOULD_NOT_APPEAR");
    expect(stallActivity.filter((a) => a.kind === "draft").length).toBe(draftsBeforeCancel);
    expect(await stallPage.locator("#top-project-name").textContent()).toBe(complexName);
    expect(stallActivity.filter((a) => a.kind === "enhance")).toHaveLength(0);
    expect(stallErrors).toEqual([]);
    await stallPage.close();

    const preAcceptPage = await browser.newPage({ viewport: { width: 1080, height: 700 } });
    const preAcceptActivity: Activity[] = [];
    await Promise.all([
      routeBuiltWorkbench(preAcceptPage, preAcceptActivity),
      installWelcomeOriginalFixtureHost(preAcceptPage, preAcceptActivity, {
        holdTurn: true,
        holdBeforeTurnAccepted: true,
        emitLateAfterCancel: true,
      }),
    ]);
    await preAcceptPage.goto(WORKBENCH_ORIGIN);
    const prompt = "做一个 2D 山谷观鸟游戏";
    await preAcceptPage.locator("#inp-welcome-hero-idea").fill(prompt);
    await preAcceptPage.locator("#btn-welcome-hero-create").click();
    await expect.poll(() => preAcceptActivity.filter((a) => a.kind === "turn").length).toBe(1);
    await preAcceptPage.locator("#btn-cancel-turn").click();
    await expect.poll(() => preAcceptActivity.filter((a) => a.kind === "cancel-turn").length).toBe(1);
    await preAcceptPage.evaluate(() => window.dispatchEvent(new Event("accept-turn-fixture")));
    await expect.poll(() => preAcceptActivity.filter((a) => a.kind === "cancel-turn").length).toBe(2);
    const submit = preAcceptActivity.find((a) => a.kind === "turn");
    expect(submit?.request.turnToken).toBeTruthy();
    expect(preAcceptActivity.filter((a) => a.kind === "cancel-turn").map((a) => a.turnToken))
      .toEqual([submit?.request.turnToken, submit?.request.turnToken]);
    await expect.poll(() => preAcceptPage.locator("#composer-input").inputValue()).toBe(prompt);
    expect(preAcceptActivity.filter((a) => a.kind === "turn")).toHaveLength(1);
    await preAcceptPage.close();
  } finally {
    await browser.close();
  }
}, 60_000);

it("Legacy R5-A compatibility: seeded v1 restart recovery opens sealed v1 with 0 AI calls, and seeded reprepare_required still uses prepare-original", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    ...(executablePath ? { executablePath } : {}),
  });
  try {
    // 1. Seeded schemaVersion: 1 v1 restart recovery: zero automatic outbound calls on boot; clicking "打开试玩" opens v1 directly with 0 AI calls!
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

    // 2. Seeded schemaVersion: 1 expired prepared draft still supports explicit legacy prepare-original RPC!
    const legacyPage = await browser.newPage({ viewport: { width: 1080, height: 700 }, reducedMotion: "reduce" });
    const legacyActivity: Activity[] = [];
    await Promise.all([
      routeBuiltWorkbench(legacyPage, legacyActivity),
      installWelcomeOriginalFixtureHost(legacyPage, legacyActivity, { delayMs: 80 }),
    ]);
    await legacyPage.addInitScript(() => {
      localStorage.setItem(
        "pressmake.welcomeOriginalDraft.v1",
        JSON.stringify({
          schemaVersion: 1,
          rawPrompt: "做一个 2D 像素风霓虹屋顶跳跃游戏",
          decoratedPrompt: "做一个 2D 像素风霓虹屋顶跳跃游戏",
          style: null,
          stage: "prepared",
          createdAtMs: Date.now() - 20 * 60 * 1000,
          updatedAtMs: Date.now() - 20 * 60 * 1000,
          expiresAtMs: Date.now() + 24 * 60 * 60 * 1000,
          preparedAtMs: Date.now() - 20 * 60 * 1000,
          preparationExpiresAtMs: Date.now() - 60 * 1000,
          preparationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          engineId: "phaser-2d",
          projectName: "Neon Rooftop 2D",
        }),
      );
    });
    await legacyPage.goto(WORKBENCH_ORIGIN);
    await legacyPage.evaluate(() =>
      (window as unknown as { __PM_WORKBENCH_TEST__?: { waitForInit?: () => Promise<void> } }).__PM_WORKBENCH_TEST__?.waitForInit?.(),
    );
    const legacyRecovery = legacyPage.locator("#welcome-original-recovery");
    await legacyRecovery.waitFor({ state: "visible" });
    await legacyRecovery.locator('[data-welcome-recovery-action="reprepare"]').click();
    const legacyStage = legacyPage.frameLocator("#stage-frame");
    await expect.poll(() => legacyStage.locator("#game-revision").textContent(), { timeout: 8000 }).toBe("Revision 1");
    expect(legacyActivity.filter((a) => a.kind === "enhance")).toHaveLength(1);
    expect(legacyActivity.filter((a) => a.kind === "create")).toHaveLength(1);
    expect(legacyActivity.filter((a) => a.kind === "turn")).toHaveLength(1);
    await legacyPage.close();
  } finally {
    await browser.close();
  }
}, 60_000);
