/**
 * Community square feed service.
 * - Default homepage (`/`, `/api/v1/feed` with default params) reads the prebuilt R2 static snapshot
 *   `snapshots/feed-v1.json` backed by Cloudflare Edge Cache (`source: "snapshot"`).
 * - Filtered, searched, or paginated queries execute composite-indexed keyset cursor queries against D1 (`source: "d1"`).
 * - Publish, metadata update, unpublish, auto-hide, takedown, and restore rebuild the snapshot automatically.
 */

import {
  CLOUD_API_ROUTES,
  CLOUD_LIMITS,
  normalizeCloudFeedSort,
  shouldDedupeFeedProjects,
  type CloudCommunityFeedSnapshot,
  type CloudFeedQuery,
  type CloudFeedResponse,
  type NormalizedCloudOriginConfig,
} from "@pressmake/cloud-contract";
import type { CfCache } from "../cf-types.js";
import {
  decodeReleaseFeedCursor,
  isCursorCompatibleWithFeedQuery,
  mapReleaseRowToFeedCard,
  type CloudD1Repo,
  type ReleaseFeedCursor,
} from "../storage/d1-repo.js";
import { purgeFeedEdgeCaches, type CloudR2Store } from "../storage/r2-store.js";

function snapshotCacheRequest(origins: NormalizedCloudOriginConfig): Request {
  return new Request(`${origins.portalOrigin}${CLOUD_API_ROUTES.feedSnapshot}`, {
    method: "GET",
  });
}

function buildSnapshotJsonResponse(snapshot: CloudCommunityFeedSnapshot, revision?: number): Response {
  return new Response(JSON.stringify(snapshot), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "x-content-type-options": "nosniff",
      ...(revision === undefined
        ? { "cache-control": "no-store" }
        : {
            "cache-control": `public, max-age=${CLOUD_LIMITS.feedSnapshotCacheMaxAgeSeconds}`,
            "x-pm-feed-revision": String(revision),
          }),
    },
  });
}

async function queryCommunityFeedSnapshot(params: {
  readonly repo: CloudD1Repo;
  readonly origins: NormalizedCloudOriginConfig;
  readonly now: Date;
}): Promise<CloudCommunityFeedSnapshot> {
  const { rows, nextCursor } = await params.repo.queryPublicFeed(
    {
      limit: CLOUD_LIMITS.defaultFeedPageSize,
      sort: "latest",
      range: "all",
    },
    null,
    { now: params.now },
  );

  return {
    schemaVersion: 1,
    generatedAt: params.now.toISOString(),
    portalOrigin: params.origins.portalOrigin,
    items: rows.map((row) => mapReleaseRowToFeedCard(row, params.origins)),
    nextCursor,
  };
}

export async function rebuildCommunityFeedSnapshot(params: {
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
  readonly cache: CfCache | null;
  readonly origins: NormalizedCloudOriginConfig;
  readonly now: Date;
}, revision?: number): Promise<CloudCommunityFeedSnapshot> {
  revision ??= await params.repo.getCommunityFeedRevision();
  const snapshot = await queryCommunityFeedSnapshot(params);
  await params.r2.writeFeedSnapshot(snapshot, revision);
  await purgeFeedEdgeCaches(params.cache, params.origins);
  return snapshot;
}

export async function loadOrBuildFeedSnapshot(params: {
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
  readonly cache: CfCache | null;
  readonly origins: NormalizedCloudOriginConfig;
  readonly now: Date;
}): Promise<{ readonly snapshot: CloudCommunityFeedSnapshot; readonly source: "snapshot" | "d1" }> {
  const revision = await params.repo.getCommunityFeedRevision();
  const loaded = await loadFeedSnapshotAtRevision(params, revision);
  if (await params.repo.getCommunityFeedRevision() === revision) return loaded;
  // A visibility change can commit while the cache or R2 is returning an old snapshot.
  return { snapshot: await queryCommunityFeedSnapshot(params), source: "d1" };
}

async function loadFeedSnapshotAtRevision(
  params: Parameters<typeof loadOrBuildFeedSnapshot>[0],
  revision: number,
): ReturnType<typeof loadOrBuildFeedSnapshot> {
  const cacheReq = snapshotCacheRequest(params.origins);

  if (params.cache) {
    const cached = await params.cache.match(cacheReq);
    if (cached?.headers.get("x-pm-feed-revision") === String(revision)) {
      try {
        const parsed = (await cached.json()) as CloudCommunityFeedSnapshot;
        if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.items)) {
          return { snapshot: parsed, source: "snapshot" };
        }
      } catch {
        // fall through to R2
      }
    }
  }

  const fromR2 = await params.r2.readFeedSnapshot(revision);
  if (fromR2) {
    if (params.cache) {
      await params.cache.put(cacheReq, buildSnapshotJsonResponse(fromR2, revision));
    }
    return { snapshot: fromR2, source: "snapshot" };
  }

  const rebuilt = await rebuildCommunityFeedSnapshot(params, revision);
  if (params.cache) {
    await params.cache.put(cacheReq, buildSnapshotJsonResponse(rebuilt, revision));
  }
  return { snapshot: rebuilt, source: "d1" };
}

export async function queryCommunityFeed(params: {
  readonly query: CloudFeedQuery;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
  readonly cache: CfCache | null;
  readonly origins: NormalizedCloudOriginConfig;
  readonly now: Date;
  readonly viewerUserId?: string;
}): Promise<
  | { readonly ok: true; readonly data: CloudFeedResponse }
  | { readonly ok: false; readonly message: string }
> {
  const { query, viewerUserId } = params;
  const normalizedSort = normalizeCloudFeedSort(query.sort);
  const isDefaultFirstPage =
    normalizedSort === "latest" &&
    (!query.range || query.range === "all") &&
    !query.mine &&
    shouldDedupeFeedProjects(query) &&
    !query.cursor &&
    !query.engineId &&
    !query.tag &&
    !query.q &&
    query.limit === CLOUD_LIMITS.defaultFeedPageSize;

  if (isDefaultFirstPage) {
    const loaded = await loadOrBuildFeedSnapshot(params);
    let items = loaded.snapshot.items;
    if (viewerUserId && items.length > 0) {
      const likedIds = await params.repo.getViewerLikedReleaseIds(
        viewerUserId,
        items.map((item) => item.releaseId),
      );
      items = items.map((item) => ({
        ...item,
        viewerHasLiked: likedIds.has(item.releaseId),
      }));
    }
    return {
      ok: true,
      data: {
        items,
        nextCursor: loaded.snapshot.nextCursor,
        generatedAt: loaded.snapshot.generatedAt,
        source: loaded.source,
      },
    };
  }

  if (query.mine && !viewerUserId) {
    return { ok: false, message: "Authentication required" };
  }

  let decodedCursor: ReleaseFeedCursor | null = null;
  if (query.cursor) {
    decodedCursor = decodeReleaseFeedCursor(query.cursor);
    if (!decodedCursor || !isCursorCompatibleWithFeedQuery(decodedCursor, query)) {
      return { ok: false, message: "Malformed pagination cursor" };
    }
  }

  const { rows, nextCursor } = await params.repo.queryPublicFeed(query, decodedCursor, {
    now: params.now,
    ...(query.mine && viewerUserId ? { authorId: viewerUserId } : {}),
  });

  const likedIds =
    viewerUserId && rows.length > 0
      ? await params.repo.getViewerLikedReleaseIds(
          viewerUserId,
          rows.map((row) => row.release_id),
        )
      : null;

  return {
    ok: true,
    data: {
      items: rows.map((row) =>
        mapReleaseRowToFeedCard(
          row,
          params.origins,
          likedIds ? { viewerHasLiked: likedIds.has(row.release_id) } : undefined,
        ),
      ),
      nextCursor,
      generatedAt: params.now.toISOString(),
      source: "d1",
    },
  };
}

export async function handleFeedSnapshotEndpoint(params: {
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
  readonly cache: CfCache | null;
  readonly origins: NormalizedCloudOriginConfig;
  readonly now: Date;
}): Promise<Response> {
  const loaded = await loadOrBuildFeedSnapshot(params);
  return buildSnapshotJsonResponse(loaded.snapshot);
}
