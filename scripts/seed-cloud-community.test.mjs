import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLOUD_API_ROUTES,
  CLOUD_UPLOAD_HEADERS,
  cloudFail,
  cloudOk,
  validateReleaseMetadataInput,
} from "../packages/cloud-contract/dist/index.js";
import { encodePngRgba } from "../packages/core/dist/index.js";
import {
  OFFICIAL_SEED_SKELETON_IDS,
  buildSeedMetadataForTemplate,
  isApproximately16x9,
  parseSeedArgs,
  resolveAndValidateTemplateCover,
  runSeedCloudCommunity,
  seedProjectKeyFor,
  selectOfficialSeedTemplates,
} from "./seed-cloud-community.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("./seed-cloud-community.mjs", import.meta.url));

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

async function readBodyBuffer(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength),
    connection: "close",
  });
  res.end(body);
}

async function startMockSeedCloudServer({ expectedToken, failUnauthorizedWithEcho = false }) {
  const publishedByProjectKey = new Map();
  const sessions = new Map();
  const stats = {
    listMyReleasesCalls: 0,
    createSessionCalls: 0,
    uploadedCovers: [],
    uploadedFilesByRelease: new Map(),
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const url = new URL(req.url ?? "/", origin);

      if (failUnauthorizedWithEcho) {
        const auth = String(req.headers.authorization ?? "");
        sendJson(res, 401, cloudFail("UNAUTHORIZED", `Rejected credentials: ${auth}`));
        return;
      }

      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        sendJson(res, 401, cloudFail("UNAUTHORIZED", "Unauthorized"));
        return;
      }

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.myReleases) {
        stats.listMyReleasesCalls += 1;
        const projectKey = url.searchParams.get("projectKey");
        const items = projectKey
          ? publishedByProjectKey.get(projectKey) ?? []
          : [...publishedByProjectKey.values()].flat();
        sendJson(res, 200, cloudOk({ items, nextCursor: null }));
        return;
      }

      if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.publishSessions) {
        stats.createSessionCalls += 1;
        const body = JSON.parse((await readBodyBuffer(req)).toString("utf8"));
        const seq = stats.createSessionCalls;
        const sessionId = `sess_seed_${seq}`;
        const releaseId = `relseed00000000${seq}`.slice(0, 16);
        sessions.set(sessionId, { body, releaseId, files: new Map(), cover: null });

        sendJson(
          res,
          201,
          cloudOk({
            sessionId,
            releaseId,
            expiresAt: "2027-12-06T00:00:00.000Z",
            uploadFiles: body.manifest.files.map((f) => ({
              ...f,
              method: "PUT",
              uploadUrl: CLOUD_API_ROUTES.publishSessionFile(sessionId, f.path),
            })),
            ...(body.cover
              ? {
                  coverUpload: {
                    ...body.cover,
                    method: "PUT",
                    uploadUrl: CLOUD_API_ROUTES.publishSessionCover(sessionId),
                  },
                }
              : {}),
            commitUrl: CLOUD_API_ROUTES.publishSessionCommit(sessionId),
            abortUrl: CLOUD_API_ROUTES.publishSessionAbort(sessionId),
          }),
        );
        return;
      }

      const coverMatch = /^\/api\/v1\/publish\/sessions\/([^/]+)\/cover$/.exec(url.pathname);
      if (req.method === "PUT" && coverMatch) {
        const sessionId = coverMatch[1];
        const sess = sessions.get(sessionId);
        const buf = await readBodyBuffer(req);
        const digest = sha256(buf);
        assert.equal(req.headers[CLOUD_UPLOAD_HEADERS.sha256], digest);
        const contentType = String(req.headers["content-type"] ?? "");
        const ext = contentType === "image/webp" ? "webp" : contentType === "image/jpeg" ? "jpg" : "png";
        sess.cover = { bytes: buf.byteLength, sha256Hex: digest, contentType, ext };
        stats.uploadedCovers.push({ releaseId: sess.releaseId, ...sess.cover });
        sendJson(
          res,
          200,
          cloudOk({
            bytes: buf.byteLength,
            sha256Hex: digest,
            mimeType: contentType,
            extension: ext,
            width: 640,
            height: 360,
            uploaded: true,
          }),
        );
        return;
      }

      const fileMatch = /^\/api\/v1\/publish\/sessions\/([^/]+)\/files\/(.+)$/.exec(url.pathname);
      if (req.method === "PUT" && fileMatch) {
        const [, sessionId, relPath] = fileMatch;
        const sess = sessions.get(sessionId);
        const buf = await readBodyBuffer(req);
        const digest = sha256(buf);
        assert.equal(req.headers[CLOUD_UPLOAD_HEADERS.sha256], digest);
        sess.files.set(relPath, { bytes: buf.byteLength, sha256Hex: digest });
        sendJson(
          res,
          200,
          cloudOk({
            path: relPath,
            bytes: buf.byteLength,
            sha256Hex: digest,
            uploaded: true,
            uploadedCount: sess.files.size,
            totalCount: sess.body.manifest.files.length,
          }),
        );
        return;
      }

      const commitMatch = /^\/api\/v1\/publish\/sessions\/([^/]+)\/commit$/.exec(url.pathname);
      if (req.method === "POST" && commitMatch) {
        const sessionId = commitMatch[1];
        const sess = sessions.get(sessionId);
        assert.equal(sess.files.size, sess.body.manifest.files.length);
        const rel = {
          releaseId: sess.releaseId,
          title: sess.body.metadata.title,
          description: sess.body.metadata.description,
          tags: sess.body.metadata.tags,
          engineId: sess.body.manifest.engineId,
          servingProfile: sess.body.manifest.servingProfile,
          visibility: sess.body.metadata.visibility,
          status: "active",
          entry: sess.body.manifest.entry,
          totalBytes: sess.body.manifest.totalBytes,
          fileCount: sess.body.manifest.files.length,
          artifactDigestHex: sess.body.manifest.artifactDigestHex,
          requiresWasmEval: sess.body.manifest.engineId === "three-3d",
          playUrl: `${origin}/g/${sess.releaseId}`,
          sandboxOrigin: `http://g-${sess.releaseId}.localhost`,
          ...(sess.cover ? { coverUrl: `${origin}/cdn/covers/${sess.releaseId}.${sess.cover.ext}` } : {}),
          ...(sess.body.metadata.projectKey ? { projectKey: sess.body.metadata.projectKey } : {}),
          ...(sess.body.metadata.revisionNumber ? { revisionNumber: sess.body.metadata.revisionNumber } : {}),
          author: {
            id: "usr_official_seed",
            handle: "pressmake",
            displayName: "PressMake Official",
          },
          publishedAt: "2026-12-06T12:00:00.000Z",
          updatedAt: "2026-12-06T12:00:00.000Z",
        };
        const key = sess.body.metadata.projectKey;
        const list = publishedByProjectKey.get(key) ?? [];
        list.unshift(rel);
        publishedByProjectKey.set(key, list);
        stats.uploadedFilesByRelease.set(sess.releaseId, sess.files);
        sendJson(res, 200, cloudOk(rel));
        return;
      }

      const abortMatch = /^\/api\/v1\/publish\/sessions\/([^/]+)$/.exec(url.pathname);
      if (req.method === "DELETE" && abortMatch) {
        sendJson(res, 200, cloudOk({ aborted: true }));
        return;
      }

      sendJson(res, 404, cloudFail("INVALID_REQUEST", `Unexpected route ${req.method} ${url.pathname}`));
    })().catch((err) => {
      sendJson(res, 500, cloudFail("INTERNAL_ERROR", err instanceof Error ? err.message : String(err)));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    stats,
    close: async () => {
      server.close();
      server.closeAllConnections?.();
    },
  };
}

test("selects exactly 10 official 2D/3D templates (5 Phaser + 5 Three.js), excludes blank & godot-4, and validates metadata", () => {
  const templates = selectOfficialSeedTemplates();
  assert.equal(templates.length, 10);
  assert.deepEqual(
    templates.map((t) => t.skeletonId),
    [...OFFICIAL_SEED_SKELETON_IDS],
  );
  assert.equal(templates.filter((t) => t.engineId === "phaser-2d").length, 5);
  assert.equal(templates.filter((t) => t.engineId === "three-3d").length, 5);
  assert.equal(templates.some((t) => t.skeletonId === "blank" || t.engineId === "godot-4"), false);

  for (const spec of templates) {
    const metadata = buildSeedMetadataForTemplate(spec);
    const validated = validateReleaseMetadataInput(metadata);
    assert.equal(validated.ok, true, `Metadata failed validation for ${spec.skeletonId}`);
    assert.equal(metadata.visibility, "public");
    assert.equal(metadata.projectKey, seedProjectKeyFor(spec.skeletonId));
    assert.ok(metadata.tags.length >= 2 && metadata.tags.length <= 6);
  }
});

test("parseSeedArgs parses flags cleanly and rejects unsupported templates, invalid limit, or unknown flags", () => {
  const defaults = parseSeedArgs([]);
  assert.equal(defaults.dryRun, false);
  assert.equal(defaults.skipExisting, true);
  assert.equal(defaults.force, false);
  assert.equal(defaults.captureLive, false);

  const custom = parseSeedArgs([
    "--dry-run",
    "--portal",
    "https://play.bigsmart.cc",
    "--only",
    "sunlit-cove,sand-kite-rescue",
    "--limit",
    "2",
    "--force",
    "--capture-live",
    "--json",
  ]);
  assert.equal(custom.dryRun, true);
  assert.equal(custom.portal, "https://play.bigsmart.cc");
  assert.deepEqual(custom.only, ["sunlit-cove", "sand-kite-rescue"]);
  assert.equal(custom.limit, 2);
  assert.equal(custom.skipExisting, false);
  assert.equal(custom.force, true);
  assert.equal(custom.captureLive, true);
  assert.equal(custom.json, true);

  assert.throws(() => parseSeedArgs(["--only", "blank"]), /Unsupported/);
  assert.throws(() => parseSeedArgs(["--only", "lantern-hopper"]), /Unsupported/);
  assert.throws(() => parseSeedArgs(["--limit", "0"]), /positive integer/);
  assert.throws(() => parseSeedArgs(["--token", "secret"]), /Unknown option/i);
});

test("resolves and validates compliant 16:9 covers for ALL 10 official templates", async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pm-seed-covers-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));

  const templates = selectOfficialSeedTemplates();
  const seenSources = new Set();
  for (const spec of templates) {
    const cover = await resolveAndValidateTemplateCover({ spec, tempDir });
    assert.ok(
      isApproximately16x9(cover.validated.width, cover.validated.height),
      `Cover for ${spec.skeletonId} is not 16:9 (${cover.validated.width}x${cover.validated.height})`,
    );
    assert.ok(cover.validated.width >= 160 && cover.validated.height >= 90);
    seenSources.add(cover.coverSource);
  }
  assert.ok(seenSources.has("prebuilt_media"));
  assert.ok(seenSources.has("title_backdrop_upscaled"));
  assert.ok(seenSources.has("title_backdrop_letterboxed"));
  assert.ok(seenSources.has("procedural_palette"));
});

test("runs real scaffold + compile + manifest scan + 16:9 cover validation in --dry-run (and via CLI)", async () => {
  const summary = await runSeedCloudCommunity({
    argv: ["--dry-run", "--only", "sunlit-cove,gate-rush,sand-kite-rescue"],
    env: {},
  });
  assert.equal(summary.ok, true);
  assert.equal(summary.dryRun, true);
  assert.equal(summary.counts.dryRun, 3);
  assert.equal(summary.counts.failed, 0);

  for (const item of summary.results) {
    assert.equal(item.status, "dry_run");
    assert.match(item.artifactDigestHex, /^[0-9a-f]{64}$/);
    assert.ok(item.fileCount >= 2);
    assert.ok(item.totalBytes > 1024);
    assert.ok(isApproximately16x9(item.cover.width, item.cover.height));
  }

  // Verify standalone CLI invocation with `--dry-run --only sunlit-cove --json`
  const cli = spawnSync(
    process.execPath,
    [SCRIPT_PATH, "--dry-run", "--only", "sunlit-cove", "--limit", "1", "--json"],
    { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
  );
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.counts.dryRun, 1);
  assert.equal(parsed.results[0].skeletonId, "sunlit-cove");
});

test("skips an existing seed found on a later creator-library page", async () => {
  const cursors = [];
  const result = await runSeedCloudCommunity({
    argv: ["--only", "sunlit-cove"],
    env: { PRESSMAKE_CLOUD_TOKEN: "test-paginated-seed-credentials" },
    fetchImpl: async (input, init) => {
      const url = new URL(input);
      assert.equal(init.method, "GET");
      assert.equal(url.pathname, CLOUD_API_ROUTES.myReleases);
      const cursor = url.searchParams.get("cursor");
      cursors.push(cursor);
      if (!cursor) return Response.json(cloudOk({ items: [], nextCursor: "second-page" }));
      return Response.json(cloudOk({ items: [{
        projectKey: seedProjectKeyFor("sunlit-cove"),
        releaseId: "relseed0000000001",
        playUrl: "https://play.bigsmart.cc/g/relseed0000000001",
        status: "active",
        visibility: "public",
      }], nextCursor: null }));
    },
  });
  assert.deepEqual(cursors, [null, "second-page"]);
  assert.equal(result.counts.skippedExisting, 1);
});

test("publishes end-to-end against loopback portal, skips existing idempotently, supports --force & --capture-live, and redacts token", async (t) => {
  const secretToken = "pm_seed_super_secret_token_9876543210abcdef";
  const server = await startMockSeedCloudServer({ expectedToken: secretToken });
  t.after(() => server.close());

  // Missing token fails fast in non-dry-run mode
  await assert.rejects(
    runSeedCloudCommunity({
      argv: ["--portal", server.origin, "--only", "sunlit-cove"],
      env: {},
    }),
    /PRESSMAKE_CLOUD_TOKEN/,
  );

  // 1. Live publish of 2 curated templates (Phaser + Three.js), exercising --capture-live hook + fallback
  let captureAttempts = 0;
  const firstRun = await runSeedCloudCommunity({
    argv: ["--portal", server.origin, "--only", "sunlit-cove,sand-kite-rescue", "--capture-live"],
    env: { PRESSMAKE_CLOUD_TOKEN: secretToken },
    liveCaptureImpl: async ({ spec, tempDir }) => {
      captureAttempts += 1;
      if (spec.skeletonId === "sunlit-cove") {
        // Produce valid 16:9 1280x720 live PNG
        const rgba = new Uint8Array(640 * 360 * 4);
        rgba.fill(200);
        const livePath = path.join(tempDir, `${spec.skeletonId}-mock-live.png`);
        await writeFile(livePath, encodePngRgba({ width: 640, height: 360, rgba }));
        return livePath;
      }
      // Simulate unavailable browser for second template -> must fall back cleanly
      throw new Error("Simulated headless Chromium unavailable");
    },
  });

  assert.equal(firstRun.ok, true);
  assert.equal(firstRun.counts.published, 2);
  assert.equal(captureAttempts, 2);
  assert.equal(firstRun.results[0].cover.source, "live_capture");
  assert.equal(firstRun.results[1].cover.source, "procedural_palette");
  assert.ok(firstRun.results[1].warnings.some((w) => w.includes("falling back")));
  assert.equal(server.stats.createSessionCalls, 2);
  assert.equal(server.stats.uploadedCovers.length, 2);
  assert.equal(JSON.stringify(firstRun).includes(secretToken), false);

  // 2. Second run with default `--skip-existing` skips both without creating new publish sessions
  const secondRun = await runSeedCloudCommunity({
    argv: ["--portal", server.origin, "--only", "sunlit-cove,sand-kite-rescue"],
    env: { PRESSMAKE_CLOUD_TOKEN: secretToken },
  });
  assert.equal(secondRun.ok, true);
  assert.equal(secondRun.counts.skippedExisting, 2);
  assert.equal(secondRun.counts.published, 0);
  assert.equal(server.stats.createSessionCalls, 2);
  assert.equal(secondRun.results[0].releaseId, firstRun.results[0].releaseId);

  // 3. Third run with `--force --limit 1` publishes a new version for sunlit-cove
  const thirdRun = await runSeedCloudCommunity({
    argv: ["--portal", server.origin, "--only", "sunlit-cove,sand-kite-rescue", "--limit", "1", "--force"],
    env: { PRESSMAKE_CLOUD_TOKEN: secretToken },
  });
  assert.equal(thirdRun.ok, true);
  assert.equal(thirdRun.counts.published, 1);
  assert.equal(server.stats.createSessionCalls, 3);

  // 4. Token redaction when server echoes Authorization token in 401 error
  const leakyServer = await startMockSeedCloudServer({
    expectedToken: secretToken,
    failUnauthorizedWithEcho: true,
  });
  t.after(() => leakyServer.close());

  const failedRun = await runSeedCloudCommunity({
    argv: ["--portal", leakyServer.origin, "--only", "sunlit-cove"],
    env: { PRESSMAKE_CLOUD_TOKEN: secretToken },
  });
  assert.equal(failedRun.ok, false);
  assert.equal(failedRun.counts.failed, 1);
  const serialized = JSON.stringify(failedRun);
  assert.equal(serialized.includes(secretToken), false);
  assert.match(failedRun.results[0].error, /\[REDACTED\]/);
});
