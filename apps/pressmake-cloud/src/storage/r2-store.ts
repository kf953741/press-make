/**
 * Private R2 storage & Cloudflare Edge Cache helper for PressMake Cloud Phase 1.
 *
 * Key layout (strictly private bucket — NO r2.dev or direct public domain):
 *   - Staging files : `staging/{sessionId}/files/{relPath}`
 *   - Staging cover : `staging/{sessionId}/cover.{ext}`
 *   - Immutable game: `releases/{releaseId}/files/{relPath}`
 *   - Immutable cov : `releases/{releaseId}/cover.{ext}`
 *   - Feed snapshot : `snapshots/feed-v1.json`
 */

import {
  CLOUD_API_ROUTES,
  buildPortalCoverUrl,
  buildPortalProjectEmbedUrl,
  buildPortalProjectUrl,
  buildSandboxAssetUrl,
  type CloudCommunityFeedSnapshot,
  type CloudCoverExtension,
  type NormalizedCloudOriginConfig,
} from "@pressmake/cloud-contract";
import type { CfCache, R2Bucket, R2ObjectBody } from "../cf-types.js";

export const FEED_SNAPSHOT_R2_KEY = "snapshots/feed-v1.json" as const;
const CREATE_ONLY = new Headers({ "if-none-match": "*" });

export function stagingFileKey(sessionId: string, relPath: string): string {
  return `staging/${sessionId}/files/${relPath}`;
}

export function stagingCoverKey(sessionId: string, ext: CloudCoverExtension): string {
  return `staging/${sessionId}/cover.${ext}`;
}

export function stagingPrefix(sessionId: string): string {
  return `staging/${sessionId}/`;
}

export function releaseFileKey(releaseId: string, relPath: string): string {
  return `releases/${releaseId}/files/${relPath}`;
}

export function releaseCoverKey(releaseId: string, ext: CloudCoverExtension): string {
  return `releases/${releaseId}/cover.${ext}`;
}

export function releasePrefix(releaseId: string): string {
  return `releases/${releaseId}/`;
}

export interface PromoteFileSpec {
  readonly relPath: string;
  readonly bytes: number;
  readonly sha256Hex: string;
  readonly contentType: string;
}

export class CloudR2Store {
  private readonly bucket: R2Bucket;

  public constructor(bucket: R2Bucket) {
    this.bucket = bucket;
  }

  public async putStagingFile(params: {
    readonly sessionId: string;
    readonly relPath: string;
    readonly body: Uint8Array | ReadableStream<Uint8Array>;
    readonly sha256Hex: string;
    readonly contentType: string;
  }): Promise<void> {
    await this.bucket.put(stagingFileKey(params.sessionId, params.relPath), params.body, {
      onlyIf: CREATE_ONLY,
      sha256: params.sha256Hex,
      httpMetadata: { contentType: params.contentType },
      customMetadata: {
        sha256Hex: params.sha256Hex,
        sessionId: params.sessionId,
      },
    });
  }

  public async putStagingCover(params: {
    readonly sessionId: string;
    readonly extension: CloudCoverExtension;
    readonly body: Uint8Array;
    readonly sha256Hex: string;
    readonly contentType: string;
  }): Promise<void> {
    await this.bucket.put(stagingCoverKey(params.sessionId, params.extension), params.body, {
      onlyIf: CREATE_ONLY,
      sha256: params.sha256Hex,
      httpMetadata: { contentType: params.contentType },
      customMetadata: {
        sha256Hex: params.sha256Hex,
        sessionId: params.sessionId,
      },
    });
  }

  /**
   * Promotes staged objects into immutable `releases/{releaseId}/...` keys without ever overwriting
   * an existing key (`If-None-Match: *`). Rolls back promoted keys on failure.
   */
  public async promoteStagingToRelease(params: {
    readonly sessionId: string;
    readonly releaseId: string;
    readonly files: readonly PromoteFileSpec[];
    readonly cover?: {
      readonly extension: CloudCoverExtension;
      readonly contentType: string;
      readonly sha256Hex: string;
    };
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: "IMMUTABLE_EXISTS" | "MISSING_STAGING" }> {
    const writtenKeys: string[] = [];

    const rollback = async (): Promise<void> => {
      if (writtenKeys.length > 0) await this.bucket.delete(writtenKeys);
    };

    try {
      for (const file of params.files) {
        const srcKey = stagingFileKey(params.sessionId, file.relPath);
        const src = await this.bucket.get(srcKey);
        if (!src) {
          await rollback();
          return { ok: false, reason: "MISSING_STAGING" };
        }
        if (src.size !== file.bytes) {
          await src.body.cancel().catch(() => {});
          await rollback();
          return { ok: false, reason: "MISSING_STAGING" };
        }
        const dstKey = releaseFileKey(params.releaseId, file.relPath);
        const putRes = await this.bucket.put(dstKey, src.body, {
          onlyIf: CREATE_ONLY,
          sha256: file.sha256Hex,
          httpMetadata: { contentType: file.contentType },
          customMetadata: {
            releaseId: params.releaseId,
            sha256Hex: file.sha256Hex,
          },
        });
        if (!putRes) {
          await rollback();
          return { ok: false, reason: "IMMUTABLE_EXISTS" };
        }
        writtenKeys.push(dstKey);
      }

      if (params.cover) {
        const srcCoverKey = stagingCoverKey(params.sessionId, params.cover.extension);
        const srcCover = await this.bucket.get(srcCoverKey);
        if (!srcCover) {
          await rollback();
          return { ok: false, reason: "MISSING_STAGING" };
        }
        const dstCoverKey = releaseCoverKey(params.releaseId, params.cover.extension);
        const putRes = await this.bucket.put(dstCoverKey, srcCover.body, {
          onlyIf: CREATE_ONLY,
          sha256: params.cover.sha256Hex,
          httpMetadata: { contentType: params.cover.contentType },
          customMetadata: {
            releaseId: params.releaseId,
            sha256Hex: params.cover.sha256Hex,
          },
        });
        if (!putRes) {
          await rollback();
          return { ok: false, reason: "IMMUTABLE_EXISTS" };
        }
        writtenKeys.push(dstCoverKey);
      }

      return { ok: true };
    } catch (err) {
      await rollback();
      throw err;
    }
  }

  public async getReleaseFile(releaseId: string, relPath: string): Promise<R2ObjectBody | null> {
    return this.bucket.get(releaseFileKey(releaseId, relPath));
  }

  public async getReleaseCover(
    releaseId: string,
    ext: CloudCoverExtension,
  ): Promise<R2ObjectBody | null> {
    return this.bucket.get(releaseCoverKey(releaseId, ext));
  }

  public async hasReleaseFile(releaseId: string, relPath: string): Promise<boolean> {
    const head = await this.bucket.head(releaseFileKey(releaseId, relPath));
    return head !== null;
  }

  public async deleteStagingObjects(sessionId: string): Promise<number> {
    return this.deleteByPrefix(stagingPrefix(sessionId));
  }

  public async deleteStagingFile(sessionId: string, relPath: string): Promise<void> {
    await this.bucket.delete(stagingFileKey(sessionId, relPath));
  }

  public async deleteStagingCover(sessionId: string, ext: CloudCoverExtension): Promise<void> {
    await this.bucket.delete(stagingCoverKey(sessionId, ext));
  }

  public async deleteReleaseObjects(releaseId: string): Promise<number> {
    return this.deleteByPrefix(releasePrefix(releaseId));
  }

  public async deleteByPrefix(prefix: string): Promise<number> {
    let deleted = 0;
    let cursor: string | undefined;
    for (;;) {
      const list = await this.bucket.list({
        prefix,
        limit: 1000,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (list.objects.length > 0) {
        const keys = list.objects.map((o) => o.key);
        await this.bucket.delete(keys);
        deleted += keys.length;
      }
      if (!list.truncated || !list.cursor) {
        break;
      }
      cursor = list.cursor;
    }
    return deleted;
  }

  public async readFeedSnapshot(revision: number): Promise<CloudCommunityFeedSnapshot | null> {
    const obj = await this.bucket.get(FEED_SNAPSHOT_R2_KEY);
    if (!obj) return null;
    if (obj.customMetadata?.feedRevision !== String(revision)) {
      await obj.body.cancel().catch(() => {});
      return null;
    }
    try {
      const parsed = (await obj.json<CloudCommunityFeedSnapshot>()) as CloudCommunityFeedSnapshot;
      if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.items)) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  public async writeFeedSnapshot(snapshot: CloudCommunityFeedSnapshot, revision: number): Promise<void> {
    await this.bucket.put(FEED_SNAPSHOT_R2_KEY, JSON.stringify(snapshot), {
      customMetadata: { feedRevision: String(revision) },
      httpMetadata: {
        contentType: "application/json; charset=utf-8",
        cacheControl: "public, max-age=60",
      },
    });
  }
}

export async function purgeProjectEdgeCaches(params: {
  readonly cache: CfCache | null;
  readonly origins: NormalizedCloudOriginConfig;
  readonly projectSlug?: string | null;
}): Promise<boolean> {
  if (!params.cache || !params.projectSlug) return false;
  const urls = [
    buildPortalProjectUrl(params.projectSlug, params.origins),
    buildPortalProjectEmbedUrl(params.projectSlug, params.origins),
    `${params.origins.portalOrigin}${CLOUD_API_ROUTES.projectDetail(params.projectSlug)}`,
  ];
  await Promise.all(
    urls.map((url) => params.cache!.delete(new Request(url, { method: "GET" }))),
  );
  return true;
}

export async function purgeReleaseEdgeCaches(params: {
  readonly cache: CfCache | null;
  readonly origins: NormalizedCloudOriginConfig;
  readonly releaseId: string;
  readonly filePaths: readonly string[];
  readonly coverExtension?: CloudCoverExtension | null;
  readonly projectSlug?: string | null;
}): Promise<boolean> {
  if (!params.cache) return false;
  const urls = new Set<string>();
  urls.add(buildSandboxAssetUrl(params.releaseId, "", params.origins));
  for (const relPath of params.filePaths) {
    urls.add(buildSandboxAssetUrl(params.releaseId, relPath, params.origins));
  }
  if (params.coverExtension) {
    urls.add(buildPortalCoverUrl(params.releaseId, params.coverExtension, params.origins));
  }
  if (params.projectSlug) {
    urls.add(buildPortalProjectUrl(params.projectSlug, params.origins));
    urls.add(buildPortalProjectEmbedUrl(params.projectSlug, params.origins));
    urls.add(`${params.origins.portalOrigin}${CLOUD_API_ROUTES.projectDetail(params.projectSlug)}`);
  }
  urls.add(`${params.origins.portalOrigin}${CLOUD_API_ROUTES.feedSnapshot}`);
  urls.add(`${params.origins.portalOrigin}${CLOUD_API_ROUTES.feed}`);
  urls.add(`${params.origins.portalOrigin}${CLOUD_API_ROUTES.portalHome}`);

  await Promise.all(
    Array.from(urls).map((url) => params.cache!.delete(new Request(url, { method: "GET" }))),
  );
  return true;
}

export async function purgeFeedEdgeCaches(
  cache: CfCache | null,
  origins: NormalizedCloudOriginConfig,
): Promise<void> {
  if (!cache) return;
  const urls = [
    `${origins.portalOrigin}${CLOUD_API_ROUTES.feedSnapshot}`,
    `${origins.portalOrigin}${CLOUD_API_ROUTES.feed}`,
    `${origins.portalOrigin}${CLOUD_API_ROUTES.portalHome}`,
  ];
  await Promise.all(urls.map((url) => cache.delete(new Request(url, { method: "GET" }))));
}
