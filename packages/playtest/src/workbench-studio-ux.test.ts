import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ART_RECIPE_FAMILY_IDS,
  ART_RECIPE_PRESETS,
  type ArtRecipeFamilyId,
  type EnhancePromptResult,
} from "@pressmake/protocol";
import { EXPORT_TARGET_PROFILE_LIST } from "@pressmake/protocol/export-profiles";
import { resolveChromiumBinary } from "./browser.js";
import { createBuiltWorkbenchDistLoader } from "./workbench-dist-fixture.js";

const WORKBENCH_ORIGIN = "http://workbench.studio-ux.fixture";
const GAME_ORIGIN = "http://game.studio-ux.fixture";
const COMMUNITY_PLAY_URL = "https://play.bigsmart.cc/g/community0001";
const SESSION = "ux-fixture-session";
const workbenchDist = createBuiltWorkbenchDistLoader();

interface UxQaState {
  artApplies: string[];
  artUndos: number;
  feelReplays: Array<{ bookmarkId: string; variantA: Record<string, unknown>; variantB: Record<string, unknown> }>;
  dispatchedEdits: Array<{ target: unknown; patch: unknown; source: string }>;
  shareRequests: Array<{ channel: string }>;
  importedFeedbackIds: string[];
  selectedOnStage: Array<string | null>;
  stageArtPatches: Array<Record<string, unknown>>;
  createdProjects: Array<{ name?: string; skeletonId?: string; initialPrompt?: string }>;
  submittedTurns: Array<{ prompt?: string }>;
  finishOpen?: () => void;
  coverRequests?: Array<() => void>;
}

type UxFixtureWindow = typeof window & {
  pressmakeDesktop: {
    enhancePrompt(request: { prompt: string }): Promise<EnhancePromptResult>;
    cancelEnhancePrompt(): Promise<{ cancelled: number }>;
    createManagedProject(request: { name?: string; skeletonId?: string; initialPrompt?: string; engineId?: string }): Promise<object>;
    pickProjectDirectory(): Promise<{ canceled: false; path: string }>;
    getProjectState(): Promise<{ project: object; pointers: object }>;
    openProject(request?: { projectDir?: string }): Promise<object>;
    captureStageFrame(): Promise<{ dataUrl: string }>;
    saveProjectCover(request: { pngDataUrl: string }): Promise<{ ok: true; coverDataUrl: string }>;
  };
  uxQa: UxQaState;
  waveOneRace: {
    cancelled: number;
    enhanceCalls?: number;
    savedCovers: number;
    finishCreate?: () => void;
    finishPreparation?: () => void;
    finishPicker?: () => void;
    finishCapture?: () => void;
    finishOpen?: () => void;
  };
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
    setActiveTab(tab: "assets" | "game" | "tuning"): void;
    setUiMode(mode: "creator" | "developer"): void;
    setLocale(locale: "zh-CN" | "en-US"): string;
    pickAtNormalized(nx: number, ny: number): Promise<unknown>;
  };
};

let browser: Browser;
let page: Page;

beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    ...(executablePath ? { executablePath } : {}),
  });
});

afterEach(async () => {
  await page?.close();
});

afterAll(async () => {
  await browser?.close();
});

async function openStudioUxWorkbench(opts: {
  hasProject: boolean;
  projectEngine?: "three-3d" | "godot-4";
  aiReady?: boolean;
  communityFixture?: boolean;
  managedProjects?: Array<{
    projectId: string;
    name: string;
    engineId: string;
    skeletonId: string;
    workspaceDir: string;
    updatedAt: string;
    previewRev: number | null;
    revisionCount: number;
    diskBytes: number;
    isExternal: boolean;
    missing: boolean;
    coverDataUrl: string | null;
  }>;
}): Promise<{
  page: Page;
  pageErrors: string[];
  consoleErrors: string[];
}> {
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (opts.communityFixture && url.href === `${COMMUNITY_PLAY_URL}?embed=1`) {
      return route.fulfill({ contentType: "text/html", body: "<!doctype html><p>Community game fixture</p>" });
    }
    if (url.origin === GAME_ORIGIN) {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><script>
          window.addEventListener("message", ({ data, ports }) => {
            if (data.type !== "pm:bridge:connect") return;
            const port = ports[0];
            port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce: data.nonce });
            port.postMessage({
              type: "pm:bridge:projection",
              phase: "playing",
              protocolVersion: 1,
              sceneId: "track-1",
              seed: 101,
              tick: 120,
              ringsPassed: 1,
              totalRings: 6,
              score: 120,
              hull: 1,
              maxHull: 1,
              boostCharge: 0.5,
              objects: [
                {
                  sceneId: "track-1",
                  objectId: "hero-kart",
                  label: "主角卡丁车",
                  kind: "vehicle",
                  screenBounds: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 },
                  tuningKeys: ["steerResponsiveness"],
                  editableProps: [
                    { key: "color", label: "车身主色", group: "material", type: "color", defaultValue: "#2563eb", applyPolicy: "live" }
                  ],
                  props: { color: "#2563eb" }
                }, {
                  sceneId: "track-1",
                  objectId: "world-art-recipe",
                  label: "视觉家族",
                  kind: "art_recipe",
                  pickable: false,
                  editableProps: [
                    { key: "artRecipeId", group: "material", type: "string", defaultValue: "kinetic-arcade-coastal", applyPolicy: "live" }
                  ],
                  props: { artRecipeId: "kinetic-arcade-coastal" }
                }
              ],
              viewport: { cssWidth: 960, cssHeight: 540, dpr: 1 }
            });
            port.onmessage = ({ data: req }) => {
              const { type, reqId, objectId, patch } = req;
              if (type === "pm:bridge:select") {
                parent.postMessage({ type: "qa:stage-selected", objectId }, "*");
                port.postMessage({ type: "pm:bridge:selected", reqId, selectedObjectId: objectId });
              } else if (type === "pm:bridge:patch_object") {
                if (objectId === "world-art-recipe") {
                  parent.postMessage({ type: "qa:stage-art-patch", patch }, "*");
                }
                port.postMessage({
                  type: "pm:bridge:object_patched",
                  reqId,
                  ok: true,
                  objectId,
                  appliedKeys: Object.keys(patch || {}),
                  rejectedKeys: [],
                  props: patch || {},
                  appliedRevision: req.documentRevision ?? 1,
                  applyPolicy: req.applyPolicy ?? "live",
                  ack: {
                    ok: true,
                    entityId: objectId,
                    operationId: req.operationId,
                    appliedRevision: req.documentRevision ?? 1,
                    appliedProps: patch || {},
                    applyPolicy: req.applyPolicy ?? "live"
                  }
                });
              } else if (type === "pm:bridge:tune") {
                port.postMessage({
                  type: "pm:bridge:tuned",
                  reqId,
                  appliedKeys: Object.keys(req.patch || {}),
                  tuning: req.patch || {},
                  ack: {
                    ok: true,
                    operationId: req.operationId,
                    appliedRevision: req.documentRevision ?? 1,
                    appliedProps: req.patch || {},
                    applyPolicy: req.applyPolicy ?? "live"
                  }
                });
              } else if (type === "pm:bridge:teardown") {
                port.postMessage({ type: "pm:bridge:torn_down", reqId });
              }
            };
          });
        </script>`,
      });
    }
    if (url.origin !== WORKBENCH_ORIGIN) return route.abort();
    return workbenchDist.fulfillRoute(route, url.pathname);
  });

  const recipesPayload = ART_RECIPE_FAMILY_IDS.map((id) => ART_RECIPE_PRESETS[id]);

  await page.addInitScript(
    ({ hasProject, aiReady, gameOrigin, session, recipes, communityPlayUrl, managedProjects, projectEngine }) => {
      window.localStorage.setItem("pressmake.uiMode", "creator");
      const uxQa: UxQaState = {
        artApplies: [],
        artUndos: 0,
        feelReplays: [],
        dispatchedEdits: [],
        shareRequests: [],
        importedFeedbackIds: [],
        selectedOnStage: [],
        stageArtPatches: [],
        createdProjects: [],
        submittedTurns: [],
      };
      window.addEventListener("message", ({ data }) => {
        if (data?.type === "qa:stage-selected") uxQa.selectedOnStage.push(data.objectId);
        if (data?.type === "qa:stage-art-patch") uxQa.stageArtPatches.push(data.patch);
      });

      let currentRecipeId: ArtRecipeFamilyId | "original" = "kinetic-arcade-coastal";
      const recipeHistory: (ArtRecipeFamilyId | "original")[] = [];
      const redoRecipes: (ArtRecipeFamilyId | "original")[] = [];
      let docRevision = 1;
      const paramValues: Record<string, number | boolean> = { steerResponsiveness: 1.8 };
      const now = () => new Date().toISOString();

      const makeCreatorSnapshot = () => ({
        projectId: "ux-proj-1",
        projectSessionId: session,
        projectSessionEpoch: 1,
        documentRevision: docRevision,
        activeRuntimeRevision: docRevision,
        lastStageAckRevision: docRevision,
        dirty: docRevision > 1,
        canUndo: recipeHistory.length > 0,
        canRedo: redoRecipes.length > 0,
        undoCount: recipeHistory.length,
        redoCount: redoRecipes.length,
        lastCheckpointId: "chk-v1-ux",
        documentView: {
          schemaVersion: 1,
          projectId: "ux-proj-1",
          engineId: projectEngine,
          skeletonId: "skyward-drift",
          documentRevision: docRevision,
          specs: [
            {
              key: "steerResponsiveness",
              label: "转向灵敏度",
              type: "number",
              min: 0.5,
              max: 4.0,
              step: 0.1,
              defaultValue: 1.8,
              unit: "x",
              category: "feel",
            },
          ],
          values: { ...paramValues },
          entities: [
            {
              entityId: "hero-kart",
              sceneId: "track-1",
              label: "主角卡丁车",
              kind: "vehicle",
              tuningKeys: ["steerResponsiveness"],
              assetSlotId: null,
              editableProps: [
                {
                  key: "color",
                  label: "车身主色",
                  group: "material",
                  type: "color",
                  defaultValue: "#2563eb",
                  applyPolicy: "live",
                },
              ],
              props: { color: "#2563eb" },
            },
            {
              entityId: "world-art-recipe",
              sceneId: "main",
              label: "视觉家族 (ArtRecipe)",
              kind: "art_recipe",
              tuningKeys: [],
              assetSlotId: null,
              editableProps: [
                {
                  key: "artRecipeId",
                  label: "视觉家族",
                  group: "material",
                  type: "string",
                  options: ["original", ...recipes.map((r) => r.family)],
                  defaultValue: "kinetic-arcade-coastal",
                  applyPolicy: "live",
                },
              ],
              props: { artRecipeId: currentRecipeId },
            },
          ],
          assetSlots: [],
          cameraEntityId: "main-camera",
        },
      });

      function changeRecipeHistory(redo: boolean) {
        const from = redo ? redoRecipes : recipeHistory;
        const to = redo ? recipeHistory : redoRecipes;
        if (!redo) uxQa.artUndos += 1;
        const prev = from.pop() ?? "kinetic-arcade-coastal";
        to.push(currentRecipeId);
        currentRecipeId = prev;
        docRevision += 1;
        const opId = (redo ? "redo-" : "undo-") + docRevision;
        return {
          result: {
            status: "accepted",
            operationId: opId,
            normalizedPatch: { artRecipeId: prev },
            impactScope: "object_prop",
            documentRevision: docRevision,
            requiresBuild: false,
            applyPolicy: "live",
          },
          snapshot: makeCreatorSnapshot(),
          appliedCommand: {
            operationId: opId,
            projectSessionEpoch: 1,
            expectedDocumentRevision: docRevision - 1,
            target: { kind: "material", entityId: "world-art-recipe" },
            patch: { artRecipeId: prev },
            applyPolicy: "live",
            source: "undo_redo",
          },
        };
      }

      const makeProjectSnap = () => ({
        projectSessionId: session,
        project: {
          projectId: "ux-proj-1",
          name: "Coastal Kart",
          engineId: projectEngine,
          skeletonId: "skyward-drift",
        },
        workspaceDir: "/fixture/coastal-kart",
        pointers: { previewRev: 1, casVersion: 1, updatedAt: now() },
        syncState: { syncedCasVersion: 1, pendingSyncSourceRev: null },
        bootstrapState: "ready",
        config: {
          schemaVersion: 1,
          specs: [
            {
              key: "steerResponsiveness",
              label: "转向灵敏度",
              type: "number",
              min: 0.5,
              max: 4.0,
              step: 0.1,
              defaultValue: 1.8,
              unit: "x",
              category: "feel",
            },
          ],
          values: { ...paramValues },
        },
        assetsManifest: null,
        constraints: null,
        preview: null,
        revisions: [
          {
            revision: 1,
            parentRevision: null,
            summary: "v1 playable",
            sourceRev: "a".repeat(64),
            artifactDigestHex: "b".repeat(64),
            artifactDigestLabel: "bbbbbbbbbbbb",
            evidenceId: "ev-1",
            piActiveLeafId: null,
            createdAt: now(),
          },
        ],
        busyByOtherProcess: false,
        needsRepair: false,
        activeTurn: null,
        costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalCostUsd: 0 },
      });

      const allFeedbacks: unknown[] = [];

      Object.assign(window, {
        uxQa,
        pressmakeDesktop: {
          onStudioEvent: () => () => {},
          getDesktopInfo: async () => null,
          getAiSettings: async () => ({
            activeEngine: "codex-cli",
            byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
            codex: { enabled: Boolean(aiReady), modelId: "gpt-6.2-sol", imageGenerationEnabled: false, projectPermissions: {} },
          }),
          listConfiguredProviders: async () => [],
          getByokPresets: async () => [],
          listEngineCatalog: async () => [],
          listManagedProjects: async () => {
            if (managedProjects && managedProjects.length > 0) return managedProjects;
            if (!hasProject) return [];
            const snap = makeProjectSnap();
            return [{
              projectId: snap.project.projectId,
              name: snap.project.name,
              engineId: snap.project.engineId,
              skeletonId: snap.project.skeletonId,
              workspaceDir: snap.workspaceDir,
              updatedAt: snap.pointers.updatedAt,
              previewRev: snap.pointers.previewRev,
              revisionCount: snap.revisions.length,
              diskBytes: 0,
              isExternal: false,
              missing: false,
              coverDataUrl: null,
            }];
          },
          createManagedProject: async (req: { name?: string; skeletonId?: string; initialPrompt?: string }) => {
            uxQa.createdProjects.push({
              ...(req.name !== undefined ? { name: req.name } : {}),
              ...(req.skeletonId !== undefined ? { skeletonId: req.skeletonId } : {}),
              ...(req.initialPrompt !== undefined ? { initialPrompt: req.initialPrompt } : {}),
            });
            return makeProjectSnap();
          },
          submitAgentTurn: async (req: { prompt?: string }) => {
            uxQa.submittedTurns.push({ ...(req.prompt !== undefined ? { prompt: req.prompt } : {}) });
            return { committed: true, turnId: "turn-ux-1", revision: { revision: 1, summary: "更新已完成" } };
          },
          getProjectStorageStats: async () => null,
          getProjectState: async () => (hasProject ? makeProjectSnap() : null),
          getChatHistory: async () => ({ revision: 1, items: [] }),
          getRevisionSummary: async () => ({ configValues: { ...paramValues } }),
          startPreview: async () => ({
            projectSessionId: session,
            baseUrl: `${gameOrigin}/`,
            origin: gameOrigin,
            bridgeNonce: "ux-nonce",
            revision: 1,
            seed: 101,
            sceneId: "track-1",
          }),
          getCreatorSessionState: async () => makeCreatorSnapshot(),
          dispatchEditCommand: async ({
            command,
          }: {
            command: { operationId: string; target: unknown; patch: Record<string, number | boolean | string>; source: string };
          }) => {
            uxQa.dispatchedEdits.push({
              target: command.target,
              patch: command.patch,
              source: command.source,
            });
            for (const [k, v] of Object.entries(command.patch)) {
              if (typeof v === "number" || typeof v === "boolean") paramValues[k] = v;
            }
            if (command.patch.artRecipeId === "original") {
              recipeHistory.push(currentRecipeId);
              redoRecipes.length = 0;
              currentRecipeId = "original";
            }
            docRevision += 1;
            return {
              result: {
                status: "accepted",
                operationId: command.operationId,
                normalizedPatch: command.patch,
                impactScope: "declared_param",
                documentRevision: docRevision,
                requiresBuild: false,
                applyPolicy: "live",
              },
              snapshot: makeCreatorSnapshot(),
            };
          },
          ackStageRevision: async (req: { appliedRevision: number }) => ({
            accepted: true,
            ack: { ok: true, appliedRevision: req.appliedRevision, appliedProps: {}, applyPolicy: "live" },
            snapshot: makeCreatorSnapshot(),
          }),
          undoEditCommand: async () => changeRecipeHistory(false),
          redoEditCommand: async () => changeRecipeHistory(true),
          listArtRecipes: async () => ({
            defaultFamilyId: "sunlit-craft-ceramic",
            recipes,
          }),
          applyArtRecipe: async ({ recipeId }: { recipeId: ArtRecipeFamilyId }) => {
            uxQa.artApplies.push(recipeId);
            recipeHistory.push(currentRecipeId);
            redoRecipes.length = 0;
            currentRecipeId = recipeId;
            docRevision += 1;
            const recipe = recipes.find((r) => r.family === recipeId) ?? recipes[0]!;
            return {
              result: {
                status: "accepted",
                operationId: `art-${docRevision}`,
                normalizedPatch: { artRecipeId: recipeId },
                impactScope: "object_prop",
                documentRevision: docRevision,
                requiresBuild: false,
                applyPolicy: "live",
              },
              snapshot: makeCreatorSnapshot(),
              recipe,
              runtimeBinding: {},
              entityId: "world-art-recipe",
            };
          },
          runFeelABReplay: async (req: {
            bookmarkId: string;
            variantA: Record<string, number | boolean>;
            variantB: Record<string, number | boolean>;
          }) => {
            uxQa.feelReplays.push(req);
            return {
              projectId: "ux-proj-1",
              bookmarkId: req.bookmarkId,
              bookmarkLabel: "核心动作主片段",
              capabilityPack: "action-driving",
              seed: 101,
              totalTicks: 110,
              wallClockMs: 1.8,
              deterministic: true,
              variantA: req.variantA,
              variantB: req.variantB,
              metrics: [
                {
                  key: "meanTurnRadiusMeters",
                  labelZh: "平均过弯半径",
                  unit: "m",
                  valueA: 12.2,
                  valueB: 9.8,
                  delta: -2.4,
                  betterDirection: "lower",
                },
                {
                  key: "brakingDistanceMeters",
                  labelZh: "制动距离",
                  unit: "m",
                  valueA: 8.4,
                  valueB: 8.1,
                  delta: -0.3,
                  betterDirection: "lower",
                },
              ],
              summaryZh: "已从固定书签完成 110 步无墙钟重放，检测到 2 项手感指标变化。",
            };
          },
          getQualificationReport: async () => ({
            schemaVersion: 1,
            projectId: "ux-proj-1",
            checkpointId: "v1",
            layers: {
              engineering_runnable: {
                layer: "engineering_runnable",
                status: "passed",
                coverageScope: "browser_integration",
                fullBrowserIntegrationVerified: true,
                buildSucceeded: true,
                assetIntegrityOk: true,
                offlineCompliant: true,
                hardDefects: [],
                summary: "浏览器集成可运行已通过。",
              },
              explicit_requirements: {
                layer: "explicit_requirements",
                status: "passed",
                requirements: [],
                milestonesCovered: ["first_impression", "core_action", "restart_continue"],
                milestonesFailed: [],
                milestonesMissing: [],
                summary: "核心显式需求已通过。",
              },
              target_device_budget: {
                layer: "target_device_budget",
                status: "unverified_on_target_device",
                budgetCalibrationStatus: "provisional_pending_device_calibration",
                perDevice: [
                  {
                    profileId: "desktop_baseline",
                    status: "unverified_on_target_device",
                    isRealTargetDevice: false,
                    captureEnvironment: "desktop_dual_viewport",
                    reasons: ["桌面视口模拟不代表真机通过"],
                  },
                  {
                    profileId: "ios_safari_min",
                    status: "unverified_on_target_device",
                    isRealTargetDevice: false,
                    captureEnvironment: "none",
                    reasons: ["尚未在 iOS Safari 真机验证"],
                  },
                  {
                    profileId: "android_chrome_min",
                    status: "unverified_on_target_device",
                    isRealTargetDevice: false,
                    captureEnvironment: "none",
                    reasons: ["尚未在 Android Chrome 真机验证"],
                  },
                ],
                unverifiedProfiles: ["desktop_baseline", "ios_safari_min", "android_chrome_min"],
                failedProfiles: [],
                metricSeparationDisclaimers: ["rAF 回调节奏 ≠ GPU 渲染帧率"],
                summary: "待真机验证",
              },
              human_preference: {
                layer: "human_preference",
                status: "unverified",
                blindProtocolVerified: false,
                participantCount: 0,
                thresholdsMet: false,
                reasons: ["待真人盲评"],
                summary: "待真人盲评",
              },
            },
            highQualityBadge: {
              eligible: false,
              label: "not_eligible",
              blockingLayers: ["target_device_budget", "human_preference"],
              honestSummary: "待真机验证与真人盲评",
            },
            generatedAt: now(),
          }),
          createStatefulShareBundle: async ({ channel }: { channel: "lan_qr" | "public_static" }) => {
            uxQa.shareRequests.push({ channel });
            if (channel === "public_static") {
              throw new Error(
                "public_static sharing requires explicit hosting provider credentials (Cloudflare Pages, GitHub Pages, or S3/R2).",
              );
            }
            return {
              sharePayload: {
                schemaVersion: 1,
                shareId: "share-lan-ux1",
                projectId: "ux-proj-1",
                projectTitle: "Coastal Kart",
                channel: "lan_qr",
                requiresCredentials: false,
                hostingProvider: "lan-preview",
                isPubliclyReachable: false,
                shareCheckpointId: "chk-v1-ux",
                documentRevision: docRevision,
                artifactDigest: "b".repeat(64),
                shareUrl: "http://192.168.1.50:43210/s/tok/?pm_share_chk=chk-v1-ux",
                qrSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#000"/></svg>',
                targetDeviceProfile: "ios_safari_min",
                honestChannelNotice: "Zero-config LAN QR preview (same Wi-Fi network only; not publicly reachable on the internet).",
                createdAt: now(),
              },
              existingFeedbacks: allFeedbacks,
            };
          },
          importShareFeedback: async ({ feedback }: { feedback: string }) => {
            const parsed = typeof feedback === "string" ? JSON.parse(feedback) : feedback;
            uxQa.importedFeedbackIds.push(parsed.feedbackId);
            const stored = { feedback: parsed, shareChannel: "lan_qr", status: "open" };
            allFeedbacks.push(stored);
            return {
              stored,
              shareBindingStatus: "matched_registered_share",
              focusedSceneId: parsed.sceneId,
              focusedEntityId: parsed.entityId ?? null,
              bookmarkId: parsed.replayBookmark.bookmarkId,
              bookmarkTick: parsed.replayBookmark.tick,
              bookmarkLabel: parsed.replayBookmark.label,
              candidateEditableTargets: [
                { kind: "material", key: "color", entityId: "hero-kart", label: "主角卡丁车 · 车身主色" },
              ],
              sessionSnapshot: makeCreatorSnapshot(),
              allFeedbacks,
            };
          },
          copyTextToClipboard: async () => ({ ok: true }),
          setWindowTheme: async ({ theme }: { theme: string }) => ({ ok: true, theme }),
          notifyTurnFinished: async () => ({ ok: true }),
          captureStageFrame: async () => {
            if (!communityPlayUrl) return { dataUrl: null };
            const canvas = document.createElement("canvas");
            canvas.width = 160;
            canvas.height = 90;
            return { dataUrl: canvas.toDataURL() };
          },
          listWorkspaceFiles: async () => [],
          listExportTargetProfiles: async () => [],
          ...(communityPlayUrl ? {
            listProjectSkills: async () => ({ skills: [{
              slug: "fixture-skill", name: "Fixture Skill", description: "Fixture skill for completion",
              scope: "project", editable: true,
            }] }),
            cloudGetAuthStatus: async () => ({
              signedIn: true,
              portalOrigin: new URL(communityPlayUrl).origin,
              user: { id: "fixture-author", handle: "fixture", displayName: "Fixture Author" },
            }),
            cloudFetchFeed: async () => ({
              source: "d1",
              nextCursor: null,
              items: [{
                releaseId: "community0001",
                title: "Community Game",
                engineId: "phaser-2d",
                tags: [],
                author: { id: "fixture-author", handle: "fixture", displayName: "Fixture Author" },
                playUrl: communityPlayUrl,
                viewCount: 0,
              }],
            }),
            cloudRecordView: async () => ({ counted: true, viewCount: 1 }),
          } : {}),
        },
      });
    },
    {
      hasProject: opts.hasProject,
      aiReady: Boolean(opts.aiReady),
      gameOrigin: GAME_ORIGIN,
      session: SESSION,
      recipes: recipesPayload,
      communityPlayUrl: opts.communityFixture ? COMMUNITY_PLAY_URL : null,
      managedProjects: opts.managedProjects ?? [],
      projectEngine: opts.projectEngine ?? "three-3d",
    },
  );

  await page.goto(`${WORKBENCH_ORIGIN}/`);
  await page.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.waitForInit());
  return { page, pageErrors, consoleErrors };
}

describe("Workbench Phase 2/3 Studio UX — Real Chromium Regression", () => {
  it("uses the same Godot compatibility for grouped exports and the factory select", async () => {
    const { page: p } = await openStudioUxWorkbench({ hasProject: true, projectEngine: "godot-4" });
    await p.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.setUiMode("developer"));
    await p.locator("#btn-export-zip").click();
    await p.locator("#btn-open-share-feedback").click();
    const modal = p.locator("#export-factory-modal");
    const advanced = modal.locator("#export-extensions-details");
    await advanced.locator("summary").click();
    await modal.locator("#export-factory-legacy-config > summary").click();
    const select = modal.locator("#sel-export-factory-target");
    const run = modal.locator("#btn-export-factory-run");

    for (const profile of EXPORT_TARGET_PROFILE_LIST) {
      const supported = profile.supportedEngines.includes("godot-4");
      const selector = profile.surfaceTier === "core_web"
        ? `[data-core-export-id="${profile.id}"]`
        : `[data-extension-target-id="${profile.id}"]`;
      expect(await modal.locator(selector).isEnabled(), profile.id).toBe(supported);
      await select.selectOption(profile.id);
      expect(await run.isEnabled(), profile.id).toBe(supported);
    }
  });

  it("keeps Welcome & Composer inputs 0-jump and 0-flicker while typing with a calm plain-language style pill and zero internal jargon", async () => {
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({ hasProject: false });

    const welcomePill = p.locator("#home-composer-tools-slot #composer-fast-brief-bar");
    await welcomePill.waitFor({ state: "visible" });
    const welcomeTrigger = welcomePill.locator('[data-art-pill-trigger="true"]');
    expect(await welcomeTrigger.textContent()).toContain("画风：自动");

    const welcomeInput = p.locator("#inp-welcome-hero-idea");
    const beforeWelcomeRect = await welcomeInput.boundingBox();
    const beforeTriggerHandle = await welcomeTrigger.elementHandle();

    // Type, simulate IME composition, and delete characters — assert 0px jump & 0 DOM flicker
    await welcomeInput.click();
    await p.keyboard.type("做一款海边卡丁车漂移竞速", { delay: 15 });
    const cdp = await p.context().newCDPSession(p);
    await cdp.send("Input.imeSetComposition", { text: "saiche", selectionStart: 6, selectionEnd: 6 });
    await welcomeInput.evaluate((el) => (el as HTMLTextAreaElement).form!.requestSubmit());
    expect(await p.evaluate(() => (window as UxFixtureWindow).uxQa.createdProjects)).toEqual([]);
    await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    await p.keyboard.press("Backspace");
    await p.keyboard.press("Backspace");

    const afterWelcomeRect = await welcomeInput.boundingBox();
    expect(afterWelcomeRect?.y).toBe(beforeWelcomeRect?.y);
    expect(afterWelcomeRect?.height).toBe(beforeWelcomeRect?.height);
    const sameWelcomeTrigger = await p.evaluate(
      (prev) => document.querySelector('#home-composer-tools-slot #composer-fast-brief-bar [data-art-pill-trigger="true"]') === prev,
      beforeTriggerHandle,
    );
    expect(sameWelcomeTrigger).toBe(true);

    // Zero internal engineering jargon anywhere on the page
    const welcomeBodyText = await p.locator("#welcome-overlay").textContent();
    expect(welcomeBodyText).not.toContain("全新自研规则");
    expect(welcomeBodyText).not.toContain("显式需求");
    expect(welcomeBodyText).not.toContain("首版范围 vs 后续扩展");
    expect(welcomeBodyText).not.toContain("创作前规划");

    // Open style pill menu -> verify 4 plain-language styles + 自动匹配 -> close with Esc & outside click
    await welcomeTrigger.click();
    const welcomeMenu = welcomePill.locator(".pm-art-pill-menu");
    await welcomeMenu.waitFor({ state: "visible" });
    const menuText = await welcomeMenu.textContent();
    expect(menuText).toContain("自动匹配");
    expect(menuText).toContain("温暖粘土");
    expect(menuText).toContain("暖阳手作、柔和陶土质感");
    expect(menuText).toContain("明快卡通");
    expect(menuText).toContain("高饱和亮色、清爽明快质感");
    expect(menuText).toContain("精致微缩");
    expect(menuText).toContain("精巧玩具盒、微缩模型质感");
    expect(menuText).toContain("暮光氛围");
    expect(menuText).toContain("日落霓虹与深色光影氛围");
    expect(await welcomeMenu.locator(".pm-swatch-dot").count()).toBe(12);

    await p.keyboard.press("Escape");
    await welcomeMenu.waitFor({ state: "hidden" });
    expect(await welcomeTrigger.evaluate((el) => el === document.activeElement)).toBe(true);
    await welcomeTrigger.click();
    await welcomeInput.click();
    await welcomeMenu.waitFor({ state: "hidden" });

    // Reopen and pick 暮光氛围 -> pill updates cleanly without disturbing user input text
    await welcomeTrigger.focus();
    await p.keyboard.press("ArrowDown");
    await p.keyboard.press("End");
    expect(await welcomeMenu.locator('[data-brief-recipe="atmospheric-twilight-noir"]')
      .evaluate((el) => el === document.activeElement)).toBe(true);
    await p.keyboard.press("Enter");
    await welcomeMenu.waitFor({ state: "hidden" });
    expect(await welcomeTrigger.textContent()).toContain("画风：暮光氛围");
    expect(await welcomeInput.inputValue()).toBe("做一款海边卡丁车漂移");

    // Submit form -> style preference cleanly attached to outgoing prompt & migrated to Workspace composer pill
    await p.locator("#btn-welcome-hero-create").click();
    await expect.poll(() =>
      p.evaluate(() => (window as UxFixtureWindow).uxQa.createdProjects.length),
    ).toBe(1);
    const created = await p.evaluate(() => (window as UxFixtureWindow).uxQa.createdProjects[0]);
    expect(created?.initialPrompt).toContain("做一款海边卡丁车漂移");
    expect(created?.initialPrompt).toContain("画风：暮光氛围");

    // Also verify shared Composer calm pill inside #ws-composer-tools-slot: 0px jump while typing + Esc + clean binding
    const composerInput = p.locator("#composer-input");
    expect(await composerInput.inputValue()).toBe("做一款海边卡丁车漂移");
    await composerInput.fill("");
    const composerPill = p.locator("#ws-composer-tools-slot #composer-fast-brief-bar");
    const composerTrigger = composerPill.locator('[data-art-pill-trigger="true"]');
    await composerTrigger.waitFor({ state: "visible" });
    expect(await composerTrigger.textContent()).toContain("画风：暮光氛围");

    const beforeComposerBox = await p.locator("#composer-box").boundingBox();
    const beforeComposerInputBox = await composerInput.boundingBox();
    const beforeComposerTrigger = await composerTrigger.elementHandle();

    await composerInput.click();
    await p.keyboard.type("给赛道加上雨夜霓虹路灯", { delay: 15 });
    await cdp.send("Input.imeSetComposition", { text: "deng", selectionStart: 4, selectionEnd: 4 });
    await composerInput.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
    expect(await p.evaluate(() => (window as UxFixtureWindow).uxQa.submittedTurns)).toEqual([]);
    await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    for (let line = 0; line < 4; line++) await p.keyboard.press("Shift+Enter");
    expect(await composerInput.inputValue()).toContain("\n\n\n\n");
    expect((await composerInput.boundingBox())?.height).toBe(beforeComposerInputBox?.height);
    for (let line = 0; line < 4; line++) await p.keyboard.press("Backspace");

    const afterComposerBox = await p.locator("#composer-box").boundingBox();
    const afterComposerInputBox = await composerInput.boundingBox();
    expect(afterComposerBox?.height).toBe(beforeComposerBox?.height);
    expect(afterComposerInputBox?.y).toBe(beforeComposerInputBox?.y);
    expect(afterComposerInputBox?.height).toBe(beforeComposerInputBox?.height);
    const sameComposerTrigger = await p.evaluate(
      (prev) => document.querySelector('#composer-fast-brief-bar [data-art-pill-trigger="true"]') === prev,
      beforeComposerTrigger,
    );
    expect(sameComposerTrigger).toBe(true);

    const composerPaneText = await p.locator(".chat-pane").textContent();
    expect(composerPaneText).not.toContain("全新自研规则");
    expect(composerPaneText).not.toContain("显式需求");
    expect(composerPaneText).not.toContain("首版范围 vs 后续扩展");
    expect(composerPaneText).not.toContain("创作前规划");

    await composerTrigger.click();
    const composerMenu = composerPill.locator(".pm-art-pill-menu");
    await composerMenu.waitFor({ state: "visible" });
    await composerMenu.locator('[data-brief-recipe="kinetic-arcade-coastal"]').click();
    await composerMenu.waitFor({ state: "hidden" });
    expect(await composerTrigger.textContent()).toContain("画风：明快卡通");
    expect(await composerInput.inputValue()).toBe("给赛道加上雨夜霓虹路灯");

    // Click back to 自动匹配 clears selection cleanly
    await composerTrigger.click();
    await composerMenu.locator('[data-brief-recipe="auto"]').click();
    expect(await composerTrigger.textContent()).toContain("画风：自动");

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("opens a named template with the chosen style kept in the Composer pill", async () => {
    const { page: p } = await openStudioUxWorkbench({ hasProject: false, aiReady: true });
    const welcome = p.locator("#home-composer-tools-slot #composer-fast-brief-bar");
    await p.locator("#inp-welcome-hero-idea").fill("reedlight-post");
    await welcome.locator("[data-art-pill-trigger]").click();
    await welcome.locator('[data-brief-recipe="tactile-clockwork-diorama"]').click();
    await p.locator("#inp-welcome-hero-idea").press("Enter");
    await expect.poll(() => p.evaluate(() => (window as UxFixtureWindow).uxQa.createdProjects[0]?.skeletonId))
      .toBe("reedlight-post");
    const composer = p.locator("#composer-input");
    await expect.poll(() => composer.inputValue()).toBe("reedlight-post");
    const trigger = p.locator("#ws-composer-tools-slot #composer-fast-brief-bar [data-art-pill-trigger]");
    expect(await trigger.textContent()).toContain("精致微缩");
    await composer.fill("让邮船经过木桥时响起一声铃铛");
    const height = (await composer.boundingBox())?.height;
    await composer.press("Enter");
    await expect.poll(() => p.evaluate(() => (window as UxFixtureWindow).uxQa.submittedTurns[0]?.prompt))
      .toBe("让邮船经过木桥时响起一声铃铛；画风：精致微缩。");
    await expect.poll(() => composer.inputValue()).toBe("");
    expect(await trigger.textContent()).toContain("画风：自动");
    expect((await composer.boundingBox())?.height).toBe(height);
  });

  it("keeps stage presets and the Composer menu reachable at 960px and 560px in both themes", async () => {
    const { page: p } = await openStudioUxWorkbench({ hasProject: true });

    for (const vp of [{ width: 960, height: 720 }, { width: 560, height: 760 }]) {
      await p.setViewportSize(vp);
      const dock = p.locator("#stage-art-recipe-bar");
      await dock.waitFor({ state: "visible" });
      const layout = await dock.evaluate((node) => {
        const grid = node.querySelector(".pm-art-switcher-grid")!;
        const stage = document.querySelector("iframe")!;
        const composerFoot = document.querySelector(".composer-foot")!;
        return {
          dockWidth: node.clientWidth,
          dockScrollWidth: node.scrollWidth,
          gridWidth: grid.clientWidth,
          dockHeight: node.clientHeight,
          stageHeight: stage.getBoundingClientRect().height,
          composerFootOverflow: composerFoot.scrollWidth - composerFoot.clientWidth,
        };
      });
      expect(layout.dockScrollWidth).toBeLessThanOrEqual(layout.dockWidth + 1);
      expect(layout.gridWidth).toBeLessThanOrEqual(layout.dockWidth);
      expect(layout.dockHeight).toBeLessThanOrEqual(48);
      expect(layout.stageHeight).toBeGreaterThan(0);
      expect(layout.composerFootOverflow).toBeLessThanOrEqual(2);
      const lastPreset = dock.locator(".pm-art-card").last();
      await lastPreset.scrollIntoViewIfNeeded();
      expect(await lastPreset.isVisible()).toBe(true);

      const pill = p.locator("#composer-fast-brief-bar");
      const trigger = pill.locator("[data-art-pill-trigger]");
      const menu = pill.getByRole("menu");
      for (const theme of ["dark", "light"] as const) {
        await p.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        await trigger.click();
        const menuRect = await menu.boundingBox();
        expect(menuRect?.x).toBeGreaterThanOrEqual(0);
        expect(menuRect!.x + menuRect!.width).toBeLessThanOrEqual(vp.width);
        expect(menuRect?.y).toBeGreaterThanOrEqual(0);
        const option = menu.locator('[data-brief-recipe="sunlit-craft-ceramic"]');
        const contrast = await option.evaluate((node) => {
          const rgb = (value: string) => value.match(/\d+/g)!.slice(0, 3).map(Number);
          const lumen = (values: number[]) => values.reduce((total, value, i) => {
            const channel = value / 255;
            return total + (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
              * [0.2126, 0.7152, 0.0722][i]!;
          }, 0);
          const text = lumen(rgb(getComputedStyle(node.querySelector(".pm-art-pill-option-meta span")!).color));
          const bg = lumen(rgb(getComputedStyle(node.closest('[role="menu"]')!).backgroundColor));
          return (Math.max(text, bg) + 0.05) / (Math.min(text, bg) + 0.05);
        });
        expect(contrast).toBeGreaterThanOrEqual(4.5);
        await option.click();
        expect(await trigger.textContent()).toContain("温暖粘土");
      }
    }
  });

  it("mounts ArtRecipe switcher, Feel A/B replay, 4-layer honest qualification, grouped exports, and share feedback reflow cleanly in Creator Mode", async () => {
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({ hasProject: true });

    // 1. ArtRecipe 4-family switcher visible right below stage in Creator Mode + Undo support
    const artBar = p.locator("#stage-art-recipe-bar");
    await artBar.waitFor({ state: "visible" });
    const artBarText = await artBar.textContent();
    expect(artBarText).toContain("画风");
    expect(artBarText).toContain("温暖粘土");
    expect(artBarText).toContain("明快卡通");
    expect(artBarText).toContain("精致微缩");
    expect(artBarText).toContain("暮光氛围");
    expect(artBarText).not.toContain("ArtRecipe");
    expect(artBarText).not.toContain("温润陶艺手作");
    expect(await artBar.locator(".pm-art-card").count()).toBe(4);
    expect(await artBar.locator(".pm-art-swatch").count()).toBe(12);

    await artBar.locator('[data-art-recipe-id="sunlit-craft-ceramic"]').click();
    await expect.poll(() =>
      artBar.locator('[data-art-recipe-id="sunlit-craft-ceramic"]').getAttribute("aria-pressed"),
    ).toBe("true");
    await expect.poll(() =>
      p.evaluate(() => (window as UxFixtureWindow).uxQa.stageArtPatches.length),
    ).toBe(1);

    // Undo restores previous visual family
    const undoBtn = artBar.locator('[data-art-action="undo"]');
    expect(await undoBtn.isEnabled()).toBe(true);
    await p.keyboard.press("ControlOrMeta+z");
    await expect.poll(() =>
      artBar.locator('[data-art-recipe-id="kinetic-arcade-coastal"]').getAttribute("aria-pressed"),
    ).toBe("true");
    await expect.poll(() =>
      p.evaluate(() => (window as UxFixtureWindow).uxQa.stageArtPatches.map((patch) => patch.artRecipeId)),
    ).toEqual(["sunlit-craft-ceramic", "kinetic-arcade-coastal"]);
    await p.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(() =>
      p.evaluate(() => (window as UxFixtureWindow).uxQa.stageArtPatches.map((patch) => patch.artRecipeId)),
    ).toEqual(["sunlit-craft-ceramic", "kinetic-arcade-coastal", "sunlit-craft-ceramic"]);
    await artBar.locator('[data-art-action="reset"]').click();
    await expect.poll(() => p.evaluate(() => (window as UxFixtureWindow).uxQa.stageArtPatches.at(-1)?.artRecipeId))
      .toBe("original");
    expect(await artBar.locator('.pm-art-card[aria-pressed="true"]').count()).toBe(0);
    await p.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => p.evaluate(() => (window as UxFixtureWindow).uxQa.stageArtPatches.at(-1)?.artRecipeId))
      .toBe("sunlit-craft-ceramic");

    // 2. Feel A/B zero-wall-clock replay inside 调手感 tab + EditCommand adoption
    await p.locator('#stage-tabs [data-tab="tuning"]').click();
    const feelPanel = p.locator("#studio-feel-ab-panel");
    await feelPanel.waitFor({ state: "visible" });
    await feelPanel.locator('[data-feel-action="run"]').click();
    await expect.poll(() => feelPanel.textContent()).toContain("平均过弯半径");
    expect(await feelPanel.textContent()).toContain("-2.4 m");

    await feelPanel.locator('[data-feel-action="adopt"]').click();
    await expect.poll(() =>
      p.evaluate(() => (window as UxFixtureWindow).uxQa.dispatchedEdits.filter((edit) => (edit.target as { kind: string }).kind === "param").length),
    ).toBe(1);

    // 3. Publish popover -> 4-layer honest qualification -> grouped export modal & feedback reflow
    await p.locator("#btn-export-zip").click();
    const popQual = p.locator("#export-popover-qualification");
    await popQual.waitFor({ state: "visible" });
    const popQualText = await popQual.textContent();
    expect(popQualText).toContain("工程可运行");
    expect(popQualText).toContain("待真机验证");
    expect(popQualText).toContain("待真人盲评");

    await p.locator("#btn-open-share-feedback").click();
    const modal = p.locator("#export-factory-modal");
    await modal.waitFor({ state: "visible" });

    // Detailed 4-layer honest qualification badges
    const modalQualText = await p.locator("#export-modal-qualification").textContent();
    expect(modalQualText).toContain("工程可运行");
    expect(modalQualText).toContain("显式需求");
    expect(modalQualText).toContain("目标设备");
    expect(modalQualText).toContain("审美偏好");
    expect(modalQualText).toContain("iOS Safari 真机：待真机验证");
    expect(modalQualText).toContain("桌面视口模拟不代表手机真机通过");

    // 3 core Web exports default expanded + advanced extensions & scaffolds default collapsed
    const groupedPanel = p.locator("#export-grouped-panel");
    expect(await groupedPanel.locator("[data-core-export-id]").count()).toBe(3);
    const advDetails = groupedPanel.locator("#export-extensions-details");
    expect(await advDetails.evaluate((el: HTMLDetailsElement) => el.open)).toBe(false);

    // Expand advanced extensions -> verify explicit 脚手架 badges
    await advDetails.locator("summary").click();
    expect(await advDetails.evaluate((el: HTMLDetailsElement) => el.open)).toBe(true);
    expect(await advDetails.locator(".pm-scaffold-tag").count()).toBeGreaterThanOrEqual(4);
    expect(await advDetails.locator("[data-extension-target-id]").count()).toBe(14);
    const selectedProfile = modal.locator("#sel-export-factory-target");
    const availableProfiles = selectedProfile.locator("option");
    expect(await availableProfiles.evaluateAll((options: HTMLOptionElement[]) => options.map((option) => option.value)))
      .toEqual(EXPORT_TARGET_PROFILE_LIST.map(({ id }) => id));
    expect(await selectedProfile.locator('option[value="meta"]').textContent()).toContain(".html · ≤2 MB");
    expect(await selectedProfile.evaluate((el: HTMLSelectElement) =>
      Array.from(el.options).filter((option) => !option.hidden).map((option) => option.value),
    )).toEqual(["itch-zip"]);

    await advDetails.locator('[data-extension-target-id="mraid"]').click();
    expect(await selectedProfile.inputValue()).toBe("mraid");
    expect(await selectedProfile.evaluate((el: HTMLSelectElement) => {
      const option = el.selectedOptions[0]!;
      const group = option.parentElement as HTMLOptGroupElement;
      return !option.disabled && !group.disabled && getComputedStyle(option).display !== "none" &&
        getComputedStyle(group).display !== "none";
    })).toBe(true);
    expect(await modal.locator("#btn-export-factory-run").isEnabled()).toBe(true);

    // 4. Stateful share bundle (LAN zero-config vs honest public_static credential requirement)
    const fbPanel = p.locator("#studio-share-feedback-panel");
    await fbPanel.locator('[data-share-action="generate"]').click();
    await expect.poll(() => fbPanel.textContent()).toContain("LAN 免配置 · 仅限同 Wi-Fi");
    expect(await fbPanel.locator(".pm-share-qr-thumb").isVisible()).toBe(true);

    // Public static fails closed honestly when credentials are not configured
    await fbPanel.locator('[data-share-channel="public_static"]').click();
    await fbPanel.locator('[data-share-action="generate"]').click();
    await expect.poll(() => fbPanel.textContent()).toContain("public_static sharing requires");

    // Import stateful player feedback and locate hero-kart in stage object inspector
    const feedbackPayload = {
      schemaVersion: 1,
      feedbackId: "fb-e2e-1",
      shareId: "share-lan-ux1",
      shareCheckpointId: "chk-v1-ux",
      artifactDigest: "b".repeat(64),
      sceneId: "track-1",
      entityId: "hero-kart",
      replayBookmark: {
        schemaVersion: 1,
        bookmarkId: "bm-turn-2",
        label: "2号弯",
        milestone: "core_action",
        seed: 101,
        rngState: 9,
        tick: 42,
        elapsedSec: 0.7,
        documentRevision: 1,
        paramValues: { steerResponsiveness: 1.8 },
        entityProps: { "hero-kart": { color: "#2563eb" } },
        moduleSnapshots: {},
      },
      deviceProfile: "ios_safari_min",
      category: "feel_issue",
      note: "2号弯转向略重且车身颜色偏暗",
      submittedAt: new Date().toISOString(),
    };
    await fbPanel.locator("#inp-share-feedback-json").fill(JSON.stringify(feedbackPayload));
    await fbPanel.locator('[data-feedback-action="import"]').click();
    await expect.poll(() => fbPanel.textContent()).toContain("场景 track-1 · 对象 hero-kart · 书签 bm-turn-2 @t42");

    // Locate object -> closes publish modal, selects hero-kart on stage, opens object inspector
    await fbPanel.locator('[data-feedback-locate="fb-e2e-1"]').click();
    await modal.waitFor({ state: "hidden" });
    await p.locator("#stage-object-inspector").waitFor({ state: "visible" });
    expect(await p.locator("#stage-object-inspector").textContent()).toContain("主角卡丁车");
    await expect.poll(() =>
      p.evaluate(() => (window as UxFixtureWindow).uxQa.selectedOnStage),
    ).toContain("hero-kart");

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("anchors #verPopover below #verBtn, keeps template draft clickable with Save as v1, and executes 1-click rollback to v(N-1)", async () => {
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(8000);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === GAME_ORIGIN) {
        return route.fulfill({ contentType: "text/html; charset=utf-8", body: "<!doctype html><title>Game</title>" });
      }
      if (url.origin !== WORKBENCH_ORIGIN) return route.abort();
      return workbenchDist.fulfillRoute(route, url.pathname);
    });

    await page.addInitScript(({ gameOrigin, session }) => {
      window.localStorage.setItem("pressmake.uiMode", "creator");
      window.localStorage.removeItem("pressmake.locale");
      const now = () => new Date().toISOString();
      let casVersion = 1;
      let previewRev: number | null = null;
      let revisions: Array<{
        revision: number;
        parentRevision: number | null;
        summary: string;
        sourceRev: string;
        artifactDigestHex: string;
        artifactDigestLabel: string;
        evidenceId: string;
        piActiveLeafId: null;
        createdAt: string;
      }> = [];
      const calls = { bootstraps: 0, rollbacks: [] as number[] };

      const makeSnap = () => ({
        projectSessionId: session,
        project: { projectId: "ver-ux-1", name: "Sunlit Cove", engineId: "phaser-2d", skeletonId: "sunlit-cove" },
        workspaceDir: "/fixture/sunlit-cove",
        pointers: { previewRev, casVersion, updatedAt: now() },
        syncState: { syncedCasVersion: casVersion, pendingSyncSourceRev: null },
        bootstrapState: revisions.length > 0 ? "ready" : "uninitialized",
        config: {
          schemaVersion: 1,
          specs: [{ key: "turnRate", label: "舵向灵敏度", type: "number", min: 1.5, max: 5, step: 0.1, defaultValue: 3.1 }],
          values: { turnRate: 3.1 },
        },
        assetsManifest: null,
        constraints: null,
        preview: null,
        revisions: [...revisions],
        busyByOtherProcess: false,
        needsRepair: false,
        activeTurn: null,
      });

      Object.assign(window, {
        verUxQa: {
          calls,
          seedThreeRevisions: () => {
            revisions = [
              { revision: 1, parentRevision: null, summary: "初始可玩版", sourceRev: "a".repeat(64), artifactDigestHex: "1".repeat(64), artifactDigestLabel: "111111111111", evidenceId: "e1", piActiveLeafId: null, createdAt: now() },
              { revision: 2, parentRevision: 1, summary: "强化漂移手感", sourceRev: "b".repeat(64), artifactDigestHex: "2".repeat(64), artifactDigestLabel: "222222222222", evidenceId: "e2", piActiveLeafId: null, createdAt: now() },
              { revision: 3, parentRevision: 2, summary: "新增海湾灯塔", sourceRev: "c".repeat(64), artifactDigestHex: "3".repeat(64), artifactDigestLabel: "333333333333", evidenceId: "e3", piActiveLeafId: null, createdAt: now() },
            ];
            previewRev = 3;
            casVersion = 5;
          },
        },
        pressmakeDesktop: {
          onStudioEvent: () => () => {},
          getDesktopInfo: async () => ({ platform: "darwin", arch: "arm64", appVersion: "0.2.0", electronVersion: "35", nodeVersion: "22" }),
          setWindowTheme: async ({ theme }: { theme: string }) => ({ ok: true, theme }),
          getAiSettings: async () => ({ activeEngine: "pi-byok", byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" }, codex: { enabled: false, projectPermissions: {} } }),
          listConfiguredProviders: async () => [],
          getByokPresets: async () => [],
          listEngineCatalog: async () => [],
          listManagedProjects: async () => [],
          getProjectStorageStats: async () => null,
          getProjectState: async () => makeSnap(),
          getChatHistory: async () => ({ revision: previewRev ?? 0, items: [] }),
          listProjectSkills: async () => [],
          startPreview: async ({ revision }: { revision?: number }) => ({
            projectSessionId: session,
            baseUrl: `${gameOrigin}/`,
            origin: gameOrigin,
            bridgeNonce: "",
            revision: revision ?? previewRev,
            isPrebuiltSample: (revision ?? previewRev) === null,
            seed: 42,
            sceneId: "main",
          }),
          ensureV1Bootstrapped: async () => {
            calls.bootstraps += 1;
            revisions = [
              { revision: 1, parentRevision: null, summary: "模板首版 v1", sourceRev: "a".repeat(64), artifactDigestHex: "1".repeat(64), artifactDigestLabel: "111111111111", evidenceId: "e1", piActiveLeafId: null, createdAt: now() },
            ];
            previewRev = 1;
            casVersion += 1;
            return { committed: true, revision: revisions[0] };
          },
          submitRollback: async ({ targetRevision }: { targetRevision: number }) => {
            calls.rollbacks.push(targetRevision);
            previewRev = targetRevision;
            casVersion += 1;
            const rev = revisions.find((r) => r.revision === targetRevision)!;
            return { committed: true, revision: rev, rollbackTimingMs: { sqlCommitMs: 4, totalMs: 12 } };
          },
        },
      });
    }, { gameOrigin: GAME_ORIGIN, session: SESSION });

    await page.goto(WORKBENCH_ORIGIN);
    await page.evaluate(() => (window as unknown as UxFixtureWindow).__PM_WORKBENCH_TEST__.waitForInit());

    // 1. Template draft before v1: #verBtn is clickable, shows "草稿 · 未保存", opens directly below #verBtn on left!
    const verBtn = page.locator("#verBtn");
    await expect.poll(() => verBtn.isEnabled()).toBe(true);
    expect(await page.locator("#verBtnLabel").textContent()).toBe("草稿 · 未保存");
    expect(await page.locator("#verBtnDot").evaluate((el) => el.classList.contains("amber"))).toBe(true);

    await verBtn.click();
    const verPop = page.locator("#verPopover");
    await verPop.waitFor({ state: "visible" });

    const btnBox = await verBtn.boundingBox();
    const popBox = await verPop.boundingBox();
    expect(btnBox).not.toBeNull();
    expect(popBox).not.toBeNull();
    // Anchored directly below #verBtn on the left (NEVER top-right!)
    expect(Math.abs(popBox!.x - btnBox!.x)).toBeLessThanOrEqual(24);
    expect(popBox!.x).toBeLessThan(400);
    expect(popBox!.y).toBeGreaterThanOrEqual(btnBox!.y + btnBox!.height);
    expect(popBox!.y).toBeLessThanOrEqual(btnBox!.y + btnBox!.height + 24);
    expect(await verPop.textContent()).toContain("当前为模板试玩草稿");

    // Click "立即保存为 v1" -> triggers bootstrap and updates pill to "v1"
    await verPop.locator('[data-ver-action="save-template-v1"]').click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { verUxQa: { calls: { bootstraps: number } } }).verUxQa.calls.bootstraps)).toBe(1);
    await expect.poll(() => page.locator("#verBtnLabel").textContent()).toBe("v1");

    // 2. Multi-revision state (v1..v3): #verBtn shows "v3", popover anchors below #verBtn & 1-click rollback goes to v2!
    await page.evaluate(async () => {
      (window as unknown as { verUxQa: { seedThreeRevisions(): void } }).verUxQa.seedThreeRevisions();
      await (window as unknown as { __PM_WORKBENCH_TEST__: { syncFromHost(): Promise<unknown> } }).__PM_WORKBENCH_TEST__.syncFromHost();
    });
    await page.evaluate(async () => {
      await (window as unknown as { __PM_WORKBENCH_TEST__: { mountPreview(p: unknown, b: boolean): Promise<unknown> } }).__PM_WORKBENCH_TEST__.mountPreview(
        { projectSessionId: "ux-fixture-session", baseUrl: "http://game.studio-ux.fixture/", origin: "http://game.studio-ux.fixture", bridgeNonce: "", revision: 3, isPrebuiltSample: false, seed: 42, sceneId: "main" },
        false,
      );
      await (window as unknown as { __PM_WORKBENCH_TEST__: { syncFromHost(): Promise<unknown> } }).__PM_WORKBENCH_TEST__.syncFromHost();
    });
    await expect.poll(() => page.locator("#verBtnLabel").textContent()).toBe("v3");

    await verBtn.click();
    await verPop.waitFor({ state: "visible" });
    expect(await verPop.locator('[data-ver-action="quick-rollback"]').textContent()).toContain("一键回退到 v2");
    expect(await verPop.locator("#ver-list .pop-row.current").textContent()).toContain("当前");

    // CSS clamps the popover even if JavaScript has not caught up with the resize yet.
    await page.evaluate(() => {
      window.addEventListener("resize", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    });
    await page.setViewportSize({ width: 340, height: 205 });
    const resizedBox = await verPop.boundingBox();
    expect(resizedBox).not.toBeNull();
    expect(resizedBox!.x).toBeGreaterThanOrEqual(8);
    expect(resizedBox!.x + resizedBox!.width).toBeLessThanOrEqual(340 - 8 + 1);
    expect(resizedBox!.y + resizedBox!.height).toBeLessThanOrEqual(205 - 8 + 1);
    expect(await verPop.evaluate((el) => el.style.right)).toBe("auto");
    await page.setViewportSize({ width: 960, height: 720 });

    // Leaving the popover for the composer preserves the text field's undo shortcut.
    await page.locator("#composer-input").focus();
    await verPop.waitFor({ state: "hidden" });
    await page.keyboard.press("Meta+z");
    expect(await page.evaluate(() => (window as unknown as { verUxQa: { calls: { rollbacks: number[] } } }).verUxQa.calls.rollbacks)).toEqual([]);

    // The trigger's arrow key enters the version actions, and Enter performs 1-click rollback.
    await verBtn.focus();
    await page.keyboard.press("ArrowDown");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.verAction)).toBe("quick-rollback");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.evaluate(() => (window as unknown as { verUxQa: { calls: { rollbacks: number[] } } }).verUxQa.calls.rollbacks)).toEqual([2]);
    await expect.poll(() => page.locator("#verBtnLabel").textContent()).toBe("v2");

    // Esc closes popover and returns focus to #verBtn
    await verBtn.click();
    await verPop.waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await verPop.waitFor({ state: "hidden" });
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("verBtn");

    // Switch to en-US -> clean English copy, zero raw i18n keys
    await page.evaluate(() => (window as unknown as { __PM_WORKBENCH_TEST__: { setLocale(l: "en-US"): void } }).__PM_WORKBENCH_TEST__.setLocale("en-US"));
    await verBtn.click();
    await verPop.waitFor({ state: "visible" });
    const enPopText = await verPop.textContent();
    expect(enPopText).toContain("Roll back to v1");
    expect(enPopText).toContain("Current");
    expect(enPopText).not.toContain("ver.pop.");

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("renders OhMyGame-style compact model & thinking depth switcher with search, recent recall, all-models expand, settings sync, and Esc close", async () => {
    page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
    page.setDefaultTimeout(8000);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== WORKBENCH_ORIGIN) return route.abort();
      return workbenchDist.fulfillRoute(route, url.pathname);
    });

    await page.addInitScript(() => {
      window.localStorage.setItem("pressmake.uiMode", "creator");
      window.localStorage.removeItem("pressmake.locale");
      window.localStorage.removeItem("pressmake.modelSwitcher.recent.v1");

      let settings: Record<string, unknown> = {
        activeEngine: "acp-cli",
        byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
        codex: {
          enabled: true,
          modelId: "gpt-6.2-sol",
          reasoningEffort: "xhigh",
          imageGenerationEnabled: false,
          webSearchMode: "cached",
          projectPermissions: {},
        },
        claudeCode: { enabled: false, permissionMode: "acceptEdits" },
        acp: {
          activeAgentId: "antigravity",
          agents: {
            antigravity: {
              enabled: true,
              modelId: "gemini-4-neon",
              effort: "xhigh",
              permissionMode: "accept-edits",
              sandbox: true,
            },
          },
        },
      };
      const savedHistory: Record<string, unknown>[] = [];
      const submittedWithSettings: Record<string, unknown>[] = [];
      let openBlankProject = false;
      let holdSave: Promise<void> | undefined;
      let releaseSave: (() => void) | undefined;

      Object.assign(window, {
        msQa: {
          getSettings: () => settings,
          savedHistory,
          submittedWithSettings,
          openBlankProject: () => { openBlankProject = true; },
          deferNextSave: () => { holdSave = new Promise((resolve) => { releaseSave = resolve; }); },
          releaseSave: () => releaseSave?.(),
        },
        pressmakeDesktop: {
          onStudioEvent: () => () => {},
          getDesktopInfo: async () => ({ platform: "darwin", arch: "arm64", appVersion: "0.2.0", electronVersion: "35", nodeVersion: "22" }),
          setWindowTheme: async ({ theme }: { theme: string }) => ({ ok: true, theme }),
          getAiSettings: async () => settings,
          saveAiSettings: async (next: Record<string, unknown>) => {
            const wait = holdSave;
            holdSave = undefined;
            if (wait) await wait;
            settings = { ...settings, ...structuredClone(next) };
            savedHistory.push(settings);
            return settings;
          },
          listConfiguredProviders: async () => ["openai"],
          getByokPresets: async () => [
            {
              id: "openai",
              displayName: "OpenAI",
              providerId: "openai",
              defaultModelId: "gpt-4.1",
              suggestedModels: ["gpt-4.1"],
              defaultBaseUrl: "https://api.openai.com/v1",
              defaultApiProtocol: "openai-responses",
              requiresBaseUrl: false,
            },
          ],
          listByokModels: async () => ({
            presetId: "openai",
            providerId: "openai",
            source: "live",
            fetchedAt: new Date().toISOString(),
            models: [
              { id: "gpt-4.1", name: "GPT-4.1", providerId: "openai", reasoning: false, source: "live" },
            ],
          }),
          probeCodexStatus: async () => ({
            found: true,
            compatible: true,
            signedIn: true,
            binaryPath: "/usr/local/bin/codex",
            realPath: "/usr/local/bin/codex",
            source: "path",
            version: "0.180.0",
            accountEmail: null,
            imageGenerationAvailable: false,
            discoveredMcpServers: [],
            diagnostic: null,
            checkedAt: new Date().toISOString(),
            models: [
              { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", reasoningEfforts: ["low", "medium", "high", "xhigh"], serviceTiers: [] },
            ],
          }),
          probeClaudeCodeStatus: async () => ({
            found: false,
            compatible: false,
            signedIn: false,
            binaryPath: null,
            realPath: null,
            source: "none",
            version: null,
            accountEmail: null,
            models: [],
            diagnostic: null,
            checkedAt: new Date().toISOString(),
          }),
          probeAcpAgentStatus: async () => ({
            agentId: "antigravity",
            displayName: "Antigravity CLI",
            found: true,
            compatible: true,
            signedIn: true,
            authStatus: "signed-in",
            binaryPath: "/usr/local/bin/agy",
            realPath: "/usr/local/bin/agy",
            source: "path",
            version: "1.5.0",
            supportsHttpMcp: true,
            supportsFork: true,
            supportsImages: true,
            modes: ["accept-edits"],
            diagnostic: null,
            checkedAt: new Date().toISOString(),
            models: [
              { id: "gemini-4-neon", displayName: "Gemini 4 Neon", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
              { id: "gemini-pro-orchestrator-neon", displayName: "Orchestrator", reasoningEfforts: [] },
            ],
          }),
          listEngineCatalog: async () => [],
          listManagedProjects: async () => [],
          getProjectStorageStats: async () => null,
          getProjectState: async () => openBlankProject ? {
            projectSessionId: "model-switcher-blank",
            project: { projectId: "model-switcher-blank-project", name: "Blank draft", engineId: "phaser-2d", skeletonId: "blank" },
            workspaceDir: "/fixture/blank-draft", pointers: { previewRev: null, casVersion: 1 },
            syncState: { syncedCasVersion: 1, pendingSyncSourceRev: null },
            bootstrapState: "uninitialized", config: null, constraints: null, assetsManifest: null, preview: null,
            revisions: [], busyByOtherProcess: false, needsRepair: false, activeTurn: null,
          } : null,
          getChatHistory: async () => ({ revision: 0, items: [] }),
          listProjectSkills: async () => [],
          submitAgentTurn: async () => {
            submittedWithSettings.push(structuredClone(settings));
            return { attemptId: "fixture-model-turn", committed: false, keptRevision: null, errorCode: "CANCELLED" };
          },
        },
      });
    });

    await page.goto(WORKBENCH_ORIGIN);
    await page.evaluate(() => (window as unknown as UxFixtureWindow).__PM_WORKBENCH_TEST__.waitForInit());

    // 1. Trigger pill displays vendor SVG + model display name + compact effort ("极高")
    const pill = page.locator("#btn-composer-ai");
    await expect.poll(() => page.locator("#composer-model-name").textContent()).toBe("Gemini 4 Neon");
    expect(await page.locator("#composer-model-effort").textContent()).toBe("极高");
    expect(await page.locator("#composer-model-vendor-icon svg").count()).toBe(1);

    // 2. Click pill -> opens upward compact popover directly above trigger pill & auto-focuses search
    await pill.click();
    const popover = page.locator("#model-switcher-popover");
    await popover.waitFor({ state: "visible" });
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("inp-switcher-search");

    const pillBox = await pill.boundingBox();
    const popBox = await popover.boundingBox();
    const viewport = page.viewportSize()!;
    expect(pillBox).not.toBeNull();
    expect(popBox).not.toBeNull();
    expect(popBox!.y).toBeGreaterThanOrEqual(0);
    expect(popBox!.y + popBox!.height).toBeLessThanOrEqual(viewport.height - 4);
    // Home composer sits near top-center so the popover opens cleanly downward; Workspace bottom bar opens upward.
    const opensAbove = popBox!.y + popBox!.height <= pillBox!.y + 1;
    const opensBelow = popBox!.y >= pillBox!.y + pillBox!.height - 1;
    expect(opensAbove || opensBelow).toBe(true);
    expect(popBox!.x).toBeGreaterThanOrEqual(8);

    // Row 2 segmented thinking pills match Antigravity Gemini 4 Neon efforts (低 | 中 | 高 | 极高)
    const thinkingPills = page.locator("#model-switcher-thinking-pills button");
    expect(await thinkingPills.allTextContents()).toEqual(["自动", "低", "中", "高", "极高"]);
    expect(await page.locator('#model-switcher-thinking-pills button[data-thinking-value="xhigh"]').getAttribute("aria-checked")).toBe("true");

    // 3. Switch thinking depth to 中 -> immediately persists & updates pill
    await page.locator('#model-switcher-thinking-pills button[data-thinking-value="medium"]').click();
    await expect.poll(() => page.locator("#composer-model-effort").textContent()).toBe("中");

    // 4. Expand "全部模型 >" -> select GPT-6.2-Sol (Codex) -> verify switch & recent memory
    await popover.locator('[data-switcher-action="all-models"]').click();
    await popover.locator('[data-switcher-action="back"]').waitFor({ state: "visible" });
    await popover.locator('[data-switcher-model="gpt-6.2-sol"]').click();
    await popover.waitFor({ state: "hidden" });
    await expect.poll(() => page.locator("#composer-model-name").textContent()).toBe("GPT-6.2-Sol");
    expect(await page.locator("#composer-model-effort").textContent()).toBe("极高");

    // 5. Reopen -> Recent shows BOTH GPT-6.2-Sol (极高) and Gemini 4 Neon (中); 1-click recall restores model + medium effort!
    await pill.click();
    await popover.waitFor({ state: "visible" });
    const recentGemini = popover.locator('[data-switcher-source="recent"][data-switcher-model="gemini-4-neon"]');
    await recentGemini.waitFor({ state: "visible" });
    expect(await recentGemini.textContent()).toContain("中");
    await recentGemini.click();
    await popover.waitFor({ state: "hidden" });
    await expect.poll(() => page.locator("#composer-model-name").textContent()).toBe("Gemini 4 Neon");
    expect(await page.locator("#composer-model-effort").textContent()).toBe("中");

    // 6. Live search + Enter selects non-thinking model (Orchestrator) -> hides Thinking row & hides pill effort!
    await pill.click();
    await popover.waitFor({ state: "visible" });
    await page.locator("#inp-switcher-search").fill("orchestrator");
    await popover.locator('[data-switcher-model="gemini-pro-orchestrator-neon"]').waitFor({ state: "visible" });
    await page.keyboard.press("Enter");
    await popover.waitFor({ state: "hidden" });
    await expect.poll(() => page.locator("#composer-model-name").textContent()).toBe("Orchestrator");
    expect(await page.locator("#composer-model-effort").isVisible()).toBe(false);

    await pill.click();
    await popover.waitFor({ state: "visible" });
    expect(await page.locator("#model-switcher-thinking-row").isVisible()).toBe(false);

    // 7. Esc closes popover
    await page.keyboard.press("Escape");
    await popover.waitFor({ state: "hidden" });
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("btn-composer-ai");
    expect(await pill.getAttribute("aria-expanded")).toBe("false");

    // 8. Gear icon closes popover and opens Settings modal; changing model/effort in Settings syncs back to pill!
    await pill.click();
    await popover.waitFor({ state: "visible" });
    await page.locator("#btn-switcher-open-settings").click();
    await popover.waitFor({ state: "hidden" });
    const settingsModal = page.locator("#ai-settings-modal");
    await settingsModal.waitFor({ state: "visible" });

    // Switch back to Antigravity Gemini 4 Neon + high in Settings modal
    await settingsModal.locator('[data-overview-engine="acp-cli"]').click();
    await page.locator("#sel-antigravity-model").selectOption("gemini-4-neon");
    await page.locator('#antigravity-effort-pills button[data-antigravity-effort="high"]').click();
    await page.locator("#btn-ai-save-apply").click();
    await settingsModal.waitFor({ state: "hidden" });
    await expect.poll(() => page.locator("#composer-model-name").textContent()).toBe("Gemini 4 Neon");
    await expect.poll(() => page.locator("#composer-model-effort").textContent()).toBe("高");

    // 9. en-US localization check
    await page.evaluate(() => (window as unknown as { __PM_WORKBENCH_TEST__: { setLocale(l: "en-US"): void } }).__PM_WORKBENCH_TEST__.setLocale("en-US"));
    await expect.poll(() => page.locator("#composer-model-effort").textContent()).toBe("High");
    await pill.click();
    await popover.waitFor({ state: "visible" });
    expect(await page.locator("#inp-switcher-search").getAttribute("placeholder")).toBe("Search models");
    expect(await page.locator("#model-switcher-thinking-label").textContent()).toBe("Thinking");
    expect(await popover.textContent()).toContain("Recent");
    expect(await popover.textContent()).toContain("All models");
    expect(await popover.textContent()).not.toContain("ms.");

    // Immediately opening Settings after a delayed quick switch hydrates the committed model.
    type ModelQaWindow = typeof window & {
      msQa: {
        deferNextSave(): void;
        releaseSave(): void;
        openBlankProject(): void;
        submittedWithSettings: Record<string, unknown>[];
      };
      __PM_WORKBENCH_TEST__: { syncFromHost(): Promise<unknown> };
    };
    await page.evaluate(() => (window as ModelQaWindow).msQa.deferNextSave());
    await popover.locator('[data-switcher-source="recent"][data-switcher-model="gpt-6.2-sol"]').click();
    await page.keyboard.press("Meta+,");
    expect(await settingsModal.isVisible()).toBe(false);
    await page.evaluate(() => (window as ModelQaWindow).msQa.releaseSave());
    await settingsModal.waitFor({ state: "visible" });
    await expect.poll(() => page.locator("#composer-model-name").textContent()).toBe("GPT-6.2-Sol");
    await settingsModal.locator('[data-overview-engine="codex-cli"]').click();
    await expect.poll(() => page.locator("#sel-codex-effort").inputValue()).toBe("xhigh");
    await page.locator("#btn-ai-save-apply").click();
    await settingsModal.waitFor({ state: "hidden" });

    // Send during a delayed effort save, using the normal composer entry point.
    await page.evaluate(async () => {
      const fixture = window as ModelQaWindow;
      fixture.msQa.openBlankProject();
      await fixture.__PM_WORKBENCH_TEST__.syncFromHost();
      fixture.msQa.deferNextSave();
    });
    await pill.click();
    await popover.locator('[data-thinking-value="low"]').click();
    const composer = page.locator("#composer-input");
    await composer.fill("Add a clear tutorial introducing the movement controls to the player.");
    await composer.press("Enter");
    expect(await page.evaluate(() => (window as ModelQaWindow).msQa.submittedWithSettings)).toEqual([]);
    await page.evaluate(() => (window as ModelQaWindow).msQa.releaseSave());
    await expect.poll(() => page.evaluate(() => (window as ModelQaWindow).msQa.submittedWithSettings[0])).toMatchObject({
      activeEngine: "codex-cli", codex: { modelId: "gpt-6.2-sol", reasoningEffort: "low" },
    });
    expect(await page.locator("#composer-model-effort").textContent()).toBe("Low");

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("supports Plan A 3-surface navigation (Workspace -> Home -> Community -> Home -> Workspace) with rail-free layout", async () => {
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({ hasProject: true });

    // Left rail is completely removed in Plan A
    expect(await p.locator(".rail").count()).toBe(0);
    expect(await p.locator("#btn-rail-community").count()).toBe(0);
    expect(await p.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
    expect(await p.locator("#tb-ws-left").isVisible()).toBe(true);
    expect(await p.locator("#workspace-mode-seg").isVisible()).toBe(false);
    expect(await p.locator("#stage-tabs").isVisible()).toBe(true);

    // Return to Home via ‹ 首页 -> segmented switch (创作 | 社区) appears in Home titlebar
    await p.locator("#btn-rail-home").click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("home");
    const createBtn = p.locator("#nav-mode-create");
    const communityBtn = p.locator("#nav-mode-community");
    expect(await createBtn.getAttribute("aria-selected")).toBe("true");
    expect(await communityBtn.getAttribute("aria-selected")).toBe("false");
    expect(await p.locator("#welcome-overlay").isVisible()).toBe(true);
    expect(await p.locator("#creator-workspace").isVisible()).toBe(false);

    // Switch to 社区 -> full-width community overlay below 48px titlebar
    await communityBtn.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("community");
    expect(await communityBtn.getAttribute("aria-selected")).toBe("true");
    expect(await createBtn.getAttribute("aria-selected")).toBe("false");
    expect(await p.locator("#btn-export-zip").isVisible()).toBe(false);
    expect(await p.locator("#verBtn").isVisible()).toBe(false);
    expect(await p.locator("#stage-tabs").isVisible()).toBe(false);
    expect(await p.locator("#cloud-community-overlay").isVisible()).toBe(true);
    const overlayRect = await p.locator("#cloud-community-overlay").evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top };
    });
    expect(overlayRect.left).toBe(0);
    expect(overlayRect.top).toBeGreaterThanOrEqual(46);

    // Switch back to 创作 -> Home lobby -> click recent project card to restore Workspace without reloading stage
    await createBtn.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("home");
    expect(await p.locator("#cloud-community-overlay").isVisible()).toBe(false);
    expect(await p.locator("#welcome-overlay").isVisible()).toBe(true);
    await p.locator('#welcome-recents-list .pm-recent-card[data-project-id="ux-proj-1"]').click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
    expect(await p.locator("#btn-export-zip").isVisible()).toBe(true);
    expect(await p.locator("#verBtn").isVisible()).toBe(true);
    expect(await p.locator("#cloud-community-overlay").isVisible()).toBe(false);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("keeps Community in front when a pending local project open completes", async () => {
    const { page: p } = await openStudioUxWorkbench({ hasProject: true, communityFixture: true });
    await p.locator("#btn-rail-home").click();
    await p.evaluate(() => {
      const bridge = (window as unknown as { pressmakeDesktop: {
        getProjectState(): Promise<{ project: { name: string } }>;
        pickProjectDirectory(): Promise<{ canceled: boolean; path: string }>;
        openProject(): Promise<unknown>;
      } }).pressmakeDesktop;
      const state = bridge.getProjectState();
      const directory = "/fixture/late-open";
      bridge.pickProjectDirectory = async () => ({ canceled: false, path: directory });
      bridge.openProject = () => new Promise((resolve) => {
        (window as UxFixtureWindow).uxQa.finishOpen = () => {
          resolve(state.then((snapshot) => ({
            ...snapshot, project: { ...snapshot.project, name: "Late Open" },
            workspaceDir: directory, projectSessionId: "late-session",
          })));
        };
      });
    });
    await p.locator("#btn-welcome-open").click();
    await p.waitForFunction(() => Boolean((window as UxFixtureWindow).uxQa.finishOpen));
    await p.locator("#nav-mode-community").click();
    await p.evaluate(() => (window as UxFixtureWindow).uxQa.finishOpen!());
    await expect.poll(() => p.locator("#top-project-name").textContent()).toBe("Late Open");
    expect(await p.locator("#appWindow").getAttribute("data-surface")).toBe("community");
  });

  it("backs up a new Home cover request behind an older request across navigation", async () => {
    const cover = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr1kAAAAASUVORK5CYII=";
    const { page: p } = await openStudioUxWorkbench({ hasProject: true });
    await p.evaluate(async (cover) => {
      const bridge = (window as unknown as { pressmakeDesktop: {
        listManagedProjects(request?: { coverPurpose?: string }): Promise<Array<{ coverDataUrl: string | null }>>;
      } }).pressmakeDesktop;
      const { uxQa } = window as UxFixtureWindow;
      const requests = uxQa.coverRequests = [] as Array<() => void>;
      const rows = await bridge.listManagedProjects();
      bridge.listManagedProjects = (request) => {
        if (request?.coverPurpose !== "home") return Promise.resolve(rows);
        const withCover = requests.length > 0;
        return new Promise((resolve) => {
          requests.push(() => resolve(rows.map((row) => ({ ...row, coverDataUrl: withCover ? cover : null }))));
        });
      };
    }, cover);
    await p.locator("#btn-rail-home").click();
    await p.waitForFunction(() => (window as UxFixtureWindow).uxQa.coverRequests?.length === 1);
    await p.locator("#nav-mode-community").click();
    await p.locator("#nav-mode-create").click();
    // Let the new Home generation's idle callback run while the old IPC stays pending.
    await p.evaluate(() => new Promise<void>((resolve) => requestIdleCallback(() => resolve(), { timeout: 500 })));
    await p.evaluate(() => (window as UxFixtureWindow).uxQa.coverRequests![0]!());
    await p.waitForFunction(() => (window as UxFixtureWindow).uxQa.coverRequests?.length === 2);
    await p.evaluate(() => (window as UxFixtureWindow).uxQa.coverRequests![1]!());
    const image = p.locator("#welcome-recents-list img.pm-recent-cover-img");
    await expect.poll(() => image.getAttribute("src")).toBe(cover);
  });

  it("keeps focus in the active workspace and restores it after closing a community game", async () => {
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({
      hasProject: true,
      communityFixture: true,
    });
    const create = p.locator("#nav-mode-create");
    const community = p.locator("#nav-mode-community");
    const gallery = p.locator("#cloud-community-overlay");
    const composer = p.locator("#composer-input");
    await p.locator("#btn-rail-home").click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("home");
    await community.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("community");
    await composer.evaluate((el: HTMLTextAreaElement) => el.focus());
    expect(await composer.evaluate((el) => document.activeElement === el)).toBe(false);

    const card = gallery.locator('.pm-community-card[data-release-id="community0001"]');
    await card.focus();
    const originalCard = await card.elementHandle();
    await p.keyboard.press("Enter");
    const modal = p.locator("#cloud-community-player-modal");
    const close = modal.locator('[data-community-player-action="close"]');
    await modal.waitFor({ state: "visible" });
    expect(await close.evaluate((el) => document.activeElement === el)).toBe(true);
    await expect.poll(() => originalCard.evaluate((el) => el.isConnected)).toBe(false);
    await expect.poll(() => p.frame({ url: `${COMMUNITY_PLAY_URL}?embed=1` }) !== null).toBe(true);
    const gameFrame = p.frame({ url: `${COMMUNITY_PLAY_URL}?embed=1` })!;

    await close.click();
    expect(await modal.locator("iframe").count()).toBe(0);
    await expect.poll(() => gameFrame.isDetached()).toBe(true);
    expect(await card.evaluate((el) => document.activeElement === el)).toBe(true);

    await p.keyboard.press("Enter");
    await p.keyboard.press("Escape");
    expect(await modal.isVisible()).toBe(false);
    expect(await card.evaluate((el) => document.activeElement === el)).toBe(true);

    const account = p.locator('[data-community-action="toggle-account-menu"]');
    const accountMenu = p.locator('[data-community-account-popover]');
    await account.focus();
    await p.keyboard.press("Enter");
    await accountMenu.waitFor({ state: "visible" });
    await accountMenu.locator('[data-community-filter="mine"]').focus();
    await p.keyboard.press("Escape");
    expect(await accountMenu.isVisible()).toBe(false);
    expect(await account.evaluate((el) => document.activeElement === el)).toBe(true);
    await account.click();
    await create.click();
    expect(await gallery.isVisible()).toBe(false);
    expect(await accountMenu.count()).toBe(0);
    await p.locator('#welcome-recents-list .pm-recent-card[data-project-id="ux-proj-1"]').click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
    await composer.focus();
    expect(await composer.evaluate((el) => document.activeElement === el)).toBe(true);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("closes creator suggestions and gates stage undo and redo while browsing Home or Community", async () => {
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({
      hasProject: true,
      aiReady: true,
      communityFixture: true,
    });
    const backHome = p.locator("#btn-rail-home");
    const create = p.locator("#nav-mode-create");
    const community = p.locator("#nav-mode-community");
    const gallery = p.locator("#cloud-community-overlay");
    const resumeRecent = p.locator('#welcome-recents-list .pm-recent-card[data-project-id="ux-proj-1"]');
    const skillMention = p.locator("#skill-mention-popover");
    await p.locator("#composer-input").fill("$fixture");
    await skillMention.waitFor({ state: "visible" });
    await backHome.click();
    expect(await skillMention.evaluate((el) => el.classList.contains("hidden"))).toBe(true);
    await resumeRecent.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");

    await p.locator("#btn-stage-more").click();
    await p.locator("#btn-more-annotate").click();
    const canvas = p.locator("#stage-annotator-canvas");
    await canvas.waitFor({ state: "visible" });
    const bounds = (await canvas.boundingBox())!;
    await p.mouse.move(bounds.x + bounds.width * 0.4, bounds.y + bounds.height * 0.4);
    await p.mouse.down();
    await p.mouse.move(bounds.x + bounds.width * 0.6, bounds.y + bounds.height * 0.6, { steps: 3 });
    await p.mouse.up();
    const annotationUndo = p.locator("#btn-ann-undo");
    await expect.poll(() => annotationUndo.isEnabled()).toBe(true);

    await backHome.click();
    await community.click();
    await p.keyboard.press("ControlOrMeta+z");
    expect(await annotationUndo.isEnabled()).toBe(true);
    await p.keyboard.press("ControlOrMeta+2");
    expect(await gallery.isVisible()).toBe(true);
    await create.click();
    await resumeRecent.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
    await p.keyboard.press("ControlOrMeta+z");
    expect(await annotationUndo.isEnabled()).toBe(false);

    await backHome.click();
    await community.click();
    await p.keyboard.press("ControlOrMeta+Shift+z");
    expect(await annotationUndo.isEnabled()).toBe(false);
    await create.click();
    await resumeRecent.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
    await p.keyboard.press("ControlOrMeta+Shift+z");
    expect(await annotationUndo.isEnabled()).toBe(true);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("coexists version capsule & model switcher with Plan A 3-surface transitions without center jitter or popover residue", async () => {
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({ hasProject: true, aiReady: true });

    const verBtn = p.locator("#verBtn");
    const verPopover = p.locator("#verPopover");
    const stageTabs = p.locator("#stage-tabs");
    const backHome = p.locator("#btn-rail-home");
    const createBtn = p.locator("#nav-mode-create");
    const communityBtn = p.locator("#nav-mode-community");
    const modelPill = p.locator("#btn-composer-ai");
    const modelPopover = p.locator("#model-switcher-popover");
    const resumeRecent = p.locator('#welcome-recents-list .pm-recent-card[data-project-id="ux-proj-1"]');

    await verBtn.waitFor({ state: "visible" });
    await stageTabs.waitFor({ state: "visible" });
    expect(await p.locator("#btn-rail-community").count()).toBe(0);

    // .tb-center stays horizontally stable even when left project name + version label grow wide
    const tbCenterBefore = await p.locator(".tb-center").boundingBox();
    expect(tbCenterBefore).not.toBeNull();
    await p.evaluate(() => {
      const nameEl = document.getElementById("top-project-name");
      const labelEl = document.getElementById("verBtnLabel");
      if (nameEl) nameEl.textContent = "超长测试项目名称用于验证顶栏中间分段绝不抖动偏移的截断行为";
      if (labelEl) labelEl.textContent = "草稿 · 未保存";
    });
    const tbCenterAfter = await p.locator(".tb-center").boundingBox();
    expect(tbCenterAfter).not.toBeNull();
    expect(Math.abs(tbCenterAfter!.x - tbCenterBefore!.x)).toBeLessThanOrEqual(0.5);

    // #verPopover anchors directly below #verBtn without overlapping #stage-tabs
    await verBtn.click();
    await verPopover.waitFor({ state: "visible" });
    const verBtnBox = await verBtn.boundingBox();
    const verPopBox = await verPopover.boundingBox();
    const tabsBox = await stageTabs.boundingBox();
    expect(verBtnBox && verPopBox && tabsBox).toBeTruthy();
    expect(verPopBox!.y).toBeGreaterThanOrEqual(verBtnBox!.y + verBtnBox!.height + 2);
    expect(verPopBox!.y).toBeGreaterThanOrEqual(tabsBox!.y + tabsBox!.height);
    expect(Math.abs(verPopBox!.x - verBtnBox!.x)).toBeLessThanOrEqual(24);

    // Returning to Home while #verPopover is open auto-closes #verPopover cleanly
    await backHome.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("home");
    expect(await verPopover.isVisible()).toBe(false);
    expect(await verBtn.getAttribute("aria-expanded")).toBe("false");
    expect(await verBtn.isVisible()).toBe(false);

    // On Home, open shared model switcher popover, then switch to Community via keyboard ArrowRight (no pointerdown!)
    await modelPill.click();
    await modelPopover.waitFor({ state: "visible" });
    expect(await modelPill.getAttribute("aria-expanded")).toBe("true");

    await p.evaluate(() => {
      document.getElementById("workspace-mode-seg")?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
    });
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("community");
    expect(await modelPopover.isVisible()).toBe(false);
    expect(await modelPopover.evaluate((el) => el.classList.contains("hidden"))).toBe(true);
    expect(await modelPill.getAttribute("aria-expanded")).toBe("false");
    expect(await p.locator("#cloud-community-overlay").isVisible()).toBe(true);

    // Switch back to Home -> resume Workspace: version pill and popovers restore smoothly
    await createBtn.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("home");
    await resumeRecent.click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-surface")).toBe("workspace");
    expect(await verBtn.isVisible()).toBe(true);
    await verBtn.click();
    await verPopover.waitFor({ state: "visible" });
    await p.keyboard.press("Escape");
    await verPopover.waitFor({ state: "hidden" });

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("Wave 1A / Plan A: renders borderless 16:9 Home template & recent galleries with procedural fallbacks and warm light parity", async () => {
    const now = Date.now();
    const realCoverDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr1kAAAAASUVORK5CYII=";
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({
      hasProject: false,
      aiReady: true,
      managedProjects: [
        {
          projectId: "proj-rail-tpl",
          name: "Toy Warehouse Night Race",
          engineId: "three-3d",
          skeletonId: "toy-warehouse-night-race",
          workspaceDir: "/tmp/pm-toy-warehouse",
          updatedAt: new Date(now - 5 * 60_000).toISOString(),
          previewRev: 2,
          revisionCount: 2,
          diskBytes: 420_000,
          isExternal: false,
          missing: false,
          coverDataUrl: realCoverDataUrl,
        },
        {
          projectId: "proj-rail-blank",
          name: "深夜修表铺",
          engineId: "phaser-2d",
          skeletonId: "blank",
          workspaceDir: "/tmp/pm-watchmaker",
          updatedAt: new Date(now - 3600_000).toISOString(),
          previewRev: null,
          revisionCount: 0,
          diskBytes: 48_000,
          isExternal: false,
          missing: false,
          coverDataUrl: null,
        },
        ...Array.from({ length: 6 }, (_, index) => ({
          projectId: `proj-rail-extra-${index}`,
          name: `Extra project ${index}`,
          engineId: "phaser-2d",
          skeletonId: "blank",
          workspaceDir: `/tmp/pm-extra-${index}`,
          updatedAt: new Date(now - 86400_000).toISOString(),
          previewRev: null,
          revisionCount: 0,
          diskBytes: 0,
          isExternal: false,
          missing: false,
          coverDataUrl: null,
        })),
      ],
    });

    // 1. Rail-free Home: up to 4 borderless 16:9 recent cards; real cover loads asynchronously, coverless uses calm procedural art (no monogram/SVG clutter)
    expect(await p.locator(".rail").count()).toBe(0);
    const recentCards = p.locator("#welcome-recents-list .pm-recent-card");
    await expect.poll(() => recentCards.count()).toBe(4);
    const coveredCard = recentCards.nth(0);
    const blankCard = recentCards.nth(1);
    await expect.poll(() => coveredCard.locator("img.pm-recent-cover-img").count()).toBe(1);
    expect(await coveredCard.locator("img.pm-recent-cover-img").getAttribute("src")).toBe(realCoverDataUrl);
    expect(await blankCard.locator("img.pm-recent-cover-img").count()).toBe(0);
    expect(await blankCard.locator(".pm-recent-procedural").count()).toBe(1);
    expect(await blankCard.locator(".rail-proj-initial").count()).toBe(0);
    expect(await blankCard.locator("svg").count()).toBe(0);
    expect(await blankCard.locator(".welcome-recent-name").textContent()).toBe("深夜修表铺");

    // 2. Plan A Home featured 4-card 16:9 gallery includes real Harbor Post cover & zero blank card or corner badges
    const welcomeInputInsetLeft = await p.locator("#inp-welcome-hero-idea").evaluate((el) => {
      const form = el.closest("#welcome-hero-form")!;
      return (el.getBoundingClientRect().left - form.getBoundingClientRect().left) + parseFloat(getComputedStyle(el).paddingLeft);
    });
    expect(welcomeInputInsetLeft).toBeGreaterThanOrEqual(16);
    expect(await p.locator("#welcome-quick-templates .welcome-quick-card").count()).toBe(4);
    expect(await p.locator("#welcome-quick-templates .welcome-remix-badge").count()).toBe(0);
    expect(await p.locator("#welcome-quick-templates .pm-arcade-blank-card").count()).toBe(0);
    expect(await p.locator('[data-quick-skeleton="harbor-post-pilot"] img.pm-arcade-cover-img').getAttribute("src"))
      .toContain("tpl-harbor-post-pilot.webp");

    const noHorizontalOverflow = (node: Element) => node.scrollWidth <= node.clientWidth + 1;
    await p.setViewportSize({ width: 960, height: 620 });
    expect(await p.locator("#welcome-overlay").evaluate(noHorizontalOverflow)).toBe(true);
    for (const width of [960, 560]) {
      await p.setViewportSize({ width, height: 620 });
      await p.locator("[data-art-pill-trigger]").click();
      const menu = p.locator("#composer-fast-brief-bar .pm-art-pill-menu");
      const bounds = await menu.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(12);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width - 12);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(608);
      const lastOptionIsClickable = await menu.locator("[data-brief-recipe]").last().evaluate((option) => {
        const rect = option.getBoundingClientRect();
        return option.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      });
      expect(lastOptionIsClickable).toBe(true);
      await p.keyboard.press("Escape");
    }
    await p.setViewportSize({ width: 960, height: 620 });

    // Toggle warm light theme via real Settings Diagnostics panel
    await p.locator("#btn-rail-ai-settings").click();
    await p.locator('[data-settings-tab="diagnostics"]').click();
    await p.locator("#btn-theme-toggle").click();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-theme")).toBe("light");
    await p.locator("#btn-close-ai-modal").click();
    expect(await p.locator("#welcome-overlay").evaluate(noHorizontalOverflow)).toBe(true);

    // 3. New Project Modal still renders full 16:9 template wall with decoded covers + blank starter card
    await p.locator("#btn-welcome-start").click();
    const modal = p.locator("#new-project-modal");
    await expect.poll(() => modal.evaluate((el) => el.classList.contains("open"))).toBe(true);
    const tplCards = modal.locator("#new-proj-template-grid .template-card");
    expect(await modal.locator(".modal-card-new-proj").evaluate(noHorizontalOverflow)).toBe(true);
    const tplCount = await tplCards.count();
    expect(tplCount).toBeGreaterThanOrEqual(11);
    const loadedImgCount = await modal.locator("#new-proj-template-grid .template-card img.pm-arcade-cover-img").count();
    expect(loadedImgCount).toBe(tplCount);
    const decodedCoverCount = await modal.evaluate(async () => {
      const imgs = Array.from(document.querySelectorAll<HTMLImageElement>("#new-proj-template-grid .template-card img.pm-arcade-cover-img"));
      for (const img of imgs) img.loading = "eager";
      await Promise.all(
        imgs.map((img) =>
          img.complete
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                img.addEventListener("load", () => resolve(), { once: true });
                img.addEventListener("error", () => resolve(), { once: true });
                setTimeout(resolve, 2500);
              }),
        ),
      );
      return imgs.filter((img) => img.complete && img.naturalWidth > 0).length;
    });
    expect(decodedCoverCount).toBe(tplCount);
    expect(await modal.locator("#new-proj-template-grid .pm-arcade-blank-card").count()).toBe(1);

    // Clicking the clean "从空白开始" card switches cleanly into blank starter mode
    await modal.locator("#new-proj-template-grid .pm-arcade-blank-card").click();
    await expect.poll(() => modal.locator('[data-starter-mode="blank"]').getAttribute("aria-pressed")).toBe("true");
    await p.locator("#btn-close-new-proj-modal").click();

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("plays an unselected modal template directly, keeps failures retryable, and blocks duplicate creation", async () => {
    const { page: p } = await openStudioUxWorkbench({ hasProject: false });
    await p.evaluate(() => {
      const w = window as UxFixtureWindow;
      const pending = w.waveOneRace = { cancelled: 0, savedCovers: 0 } as UxFixtureWindow["waveOneRace"];
      const create = w.pressmakeDesktop.createManagedProject.bind(w.pressmakeDesktop);
      let failFirst = true;
      w.pressmakeDesktop.createManagedProject = async (request) => {
        if (failFirst) {
          failFirst = false;
          throw new Error("Project storage temporarily unavailable");
        }
        const snapshot = await create(request);
        await new Promise<void>((resolve) => { pending.finishCreate = resolve; });
        return snapshot;
      };
    });

    await p.locator("#btn-welcome-start").click();
    const modal = p.locator("#new-project-modal");
    const pixelDash = modal.locator('[data-skeleton-id="pixel-dash"]');
    await pixelDash.click();
    expect(await pixelDash.getAttribute("aria-pressed")).toBe("true");
    const garden = modal.locator('[data-skeleton-id="cozy-garden"]');
    expect(await garden.getAttribute("aria-pressed")).toBe("false");
    const play = modal.getByRole("button", { name: "立刻开玩《疗愈庭院》", exact: true });
    expect(await garden.locator("button").count()).toBe(0);

    await garden.hover();
    await play.click();
    const error = modal.locator("#new-proj-create-error");
    await error.waitFor({ state: "visible" });
    expect(await error.textContent()).toContain("Project storage temporarily unavailable");
    expect(await pixelDash.getAttribute("aria-pressed")).toBe("true");

    await play.focus();
    await p.keyboard.press("Enter");
    await expect.poll(() => modal.locator("#btn-confirm-new-proj").isDisabled()).toBe(true);
    await play.dispatchEvent("click");
    expect(await p.evaluate(() => (window as UxFixtureWindow).uxQa.createdProjects)).toEqual([
      { name: "Cozy Garden", skeletonId: "cozy-garden" },
    ]);
    await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.finishCreate?.());
    await modal.waitFor({ state: "hidden" });
  });

  it("discards pending welcome instant creation and custom folders when their surfaces reopen", async () => {
    const { page: p, pageErrors } = await openStudioUxWorkbench({ hasProject: true, aiReady: true });
    await p.evaluate(() => {
      const w = window as UxFixtureWindow;
      if (!crypto.randomUUID) {
        Object.defineProperty(crypto, "randomUUID", { value: () => "f3beb8ea-7f58-4856-a19e-28e550cb3a60" });
      }
      const pending = w.waveOneRace = { cancelled: 0, enhanceCalls: 0, savedCovers: 0 } as UxFixtureWindow["waveOneRace"];
      const origCreate = w.pressmakeDesktop.createManagedProject.bind(w.pressmakeDesktop);
      w.pressmakeDesktop.enhancePrompt = async ({ prompt }) => {
        pending.enhanceCalls = (pending.enhanceCalls ?? 0) + 1;
        return {
          originalPrompt: prompt,
          enhancedPrompt: "Unexpected prepare-original",
          preparationId: crypto.randomUUID(),
          engineId: "phaser-2d",
        };
      };
      w.pressmakeDesktop.cancelEnhancePrompt = async () => ({ cancelled: ++pending.cancelled });
      w.pressmakeDesktop.createManagedProject = (req) => new Promise((resolve) => {
        pending.finishCreate = () => {
          void origCreate(req).then((snap) => {
            resolve({
              ...(snap as Record<string, unknown>),
              projectSessionId: `instant-sess-${Date.now()}-${Math.random().toString(16).slice(2)}`,
              project: {
                ...((snap as { project: Record<string, unknown> }).project),
                projectId: `instant-proj-${w.uxQa.createdProjects.length}`,
                name: req.name ?? "用影子交换时间的原创谜题",
                skeletonId: "blank",
              },
              workspaceDir: `/fixture/instant-${w.uxQa.createdProjects.length}`,
              pointers: { previewRev: null, casVersion: 0, updatedAt: new Date().toISOString() },
              revisions: [],
            });
          });
        };
      });
      w.pressmakeDesktop.pickProjectDirectory = () => new Promise((resolve) => {
        pending.finishPicker = () => resolve({ canceled: false, path: "/fixture/earlier-folder" });
      });
      w.__PM_WORKBENCH_TEST__.setUiMode("developer");
    });

    await p.locator("#btn-rail-home").click();
    const brief = p.locator("#inp-welcome-hero-idea");
    const createBtn = p.locator("#btn-welcome-hero-create");
    const statusBar = p.locator("#welcome-original-status");
    const cancelBtn = p.locator("#btn-welcome-original-cancel");
    const idea = "做一款用影子交换时间的原创谜题";
    await brief.fill(idea);

    // Dedicated cancel button cancels an in-flight instant local creation takeover while keeping the primary button label stable and calling 0 prepare-original.
    await brief.press("Enter");
    await expect.poll(() => statusBar.getAttribute("data-stage")).toBe("creating");
    expect(await createBtn.textContent()).toBe("开始创作");
    expect(await createBtn.isDisabled()).toBe(true);
    expect(await cancelBtn.isVisible()).toBe(true);
    expect(await cancelBtn.textContent()).toBe("取消");
    await cancelBtn.click();
    await expect.poll(() => statusBar.getAttribute("data-stage")).toBe("cancelled");
    expect(await cancelBtn.isHidden()).toBe(true);
    expect(await createBtn.isDisabled()).toBe(false);
    await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.finishCreate?.());
    await p.waitForTimeout(40);
    expect(await p.evaluate(() => document.getElementById("appWindow")?.getAttribute("data-surface"))).toBe("home");
    expect(await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.enhanceCalls)).toBe(0);
    expect(await p.evaluate(() => (window as UxFixtureWindow).uxQa.submittedTurns)).toEqual([]);
    expect(await brief.inputValue()).toBe(idea);

    // Leaving and reopening Welcome also discards pending instant-creation foreground takeover without auto-sending a turn.
    await brief.press("Enter");
    await expect.poll(() => statusBar.getAttribute("data-stage")).toBe("creating");
    expect(await cancelBtn.isVisible()).toBe(true);
    await p.locator("#nav-mode-community").click();
    await expect.poll(() => p.evaluate(() => document.getElementById("appWindow")?.getAttribute("data-surface"))).toBe("community");
    await p.locator("#nav-mode-create").click();
    await expect.poll(() => p.evaluate(() => document.getElementById("appWindow")?.getAttribute("data-surface"))).toBe("home");
    await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.finishCreate?.());
    await p.waitForTimeout(40);
    expect(await p.evaluate(() => document.getElementById("appWindow")?.getAttribute("data-surface"))).toBe("home");
    expect(await cancelBtn.isHidden()).toBe(true);
    expect(await createBtn.isDisabled()).toBe(false);
    expect(await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.enhanceCalls)).toBe(0);
    expect(await p.evaluate(() => (window as UxFixtureWindow).uxQa.submittedTurns)).toEqual([]);
    expect(await brief.inputValue()).toBe(idea);

    const openCustomLocation = async () => {
      await p.locator("#btn-welcome-start").click();
      await p.locator("#new-proj-template-grid .pm-arcade-blank-card").click();
      const details = p.locator("#new-proj-loc-details");
      if (!await details.evaluate((node) => (node as HTMLDetailsElement).open)) {
        await details.locator("summary").click();
      }
      const customLocation = p.locator("#rad-loc-custom");
      await details.locator("label").filter({ has: customLocation }).click();
      await expect.poll(() => customLocation.isChecked()).toBe(true);
    };
    await openCustomLocation();
    await p.locator("#inp-new-proj-prompt").fill("Earlier project draft");
    await p.locator("#btn-pick-new-proj-dir").click();
    await p.locator("#btn-close-new-proj-modal").click();
    await openCustomLocation();
    await p.locator("#inp-new-proj-prompt").fill("Current project draft");
    await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.finishPicker?.());
    expect(await p.locator("#inp-new-proj-dir").inputValue()).toBe("");
    expect(await p.locator("#inp-new-proj-prompt").inputValue()).toBe("Current project draft");
    expect(pageErrors).toEqual([]);
  });

  it("keeps a delayed stage capture and composer draft out of the next project", async () => {
    const copiedProject = {
      projectId: "ux-proj-1",
      name: "Copied Game",
      engineId: "three-3d",
      skeletonId: "blank",
      workspaceDir: "/fixture/copied-game",
      updatedAt: new Date().toISOString(),
      previewRev: null,
      revisionCount: 0,
      diskBytes: 0,
      isExternal: true,
      missing: false,
      coverDataUrl: null,
    };
    const { page: p, pageErrors } = await openStudioUxWorkbench({ hasProject: true, managedProjects: [copiedProject] });
    await p.evaluate(async ({ workspaceDir, name }) => {
      const w = window as UxFixtureWindow;
      const pending = w.waveOneRace = { cancelled: 0, savedCovers: 0 } as UxFixtureWindow["waveOneRace"];
      const prior = await w.pressmakeDesktop.getProjectState();
      const next = {
        ...prior,
        projectSessionId: "ux-next-session",
        project: { ...prior.project, name, skeletonId: "blank" },
        workspaceDir,
        pointers: { ...prior.pointers, previewRev: null },
        config: null,
        revisions: [],
      };
      w.pressmakeDesktop.captureStageFrame = () => new Promise((resolve) => {
        pending.finishCapture = () => resolve({ dataUrl: document.createElement("canvas").toDataURL() });
      });
      w.pressmakeDesktop.saveProjectCover = async ({ pngDataUrl }) => {
        pending.savedCovers += 1;
        return { ok: true, coverDataUrl: pngDataUrl, width: 300, height: 150, bytes: pngDataUrl.length };
      };
      w.pressmakeDesktop.openProject = () => new Promise((resolve) => {
        pending.finishOpen = () => resolve(next);
      });
    }, copiedProject);

    await p.locator("#composer-input").fill("Draft for Coastal Kart only");
    await p.locator("#btn-stage-more").click();
    await p.locator("#btn-capture-cover").click();
    await expect.poll(() => p.evaluate(() => Boolean((window as UxFixtureWindow).waveOneRace.finishCapture))).toBe(true);
    await p.locator("#btn-open-project-top").click();
    const hubCopiedCard = p.locator('#hub-project-grid [data-hub-project-dir="/fixture/copied-game"]');
    await hubCopiedCard.waitFor({ state: "visible" });
    await hubCopiedCard.getByRole("button", { name: "打开", exact: true }).click();
    await expect.poll(() => p.evaluate(() => Boolean((window as UxFixtureWindow).waveOneRace.finishOpen))).toBe(true);
    await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.finishCapture?.());
    expect(await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.savedCovers)).toBe(0);
    await p.evaluate(() => (window as UxFixtureWindow).waveOneRace.finishOpen?.());
    await expect.poll(() => p.locator("#composer-input").inputValue()).toBe("");
    await expect.poll(() => p.locator("#top-project-name").textContent()).toBe("Copied Game");
    expect(pageErrors).toEqual([]);
  });

  it("applies Wave 1B Apple Craft tonal elevation, borderless stream/composer surfaces, frosted stage bars, light-theme parity, and 960px guard", async () => {
    const { page: p, pageErrors, consoleErrors } = await openStudioUxWorkbench({ hasProject: true, aiReady: true });

    // 1. Verify #0B0C0F / #101217 / #090A0D dark elevation ladder & de-nested stream/composer/stage surfaces
    const darkMetrics = await p.evaluate(() => {
      const win = getComputedStyle(document.getElementById("appWindow")!);
      const chatPane = getComputedStyle(document.querySelector(".chat-pane")!);
      const stageShell = getComputedStyle(document.querySelector(".stage-canvas-shell")!);
      const composer = getComputedStyle(document.getElementById("composer-box")!);
      const modelPill = getComputedStyle(document.getElementById("btn-composer-ai")!);
      const hud = getComputedStyle(document.getElementById("stage-floating-hud")!);
      const hudBtn = getComputedStyle(document.getElementById("btn-stage-more")!);
      const artDock = getComputedStyle(document.getElementById("stage-art-recipe-bar")!);
      const verifyPill = getComputedStyle(document.querySelector(".turn-verify-pill")!);
      return {
        winBg: win.backgroundColor,
        chatBg: chatPane.backgroundColor,
        stageShellBg: stageShell.backgroundColor,
        composerBorderColor: composer.borderTopColor,
        composerRadius: composer.borderTopLeftRadius,
        modelPillBorderColor: modelPill.borderTopColor,
        hudBg: hud.backgroundColor,
        hudBackdrop: hud.backdropFilter,
        hudBtnBorderWidth: hudBtn.borderTopWidth,
        artDockBackdrop: artDock.backdropFilter,
        verifyPillBorderWidth: verifyPill.borderTopWidth,
      };
    });
    expect(darkMetrics.winBg).toBe("rgb(11, 12, 15)");
    expect(darkMetrics.chatBg).toBe("rgb(16, 18, 23)");
    expect(darkMetrics.stageShellBg).toBe("rgb(9, 10, 13)");
    expect(darkMetrics.composerBorderColor).toBe("rgba(0, 0, 0, 0)");
    expect(darkMetrics.composerRadius).toBe("14px");
    expect(darkMetrics.modelPillBorderColor).toBe("rgba(0, 0, 0, 0)");
    expect(darkMetrics.hudBg).toContain("rgba(16, 18, 23");
    expect(darkMetrics.hudBackdrop).toContain("blur(18px)");
    expect(darkMetrics.hudBtnBorderWidth).toBe("0px");
    expect(darkMetrics.artDockBackdrop).toContain("blur(18px)");
    expect(darkMetrics.verifyPillBorderWidth).toBe("0px");

    // 2. Focus composer -> subtle focus ring appears cleanly; send a message -> borderless 14px user bubble
    await p.locator("#composer-input").focus();
    await expect.poll(
      () => p.locator("#composer-box").evaluate((el) => getComputedStyle(el).borderTopColor),
    ).not.toBe("rgba(0, 0, 0, 0)");

    await p.locator("#composer-input").fill("让海浪光斑更柔和一点");
    await p.locator("#btn-composer-send").click();
    const userBubble = p.locator(".msg-user").last();
    await userBubble.waitFor({ state: "visible" });
    const bubbleStyle = await userBubble.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        radius: cs.borderTopLeftRadius,
        borderWidth: cs.borderTopWidth,
        bg: cs.backgroundColor,
      };
    });
    expect(bubbleStyle.radius).toBe("14px");
    expect(bubbleStyle.borderWidth).toBe("0px");
    expect(bubbleStyle.bg).toContain("rgba(255, 255, 255");

    // 3. Light theme preserves readable contrast on chat pane & composer (toggled via real Settings)
    const toggleThemeViaSettings = async () => {
      await p.locator("#btn-stage-more").click();
      await p.locator("#btn-rail-ai-settings").click();
      await p.locator('[data-settings-tab="diagnostics"]').click();
      await p.locator("#btn-theme-toggle").click();
      await p.locator("#btn-close-ai-modal").click();
    };
    await toggleThemeViaSettings();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-theme")).toBe("light");
    const lightMetrics = await p.evaluate(() => ({
      chatBg: getComputedStyle(document.querySelector(".chat-pane")!).backgroundColor,
      hudBg: getComputedStyle(document.getElementById("stage-floating-hud")!).backgroundColor,
    }));
    expect(lightMetrics.chatBg).toBe("rgb(248, 248, 247)");
    await expect.poll(
      () => p.locator("#composer-box").evaluate((el) => getComputedStyle(el).backgroundColor),
    ).toBe("rgb(255, 255, 255)");
    expect(lightMetrics.hudBg).toContain("rgba(246, 246, 244");
    await toggleThemeViaSettings();
    await expect.poll(() => p.locator("#appWindow").getAttribute("data-theme")).toBe("dark");

    // 4. 960x720 narrow window: zero horizontal overflow & every stage HUD + More popover stays in bounds
    await p.setViewportSize({ width: 960, height: 720 });
    await p.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const narrowCheck = await p.evaluate(() => {
      const hud = document.getElementById("stage-floating-hud")!;
      const hudRect = hud.getBoundingClientRect();
      const buttons = Array.from(hud.querySelectorAll<HTMLButtonElement>(".stage-hud-actions > button")).filter(
        (btn) => getComputedStyle(btn).display !== "none",
      );
      const allInsideHud = buttons.every((btn) => {
        const r = btn.getBoundingClientRect();
        return r.width > 0 && r.left >= hudRect.left - 0.5 && r.right <= Math.min(hudRect.right, window.innerWidth) + 0.5
          && r.top >= hudRect.top - 0.5 && r.bottom <= hudRect.bottom + 0.5;
      });
      return {
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        hudDensity: hud.dataset.hudDensity,
        buttonCount: buttons.length,
        allInsideHud,
      };
    });
    expect(narrowCheck.docOverflow).toBeLessThanOrEqual(1);
    // Rail-free Plan A gives the Stage more room at 960px, keeping buttons comfortably inside the HUD.
    expect(["regular", "compact"]).toContain(narrowCheck.hudDensity);
    expect(narrowCheck.buttonCount).toBeGreaterThanOrEqual(4);
    expect(narrowCheck.allInsideHud).toBe(true);
    await p.setViewportSize({ width: 760, height: 720 });
    await p.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await p.locator("#stage-floating-hud").getAttribute("data-hud-density")).toBe("compact");

    // Stage More popover opens anchored cleanly inside 960x720 viewport
    await p.locator("#btn-stage-more").click();
    const morePop = p.locator("#stage-more-popover");
    await morePop.waitFor({ state: "visible" });
    const moreBox = await morePop.boundingBox();
    expect(moreBox).not.toBeNull();
    expect(moreBox!.x).toBeGreaterThanOrEqual(0);
    expect(moreBox!.x + moreBox!.width).toBeLessThanOrEqual(960);
    expect(moreBox!.y).toBeGreaterThanOrEqual(0);
    expect(moreBox!.y + moreBox!.height).toBeLessThanOrEqual(720);
    await p.keyboard.press("Escape");

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  it("Wave 2A-1: completes <=3-step stage slot adoption loop (pick hero-drone -> preview -> undo -> composer ref quick-apply -> save v2 -> bilingual i18n) with Apple Craft frosted popover", async () => {
    const { deflateSync } = await import("node:zlib");
    const makePngBuffer = (w: number, h: number, rgb: [number, number, number]): Buffer => {
      const crc32 = (buf: Buffer): number => {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i++) {
          c ^= buf[i]!;
          for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
        }
        return (c ^ 0xffffffff) >>> 0;
      };
      const chunk = (type: string, data: Buffer) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const t = Buffer.from(type, "ascii");
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
        return Buffer.concat([len, t, data, crc]);
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0);
      ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8;
      ihdr[9] = 6;
      const raw = Buffer.alloc((w * 4 + 1) * h);
      for (let y = 0; y < h; y++) {
        const row = y * (w * 4 + 1);
        raw[row] = 0;
        for (let x = 0; x < w; x++) {
          raw[row + 1 + x * 4] = rgb[0];
          raw[row + 1 + x * 4 + 1] = rgb[1];
          raw[row + 1 + x * 4 + 2] = rgb[2];
          raw[row + 1 + x * 4 + 3] = 255;
        }
      }
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", deflateSync(raw)),
        chunk("IEND", Buffer.alloc(0)),
      ]);
    };

    const origDronePng = makePngBuffer(64, 64, [56, 242, 255]);
    const nextDronePng = makePngBuffer(64, 64, [245, 110, 80]);
    const refDronePng = makePngBuffer(64, 64, [52, 211, 153]);
    const origDroneDataUrl = `data:image/png;base64,${origDronePng.toString("base64")}`;
    const nextDroneDataUrl = `data:image/png;base64,${nextDronePng.toString("base64")}`;
    const refDroneDataUrl = `data:image/png;base64,${refDronePng.toString("base64")}`;

    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(6000);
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
          body: `<!doctype html><body style="margin:0;background:#0b0e1e;display:flex;align-items:center;justify-content:center;height:100vh;color:#94a3b8;font-family:system-ui">Neon Survivor Stage Fixture<script>
            const heroObj = {
              sceneId: "neon-arena",
              objectId: "hero-drone",
              label: "主角霓虹战机",
              kind: "player",
              assetSlotId: "hero-drone",
              screenBounds: { x: 0.42, y: 0.40, w: 0.16, h: 0.16 },
              props: { speed: 240 }
            };
            window.addEventListener("message", ({ data, ports }) => {
              if (data.type !== "pm:bridge:connect") return;
              const port = ports[0];
              port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce: data.nonce });
              port.postMessage({
                type: "pm:bridge:projection",
                phase: "playing",
                protocolVersion: 1,
                sceneId: "neon-arena",
                seed: 42,
                tick: 60,
                ringsPassed: 0,
                totalRings: 12,
                score: 40,
                hull: 3,
                maxHull: 3,
                boostCharge: 1,
                objects: [heroObj],
                viewport: { cssWidth: 960, cssHeight: 540, dpr: 1 }
              });
              port.onmessage = ({ data: req }) => {
                const { type, reqId, normX, normY, objectId } = req;
                if (type === "pm:bridge:pick") {
                  port.postMessage({ type: "pm:bridge:picked", reqId, normX, normY, object: heroObj });
                } else if (type === "pm:bridge:select") {
                  port.postMessage({ type: "pm:bridge:selected", reqId, selectedObjectId: objectId });
                } else if (type === "pm:bridge:teardown") {
                  port.postMessage({ type: "pm:bridge:torn_down", reqId });
                }
              };
            });
          </script></body>`,
        });
      }
      if (url.origin !== WORKBENCH_ORIGIN) return route.abort();
      return workbenchDist.fulfillRoute(route, url.pathname);
    });

    await page.addInitScript(
      ({ gameOrigin, session, origDataUrl, nextDataUrl, refDataUrl }) => {
        window.localStorage.setItem("pressmake.uiMode", "creator");
        const ORIG_HASH = "bb16769a2199f934901e30bed3bfd330d5401ef584ce7ea8d6dd1f28d45b487c";
        const NEXT_HASH = "cc2277aa2199f934901e30bed3bfd330d5401ef584ce7ea8d6dd1f28d45b487c";
        const REF_HASH = "dd3388bb2199f934901e30bed3bfd330d5401ef584ce7ea8d6dd1f28d45b487c";
        let currentRev = 1;
        let casVersion = 1;
        let docRev = 1;
        let slotHash = ORIG_HASH;
        let slotPath = "assets/hero-drone.png";
        let stagedHash: string | null = null;
        let stagedPath: string | null = null;
        let pickCounter = 0;

        const slotQa = {
          importCalls: [] as Array<{ slotId: string; sourceFilePath?: string; referenceImageDataUrl?: string; promoteToRevision?: boolean }>,
          inlineCalls: 0,
          undoCalls: 0,
          promoteCalls: 0,
          rollbackCalls: 0,
        };

        const now = () => new Date().toISOString();
        const makeSessionSnap = () => ({
          projectId: "slot-proj-1",
          projectSessionId: session,
          projectSessionEpoch: 1,
          documentRevision: docRev,
          activeRuntimeRevision: docRev,
          lastStageAckRevision: docRev,
          dirty: stagedHash !== null,
          canUndo: stagedHash !== null,
          canRedo: false,
          undoCount: stagedHash !== null ? 1 : 0,
          redoCount: 0,
          lastCheckpointId: "chk-v1",
          documentView: {
            schemaVersion: 1,
            projectId: "slot-proj-1",
            engineId: "phaser-2d",
            skeletonId: "neon-survivor",
            documentRevision: docRev,
            specs: [],
            values: {},
            entities: [],
            assetSlots: [
              {
                slotId: "hero-drone",
                kind: "sprite",
                label: "主角霓虹战机",
                adoptedPath: stagedPath ?? slotPath,
                adoptedHash: stagedHash ?? slotHash,
              },
            ],
          },
        });

        const makeProjSnap = () => ({
          projectSessionId: session,
          project: {
            projectId: "slot-proj-1",
            name: "Neon Survivor",
            engineId: "phaser-2d",
            skeletonId: "neon-survivor",
          },
          workspaceDir: "/fixture/neon-survivor",
          pointers: { previewRev: currentRev, casVersion, updatedAt: now() },
          syncState: { syncedCasVersion: casVersion, pendingSyncSourceRev: null },
          bootstrapState: "ready",
          config: { schemaVersion: 1, specs: [], values: {} },
          assetsManifest: {
            schemaVersion: 1,
            slots: [
              {
                slotId: "hero-drone",
                kind: "sprite",
                label: "主角霓虹战机",
                adoptedHash: slotHash,
                adoptedPath: slotPath,
                expectedWidth: 64,
                expectedHeight: 64,
                maxAspectDelta: 0.15,
                provenance: { source: "procedural", license: "MIT" },
              },
            ],
          },
          constraints: null,
          preview: null,
          revisions: Array.from({ length: currentRev }, (_, i) => ({
            revision: i + 1,
            parentRevision: i === 0 ? null : i,
            summary: `v${i + 1}`,
            sourceRev: "a".repeat(64),
            artifactDigestHex: "b".repeat(64),
            artifactDigestLabel: "bbbbbbbbbbbb",
            evidenceId: `ev-${i + 1}`,
            piActiveLeafId: null,
            createdAt: now(),
          })),
          busyByOtherProcess: false,
          needsRepair: false,
          activeTurn: null,
          costSummary: { totalInputTokens: 0, totalOutputTokens: 0, imageGenerations: 0, totalCostUsd: 0 },
        });

        Object.assign(window, {
          slotQa,
          pressmakeDesktop: {
            onStudioEvent: () => () => {},
            getDesktopInfo: async () => null,
            getAiSettings: async () => ({
              activeEngine: "codex-cli",
              byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
              codex: { enabled: false, modelId: "gpt-6.2-sol", imageGenerationEnabled: false, projectPermissions: {} },
            }),
            listConfiguredProviders: async () => [],
            getByokPresets: async () => [],
            listEngineCatalog: async () => [],
            listManagedProjects: async () => [],
            getProjectStorageStats: async () => null,
            getProjectState: async () => makeProjSnap(),
            getChatHistory: async () => ({ revision: currentRev, items: [] }),
            getRevisionSummary: async () => ({ configValues: {} }),
            startPreview: async (req?: { revision?: number }) => ({
              projectSessionId: session,
              baseUrl: `${gameOrigin}/?rev=${req?.revision ?? currentRev}`,
              origin: gameOrigin,
              bridgeNonce: "slot-nonce",
              revision: req?.revision ?? currentRev,
              seed: 42,
              sceneId: "neon-arena",
            }),
            getCreatorSessionState: async () => makeSessionSnap(),
            dispatchEditCommand: async () => ({
              result: { status: "rejected", operationId: "raw", impactScope: "asset_slot", documentRevision: docRev, requiresBuild: false, applyPolicy: "live", reason: "Use verified adoption" },
              snapshot: makeSessionSnap(),
            }),
            ackStageRevision: async (req: { appliedRevision: number }) => ({
              accepted: true,
              ack: { ok: true, appliedRevision: req.appliedRevision, appliedProps: {}, applyPolicy: "live" },
              snapshot: makeSessionSnap(),
            }),
            readWorkspaceMediaAsset: async () => ({
              path: slotPath,
              kind: "image",
              bytes: 256,
              mimeType: "image/png",
              dataUrl: slotHash === REF_HASH ? refDataUrl : slotHash === NEXT_HASH ? nextDataUrl : origDataUrl,
              width: 64,
              height: 64,
            }),
            pickLocalImage: async () => {
              pickCounter += 1;
              if (pickCounter === 1) return { canceled: false, path: "/tmp/fake-svg.png" };
              return { canceled: false, path: "/tmp/hero-drone-crimson.png" };
            },
            importAndAdoptLocalAsset: async (req: (typeof slotQa.importCalls)[number]) => {
              slotQa.importCalls.push(req);
              if (req.sourceFilePath?.includes("fake-svg")) {
                throw new Error("Rejected unsafe markup/script payload (<svg) for raster slot \"hero-drone\"");
              }
              const fromReference = Boolean(req.referenceImageDataUrl);
              docRev += 1;
              stagedHash = fromReference ? REF_HASH : NEXT_HASH;
              stagedPath = `assets/hero-drone-${stagedHash.slice(0, 10)}.png`;
              return {
                attemptId: `att-${docRev}`,
                committed: false,
                keptRevision: currentRev,
                sessionAdoption: {
                  result: { status: "accepted", operationId: `op-${docRev}`, impactScope: "asset_slot", documentRevision: docRev, requiresBuild: false, applyPolicy: "live" },
                  snapshot: makeSessionSnap(),
                  assetId: "intake-local-1",
                  adoptedPath: stagedPath,
                  contentHash: stagedHash,
                  previewDataUrl: fromReference ? refDataUrl : nextDataUrl,
                  mediaType: "image/png",
                  width: 64,
                  height: 64,
                  bytes: 512,
                },
              };
            },
            adoptInlineGeneratedImage: async () => {
              slotQa.inlineCalls += 1;
              throw new Error("User reference passed to generated-image verification");
            },
            undoEditCommand: async (req: { expectedOperationId?: string }) => {
              if (req.expectedOperationId !== `op-${docRev}`) throw new Error("Expected the exact slot preview operation");
              slotQa.undoCalls += 1;
              stagedHash = null;
              stagedPath = null;
              docRev += 1;
              const opId = `undo-${docRev}`;
              return {
                result: {
                  status: "accepted",
                  operationId: opId,
                  normalizedPatch: { adoptedPath: slotPath, adoptedHash: slotHash },
                  impactScope: "asset_slot",
                  documentRevision: docRev,
                  requiresBuild: false,
                  applyPolicy: "live",
                },
                appliedCommand: {
                  operationId: opId,
                  projectSessionEpoch: 1,
                  expectedDocumentRevision: docRev - 1,
                  target: { kind: "asset_slot", slotId: "hero-drone" },
                  patch: { adoptedPath: slotPath, adoptedHash: slotHash },
                  applyPolicy: "live",
                  source: "undo_redo",
                },
                snapshot: makeSessionSnap(),
              };
            },
            createCreatorCheckpoint: async (req: { promoteToRevision?: boolean }) => {
              if (req.promoteToRevision) {
                slotQa.promoteCalls += 1;
                currentRev += 1;
                casVersion += 1;
                if (stagedHash && stagedPath) {
                  slotHash = stagedHash;
                  slotPath = stagedPath;
                  stagedHash = null;
                  stagedPath = null;
                }
              }
              return {
                ok: true,
                checkpointId: `chk-v${currentRev}`,
                documentRevision: docRev,
                committedRevision: req.promoteToRevision ? currentRev : null,
                persistedMs: 12,
                snapshot: makeSessionSnap(),
              };
            },
            submitRollback: async (req: { targetRevision: number }) => {
              slotQa.rollbackCalls += 1;
              currentRev += 1;
              casVersion += 1;
              slotHash = ORIG_HASH;
              slotPath = "assets/hero-drone.png";
              return {
                attemptId: `rb-${currentRev}`,
                committed: true,
                keptRevision: currentRev,
                revision: { revision: currentRev, parentRevision: req.targetRevision, summary: "rollback" },
              };
            },
            copyTextToClipboard: async () => ({ ok: true }),
            setWindowTheme: async ({ theme }: { theme: string }) => ({ ok: true, theme }),
            notifyTurnFinished: async () => ({ ok: true }),
            captureStageFrame: async () => ({ dataUrl: null }),
            listWorkspaceFiles: async () => [],
            listExportTargetProfiles: async () => [],
            listArtRecipes: async () => ({ defaultFamilyId: "sunlit-craft-ceramic", recipes: [] }),
          },
        });
      },
      {
        gameOrigin: GAME_ORIGIN,
        session: SESSION,
        origDataUrl: origDroneDataUrl,
        nextDataUrl: nextDroneDataUrl,
        refDataUrl: refDroneDataUrl,
      },
    );

    await page.goto(`${WORKBENCH_ORIGIN}/`);
    await page.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.waitForInit());

    // Step 1: Select hero-drone (declares explicit assetSlotId: "hero-drone")
    await page.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.pickAtNormalized(0.5, 0.5));
    const chipBtn = page.locator("#btn-sel-slot-adopt");
    await chipBtn.waitFor({ state: "visible" });
    expect(await chipBtn.textContent()).toContain("替换贴图");

    // Step 2: Open frosted Apple Craft slot-adoption popover & assert anchoring/craft
    await chipBtn.click();
    const pop = page.locator("#slot-adoption-popover");
    await pop.waitFor({ state: "visible" });
    const popBox = await pop.boundingBox();
    expect(popBox).not.toBeNull();
    expect(popBox!.x).toBeGreaterThanOrEqual(8);
    expect(popBox!.y).toBeGreaterThanOrEqual(8);
    expect(popBox!.x + popBox!.width).toBeLessThanOrEqual(1440 - 8);
    expect(popBox!.y + popBox!.height).toBeLessThanOrEqual(900 - 8);
    const craftCss = await pop.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { backdrop: cs.backdropFilter, radius: cs.borderTopLeftRadius };
    });
    expect(craftCss.backdrop).toContain("blur(24px)");
    expect(craftCss.radius).toBe("14px");

    // Step 2b: Invalid / disguised SVG file is rejected cleanly without advancing revision!
    await pop.locator('[data-slot-action="pick-local"]').click();
    const alertBox = pop.locator('[role="alert"]');
    await alertBox.waitFor({ state: "visible" });
    expect(await alertBox.textContent()).toContain("原素材与版本号未变");
    expect(await page.locator("#slot-adoption-preview-bar").isVisible()).toBe(false);

    // Step 3: Pick valid 64x64 PNG -> enters "预览中 · 未保存" with live spatial preview proxy!
    await pop.locator('[data-slot-action="pick-local"]').click();
    await expect.poll(() => pop.getAttribute("data-status")).toBe("previewing");
    expect(await pop.textContent()).toContain("预览中 · 未保存");
    const previewBar = page.locator("#slot-adoption-preview-bar");
    await previewBar.waitFor({ state: "visible" });
    const stageProxy = page.locator("#slot-adoption-stage-proxy");
    await stageProxy.waitFor({ state: "visible" });
    expect(await stageProxy.locator("img").getAttribute("src")).toBe(nextDroneDataUrl);

    // Compare Original toggles spatial proxy cleanly
    await pop.locator('[data-slot-action="toggle-compare"]').click();
    expect(await stageProxy.isVisible()).toBe(false);
    await pop.locator('[data-slot-action="toggle-compare"]').click();
    expect(await stageProxy.isVisible()).toBe(true);

    // One-click Undo restores original cleanly
    await pop.locator('[data-slot-action="undo"]').click();
    await expect.poll(() => pop.getAttribute("data-status")).toBe("idle");
    expect(await previewBar.isVisible()).toBe(false);
    expect(await stageProxy.isVisible()).toBe(false);

    // Composer Reference Attachment Quick-Apply -> Preview -> Save as v2!
    await page.locator("#inp-composer-file").setInputFiles({
      name: "emerald-drone-ref.png",
      mimeType: "image/png",
      buffer: refDronePng,
    });
    const quickApplyBtn = page.locator("#btn-composer-apply-slot-ref");
    await quickApplyBtn.waitFor({ state: "visible" });
    expect(await quickApplyBtn.textContent()).toContain("直接应用到「主角霓虹战机」");
    await quickApplyBtn.click();
    await expect.poll(() => pop.getAttribute("data-status")).toBe("previewing");
    expect(await stageProxy.locator("img").getAttribute("src")).toBe(refDroneDataUrl);

    // Save as New Version -> seals v2, clears unsaved preview proxy & bar
    await pop.locator('[data-slot-action="save"]').click();
    await expect.poll(() => pop.getAttribute("data-status")).toBe("saved");
    expect(await pop.textContent()).toContain("已保存为 v2");
    expect(await previewBar.isVisible()).toBe(false);
    expect(await stageProxy.isVisible()).toBe(false);

    // Live bilingual en-US <-> zh-CN verification
    await page.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.setLocale("en-US"));
    await expect.poll(() => chipBtn.textContent()).toContain("Replace Texture");
    expect(await pop.textContent()).toContain("Saved as v2");
    expect(await pop.textContent()).toContain("Choose Local Image…");
    await page.evaluate(() => (window as UxFixtureWindow).__PM_WORKBENCH_TEST__.setLocale("zh-CN"));
    await expect.poll(() => chipBtn.textContent()).toContain("替换贴图");

    const qaSummary = await page.evaluate(() => (window as unknown as { slotQa: { importCalls: unknown[]; inlineCalls: number; undoCalls: number; promoteCalls: number } }).slotQa);
    expect(qaSummary.importCalls).toHaveLength(3);
    expect(qaSummary.importCalls[2]).toMatchObject({ referenceImageDataUrl: refDroneDataUrl, promoteToRevision: false });
    expect(qaSummary.inlineCalls).toBe(0);
    expect(qaSummary.undoCalls).toBe(1);
    expect(qaSummary.promoteCalls).toBe(1);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
