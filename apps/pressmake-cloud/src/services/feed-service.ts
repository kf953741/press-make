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
  type CloudCommunityFeedSnapshot,
  type CloudFeedQuery,
  type CloudFeedResponse,
  type NormalizedCloudOriginConfig,
} from "@pressmake/cloud-contract";
import type { CfCache } from "../cf-types.js";
import {
  decodeReleaseFeedCursor,
  mapReleaseRowToFeedCard,
  type CloudD1Repo,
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

export async function rebuildCommunityFeedSnapshot(params: {
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
  readonly cache: CfCache | null;
  readonly origins: NormalizedCloudOriginConfig;
  readonly now: Date;
}, revision?: number): Promise<CloudCommunityFeedSnapshot> {
  revision ??= await params.repo.getCommunityFeedRevision();
  const { rows, nextCursor } = await params.repo.queryPublicFeed(
    {
      limit: CLOUD_LIMITS.defaultFeedPageSize,
      sort: "newest",
    },
    null,
  );

  const snapshot: CloudCommunityFeedSnapshot = {
    schemaVersion: 1,
    generatedAt: params.now.toISOString(),
    portalOrigin: params.origins.portalOrigin,
    items: rows.map((row) => mapReleaseRowToFeedCard(row, params.origins)),
    nextCursor,
  };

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
  const cacheReq = snapshotCacheRequest(params.origins);
  const revision = await params.repo.getCommunityFeedRevision();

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
}): Promise<
  | { readonly ok: true; readonly data: CloudFeedResponse }
  | { readonly ok: false; readonly message: string }
> {
  const { query } = params;
  const isDefaultFirstPage =
    !query.cursor &&
    !query.engineId &&
    !query.tag &&
    !query.q &&
    query.sort === "newest" &&
    query.limit === CLOUD_LIMITS.defaultFeedPageSize;

  if (isDefaultFirstPage) {
    const loaded = await loadOrBuildFeedSnapshot(params);
    return {
      ok: true,
      data: {
        items: loaded.snapshot.items,
        nextCursor: loaded.snapshot.nextCursor,
        generatedAt: loaded.snapshot.generatedAt,
        source: loaded.source,
      },
    };
  }

  let decodedCursor = null;
  if (query.cursor) {
    decodedCursor = decodeReleaseFeedCursor(query.cursor);
    if (!decodedCursor || (query.sort === "featured") !== (decodedCursor.f !== undefined)) {
      return { ok: false, message: "Malformed pagination cursor" };
    }
  }

  const { rows, nextCursor } = await params.repo.queryPublicFeed(query, decodedCursor);
  return {
    ok: true,
    data: {
      items: rows.map((row) => mapReleaseRowToFeedCard(row, params.origins)),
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
