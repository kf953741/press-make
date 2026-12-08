import { isIPv4 } from "node:net";
import { renderSVG } from "uqr";
import {
  ReplayBookmarkSchema,
  type BuiltArtifact,
  type TargetDeviceProfileId,
} from "@pressmake/protocol";
import {
  createRuntimeSession,
  type RuntimeAssetSlotEntry,
  type RuntimeDeclaredParameterSpec,
  type RuntimeEntityDocumentEntry,
  type RuntimeGameDocument,
  type RuntimeReplayBookmark,
  type RuntimeSession,
} from "@pressmake/three-runtime/runtime-session";

type RuntimeEditablePropValue = RuntimeDeclaredParameterSpec["defaultValue"];
import type { OpenProjectSession } from "../host/types.js";
import type { LanPreviewSessionInfo } from "../rpc.js";
import type { CreatorSession } from "../session/creator-session.js";
import {
  startLanFeedbackServer,
  type LanFeedbackServerHandle,
} from "./lan-feedback-server.js";
import type { StatefulShareFeedbackService } from "./stateful-share-feedback.js";

export interface StartHostLanFeedbackPreviewInput {
  readonly ctx: OpenProjectSession;
  readonly artifact: BuiltArtifact;
  readonly targetRevNum: number | null;
  readonly seed: number;
  readonly sceneId: string;
  readonly defaultProfileSceneId: string;
  readonly lanIps: readonly string[];
  readonly creatorSession: CreatorSession | null;
  readonly feedbackService: StatefulShareFeedbackService;
  readonly ttlMs?: number;
  readonly targetDeviceProfile?: TargetDeviceProfileId;
}

export interface HostLanFeedbackPreviewContext {
  readonly handle: LanFeedbackServerHandle;
  readonly info: LanPreviewSessionInfo;
  readonly runtimeSession: RuntimeSession;
  readonly baseBookmarkId: string;
  readonly allowedSceneIds: readonly string[];
  readonly defaultEntityId?: string;
}

async function readSealedJson(
  ctx: OpenProjectSession,
  sourceRev: string | null,
  relPath: string,
): Promise<Record<string, unknown> | null> {
  if (!sourceRev) return null;
  const raw = await ctx.store.readSourceFile(sourceRev, relPath);
  if (!raw) return null;
  const parsed: unknown = JSON.parse(raw);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>) : null;
}

function isEditablePropValue(value: unknown): value is RuntimeEditablePropValue {
  if (typeof value === "number") return Number.isFinite(value);
  return typeof value === "boolean" || typeof value === "string";
}

function extractEntities(raw: unknown): RuntimeEntityDocumentEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: RuntimeEntityDocumentEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const entityId = typeof rec.entityId === "string" ? rec.entityId.trim() : "";
    if (!entityId) continue;
    const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : entityId;
    const kind = typeof rec.kind === "string" && rec.kind.trim() ? rec.kind.trim() : "entity";
    const sceneId = typeof rec.sceneId === "string" && rec.sceneId.trim() ? rec.sceneId.trim() : undefined;
    const parentId = typeof rec.parentId === "string" && rec.parentId.trim() ? rec.parentId.trim() : undefined;
    const assetSlotId =
      typeof rec.assetSlotId === "string" && rec.assetSlotId.trim() ? rec.assetSlotId.trim() : undefined;
    const tuningKeys = Array.isArray(rec.tuningKeys)
      ? rec.tuningKeys.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
      : undefined;
    const aliases = Array.isArray(rec.aliases)
      ? rec.aliases.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
      : undefined;
    const propsRaw =
      rec.props && typeof rec.props === "object" && !Array.isArray(rec.props)
        ? (rec.props as Record<string, unknown>)
        : null;
    let props: Record<string, RuntimeEditablePropValue> | undefined;
    if (propsRaw) {
      const collected: Record<string, RuntimeEditablePropValue> = {};
      for (const [k, v] of Object.entries(propsRaw)) {
        if (isEditablePropValue(v)) collected[k] = v;
      }
      if (Object.keys(collected).length > 0) props = collected;
    }
    out.push({
      entityId,
      label,
      kind,
      ...(sceneId ? { sceneId } : {}),
      ...(parentId ? { parentId } : {}),
      ...(assetSlotId ? { assetSlotId } : {}),
      ...(tuningKeys && tuningKeys.length > 0 ? { tuningKeys } : {}),
      ...(aliases && aliases.length > 0 ? { aliases } : {}),
      ...(props && Object.keys(props).length > 0 ? { props } : {}),
    });
  }
  return out;
}

function extractAssetSlots(
  editableSlots: unknown,
  manifestSlots: unknown,
): RuntimeAssetSlotEntry[] {
  const source = Array.isArray(editableSlots) && editableSlots.length > 0
    ? editableSlots
    : Array.isArray(manifestSlots)
      ? manifestSlots
      : [];
  const out: RuntimeAssetSlotEntry[] = [];
  for (const item of source) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const slotId = typeof rec.slotId === "string" ? rec.slotId.trim() : "";
    const adoptedPath = typeof rec.adoptedPath === "string" ? rec.adoptedPath.trim() : "";
    const adoptedHash = typeof rec.adoptedHash === "string" ? rec.adoptedHash.trim() : "";
    if (!slotId || !adoptedPath || !adoptedHash) continue;
    out.push({
      slotId,
      kind: typeof rec.kind === "string" && rec.kind.trim() ? rec.kind.trim() : "texture",
      label: typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : slotId,
      adoptedPath,
      adoptedHash,
    });
  }
  return out;
}

function extractParamValues(
  editableDoc: Record<string, unknown> | null,
  configDoc: Record<string, unknown> | null,
): Record<string, RuntimeEditablePropValue> {
  const out: Record<string, RuntimeEditablePropValue> = {};
  const configValues =
    configDoc?.values && typeof configDoc.values === "object" && !Array.isArray(configDoc.values)
      ? (configDoc.values as Record<string, unknown>)
      : null;
  if (configValues) {
    for (const [k, v] of Object.entries(configValues)) {
      if (isEditablePropValue(v)) out[k] = v;
    }
  }
  const editableValues =
    editableDoc?.paramValues && typeof editableDoc.paramValues === "object" && !Array.isArray(editableDoc.paramValues)
      ? (editableDoc.paramValues as Record<string, unknown>)
      : null;
  if (editableValues) {
    for (const [k, v] of Object.entries(editableValues)) {
      if (isEditablePropValue(v)) out[k] = v;
    }
  }
  return out;
}

function extractDeclaredParameters(
  editableDoc: Record<string, unknown> | null,
  configDoc: Record<string, unknown> | null,
  paramValues: Readonly<Record<string, RuntimeEditablePropValue>>,
): RuntimeDeclaredParameterSpec[] {
  const byKey = new Map<string, RuntimeDeclaredParameterSpec>();
  if (Array.isArray(editableDoc?.parameters)) {
    for (const item of editableDoc.parameters) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const key = typeof rec.key === "string" ? rec.key.trim() : "";
      const type = rec.type;
      if (!key || (type !== "number" && type !== "boolean" && type !== "string" && type !== "color")) continue;
      if (!isEditablePropValue(rec.defaultValue)) continue;
      byKey.set(key, {
        key,
        label: typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : key,
        ownerComponent:
          typeof rec.ownerComponent === "string" && rec.ownerComponent.trim() ? rec.ownerComponent.trim() : "config",
        type,
        defaultValue: rec.defaultValue,
        dependencyDomains: Array.isArray(rec.dependencyDomains)
          ? (rec.dependencyDomains.filter((d): d is string => typeof d === "string") as RuntimeDeclaredParameterSpec["dependencyDomains"])
          : ["simulation"],
        ...(typeof rec.min === "number" && Number.isFinite(rec.min) ? { min: rec.min } : {}),
        ...(typeof rec.max === "number" && Number.isFinite(rec.max) ? { max: rec.max } : {}),
        ...(typeof rec.step === "number" && Number.isFinite(rec.step) ? { step: rec.step } : {}),
      });
    }
  }
  if (Array.isArray(configDoc?.specs)) {
    for (const item of configDoc.specs) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const key = typeof rec.key === "string" ? rec.key.trim() : "";
      if (!key || byKey.has(key)) continue;
      const val = paramValues[key];
      const rawType = rec.type;
      const type: RuntimeDeclaredParameterSpec["type"] =
        rawType === "number" || rawType === "boolean" || rawType === "string" || rawType === "color"
          ? rawType
          : typeof val === "boolean"
            ? "boolean"
            : typeof val === "string"
              ? "string"
              : "number";
      const defaultValue: RuntimeEditablePropValue =
        val !== undefined
          ? val
          : type === "boolean"
            ? false
            : type === "string" || type === "color"
              ? ""
              : typeof rec.min === "number" && Number.isFinite(rec.min)
                ? rec.min
                : 0;
      const min = typeof rec.min === "number" && Number.isFinite(rec.min) ? rec.min : undefined;
      const max = typeof rec.max === "number" && Number.isFinite(rec.max) ? rec.max : undefined;
      const step = typeof rec.step === "number" && Number.isFinite(rec.step) && rec.step > 0 ? rec.step : undefined;
      byKey.set(key, {
        key,
        label: typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : key,
        ownerComponent: "config",
        type,
        defaultValue,
        dependencyDomains: ["simulation"],
        ...(type === "number" && min !== undefined ? { min } : {}),
        ...(type === "number" && max !== undefined ? { max } : {}),
        ...(type === "number" && step !== undefined ? { step } : {}),
      });
    }
  }
  for (const [key, val] of Object.entries(paramValues)) {
    if (byKey.has(key)) continue;
    const type: RuntimeDeclaredParameterSpec["type"] =
      typeof val === "boolean" ? "boolean" : typeof val === "string" ? "string" : "number";
    byKey.set(key, {
      key,
      label: key,
      ownerComponent: "config",
      type,
      defaultValue: val,
      dependencyDomains: ["simulation"],
    });
  }
  return Array.from(byKey.values());
}

function extractBookmarks(raw: unknown): RuntimeReplayBookmark[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const parsed = ReplayBookmarkSchema.safeParse(item);
    return parsed.success ? [parsed.data as RuntimeReplayBookmark] : [];
  });
}

/**
 * Bridges `StudioHost.startLanPreview` directly to the hardened `startLanFeedbackServer`:
 * - Derives real `allowedSceneIds`, `defaultEntityId`, `RuntimeSession`, and `baseBookmarkId`
 *   from the sealed source revision's editable document/config (with safe legacy fallback).
 * - Binds the active share checkpoint to the matching `CreatorSession` checkpoint when present.
 * - Injects the non-blocking mobile feedback overlay and persists signed submissions atomically
 *   into the project's `StatefulShareFeedbackService` inbox.
 */
export async function startHostLanFeedbackPreview(
  input: StartHostLanFeedbackPreviewInput,
): Promise<HostLanFeedbackPreviewContext> {
  const lanIps = input.lanIps.filter((ip) => isIPv4(ip) && ip !== "0.0.0.0" &&
    !ip.startsWith("127.") && !ip.startsWith("169.254."));
  if (lanIps.length === 0) {
    throw new Error("LAN preview requires a non-loopback IPv4 network interface");
  }

  const rev =
    input.targetRevNum !== null
      ? input.ctx.ledger.getRevision(input.ctx.project.projectId, input.targetRevNum)
      : null;
  if (input.targetRevNum !== null && (!rev || rev.artifactDigestHex !== input.artifact.artifactDigestHex)) {
    throw new Error("The requested LAN revision does not match the sealed artifact");
  }
  const sourceRev = rev?.sourceRev ?? null;

  const [editableDoc, configDoc, assetsManifestDoc] = await Promise.all([
    readSealedJson(input.ctx, sourceRev, "src/editable-document.json"),
    readSealedJson(input.ctx, sourceRev, "src/config.json"),
    readSealedJson(input.ctx, sourceRev, "src/assets.manifest.json"),
  ]);

  const entities = extractEntities(editableDoc?.entities);
  const assetSlots = extractAssetSlots(editableDoc?.assetSlots, assetsManifestDoc?.slots);
  const paramValues = extractParamValues(editableDoc, configDoc);
  const parameters = extractDeclaredParameters(editableDoc, configDoc, paramValues);
  const savedBookmarks = extractBookmarks(editableDoc?.bookmarks);

  // The preview URL may carry a scene hint. Only sealed declarations authorize feedback scenes.
  const sceneCandidates = new Set<string>();
  const addScene = (candidate: unknown): void => {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      sceneCandidates.add(candidate.trim());
    }
  };
  addScene(input.defaultProfileSceneId);
  for (const entity of entities) addScene(entity.sceneId);
  if (Array.isArray(editableDoc?.sceneIds)) {
    for (const s of editableDoc.sceneIds) addScene(s);
  }
  if (Array.isArray(configDoc?.scenes)) {
    for (const s of configDoc.scenes) addScene(s);
  }
  const allowedSceneIds = Array.from(sceneCandidates).sort();
  const defaultSceneId = sceneCandidates.has(input.sceneId) ? input.sceneId : input.defaultProfileSceneId;

  const cameraEntityId =
    typeof editableDoc?.cameraEntityId === "string" && editableDoc.cameraEntityId.trim().length > 0
      ? editableDoc.cameraEntityId.trim()
      : undefined;
  const sceneEntities = entities.filter((entity) => entity.sceneId === defaultSceneId);
  const defaultEntityId = (sceneEntities.find((entity) => entity.entityId === cameraEntityId) ?? sceneEntities[0])?.entityId;

  // Bind to matching committed CreatorSession checkpoint when available, else deterministic revision checkpoint
  let shareCheckpointId = `lan-rev-${input.targetRevNum ?? 0}-${input.artifact.artifactDigestHex.slice(0, 12)}`;
  let documentRevision =
    typeof editableDoc?.documentRevision === "number" &&
    Number.isSafeInteger(editableDoc.documentRevision) &&
    editableDoc.documentRevision >= 0
      ? editableDoc.documentRevision
      : Math.max(0, input.targetRevNum ?? 0);

  if (rev && input.creatorSession && !input.creatorSession.isClosed()) {
    const record = await input.creatorSession.findCommittedCheckpointRecord(rev.revision, rev.sourceRev);
    if (record) {
      shareCheckpointId = record.checkpointId;
      documentRevision = record.documentRevision;
    }
  }

  const artRecipeId =
    typeof editableDoc?.artRecipeId === "string" && editableDoc.artRecipeId.trim().length > 0
      ? editableDoc.artRecipeId.trim()
      : undefined;

  const paramSpecByKey = new Map(parameters.map((spec) => [spec.key, spec] as const));
  const isCompatibleSpecValue = (
    spec: RuntimeDeclaredParameterSpec,
    value: RuntimeEditablePropValue | undefined,
  ): value is RuntimeEditablePropValue => {
    if (value === undefined) return false;
    if (spec.type === "boolean") return typeof value === "boolean";
    if (spec.type === "string" || spec.type === "color") return typeof value === "string";
    if (typeof value !== "number" || !Number.isFinite(value)) return false;
    if (spec.min !== undefined && value < spec.min) return false;
    if (spec.max !== undefined && value > spec.max) return false;
    return true;
  };
  const declaredScenes = new Set(
    entities.map((entity) => entity.sceneId).filter((s): s is string => typeof s === "string" && s.length > 0),
  );
  const sessionEntities: RuntimeEntityDocumentEntry[] = entities.map((entity) => {
    if (!entity.tuningKeys || entity.tuningKeys.length === 0) return entity;
    const nextProps: Record<string, RuntimeEditablePropValue> = { ...(entity.props ?? {}) };
    const validTuningKeys: string[] = [];
    for (const key of entity.tuningKeys) {
      const spec = paramSpecByKey.get(key);
      if (!spec) continue;
      const baseline = key in paramValues ? paramValues[key] : (nextProps[key] ?? spec.defaultValue);
      if (!isCompatibleSpecValue(spec, baseline)) continue;
      nextProps[key] = baseline;
      validTuningKeys.push(key);
    }
    const { tuningKeys: _ignored, ...rest } = entity;
    return {
      ...rest,
      ...(validTuningKeys.length > 0 ? { tuningKeys: validTuningKeys } : {}),
      ...(Object.keys(nextProps).length > 0 ? { props: nextProps } : {}),
    };
  });
  const existingEntityIds = new Set(entities.map((entity) => entity.entityId));
  for (const allowedScene of allowedSceneIds) {
    if (!declaredScenes.has(allowedScene)) {
      const anchorId = existingEntityIds.has(`scene:${allowedScene}`)
        ? `scene:${allowedScene}:anchor`
        : `scene:${allowedScene}`;
      existingEntityIds.add(anchorId);
      sessionEntities.push({
        entityId: anchorId,
        sceneId: allowedScene,
        label: allowedScene,
        kind: "scene",
      });
    }
  }

  const runtimeDoc: RuntimeGameDocument = {
    schemaVersion: 1,
    projectId: input.ctx.project.projectId,
    documentRevision,
    seed: input.seed,
    ...(artRecipeId ? { artRecipeId } : {}),
    ...(cameraEntityId ? { cameraEntityId } : {}),
    ...(sessionEntities.length > 0 ? { entities: sessionEntities } : {}),
    ...(assetSlots.length > 0 ? { assetSlots } : {}),
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(Object.keys(paramValues).length > 0 ? { paramValues } : {}),
  };

  let runtimeSession = createRuntimeSession({ projectSessionEpoch: 1 });
  runtimeSession.load(runtimeDoc, []);

  const matchingBookmark = savedBookmarks.find((bookmark) => {
    const snapshot = bookmark.sessionSnapshot;
    if (!snapshot || bookmark.seed !== input.seed || snapshot.seed !== input.seed ||
        snapshot.projectId !== input.ctx.project.projectId || bookmark.documentRevision !== documentRevision ||
        snapshot.documentRevision !== documentRevision || snapshot.activeRuntimeRevision !== documentRevision) return false;
    try {
      return runtimeSession.forkFromBookmark(bookmark).getTick() === bookmark.tick;
    } catch {
      return false;
    }
  });
  if (matchingBookmark) {
    runtimeSession = createRuntimeSession({ projectSessionEpoch: 1 });
    runtimeSession.load({ ...runtimeDoc, bookmarks: [matchingBookmark] }, []);
  }
  const baseBookmarkId = matchingBookmark?.bookmarkId ??
    runtimeSession.createBookmark("initial", `LAN preview r${input.targetRevNum ?? 0} (${defaultSceneId})`).bookmarkId;

  const queryString = `seed=${input.seed}&scene=${encodeURIComponent(input.sceneId)}`;
  const ttlMs = input.ttlMs ?? 30 * 60_000;
  const hostIp = lanIps[0]!;

  const handle = await startLanFeedbackServer({
    artifact: input.artifact,
    projectId: input.ctx.project.projectId,
    projectTitle: input.ctx.project.name,
    shareCheckpointId,
    documentRevision,
    trustedSession: runtimeSession,
    baseBookmarkId,
    allowedSceneIds,
    defaultSceneId,
    ...(defaultEntityId ? { defaultEntityId } : {}),
    feedbackService: input.feedbackService,
    ...(input.targetDeviceProfile ? { targetDeviceProfile: input.targetDeviceProfile } : {}),
    lanHost: hostIp,
    additionalLanHosts: lanIps.slice(1),
    bindHost: "0.0.0.0",
    queryString,
    ttlMs,
  });

  const allUrls = lanIps.map(
    (ip) => `http://${ip}:${handle.port}/s/${handle.sessionToken}/?${queryString}`,
  );
  const url = allUrls[0]!;
  const qrSvgByUrl: Record<string, string> = {};
  try {
    for (const candidateUrl of allUrls) {
      qrSvgByUrl[candidateUrl] = renderSVG(candidateUrl, { ecc: "M", border: 4 });
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
  const qrSvg = qrSvgByUrl[url]!;

  const info: LanPreviewSessionInfo = {
    active: true,
    url,
    allUrls,
    hostIp,
    port: handle.port,
    revision: input.targetRevNum,
    artifactDigestLabel: input.artifact.artifactDigestLabel,
    seed: input.seed,
    sceneId: input.sceneId,
    qrSvg,
    qrSvgByUrl,
    expiresAt: handle.expiresAt,
  };

  return {
    handle,
    info,
    runtimeSession,
    baseBookmarkId,
    allowedSceneIds,
    ...(defaultEntityId ? { defaultEntityId } : {}),
  };
}
