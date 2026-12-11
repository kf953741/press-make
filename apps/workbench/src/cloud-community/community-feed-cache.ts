import {
  CLOUD_LIMITS,
  DEFAULT_PORTAL_ORIGIN,
  isAllowedCloudPlayUrl,
  isAllowedCloudProjectUrl,
  isAllowedDesktopCloudCoverUrl,
  isValidProjectSlug,
  isValidReleaseId,
  type CloudCommunityReleaseCard,
  type CloudOriginConfigInput,
  type CloudSupportedEngineId,
} from "@pressmake/cloud-contract";

export const COMMUNITY_FEED_CACHE_KEY = "pressmake.community.feedCache.v1" as const;
export const MAX_CACHED_COMMUNITY_FEED_ITEMS = CLOUD_LIMITS.defaultFeedPageSize;
export const MAX_CACHED_COMMUNITY_PORTAL_BUCKETS = 4;
export const MAX_COMMUNITY_FEED_CACHE_BYTES = 64 * 1024;
export const MAX_COMMUNITY_FEED_CACHE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const MAX_CACHED_TITLE_LENGTH = Math.max(CLOUD_LIMITS.maxTitleLength, 160);
const MAX_CACHED_DESC_LENGTH = Math.max(CLOUD_LIMITS.maxDescriptionLength, 1000);
const MAX_CACHED_TAG_LENGTH = Math.max(CLOUD_LIMITS.maxTagLength, 48);
const MAX_FUTURE_CLOCK_SKEW_MS = 60_000;

export interface CommunityFeedCacheStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface CachedCommunityFeedBucket {
  readonly savedAt: number;
  readonly items: readonly CloudCommunityReleaseCard[];
}

interface CachedCommunityFeedEnvelope {
  readonly schemaVersion: 1;
  readonly buckets: Record<string, CachedCommunityFeedBucket>;
}

export type CachedCommunityPublicFeedReadResult =
  | {
      readonly hit: true;
      readonly items: readonly CloudCommunityReleaseCard[];
      readonly savedAt: number;
    }
  | {
      readonly hit: false;
    };

function resolveDefaultStorage(): CommunityFeedCacheStorage | null {
  try {
    let candidate: unknown;
    if (typeof window !== "undefined") {
      candidate = (window as { localStorage?: unknown }).localStorage;
    } else {
      const desc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
      // Avoid invoking Node's built-in accessor getter when --localstorage-file is unset.
      if (desc && "value" in desc) {
        candidate = desc.value;
      }
    }
    const maybeStorage = candidate as Partial<CommunityFeedCacheStorage> | undefined;
    if (
      maybeStorage &&
      typeof maybeStorage.getItem === "function" &&
      typeof maybeStorage.setItem === "function" &&
      typeof maybeStorage.removeItem === "function"
    ) {
      return maybeStorage as CommunityFeedCacheStorage;
    }
    return null;
  } catch {
    return null;
  }
}

function measureUtf8Bytes(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).byteLength;
  }
  return text.length * 2;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isSupportedEngineId(value: unknown): value is CloudSupportedEngineId {
  return value === "phaser-2d" || value === "three-3d";
}

function normalizePortalOriginBucketKey(originConfig?: CloudOriginConfigInput): string {
  const raw = originConfig?.portalOrigin?.trim() || DEFAULT_PORTAL_ORIGIN;
  try {
    return new URL(raw).origin;
  } catch {
    return DEFAULT_PORTAL_ORIGIN;
  }
}

function safeIsAllowedCoverUrl(rawUrl: string, originConfig?: CloudOriginConfigInput): boolean {
  try {
    return isAllowedDesktopCloudCoverUrl(rawUrl, originConfig);
  } catch {
    return false;
  }
}

function safeIsAllowedPlayUrl(
  rawUrl: string,
  originConfig: CloudOriginConfigInput | undefined,
  releaseId: string,
): boolean {
  try {
    return isAllowedCloudPlayUrl(rawUrl, originConfig, releaseId);
  } catch {
    return false;
  }
}

function safeIsAllowedProjectUrl(
  rawUrl: string,
  originConfig: CloudOriginConfigInput | undefined,
  projectSlug: string | undefined,
): boolean {
  try {
    return isAllowedCloudProjectUrl(rawUrl, originConfig, projectSlug);
  } catch {
    return false;
  }
}

/**
 * Strictly validates and strips a community release card for public SWR cache storage.
 * - NEVER stores or accepts viewer-private fields (`viewerHasLiked`) or arbitrary extra keys.
 * - Enforces portal-origin allowlists on `playUrl`, `projectUrl`, `coverUrl`, and avatar URLs.
 * - In `"write"` mode, untrusted optional URLs (e.g. third-party cover or GitHub avatar) are omitted.
 * - In `"read"` mode, any malformed or untrusted field rejects the entry so corrupt cache is purged.
 */
function sanitizeCachedCommunityCard(
  raw: unknown,
  originConfig: CloudOriginConfigInput | undefined,
  mode: "read" | "write",
): CloudCommunityReleaseCard | null {
  if (!isPlainRecord(raw)) return null;
  if (mode === "read" && raw.viewerHasLiked !== undefined) return null;

  const releaseId = raw.releaseId;
  if (typeof releaseId !== "string" || !isValidReleaseId(releaseId)) return null;

  const title = raw.title;
  if (typeof title !== "string" || title.trim().length === 0 || title.length > MAX_CACHED_TITLE_LENGTH) {
    return null;
  }

  const description = raw.description;
  if (typeof description !== "string" || description.length > MAX_CACHED_DESC_LENGTH) {
    return null;
  }

  if (!Array.isArray(raw.tags) || raw.tags.length > CLOUD_LIMITS.maxTagsPerRelease) {
    return null;
  }
  const tags: string[] = [];
  for (const tag of raw.tags) {
    if (typeof tag !== "string" || tag.length === 0 || tag.length > MAX_CACHED_TAG_LENGTH) {
      return null;
    }
    tags.push(tag);
  }

  if (!isSupportedEngineId(raw.engineId)) return null;

  const rawPlayUrl = typeof raw.playUrl === "string" ? raw.playUrl.trim() : "";
  if (!rawPlayUrl || !safeIsAllowedPlayUrl(rawPlayUrl, originConfig, releaseId)) {
    return null;
  }

  if (!isNonNegativeSafeInt(raw.totalBytes)) return null;

  const publishedAt = raw.publishedAt;
  if (typeof publishedAt !== "string" || publishedAt.length > 64 || !Number.isFinite(Date.parse(publishedAt))) {
    return null;
  }

  if (!isPlainRecord(raw.author)) return null;
  const authorId = raw.author.id;
  const authorHandle = raw.author.handle;
  const authorDisplayName = raw.author.displayName;
  if (
    typeof authorId !== "string" ||
    authorId.trim().length === 0 ||
    authorId.length > 128 ||
    typeof authorHandle !== "string" ||
    authorHandle.trim().length === 0 ||
    authorHandle.length > 128 ||
    typeof authorDisplayName !== "string" ||
    authorDisplayName.length > 160
  ) {
    return null;
  }

  let safeAuthorAvatarUrl: string | undefined;
  if (raw.author.avatarUrl !== undefined) {
    const trimmed = typeof raw.author.avatarUrl === "string" ? raw.author.avatarUrl.trim() : "";
    if (trimmed && safeIsAllowedCoverUrl(trimmed, originConfig)) {
      safeAuthorAvatarUrl = trimmed;
    } else if (mode === "read") {
      return null;
    }
  }

  let safeCardAuthorAvatarUrl: string | undefined;
  if (raw.authorAvatarUrl !== undefined) {
    const trimmed = typeof raw.authorAvatarUrl === "string" ? raw.authorAvatarUrl.trim() : "";
    if (trimmed && safeIsAllowedCoverUrl(trimmed, originConfig)) {
      safeCardAuthorAvatarUrl = trimmed;
    } else if (mode === "read") {
      return null;
    }
  }

  let safeCoverUrl: string | undefined;
  if (raw.coverUrl !== undefined) {
    const trimmed = typeof raw.coverUrl === "string" ? raw.coverUrl.trim() : "";
    if (trimmed && safeIsAllowedCoverUrl(trimmed, originConfig)) {
      safeCoverUrl = trimmed;
    } else if (mode === "read") {
      return null;
    }
  }

  let projectSlug: string | undefined;
  if (raw.projectSlug !== undefined) {
    if (typeof raw.projectSlug === "string" && isValidProjectSlug(raw.projectSlug)) {
      projectSlug = raw.projectSlug;
    } else if (mode === "read") {
      return null;
    }
  }

  let projectUrl: string | undefined;
  if (raw.projectUrl !== undefined) {
    const trimmed = typeof raw.projectUrl === "string" ? raw.projectUrl.trim() : "";
    if (trimmed && safeIsAllowedProjectUrl(trimmed, originConfig, projectSlug)) {
      projectUrl = trimmed;
    } else if (mode === "read") {
      return null;
    }
  }

  let revisionNumber: number | undefined;
  if (raw.revisionNumber !== undefined) {
    if (isPositiveSafeInt(raw.revisionNumber)) revisionNumber = raw.revisionNumber;
    else if (mode === "read") return null;
  }

  let viewCount: number | undefined;
  if (raw.viewCount !== undefined) {
    if (isNonNegativeSafeInt(raw.viewCount)) viewCount = raw.viewCount;
    else if (mode === "read") return null;
  }

  let likeCount: number | undefined;
  if (raw.likeCount !== undefined) {
    if (isNonNegativeSafeInt(raw.likeCount)) likeCount = raw.likeCount;
    else if (mode === "read") return null;
  }

  let projectTotalViewCount: number | undefined;
  if (raw.projectTotalViewCount !== undefined) {
    if (isNonNegativeSafeInt(raw.projectTotalViewCount)) projectTotalViewCount = raw.projectTotalViewCount;
    else if (mode === "read") return null;
  }

  let projectTotalLikeCount: number | undefined;
  if (raw.projectTotalLikeCount !== undefined) {
    if (isNonNegativeSafeInt(raw.projectTotalLikeCount)) projectTotalLikeCount = raw.projectTotalLikeCount;
    else if (mode === "read") return null;
  }

  let remixCount: number | undefined;
  if (raw.remixCount !== undefined) {
    if (isNonNegativeSafeInt(raw.remixCount)) remixCount = raw.remixCount;
    else if (mode === "read") return null;
  }

  let allowRemix: boolean | undefined;
  if (raw.allowRemix !== undefined) {
    if (typeof raw.allowRemix === "boolean") allowRemix = raw.allowRemix;
    else if (mode === "read") return null;
  }

  let remixedFromReleaseId: string | undefined;
  if (raw.remixedFromReleaseId !== undefined) {
    if (typeof raw.remixedFromReleaseId === "string" && isValidReleaseId(raw.remixedFromReleaseId)) {
      remixedFromReleaseId = raw.remixedFromReleaseId;
    } else if (mode === "read") {
      return null;
    }
  }

  let remixedFromTitle: string | undefined;
  if (raw.remixedFromTitle !== undefined) {
    if (typeof raw.remixedFromTitle === "string" && raw.remixedFromTitle.length <= MAX_CACHED_TITLE_LENGTH) {
      remixedFromTitle = raw.remixedFromTitle;
    } else if (mode === "read") {
      return null;
    }
  }

  let remixedFromAuthorHandle: string | undefined;
  if (raw.remixedFromAuthorHandle !== undefined) {
    if (typeof raw.remixedFromAuthorHandle === "string" && raw.remixedFromAuthorHandle.length <= 128) {
      remixedFromAuthorHandle = raw.remixedFromAuthorHandle;
    } else if (mode === "read") {
      return null;
    }
  }

  return {
    releaseId,
    title,
    description,
    tags,
    engineId: raw.engineId,
    playUrl: rawPlayUrl,
    ...(projectSlug !== undefined ? { projectSlug } : {}),
    ...(projectUrl !== undefined ? { projectUrl } : {}),
    ...(revisionNumber !== undefined ? { revisionNumber } : {}),
    ...(safeCoverUrl !== undefined ? { coverUrl: safeCoverUrl } : {}),
    totalBytes: raw.totalBytes,
    author: {
      id: authorId,
      handle: authorHandle,
      displayName: authorDisplayName,
      ...(safeAuthorAvatarUrl !== undefined ? { avatarUrl: safeAuthorAvatarUrl } : {}),
    },
    ...(safeCardAuthorAvatarUrl !== undefined ? { authorAvatarUrl: safeCardAuthorAvatarUrl } : {}),
    ...(viewCount !== undefined ? { viewCount } : {}),
    ...(likeCount !== undefined ? { likeCount } : {}),
    ...(projectTotalViewCount !== undefined ? { projectTotalViewCount } : {}),
    ...(projectTotalLikeCount !== undefined ? { projectTotalLikeCount } : {}),
    ...(allowRemix !== undefined ? { allowRemix } : {}),
    ...(remixedFromReleaseId !== undefined ? { remixedFromReleaseId } : {}),
    ...(remixedFromTitle !== undefined ? { remixedFromTitle } : {}),
    ...(remixedFromAuthorHandle !== undefined ? { remixedFromAuthorHandle } : {}),
    ...(remixCount !== undefined ? { remixCount } : {}),
    publishedAt,
  };
}

function parseEnvelopeRaw(
  raw: string,
): { readonly ok: true; readonly buckets: Record<string, unknown> } | { readonly ok: false } {
  if (!raw || raw.length > MAX_COMMUNITY_FEED_CACHE_BYTES || measureUtf8Bytes(raw) > MAX_COMMUNITY_FEED_CACHE_BYTES) {
    return { ok: false };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed) || parsed.schemaVersion !== 1 || !isPlainRecord(parsed.buckets)) {
      return { ok: false };
    }
    const cleanBuckets: Record<string, unknown> = Object.create(null);
    for (const [key, val] of Object.entries(parsed.buckets)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      cleanBuckets[key] = val;
    }
    return { ok: true, buckets: cleanBuckets };
  } catch {
    return { ok: false };
  }
}

function writeEnvelopeOrRemove(
  target: CommunityFeedCacheStorage,
  buckets: Record<string, unknown>,
): void {
  try {
    const keys = Object.keys(buckets);
    if (keys.length === 0) {
      target.removeItem(COMMUNITY_FEED_CACHE_KEY);
      return;
    }
    const payload = { schemaVersion: 1 as const, buckets };
    target.setItem(COMMUNITY_FEED_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage errors (private mode / quota / disabled storage).
  }
}

function purgeBucket(
  target: CommunityFeedCacheStorage,
  buckets: Record<string, unknown>,
  bucketKey: string,
): void {
  delete buckets[bucketKey];
  writeEnvelopeOrRemove(target, buckets);
}

export function readCachedCommunityPublicFeed(
  originConfig?: CloudOriginConfigInput,
  storage?: CommunityFeedCacheStorage | null,
  nowMs = Date.now(),
): CachedCommunityPublicFeedReadResult {
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) return { hit: false };

  let raw: string | null;
  try {
    raw = target.getItem(COMMUNITY_FEED_CACHE_KEY);
  } catch {
    return { hit: false };
  }
  if (!raw) return { hit: false };

  const envelope = parseEnvelopeRaw(raw);
  if (!envelope.ok) {
    try {
      target.removeItem(COMMUNITY_FEED_CACHE_KEY);
    } catch {
      // Ignore cleanup errors.
    }
    return { hit: false };
  }

  const bucketKey = normalizePortalOriginBucketKey(originConfig);
  const rawBucket = envelope.buckets[bucketKey];
  if (rawBucket === undefined) {
    return { hit: false };
  }

  if (!isPlainRecord(rawBucket)) {
    purgeBucket(target, envelope.buckets, bucketKey);
    return { hit: false };
  }

  const savedAt = rawBucket.savedAt;
  const rawItems = rawBucket.items;
  if (
    typeof savedAt !== "number" ||
    !Number.isFinite(savedAt) ||
    savedAt <= 0 ||
    savedAt > nowMs + MAX_FUTURE_CLOCK_SKEW_MS ||
    nowMs - savedAt > MAX_COMMUNITY_FEED_CACHE_AGE_MS ||
    !Array.isArray(rawItems) ||
    rawItems.length > MAX_CACHED_COMMUNITY_FEED_ITEMS
  ) {
    purgeBucket(target, envelope.buckets, bucketKey);
    return { hit: false };
  }

  const normalizedConfig: CloudOriginConfigInput = {
    portalOrigin: bucketKey,
    ...(originConfig?.sandboxHostPattern !== undefined
      ? { sandboxHostPattern: originConfig.sandboxHostPattern }
      : {}),
    ...(originConfig?.allowLocalhostHttp !== undefined
      ? { allowLocalhostHttp: originConfig.allowLocalhostHttp }
      : {}),
  };

  const validatedItems: CloudCommunityReleaseCard[] = [];
  const seenIds = new Set<string>();
  for (const item of rawItems) {
    const clean = sanitizeCachedCommunityCard(item, normalizedConfig, "read");
    if (!clean || seenIds.has(clean.releaseId)) {
      purgeBucket(target, envelope.buckets, bucketKey);
      return { hit: false };
    }
    seenIds.add(clean.releaseId);
    validatedItems.push(clean);
  }

  return {
    hit: true,
    items: validatedItems,
    savedAt,
  };
}

export function writeCachedCommunityPublicFeed(
  items: readonly CloudCommunityReleaseCard[],
  originConfig?: CloudOriginConfigInput,
  storage?: CommunityFeedCacheStorage | null,
  nowMs = Date.now(),
): void {
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) return;

  const bucketKey = normalizePortalOriginBucketKey(originConfig);
  const normalizedConfig: CloudOriginConfigInput = {
    portalOrigin: bucketKey,
    ...(originConfig?.sandboxHostPattern !== undefined
      ? { sandboxHostPattern: originConfig.sandboxHostPattern }
      : {}),
    ...(originConfig?.allowLocalhostHttp !== undefined
      ? { allowLocalhostHttp: originConfig.allowLocalhostHttp }
      : {}),
  };

  const sanitizedItems: CloudCommunityReleaseCard[] = [];
  const seenIds = new Set<string>();
  for (const card of items) {
    if (sanitizedItems.length >= MAX_CACHED_COMMUNITY_FEED_ITEMS) break;
    const clean = sanitizeCachedCommunityCard(card, normalizedConfig, "write");
    if (!clean || seenIds.has(clean.releaseId)) continue;
    seenIds.add(clean.releaseId);
    sanitizedItems.push(clean);
  }

  const nextBuckets: Record<string, CachedCommunityFeedBucket> = Object.create(null);
  try {
    const existingRaw = target.getItem(COMMUNITY_FEED_CACHE_KEY);
    if (existingRaw) {
      const parsed = parseEnvelopeRaw(existingRaw);
      if (parsed.ok) {
        for (const [key, rawBucket] of Object.entries(parsed.buckets)) {
          if (key === bucketKey) continue;
          if (!isPlainRecord(rawBucket)) continue;
          if (
            typeof rawBucket.savedAt !== "number" ||
            !Number.isFinite(rawBucket.savedAt) ||
            rawBucket.savedAt <= 0 ||
            nowMs - rawBucket.savedAt > MAX_COMMUNITY_FEED_CACHE_AGE_MS ||
            !Array.isArray(rawBucket.items) ||
            rawBucket.items.length > MAX_CACHED_COMMUNITY_FEED_ITEMS
          ) {
            continue;
          }
          const isLocalhost = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(key);
          const otherConfig: CloudOriginConfigInput = {
            portalOrigin: key,
            allowLocalhostHttp: isLocalhost,
          };
          const otherItems: CloudCommunityReleaseCard[] = [];
          let validBucket = true;
          for (const entry of rawBucket.items) {
            const clean = sanitizeCachedCommunityCard(entry, otherConfig, "read");
            if (!clean) {
              validBucket = false;
              break;
            }
            otherItems.push(clean);
          }
          if (validBucket) {
            nextBuckets[key] = { savedAt: rawBucket.savedAt, items: otherItems };
          }
        }
      }
    }
  } catch {
    // Ignore storage read errors and overwrite with fresh bucket.
  }

  const trimmedItems = [...sanitizedItems];
  nextBuckets[bucketKey] = {
    savedAt: nowMs,
    items: trimmedItems,
  };

  // Enforce max bucket count (keep current bucket + newest others)
  const otherKeysByAge = Object.keys(nextBuckets)
    .filter((k) => k !== bucketKey)
    .sort((a, b) => (nextBuckets[a]?.savedAt ?? 0) - (nextBuckets[b]?.savedAt ?? 0));
  while (Object.keys(nextBuckets).length > MAX_CACHED_COMMUNITY_PORTAL_BUCKETS && otherKeysByAge.length > 0) {
    const oldest = otherKeysByAge.shift()!;
    delete nextBuckets[oldest];
  }

  try {
    while (true) {
      const payload: CachedCommunityFeedEnvelope = {
        schemaVersion: 1,
        buckets: nextBuckets,
      };
      const json = JSON.stringify(payload);
      if (measureUtf8Bytes(json) <= MAX_COMMUNITY_FEED_CACHE_BYTES) {
        target.setItem(COMMUNITY_FEED_CACHE_KEY, json);
        return;
      }
      if (otherKeysByAge.length > 0) {
        const oldest = otherKeysByAge.shift()!;
        delete nextBuckets[oldest];
        continue;
      }
      if (trimmedItems.length > 0) {
        trimmedItems.pop();
        nextBuckets[bucketKey] = { savedAt: nowMs, items: trimmedItems };
        continue;
      }
      target.removeItem(COMMUNITY_FEED_CACHE_KEY);
      return;
    }
  } catch {
    // Ignore storage quota or security errors.
  }
}

export function clearCachedCommunityPublicFeed(
  originConfig?: CloudOriginConfigInput,
  storage?: CommunityFeedCacheStorage | null,
): void {
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) return;
  try {
    if (!originConfig) {
      target.removeItem(COMMUNITY_FEED_CACHE_KEY);
      return;
    }
    const raw = target.getItem(COMMUNITY_FEED_CACHE_KEY);
    if (!raw) return;
    const envelope = parseEnvelopeRaw(raw);
    if (!envelope.ok) {
      target.removeItem(COMMUNITY_FEED_CACHE_KEY);
      return;
    }
    purgeBucket(target, envelope.buckets, normalizePortalOriginBucketKey(originConfig));
  } catch {
    // Ignore storage errors.
  }
}
