import { constants as fsConstants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ART_RECIPE_PRESETS,
  AssetsManifestSchema,
  DesignConstraintsSchema,
  GameConfigSchema,
  LookPresetIdSchema,
  PersistedEditableDocumentSchema,
  SceneAuditPolicySchema,
  WorldThemeIdSchema,
  buildBoundThreeLookSpec,
  findThreeRuntimeArchetype,
  projectArtRecipeToBoundThreeLookSpec,
  projectArtRecipeToRuntimeBinding,
  readArtRecipePromptPreference,
  requiresVisualCraft,
  resolveArtRecipeForPrompt,
  resolveLookSpecForPrompt,
  resolveProjectSceneAuditPolicy,
  resolvePromptStart,
  resolveWorldThemeForPrompt,
  type ArtDirection,
  type AssetsManifest,
  type CodingSession,
  type PlaytestProfile,
  type DesignConstraints,
  type EngineAdapter,
  type GameConfig,
  type LookPresetId,
  type OriginalIdeaDirection,
  type ProjectMeta,
  type SceneAuditPolicy,
  type SessionSnapshot,
  type WorldThemeId,
} from "@pressmake/protocol";
import {
  LocalCasStore,
  LedgerConflictError,
  LocalLedger,
  TurnOrchestrator,
  assertLocalNonNetworkRoot,
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  isMonotonicGodotUpgrade,
  isProcessAlive,
  isOutsideRoot,
  renameWithWindowsRetry,
  type PlaytestExecutor,
} from "@pressmake/core";
import {
  Godot4EngineAdapter,
  ensureWebExportPreset,
  upgradeLegacyGodotBridgeIfNeeded,
} from "@pressmake/engine-godot-4";
import { Phaser2DEngineAdapter, type Phaser2DEngineOptions } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import {
  STUDIO_ENGINE_CATALOG,
  STUDIO_TEMPLATE_CATALOG,
  defaultSkeletonForEngine,
  findStudioTemplate,
  inferEngineIdForSkeleton,
  routePromptToArchetype,
  type ArchetypeId,
  type PromptRouteDecision,
  type StudioEngineCatalogItem,
  type StudioEnginesOptions,
  type StudioTemplateCatalogItem,
} from "./engine-catalog.js";
import {
  LOCAL_RULE_PUZZLE_SKELETON_ID,
  resolveEligibleLocalRulePuzzle,
  type EligibleLocalRulePuzzleResolution,
} from "./director/fast-first-playable-director.js";

export {
  STUDIO_ENGINE_CATALOG,
  STUDIO_TEMPLATE_CATALOG,
  defaultSkeletonForEngine,
  findStudioTemplate,
  inferEngineIdForSkeleton,
  routePromptToArchetype,
  type ArchetypeId,
  type PromptRouteDecision,
  type StudioEngineCatalogItem,
  type StudioEnginesOptions,
  type StudioTemplateCatalogItem,
};

export const META_DIR_NAME = ".pressmake";
export const PROJECT_JSON = "project.json";

export function createStudioEngineAdapter(
  engineId: string,
  opts?: { engineOptions?: Phaser2DEngineOptions; enginesOptions?: StudioEnginesOptions },
): EngineAdapter {
  if (engineId === "three-3d") {
    return new Three3DEngineAdapter(opts?.enginesOptions?.three);
  }
  if (engineId === "godot-4") {
    return new Godot4EngineAdapter(opts?.enginesOptions?.godot);
  }
  if (engineId === "phaser-2d") {
    return new Phaser2DEngineAdapter(opts?.enginesOptions?.phaser ?? opts?.engineOptions);
  }
  throw new Error(`Unsupported Press Make engine "${engineId}"`);
}

const ProjectMetaFileSchema = z
  .object({
    projectId: z.string().min(1),
    name: z.string().min(1),
    engineId: z.string().min(1),
    skeletonId: z.string().min(1),
    archetypeId: z.string().min(1).optional(),
    lookPreset: LookPresetIdSchema.optional(),
    worldTheme: WorldThemeIdSchema.optional(),
    sceneAuditPolicy: SceneAuditPolicySchema.optional(),
    preparedOriginal: z.literal(true).optional(),
    servingProfile: z.enum(["standard-static", "cross-origin-isolated"]),
    createdAt: z.string().datetime(),
  })
  .strict()
  .transform(({ archetypeId, lookPreset, worldTheme, sceneAuditPolicy, ...project }): ProjectMeta => ({
    ...project,
    ...(archetypeId === undefined ? {} : { archetypeId }),
    ...(lookPreset === undefined ? {} : { lookPreset }),
    ...(worldTheme === undefined ? {} : { worldTheme }),
    ...(sceneAuditPolicy === undefined ? {} : { sceneAuditPolicy }),
  }));

export function formatArtDirectionHint(artDirection?: ArtDirection | null): string | undefined {
  if (!artDirection) return undefined;
  const parts = [
    artDirection.presetId && artDirection.presetId !== "custom" ? artDirection.presetId : "",
    artDirection.stylePrompt,
    artDirection.lighting,
    artDirection.cameraStyle,
    artDirection.avoidList?.length ? `avoid ${artDirection.avoidList.join(", ")}` : "",
  ]
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts.join(" | ") : undefined;
}

export interface Blank3dProjectPolicyBinding {
  archetypeId?: string;
  lookPreset?: LookPresetId;
  worldTheme?: WorldThemeId;
  sceneAuditPolicy?: SceneAuditPolicy;
}

/**
 * Unified host policy resolver shared by BOTH create-with-prompt (`initStudioProject`) and
 * blank-project first turn (`submitAgentTurn`) so lookPreset, worldTheme, and briefFidelity
 * sceneAuditPolicy are identical regardless of how the project started.
 */
export function resolveBlank3dProjectPolicyBinding(params: {
  project: Pick<ProjectMeta, "engineId" | "skeletonId" | "archetypeId" | "lookPreset" | "worldTheme" | "sceneAuditPolicy">;
  prompt?: string;
  artDirectionHint?: string;
  explicitLookPreset?: LookPresetId;
  useProjectArchetype?: true;
}): Blank3dProjectPolicyBinding {
  const { project, explicitLookPreset } = params;
  const prompt = params.prompt?.trim() ?? "";
  const artDirectionHint = params.artDirectionHint?.trim() || undefined;
  if (project.skeletonId !== "blank") {
    const lookPreset = explicitLookPreset ?? project.lookPreset;
    return {
      ...(project.archetypeId ? { archetypeId: project.archetypeId } : {}),
      ...(lookPreset ? { lookPreset } : {}),
      ...(project.worldTheme ? { worldTheme: project.worldTheme } : {}),
      ...(project.sceneAuditPolicy ? { sceneAuditPolicy: project.sceneAuditPolicy } : {}),
    };
  }

  const preferredEngineId: "three-3d" | "godot-4" | "phaser-2d" | undefined =
    project.engineId === "three-3d"
      ? "three-3d"
      : project.engineId === "godot-4"
        ? "godot-4"
        : project.engineId === "phaser-2d"
          ? "phaser-2d"
          : undefined;
  const routed = prompt && !params.useProjectArchetype
    ? routePromptToArchetype(prompt, preferredEngineId ? { preferredEngineId } : {})
    : undefined;
  const routedRuntimeArchetype = routed ? findThreeRuntimeArchetype(routed.archetypeId)?.archetypeId : undefined;

  const is3dBlank =
    project.engineId === "three-3d" ||
    (project.engineId === "godot-4" &&
      (project.archetypeId === "custom-3d-runtime" ||
        routed?.archetypeId === "custom-3d-runtime" ||
        Boolean(routed?.archetypeId.endsWith("3d"))));

  const archetypeId =
    routedRuntimeArchetype ??
    (is3dBlank && project.archetypeId === "custom-2d-runtime" ? "custom-3d-runtime" : project.archetypeId) ??
    (is3dBlank ? "custom-3d-runtime" : "custom-2d-runtime");

  if (!is3dBlank) {
    const lookPreset = explicitLookPreset ?? project.lookPreset;
    return {
      ...(archetypeId ? { archetypeId } : {}),
      ...(lookPreset ? { lookPreset } : {}),
    };
  }

  const hasCue = Boolean(prompt || artDirectionHint);
  const resolvedSpec = hasCue
    ? resolveLookSpecForPrompt(prompt, project.engineId, artDirectionHint)
    : undefined;
  const requestedLookPreset: LookPresetId | undefined =
    explicitLookPreset ??
    project.lookPreset ??
    (hasCue ? (resolvedSpec?.presetId ?? routed?.lookPreset) : undefined);
  const lookPreset = project.engineId === "three-3d" && requestedLookPreset === "godot-forward-plus"
    ? "standard-pbr"
    : requestedLookPreset;

  if (!lookPreset) {
    return {
      ...(archetypeId ? { archetypeId } : {}),
    };
  }

  const sceneAuditPolicy: SceneAuditPolicy | undefined =
    project.engineId === "three-3d" && requiresVisualCraft({ lookPreset })
      ? resolveProjectSceneAuditPolicy(prompt, lookPreset, archetypeId, artDirectionHint)
      : undefined;

  const worldTheme: WorldThemeId | undefined =
    sceneAuditPolicy?.worldTheme ??
    (hasCue ? resolveWorldThemeForPrompt(prompt, lookPreset, artDirectionHint) : undefined);

  return {
    ...(archetypeId ? { archetypeId } : {}),
    lookPreset,
    ...(worldTheme ? { worldTheme } : {}),
    ...(sceneAuditPolicy ? { sceneAuditPolicy } : {}),
  };
}

export function makeInitialEmptySessionSnapshot(): SessionSnapshot {
  return {
    formatVersion: 1,
    adapterKind: "mock",
    provider: "pressmake-local",
    modelId: "zero-key-deterministic",
    headerJson: "{}",
    entriesJson: "[]",
    activeLeafId: null,
    savedAt: new Date().toISOString(),
  };
}

/**
 * Zero-key deterministic session used for `v1` bootstrap, tuning, local asset adoption,
 * and rollback without overwriting any existing Pi `SessionSnapshot` branch!
 */
export function createDeterministicStudioSession(initial?: SessionSnapshot): CodingSession {
  let snapshot: SessionSnapshot = initial ?? makeInitialEmptySessionSnapshot();
  return {
    adapterKind: snapshot.adapterKind,
    async run(req) {
      return {
        attemptId: req.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText: `Applied local deterministic change: ${req.userPrompt}`,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        provider: snapshot.provider,
        modelId: snapshot.modelId,
        snapshot,
      };
    },
    async cancel() {},
    async awaitSettled() {},
    async exportSnapshot() {
      return snapshot;
    },
    async restore(next) {
      snapshot = next;
    },
  };
}

export interface InitStudioProjectParams {
  targetDir: string;
  name: string;
  engineId?: string;
  skeletonId?: string;
  /** Optional one-sentence prompt used to auto-route to a matching gameplay archetype when skeletonId is omitted. */
  initialPrompt?: string;
  preparedOriginal?: { expandedPrompt: string; direction?: OriginalIdeaDirection };
  /** Optional versioned 3D art-direction preset; inferred deterministically from initialPrompt for blank 3D briefs when omitted. */
  lookPreset?: LookPresetId;
  engineOptions?: Phaser2DEngineOptions;
  enginesOptions?: StudioEnginesOptions;
  playtestSuiteVersion: string;
  driveHelperPath?: string;
}

/**
 * Atomic cross-platform project initializer (macOS + Windows):
 * - Rejects UNC/network shares and symlink/junction ancestors
 * - Claims `.pressmake` exclusively via `mkdir(recursive: false)`
 * - Scaffolds into private `.pressmake/.scaffold-tmp` first, then promotes every dir via
 *   `mkdir(recursive: false)` and every file via `O_CREAT | O_EXCL`, registering each file
 *   BEFORE writing so even a mid-write `ENOSPC`/`EIO` unlinks half-written files without
 *   ever touching concurrent user files or succeeding concurrent `init` projects!
 */
export async function initStudioProject(
  params: InitStudioProjectParams,
): Promise<{ project: ProjectMeta; workspaceDir: string; canonicalWorkspaceDir: string }> {
  const isLocalRulePuzzleSkeleton = params.skeletonId === LOCAL_RULE_PUZZLE_SKELETON_ID;
  let localRulePuzzleMatch: EligibleLocalRulePuzzleResolution | null = null;
  if (isLocalRulePuzzleSkeleton) {
    if (params.engineId !== undefined && params.engineId !== "three-3d") {
      throw new Error(
        `Internal skeleton "${LOCAL_RULE_PUZZLE_SKELETON_ID}" requires engine "three-3d" (received "${params.engineId}")`,
      );
    }
    if (params.preparedOriginal || params.lookPreset) {
      throw new Error(`Internal skeleton "${LOCAL_RULE_PUZZLE_SKELETON_ID}" requires a local prompt and its authored clockwork look`);
    }
    const rawPrompt = params.initialPrompt?.trim() ?? "";
    if (!rawPrompt) {
      throw new Error(
        `Internal skeleton "${LOCAL_RULE_PUZZLE_SKELETON_ID}" requires an eligible initialPrompt`,
      );
    }
    localRulePuzzleMatch = resolveEligibleLocalRulePuzzle({
      prompt: rawPrompt,
      engineId: "three-3d",
      ...(params.name.trim() ? { projectName: params.name.trim() } : {}),
    });
    if (!localRulePuzzleMatch) {
      throw new Error(
        `Prompt is not eligible for local "${LOCAL_RULE_PUZZLE_SKELETON_ID}" creation; use the normal creation path`,
      );
    }
  }

  const workspaceDir = await assertLocalNonNetworkRootAsync(params.targetDir, {
    ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
  });
  await assertNoSymlinkPath(workspaceDir, { leaf: "directory", allowMissing: true });

  const metaDir = path.join(workspaceDir, META_DIR_NAME);
  let createdWorkspaceDir = false;

  try {
    const st = await lstat(workspaceDir);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to initialize symlink target directory: ${params.targetDir}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Init target exists and is not a directory: ${params.targetDir}`);
    }
    const entries = (await readdir(workspaceDir)).filter((e) => e !== ".DS_Store");
    if (entries.includes(META_DIR_NAME)) {
      throw new Error(
        `Directory "${workspaceDir}" is already an initialized Press Make project; refusing to overwrite`,
      );
    }
    if (entries.length > 0) {
      throw new Error(
        `Directory "${workspaceDir}" is not empty (${entries.length} existing entry/entries); refusing to overwrite`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      await mkdir(workspaceDir, { recursive: true });
      createdWorkspaceDir = true;
    } else {
      throw err;
    }
  }

  try {
    await mkdir(metaDir, { recursive: false });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `Directory "${workspaceDir}" is already an initialized Press Make project (or concurrent init in progress)`,
      );
    }
    throw err;
  }

  const prompt = params.initialPrompt?.trim();
  const preferred = params.engineId === "phaser-2d" || params.engineId === "three-3d" || params.engineId === "godot-4"
    ? params.engineId : undefined;
  const routed = !isLocalRulePuzzleSkeleton && !params.preparedOriginal && prompt && (!params.skeletonId || params.skeletonId === "blank")
    ? resolvePromptStart(prompt, preferred) : undefined;
  const resolvedEngineId = isLocalRulePuzzleSkeleton
    ? "three-3d"
    : (params.engineId ?? routed?.engineId ?? inferEngineIdForSkeleton(params.skeletonId));
  const resolvedSkeletonId = params.skeletonId ?? routed?.skeletonId ?? defaultSkeletonForEngine(resolvedEngineId);
  const engine = createStudioEngineAdapter(resolvedEngineId, {
    ...(params.engineOptions ? { engineOptions: params.engineOptions } : {}),
    ...(params.enginesOptions ? { enginesOptions: params.enginesOptions } : {}),
  });
  const createdFiles: string[] = [];
  const createdDirs: string[] = [];
  const scaffoldTmp = path.join(metaDir, ".scaffold-tmp");

  async function promoteScaffoldExclusively(srcDir: string, dstDir: string): Promise<void> {
    const entries = await readdir(srcDir, { withFileTypes: true });
    for (const ent of entries) {
      const srcChild = path.join(srcDir, ent.name);
      const dstChild = path.join(dstDir, ent.name);
      if (ent.isDirectory()) {
        await mkdir(dstChild, { recursive: false });
        createdDirs.push(dstChild);
        await promoteScaffoldExclusively(srcChild, dstChild);
      } else {
        const bytes = await readFile(srcChild);
        const fh = await open(
          dstChild,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
          0o644,
        );
        createdFiles.push(dstChild);
        try {
          await fh.writeFile(bytes);
        } finally {
          await fh.close();
        }
      }
    }
  }

  try {
    const postClaimEntries = (await readdir(workspaceDir)).filter(
      (e) => e !== ".DS_Store" && e !== META_DIR_NAME,
    );
    if (postClaimEntries.length > 0) {
      throw new Error(
        `Directory "${workspaceDir}" is not empty (${postClaimEntries.length} existing entry/entries); refusing to overwrite`,
      );
    }

    await mkdir(scaffoldTmp, { recursive: false });
    await engine.scaffold(scaffoldTmp, resolvedSkeletonId, params.name);

    const direction = params.preparedOriginal?.direction;
    const is3d = engine.id === "three-3d" || (engine.id === "godot-4" && direction?.dimension === "3d");
    const runtimeArchetype = engine.id !== "three-3d" ? undefined
      : direction?.gameplay === "kart-racing" || direction?.gameplay === "road-racing" ? "street-racer-3d"
      : direction?.gameplay === "water-racing" ? "ocean-skiff-3d" : undefined;
    const policyCue = params.preparedOriginal && !runtimeArchetype ? undefined : prompt;
    const visualDirection = runtimeArchetype ? undefined : direction?.directorSpec.paletteAndLighting;
    const resolvedArchetypeId = resolvedSkeletonId === "blank"
      ? (runtimeArchetype ?? routed?.archetypeId ?? (is3d ? "custom-3d-runtime" : "custom-2d-runtime"))
      : localRulePuzzleMatch?.preset.archetypeId;
    const binding = resolveBlank3dProjectPolicyBinding({
      project: {
        engineId: engine.id,
        skeletonId: resolvedSkeletonId,
        ...(resolvedArchetypeId ? { archetypeId: resolvedArchetypeId } : {}),
      },
      ...(policyCue ? { prompt: policyCue } : {}),
      ...(params.lookPreset ? { explicitLookPreset: params.lookPreset } : {}),
      ...(visualDirection ? { artDirectionHint: visualDirection } : {}),
      ...(params.preparedOriginal ? { useProjectArchetype: true } : {}),
    });
    const fidelity = binding.sceneAuditPolicy?.briefFidelity;
    if (params.preparedOriginal && fidelity) {
      const explicit = (prompt ?? "").split(/[，,。.;；\n]/u)
        .filter(clause => !/不要|不需|无需|不设|没有|无(?:人驾|驾驶员|车手|对手|车队)|\b(?:no|without|avoid|driverless)\b/i.test(clause))
        .join("\n");
      fidelity.requiresVisibleDriver = runtimeArchetype === "street-racer-3d" &&
        /车手|驾驶员|\b(?:driver|pilot)\b/i.test(explicit);
      fidelity.requiresCohesiveFleet = runtimeArchetype === "street-racer-3d" &&
        /车队|对手车|对手|\b(?:rival|opponent|fleet)s?\b/i.test(explicit);
    }

    if (localRulePuzzleMatch && resolvedSkeletonId === LOCAL_RULE_PUZZLE_SKELETON_ID) {
      const { preset, plan, localPlayable } = localRulePuzzleMatch;
      const rawCreatorPrompt = prompt ?? params.initialPrompt!.trim();
      const resolvedTitle = params.name.trim() || localPlayable.title;

      // 1. Stamp the matched preset ID into `src/board.ts` inside private scaffold.
      const boardPath = path.join(scaffoldTmp, "src/board.ts");
      const boardSource = await readFile(boardPath, "utf8");
      const presetMarker = 'export const ACTIVE_CLOCKWORK_PRESET_ID: ClockworkPresetId = "puzzle-box";';
      if (!boardSource.includes(presetMarker)) {
        throw new Error(`Template "${LOCAL_RULE_PUZZLE_SKELETON_ID}" missing ACTIVE_CLOCKWORK_PRESET_ID marker`);
      }
      await writeFile(
        boardPath,
        boardSource.replace(
          presetMarker,
          `export const ACTIVE_CLOCKWORK_PRESET_ID: ClockworkPresetId = ${JSON.stringify(preset.presetId)};`,
        ),
        "utf8",
      );

      // 2. Stamp preset title, eyebrow & subtitle into `index.html` for accurate first paint.
      const escapeHtml = (value: string): string =>
        value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
      const htmlPath = path.join(scaffoldTmp, "index.html");
      const rawHtml = await readFile(htmlPath, "utf8");
      const stampedHtml = rawHtml
        .replace(/<title>[^<]*<\/title>/, () => `<title>${escapeHtml(resolvedTitle)}</title>`)
        .replace(/data-preset="[^"]*"/, () => `data-preset="${preset.presetId}"`)
        .replace(/(id="hud-title">)[^<]*(<\/span>)/, (_m, openTag: string, closeTag: string) => `${openTag}${escapeHtml(resolvedTitle)}${closeTag}`)
        .replace(/(id="menu-eyebrow"[^>]*>)[^<]*(<\/p>)/, (_m, openTag: string, closeTag: string) => `${openTag}${escapeHtml(preset.eyebrow)}${closeTag}`)
        .replace(/(id="menu-title">)[^<]*(<\/h1>)/, (_m, openTag: string, closeTag: string) => `${openTag}${escapeHtml(resolvedTitle)}${closeTag}`)
        .replace(/(id="menu-subtitle"[^>]*>)[^<]*(<\/p>)/, (_m, openTag: string, closeTag: string) => `${openTag}${escapeHtml(preset.subtitleZh)}${closeTag}`);
      await writeFile(htmlPath, stampedHtml, "utf8");

      // 3. Populate schema-validated `design-constraints.json` with original prompt, director hints, actual look & probes.
      const localAssetPlan = [
        {
          id: "procedural-clockwork-board",
          kind: "procedural",
          role: "自包含 Three.js 程序化黄铜齿轮与外壳几何、系统字体及程序化 Web Audio 音效",
          targetPath: "src/board.ts",
          fallback: "内建 @pressmake/three-runtime 钟表工艺套件与程序化几何/声效，零外部网络请求",
        },
      ];
      const designPath = path.join(scaffoldTmp, "design-constraints.json");
      const stampedDesign = DesignConstraintsSchema.parse({
        schemaVersion: 1,
        gameTitle: resolvedTitle,
        engineId: "three-3d",
        creatorRequest: rawCreatorPrompt,
        firstPlayablePrompt: plan.firstPlayablePromptBlock,
        coreFantasy: rawCreatorPrompt,
        coreLoop: preset.coreLoop,
        keyChoices: [...preset.keyChoices],
        lockedRules: [],
        visualDirection: {
          palette: [...preset.palette],
          camera: preset.cameraNote,
          readabilityHierarchy: [...preset.readabilityHierarchy],
          uiSafeZones: preset.uiSafeZones,
          referenceAssetHashes: [],
        },
        audioDirection: {
          mood: preset.audioMood,
          eventCues: [...preset.audioEventCues],
        },
        accessibility: {
          reducedMotionDefault: false,
          reducedFlashDefault: false,
        },
        archetypeId: preset.archetypeId,
        signatureMoment: preset.signatureMoment,
        directorSpec: {
          ...plan.compactDirectorSpec,
          assetPlan: localAssetPlan,
        },
        experienceProbe: preset.experienceProbe,
        regressionProbes: [...preset.regressionProbes],
        assetPlan: localAssetPlan,
        productionStage: "vertical-slice",
      });
      await writeFile(designPath, `${JSON.stringify(stampedDesign, null, 2)}\n`, "utf8");

      // 4. Populate schema-validated `src/editable-document.json` for the matched preset.
      const editableDocPath = path.join(scaffoldTmp, "src/editable-document.json");
      const stampedEditableDoc = PersistedEditableDocumentSchema.parse(preset.editableDocument);
      await writeFile(editableDocPath, `${JSON.stringify(stampedEditableDoc, null, 2)}\n`, "utf8");

      // 4b. Emit the validated plan's compact `src/art-recipe.json` runtime binding inside private scaffold.
      await writeFile(
        path.join(scaffoldTmp, "src/art-recipe.json"),
        `${JSON.stringify(plan.runtimeArtBinding, null, 2)}\n`,
        "utf8",
      );

      // 5. Schema-verify `src/config.json` and `src/assets.manifest.json` inside private scaffold before promotion.
      const configPath = path.join(scaffoldTmp, "src/config.json");
      const validatedConfig = GameConfigSchema.parse(JSON.parse(await readFile(configPath, "utf8")));
      validatedConfig.playtestMode = "generic-interactive";
      await writeFile(configPath, `${JSON.stringify(validatedConfig, null, 2)}\n`, "utf8");

      const assetsManifestPath = path.join(scaffoldTmp, "src/assets.manifest.json");
      const validatedManifest = AssetsManifestSchema.parse(JSON.parse(await readFile(assetsManifestPath, "utf8")));
      await writeFile(assetsManifestPath, `${JSON.stringify(validatedManifest, null, 2)}\n`, "utf8");
    }

    if (resolvedSkeletonId === "blank") {
      if (prompt) {
        const designPath = path.join(scaffoldTmp, "design-constraints.json");
        const design = DesignConstraintsSchema.parse(JSON.parse(await readFile(designPath, "utf8")));
        design.creatorRequest = prompt;
        design.coreFantasy = prompt;
        if (params.preparedOriginal) {
          design.firstPlayablePrompt = params.preparedOriginal.expandedPrompt;
          if (direction) {
            design.directorSpec = direction.directorSpec;
            design.coreLoop = direction.playerAction + " → " + direction.outcome;
          }
        }
        await writeFile(designPath, JSON.stringify(DesignConstraintsSchema.parse(design), null, 2) + "\n");
      }
      const configPath = path.join(scaffoldTmp, "src/config.json");
      const config = GameConfigSchema.parse(JSON.parse(await readFile(configPath, "utf8")));
      config.playtestMode = "generic-interactive";
      await writeFile(configPath, JSON.stringify(config, null, 2) + "\n");
      if (engine.id === "three-3d") {
        const explicitArtPreference = prompt ? readArtRecipePromptPreference(prompt) : undefined;
        const presetFamily = params.lookPreset === "unbound-neon" ? "atmospheric-twilight-noir"
          : params.lookPreset === "pixel-diorama-3d" ? "tactile-clockwork-diorama"
          : undefined;
        const selectedFamily = explicitArtPreference?.family ?? presetFamily;
        const resolvedArtRecipe = selectedFamily ? ART_RECIPE_PRESETS[selectedFamily]
          : resolveArtRecipeForPrompt(policyCue ?? (visualDirection ? "" : (prompt ?? "")), visualDirection);
        const runtimeArtBinding = projectArtRecipeToRuntimeBinding(resolvedArtRecipe);

        let boundLookSpec = buildBoundThreeLookSpec({
          ...(policyCue ? { prompt: policyCue } : {}),
          ...(visualDirection ? { artDirectionHint: visualDirection } : {}),
          ...(binding.lookPreset ? { lookPreset: binding.lookPreset } : {}),
          ...(binding.worldTheme ? { worldTheme: binding.worldTheme } : {}),
          ...(binding.sceneAuditPolicy ? { sceneAuditPolicy: binding.sceneAuditPolicy } : {}),
        });
        if (explicitArtPreference && !params.lookPreset && !params.preparedOriginal) {
          const recipeLook = projectArtRecipeToBoundThreeLookSpec(resolvedArtRecipe);
          const { setting, cameraStyle } = boundLookSpec;
          boundLookSpec = { ...recipeLook, setting, ...(cameraStyle ? { cameraStyle } : {}) };
          binding.lookPreset = recipeLook.presetId;
          binding.worldTheme = resolvedArtRecipe.worldTheme;
          const policy = binding.sceneAuditPolicy;
          if (policy) {
            const { artMedium: _inferredMedium, briefFidelity, ...gameplayPolicy } = policy;
            binding.sceneAuditPolicy = {
              ...gameplayPolicy,
              lighting: recipeLook.lighting,
              worldTheme: resolvedArtRecipe.worldTheme,
              ...(recipeLook.artMedium ? { artMedium: recipeLook.artMedium } : {}),
              ...(briefFidelity ? { briefFidelity: { ...briefFidelity, worldTheme: resolvedArtRecipe.worldTheme } } : {}),
            };
          }
        }
        await writeFile(
          path.join(scaffoldTmp, "src/look-spec.json"),
          `${JSON.stringify(boundLookSpec, null, 2)}\n`,
          "utf8",
        );
        await writeFile(
          path.join(scaffoldTmp, "src/art-recipe.json"),
          `${JSON.stringify(runtimeArtBinding, null, 2)}\n`,
          "utf8",
        );
      }
    }

    const prePromoteEntries = (await readdir(workspaceDir)).filter(
      (e) => e !== ".DS_Store" && e !== META_DIR_NAME,
    );
    if (prePromoteEntries.length > 0) {
      throw new Error(
        `Directory "${workspaceDir}" is not empty (${prePromoteEntries.length} existing entry/entries); refusing to overwrite`,
      );
    }

    await promoteScaffoldExclusively(scaffoldTmp, workspaceDir);
    await rm(scaffoldTmp, { recursive: true, force: true });
    const project: ProjectMeta = {
      projectId: `pm-${randomUUID().slice(0, 8)}`,
      name: params.name,
      engineId: engine.id,
      skeletonId: resolvedSkeletonId,
      ...(params.preparedOriginal ? { preparedOriginal: true } : {}),
      ...(binding.archetypeId ? { archetypeId: binding.archetypeId } : {}),
      ...(binding.lookPreset ? { lookPreset: binding.lookPreset } : {}),
      ...(binding.worldTheme ? { worldTheme: binding.worldTheme } : {}),
      ...(binding.sceneAuditPolicy ? { sceneAuditPolicy: binding.sceneAuditPolicy } : {}),
      servingProfile: "standard-static",
      createdAt: new Date().toISOString(),
    };

    // Initialize SQLite ledger + baseline snapshot UNDER maintenance lease BEFORE publishing `.pressmake/project.json`
    // so no concurrent process can open or run CAS GC on the project prior to baseline registration!
    const canonicalWorkspaceDir = await realpath(workspaceDir);
    assertLocalNonNetworkRoot(canonicalWorkspaceDir);
    const canonicalMetaDir = path.join(canonicalWorkspaceDir, META_DIR_NAME);
    const ledger = new LocalLedger(path.join(canonicalMetaDir, "ledger.sqlite"));
    const store = new LocalCasStore(path.join(canonicalMetaDir, "cas"));
    try {
      await store.init();
      const policy = {
        profile: engine.playtestProfile(project),
        expectedSuiteVersion: params.playtestSuiteVersion,
      };
      ledger.createProject(project, policy);
      const initLease = ledger.acquireMaintenanceLease(project.projectId, `maint-init-${randomUUID()}`);
      try {
        const snap = await store.snapshotSource(workspaceDir);
        ledger.setProjectBaseline(
          project.projectId,
          snap.sourceRev,
          makeInitialEmptySessionSnapshot(),
        );
      } finally {
        ledger.releaseMaintenanceLease(project.projectId, initLease.leaseId);
      }
    } finally {
      ledger.close();
    }

    // Publish `.pressmake/project.json` LAST as the atomic readiness marker!
    const projectJsonPath = path.join(canonicalMetaDir, PROJECT_JSON);
    const fh = await open(
      projectJsonPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o644,
    );
    try {
      await fh.writeFile(`${JSON.stringify(project, null, 2)}\n`, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }

    return { project, workspaceDir, canonicalWorkspaceDir };
  } catch (err) {
    for (let i = createdFiles.length - 1; i >= 0; i--) {
      await unlink(createdFiles[i]!).catch(() => {});
    }
    for (let i = createdDirs.length - 1; i >= 0; i--) {
      await rmdir(createdDirs[i]!).catch(() => {});
    }
    await rm(metaDir, { recursive: true, force: true }).catch(() => {});
    if (createdWorkspaceDir) {
      await rmdir(workspaceDir).catch(() => {});
    }
    throw err;
  }
}

export interface DuplicateStudioProjectParams {
  sourceWorkspaceDir: string;
  targetDir: string;
  newName: string;
  playtestSuiteVersion: string;
  engineOptions?: Phaser2DEngineOptions;
  enginesOptions?: StudioEnginesOptions;
  driveHelperPath?: string;
}

/** Rewrite only the Godot application name, keeping other sections and line endings intact. */
function withGodotApplicationName(config: string, name: string): string {
  const newline = config.includes("\r\n") ? "\r\n" : "\n";
  const setting = `config/name=${JSON.stringify(name)}`;
  const sections = [...config.matchAll(/^[ \t]*\[([^\]\r\n]+)\][ \t]*(?:;[^\r\n]*)?(?:\r?\n|$)/gm)];
  const application = sections.findIndex((section) => section[1] === "application");
  if (application === -1) {
    return `${config}${config.endsWith("\n") ? "" : newline}${newline}[application]${newline}${setting}${newline}`;
  }
  const section = sections[application]!;
  const start = section.index! + section[0].length;
  const end = sections[application + 1]?.index ?? config.length;
  const body = config.slice(start, end);
  const key = /^[ \t]*config\/name[ \t]*=[^\r\n]*/gm;
  const updated = key.test(body)
    ? body.replace(key, () => setting)
    : `${section[0].endsWith("\n") ? "" : newline}${setting}${newline}${body}`;
  return config.slice(0, start) + updated + config.slice(end);
}

async function assertCloneFileSet(staged: string, target: string, root = true): Promise<void> {
  const entries = await readdir(staged, { withFileTypes: true });
  const published = new Map((await readdir(target, { withFileTypes: true }))
    .filter((entry) => !root || entry.name !== META_DIR_NAME)
    .map((entry) => [entry.name, entry]));
  if (published.size !== entries.length) throw new Error("Duplicate target file set changed during publication");
  for (const entry of entries) {
    const actual = published.get(entry.name);
    if (entry.isDirectory() && actual?.isDirectory()) {
      await assertCloneFileSet(path.join(staged, entry.name), path.join(target, entry.name), false);
    } else if (!entry.isFile() || !actual?.isFile()) {
      throw new Error(`Duplicate target file set changed at "${entry.name}"`);
    }
  }
}

/** Duplicate the latest sealed source into an independently initialized project. */
export async function duplicateStudioProject(
  params: DuplicateStudioProjectParams,
): Promise<{ project: ProjectMeta; workspaceDir: string; canonicalWorkspaceDir: string; sourceRev: string }> {
  const driveOptions = params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : undefined;
  const sourceDir = await assertLocalNonNetworkRootAsync(params.sourceWorkspaceDir, driveOptions);
  await assertNoSymlinkPath(sourceDir, { leaf: "directory" });
  const canonicalSourceDir = await realpath(sourceDir);
  const srcMetaDir = path.join(canonicalSourceDir, META_DIR_NAME);
  const srcProjFile = path.join(srcMetaDir, PROJECT_JSON);
  const srcLedgerPath = path.join(srcMetaDir, "ledger.sqlite");
  const srcCasPath = path.join(srcMetaDir, "cas");
  await assertNoSymlinkPath(srcProjFile, { leaf: "file" });
  const srcProject = ProjectMetaFileSchema.parse(JSON.parse(await readFile(srcProjFile, "utf8")));
  await assertNoSymlinkPath(srcLedgerPath, { leaf: "file" });
  if ((await lstat(srcLedgerPath)).size < 100) throw new Error("Source project ledger.sqlite is empty or truncated");
  await assertNoSymlinkPath(srcCasPath, { leaf: "directory" });

  const targetDir = await assertLocalNonNetworkRootAsync(params.targetDir, driveOptions);
  await assertNoSymlinkPath(targetDir, { leaf: "directory", allowMissing: true });
  const tail: string[] = [];
  let existingParent = targetDir;
  let plannedTarget: string;
  while (true) {
    try {
      plannedTarget = path.join(await realpath(existingParent), ...tail);
      break;
    } catch (err) {
      const parent = path.dirname(existingParent);
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || parent === existingParent) throw err;
      tail.unshift(path.basename(existingParent));
      existingParent = parent;
    }
  }
  const cmpSrc = process.platform === "win32" ? canonicalSourceDir.toLowerCase() : canonicalSourceDir;
  const cmpDst = process.platform === "win32" ? plannedTarget.toLowerCase() : plannedTarget;
  if (!isOutsideRoot(path.relative(cmpSrc, cmpDst)) || !isOutsideRoot(path.relative(cmpDst, cmpSrc))) {
    throw new Error("Duplicate target directory cannot be the same as, inside, or an ancestor of the source project directory");
  }

  let createdTargetDir = false;
  let claimedMetadata = false;
  const targetMetaDir = path.join(plannedTarget, META_DIR_NAME);
  const createdFiles: string[] = [];
  const createdDirs: string[] = [];

  async function promoteCloneExclusively(src: string, dst: string): Promise<void> {
    for (const entry of await readdir(src, { withFileTypes: true })) {
      const from = path.join(src, entry.name);
      const to = path.join(dst, entry.name);
      if (entry.isDirectory()) {
        await mkdir(to);
        createdDirs.push(to);
        await promoteCloneExclusively(from, to);
      } else if (entry.isFile()) {
        await copyFile(from, to, fsConstants.COPYFILE_EXCL);
        createdFiles.push(to);
      } else {
        throw new Error(`Unexpected entry in staged clone: ${from}`);
      }
    }
  }

  try {
    try {
      if ((await readdir(plannedTarget)).length > 0) {
        throw new Error(`Duplicate target directory "${targetDir}" is not empty`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      await mkdir(path.dirname(plannedTarget), { recursive: true });
      await mkdir(plannedTarget);
      createdTargetDir = true;
    }
    await assertNoSymlinkPath(plannedTarget, { leaf: "directory" });
    await mkdir(targetMetaDir, { mode: 0o700 });
    claimedMetadata = true;
    const cloneTmp = await mkdtemp(path.join(targetMetaDir, ".clone-"));

    // Hold the source lease while materializing the sealed revision so GC cannot retire it.
    const srcStore = new LocalCasStore(srcCasPath);
    const srcLedger = new LocalLedger(srcLedgerPath);
    let clonedSourceRev: string;
    let authoritativeSrcProject: ProjectMeta = srcProject;
    let srcPolicy: { profile: PlaytestProfile; expectedSuiteVersion: string } | null = null;
    try {
      const srcLease = srcLedger.acquireMaintenanceLease(srcProject.projectId, `maint-dup-${randomUUID()}`);
      try {
        const srcRow = srcLedger.getProject(srcProject.projectId);
        if (srcRow) {
          const { pointers: _srcPointers, ...ledgerMeta } = srcRow;
          authoritativeSrcProject = {
            ...srcProject,
            ...ledgerMeta,
          };
        }
        srcPolicy = srcLedger.getProjectPolicy(srcProject.projectId);
        const sync = srcLedger.getProjectSyncState(srcProject.projectId);
        if (!sync) throw new Error("Source project sync state missing from ledger");
        const chosenRev = sync.previewRev === null
          ? sync.baselineSourceRev
          : srcLedger.getRevision(srcProject.projectId, sync.previewRev)?.sourceRev;
        if (!chosenRev) throw new Error("Source project has no sealed CAS source snapshot to duplicate");
        clonedSourceRev = chosenRev;
        await srcStore.restoreSource(clonedSourceRev, cloneTmp);
      } finally {
        srcLedger.releaseMaintenanceLease(srcProject.projectId, srcLease.leaseId);
      }
    } finally {
      srcLedger.close();
    }

    const newProject: ProjectMeta = {
      ...authoritativeSrcProject,
      ...(srcPolicy?.profile.archetypeId ? { archetypeId: srcPolicy.profile.archetypeId } : {}),
      ...(srcPolicy?.profile.lookPreset ? { lookPreset: srcPolicy.profile.lookPreset } : {}),
      ...(srcPolicy?.profile.worldTheme ? { worldTheme: srcPolicy.profile.worldTheme } : {}),
      ...(srcPolicy?.profile.sceneAuditPolicy ? { sceneAuditPolicy: srcPolicy.profile.sceneAuditPolicy } : {}),
      projectId: `pm-${randomUUID().slice(0, 8)}`,
      name: params.newName.trim(),
      createdAt: new Date().toISOString(),
    };
    const engine = createStudioEngineAdapter(newProject.engineId, {
      ...(params.engineOptions ? { engineOptions: params.engineOptions } : {}),
      ...(params.enginesOptions ? { enginesOptions: params.enginesOptions } : {}),
    });
    const store = new LocalCasStore(path.join(targetMetaDir, "cas"));
    await store.verifyWorkspaceMatchesSourceRev(cloneTmp, clonedSourceRev);
    if (newProject.engineId === "godot-4") {
      const godotFile = path.join(cloneTmp, "project.godot");
      const config = await readFile(godotFile, "utf8");
      await writeFile(godotFile, withGodotApplicationName(config, newProject.name), "utf8");
    }

    // Snapshot the private tree so any external file in the target can never enter the new baseline.
    await store.init();
    const ledger = new LocalLedger(path.join(targetMetaDir, "ledger.sqlite"));
    let newSourceRev: string;
    try {
      ledger.createProject(newProject, {
        profile: srcPolicy?.profile ?? engine.playtestProfile(newProject),
        expectedSuiteVersion: srcPolicy?.expectedSuiteVersion ?? params.playtestSuiteVersion,
      });
      const initLease = ledger.acquireMaintenanceLease(newProject.projectId, `maint-dup-init-${randomUUID()}`);
      try {
        ({ sourceRev: newSourceRev } = await store.snapshotSource(cloneTmp));
        if (newProject.engineId !== "godot-4" && newSourceRev !== clonedSourceRev) {
          throw new Error("Staged clone differs from the sealed source");
        }
        ledger.setProjectBaseline(newProject.projectId, newSourceRev, makeInitialEmptySessionSnapshot());
      } finally {
        ledger.releaseMaintenanceLease(newProject.projectId, initLease.leaseId);
      }
    } finally {
      ledger.close();
    }

    const markerTmp = path.join(targetMetaDir, `.project-${randomUUID()}.tmp`);
    const marker = await open(markerTmp, "wx", 0o644);
    try {
      await marker.writeFile(`${JSON.stringify(newProject, null, 2)}\n`, "utf8");
      await marker.sync();
    } finally {
      await marker.close();
    }

    if ((await readdir(plannedTarget)).some((entry) => entry !== META_DIR_NAME)) {
      throw new Error(`Duplicate target directory "${targetDir}" became non-empty`);
    }
    await assertNoSymlinkPath(targetMetaDir, { leaf: "directory" });
    await promoteCloneExclusively(cloneTmp, plannedTarget);
    await store.verifyWorkspaceMatchesSourceRev(plannedTarget, newSourceRev);
    await assertCloneFileSet(cloneTmp, plannedTarget);
    await renameWithWindowsRetry(markerTmp, path.join(targetMetaDir, PROJECT_JSON));
    await rm(cloneTmp, { recursive: true }).catch(() => {});

    return { project: newProject, workspaceDir: targetDir, canonicalWorkspaceDir: plannedTarget, sourceRev: newSourceRev };
  } catch (err) {
    for (const file of createdFiles.reverse()) await unlink(file).catch(() => {});
    for (const dir of createdDirs.reverse()) await rmdir(dir).catch(() => {});
    if (claimedMetadata) await rm(targetMetaDir, { recursive: true, force: true }).catch(() => {});
    if (createdTargetDir) await rmdir(plannedTarget).catch(() => {});
    throw err;
  }
}

export interface OpenedStudioProject {
  workspaceDir: string;
  canonicalWorkspaceDir: string;
  metaDir: string;
  project: ProjectMeta;
  ledger: LocalLedger;
  store: LocalCasStore;
  engine: EngineAdapter;
  busyByOtherProcess: boolean;
  needsRepair: boolean;
  repairReason?: string;
  workspaceBackupDir?: string;
}

/**
 * Opens an existing Press Make project (including existing Stage 1 CLI projects!),
 * preserving its DB-bound PlaytestPolicy, running dead-writer crash recovery, detecting
 * live external writers (e.g. concurrent CLI), and verifying committed CAS objects on disk.
 */
export async function openStudioProject(params: {
  projectDir: string;
  playtest: PlaytestExecutor;
  engineOptions?: Phaser2DEngineOptions;
  enginesOptions?: StudioEnginesOptions;
  driveHelperPath?: string;
}): Promise<OpenedStudioProject> {
  const workspaceDir = await assertLocalNonNetworkRootAsync(params.projectDir, {
    ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
  });
  await assertNoSymlinkPath(workspaceDir, { leaf: "directory" });

  const canonicalWorkspaceDir = await realpath(workspaceDir);
  assertLocalNonNetworkRoot(canonicalWorkspaceDir);
  const metaDir = path.join(canonicalWorkspaceDir, META_DIR_NAME);
  const projectJson = path.join(metaDir, PROJECT_JSON);
  await assertNoSymlinkPath(projectJson, { leaf: "file" });
  const raw = await readFile(projectJson, "utf8");
  const project: ProjectMeta = ProjectMetaFileSchema.parse(JSON.parse(raw));

  const ledger = new LocalLedger(path.join(metaDir, "ledger.sqlite"));
  try {
    const store = new LocalCasStore(path.join(metaDir, "cas"));
    await store.init();

    const engine = createStudioEngineAdapter(project.engineId, {
      ...(params.engineOptions ? { engineOptions: params.engineOptions } : {}),
      ...(params.enginesOptions ? { enginesOptions: params.enginesOptions } : {}),
    });

    let busyByOtherProcess = false;
    let workspaceBackupDir: string | undefined;
    const syncBefore = ledger.getProjectSyncState(project.projectId);
    if (syncBefore) {
      if (
        syncBefore.activeAttemptId !== null &&
        syncBefore.activeOwnerPid !== null &&
        syncBefore.activeOwnerPid !== process.pid &&
        isProcessAlive(syncBefore.activeOwnerPid)
      ) {
        busyByOtherProcess = true;
      } else if (
        syncBefore.activeAttemptId !== null ||
        syncBefore.pendingSyncSourceRev !== null ||
        syncBefore.syncedCasVersion < syncBefore.casVersion
      ) {
        const existingSnap =
          syncBefore.previewRev !== null
            ? (ledger.getSessionSnapshot(project.projectId, syncBefore.previewRev) ?? undefined)
            : undefined;
        const recoveryOrch = new TurnOrchestrator({
          project,
          workspaceDir: canonicalWorkspaceDir,
          ledger,
          store,
          engine,
          session: createDeterministicStudioSession(existingSnap),
          playtest: params.playtest,
          deferPolicyRegistration: true,
        });
        ({ workspaceBackupDir } = await recoveryOrch.recoverAfterProcessRestart({ preserveDisplacedWorkspace: true }));
      }
    }

    let effectiveProject: ProjectMeta = project;
    let needsRepair = false;
    let repairReason: string | undefined;
    const acquireMaintenance = () => {
      if (busyByOtherProcess) return null;
      try {
        return ledger.acquireMaintenanceLease(project.projectId);
      } catch (err) {
        if (!(err instanceof LedgerConflictError)) throw err;
        busyByOtherProcess = true;
        return null;
      }
    };
    const projRow = ledger.getProject(project.projectId);
    if (!projRow) {
      needsRepair = true;
      repairReason = `Project record "${project.projectId}" missing from ledger.sqlite`;
    } else {
      if (projRow.name && projRow.name !== project.name) {
        effectiveProject = { ...effectiveProject, name: projRow.name };
      }
      if (projRow.archetypeId && projRow.archetypeId !== effectiveProject.archetypeId) {
        effectiveProject = { ...effectiveProject, archetypeId: projRow.archetypeId };
      }
      if (projRow.lookPreset && projRow.lookPreset !== effectiveProject.lookPreset) {
        effectiveProject = { ...effectiveProject, lookPreset: projRow.lookPreset };
      }
      if (projRow.worldTheme && projRow.worldTheme !== effectiveProject.worldTheme) {
        effectiveProject = { ...effectiveProject, worldTheme: projRow.worldTheme };
      }
      if (
        projRow.sceneAuditPolicy &&
        JSON.stringify(projRow.sceneAuditPolicy) !== JSON.stringify(effectiveProject.sceneAuditPolicy ?? null)
      ) {
        effectiveProject = { ...effectiveProject, sceneAuditPolicy: projRow.sceneAuditPolicy };
      }
      const projectMetaDiffers =
        effectiveProject.name !== project.name ||
        effectiveProject.archetypeId !== project.archetypeId ||
        effectiveProject.lookPreset !== project.lookPreset ||
        effectiveProject.worldTheme !== project.worldTheme ||
        JSON.stringify(effectiveProject.sceneAuditPolicy ?? null) !== JSON.stringify(project.sceneAuditPolicy ?? null);
      const strictPolicy = project.engineId === "godot-4" ? {
        profile: engine.playtestProfile(effectiveProject),
        expectedSuiteVersion: params.playtest.suiteVersion,
      } : null;
      const existingPolicy = strictPolicy && ledger.getProjectPolicy(project.projectId);
      if (
        projectMetaDiffers ||
        (existingPolicy && strictPolicy && isMonotonicGodotUpgrade(existingPolicy, strictPolicy))
      ) {
        const lease = acquireMaintenance();
        if (lease) {
          try {
            const current = ledger.getProject(project.projectId)!;
            effectiveProject = {
              ...project,
              name: current.name,
              ...(current.archetypeId ? { archetypeId: current.archetypeId } : {}),
              ...(current.lookPreset ? { lookPreset: current.lookPreset } : {}),
              ...(current.worldTheme ? { worldTheme: current.worldTheme } : {}),
              ...(current.sceneAuditPolicy ? { sceneAuditPolicy: current.sceneAuditPolicy } : {}),
            };
            const needsDiskSync =
              effectiveProject.name !== project.name ||
              effectiveProject.archetypeId !== project.archetypeId ||
              effectiveProject.lookPreset !== project.lookPreset ||
              effectiveProject.worldTheme !== project.worldTheme ||
              JSON.stringify(effectiveProject.sceneAuditPolicy ?? null) !== JSON.stringify(project.sceneAuditPolicy ?? null);
            if (needsDiskSync) {
              const tmpMeta = `${projectJson}.sync-${randomUUID()}`;
              await writeFile(tmpMeta, `${JSON.stringify(effectiveProject, null, 2)}\n`, "utf8")
                .then(() => rename(tmpMeta, projectJson))
                .catch(() => rm(tmpMeta, { force: true }).catch(() => {}));
            }
            const latestPolicy = strictPolicy && ledger.getProjectPolicy(project.projectId);
            if (latestPolicy && strictPolicy && isMonotonicGodotUpgrade(latestPolicy, strictPolicy)) {
              // A committed project's source is prepared only on the next isolated candidate.
              let baselineSourceRev: string | undefined;
              if (current.pointers.previewRev === null) {
                await upgradeLegacyGodotBridgeIfNeeded(
                  canonicalWorkspaceDir,
                  params.enginesOptions?.godot?.templatesDir,
                );
                await ensureWebExportPreset(canonicalWorkspaceDir);
                ({ sourceRev: baselineSourceRev } = await store.snapshotSource(canonicalWorkspaceDir));
              }
              ledger.upgradeLegacyGodotPolicy({
                projectId: project.projectId,
                policy: strictPolicy,
                lease,
                ...(baselineSourceRev ? { baselineSourceRev } : {}),
              });
            }
          } finally {
            ledger.releaseMaintenanceLease(project.projectId, lease.leaseId);
          }
        }
      }

      const previewRev = ledger.getProject(project.projectId)!.pointers.previewRev;
      if (previewRev !== null) {
        const rev = ledger.getRevision(effectiveProject.projectId, previewRev);
        if (!rev) {
          needsRepair = true;
          repairReason = `Committed preview revision v${previewRev} missing from ledger`;
        } else {
          try {
            await store.verifySealedSource(rev.sourceRev);
            if (await store.hasCachedArtifact(rev.artifactDigestHex)) {
              try {
                await store.verifySealedArtifact(rev.artifactDigestHex);
              } catch {
                const lease = acquireMaintenance();
                if (lease) {
                  try {
                    // A competing repair or GC may have finished before the lease was acquired.
                    if (await store.hasCachedArtifact(rev.artifactDigestHex)) {
                      try {
                        await store.verifySealedArtifact(rev.artifactDigestHex);
                      } catch {
                        await store.repairSealedArtifactFromBlobs(rev.artifactDigestHex);
                      }
                    }
                  } finally {
                    ledger.releaseMaintenanceLease(project.projectId, lease.leaseId);
                  }
                }
              }
            }
          } catch (err) {
            needsRepair = true;
            repairReason = `Committed revision v${rev.revision} CAS object missing or corrupted: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
      }
    }

    return {
      workspaceDir: canonicalWorkspaceDir,
      canonicalWorkspaceDir,
      metaDir,
      project: effectiveProject,
      ledger,
      store,
      engine,
      busyByOtherProcess,
      needsRepair,
      ...(repairReason ? { repairReason } : {}),
      ...(workspaceBackupDir ? { workspaceBackupDir } : {}),
    };
  } catch (err) {
    try {
      ledger.close();
    } catch {
      // ignore close error on failure path
    }
    throw err;
  }
}

export async function readWorkspaceMetadataFiles(workspaceDir: string): Promise<{
  config: GameConfig | null;
  constraints: DesignConstraints | null;
  assetsManifest: AssetsManifest | null;
}> {
  const tryParse = async <T>(rel: string, parse: (v: unknown) => T): Promise<T | null> => {
    try {
      const file = path.join(workspaceDir, rel);
      await assertNoSymlinkPath(file, { leaf: "file" });
      const raw = await readFile(file, "utf8");
      return parse(JSON.parse(raw));
    } catch {
      return null;
    }
  };
  const [config, constraints, assetsManifest] = await Promise.all([
    tryParse("src/config.json", (v) => GameConfigSchema.parse(v)),
    tryParse("design-constraints.json", (v) => DesignConstraintsSchema.parse(v)),
    tryParse("src/assets.manifest.json", (v) => AssetsManifestSchema.parse(v)),
  ]);
  return { config, constraints, assetsManifest };
}
