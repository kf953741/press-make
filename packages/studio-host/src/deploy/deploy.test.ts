import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractZipEntries } from "../zip-export.js";
import {
  PUBLISH_RELEASE_MARKER_PATH,
  auditPublishDirectory,
  buildReleaseMarker,
  verifyLiveDeployment,
  blake3Hex,
  cloudflarePagesAssetHash,
  ByoZipDeployAdapter,
  CloudflarePagesDeployAdapter,
  GitHubPagesDeployAdapter,
  S3R2DeployAdapter,
  signAwsSigV4Request,
} from "./index.js";

async function createFixtureArtifactDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-deploy-fixture-"));
  await mkdir(path.join(dir, "assets"), { recursive: true });
  await writeFile(
    path.join(dir, "index.html"),
    '<!doctype html><html><head><title>Sunlit</title></head><body><script src="./assets/main-deadbeef.js"></script></body></html>',
    "utf8",
  );
  await writeFile(
    path.join(dir, "assets/main-deadbeef.js"),
    'console.log("sunlit cove");',
    "utf8",
  );
  await writeFile(
    path.join(dir, "assets/logo.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]),
  );
  return dir;
}

describe("deploy/blake3", () => {
  it("matches official BLAKE3 test vectors across single-chunk and multi-chunk Merkle boundaries", () => {
    const seq = (len: number): Uint8Array => {
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i++) out[i] = i % 251;
      return out;
    };
    expect(blake3Hex(new Uint8Array(0))).toBe(
      "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262",
    );
    expect(blake3Hex(seq(1))).toBe(
      "2d3adedff11b61f14c886e35afa036736dcd87a74d27b5c1510225d0f592e213",
    );
    expect(blake3Hex("abc")).toBe(
      "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85",
    );
    expect(blake3Hex(seq(1025))).toBe(
      "d00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444",
    );
    expect(blake3Hex(seq(2048))).toBe(
      "e776b6028c7cd22a4d0ba182a8bf62205d2ef576467e838ed6f2529b85fba24a",
    );
  });

  it("computes Cloudflare Pages Wrangler-compatible 32-hex asset hashes", () => {
    const payload = Buffer.from("<h1>Play</h1>", "utf8");
    const expected = blake3Hex(`${payload.toString("base64")}html`).slice(0, 32);
    expect(cloudflarePagesAssetHash(payload, ".html")).toBe(expected);
    expect(cloudflarePagesAssetHash(payload, "html")).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("deploy/audit", () => {
  it("hashes every served entry and critical file against the current artifact audit", async () => {
    const dir = await createFixtureArtifactDir();
    try {
      const audit = await auditPublishDirectory(dir);
      const marker = buildReleaseMarker({
        provider: "github-pages", artifactDigestHex: audit.contentFingerprint,
        contentFingerprint: audit.contentFingerprint, entry: "index.html",
        fileCount: audit.fileCount, totalBytes: audit.totalBytes,
      });
      const check = (overridePath?: string, body?: string) => verifyLiveDeployment({
        liveUrl: "https://game.example/release/", audit, expectedMarker: marker,
        criticalPaths: ["assets/main-deadbeef.js"],
        fetchImpl: async (input) => {
          const rel = new URL(String(input)).pathname.slice("/release/".length) || "index.html";
          if (rel === PUBLISH_RELEASE_MARKER_PATH) return Response.json(marker);
          return new Response(rel === overridePath ? body : await readFile(path.join(dir, rel), "utf8"));
        },
      });
      expect(await check()).toMatchObject({
        verifiedLive: true,
        checkedPaths: ["index.html", PUBLISH_RELEASE_MARKER_PATH, "assets/main-deadbeef.js"],
      });
      expect(await check("index.html", "<html>Previous release</html>")).toMatchObject({
        verifiedLive: false, failureReason: expect.stringContaining("index.html"),
      });
      for (const badBody of ["", 'console.log("STALE! cove");']) {
        expect(await check("assets/main-deadbeef.js", badBody)).toMatchObject({
          verifiedLive: false, failureReason: expect.stringContaining("assets/main-deadbeef.js"),
        });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("audits sealed directory with deterministic fingerprint, largest files, and folder breakdown", async () => {
    const dir = await createFixtureArtifactDir();
    try {
      const audit1 = await auditPublishDirectory(dir);
      const audit2 = await auditPublishDirectory(dir);
      expect(audit1.fileCount).toBe(3);
      expect(audit1.contentFingerprint).toBe(audit2.contentFingerprint);
      expect(audit1.contentFingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(audit1.largestFiles.length).toBeLessThanOrEqual(8);
      expect(audit1.largestFiles[0]!.path).toBe("index.html");
      expect(audit1.folders.map((f) => f.folder).sort()).toEqual([".", "assets"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects symlinks, dotfiles, and .env files inside publish directory", async () => {
    const dir = await createFixtureArtifactDir();
    try {
      await writeFile(path.join(dir, ".env.local"), "SECRET=123\n", "utf8");
      await expect(auditPublishDirectory(dir)).rejects.toThrow(/environment secret/i);
      await rm(path.join(dir, ".env.local"));

      await writeFile(path.join(dir, ".DS_Store"), "junk", "utf8");
      await expect(auditPublishDirectory(dir)).rejects.toThrow(/dotfile/i);
      await rm(path.join(dir, ".DS_Store"));

      await symlink(path.join(dir, "index.html"), path.join(dir, "link.html"));
      await expect(auditPublishDirectory(dir)).rejects.toThrow(/symlink/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("deploy/cloudflare-pages", () => {
  it("detects oversized web builds locally, before asking for any upload token", async () => {
    const dir = await createFixtureArtifactDir();
    let requests = 0;
    const fetchImpl: typeof fetch = async () => {
      requests++;
      throw new Error("network reached");
    };
    const adapter = new CloudflarePagesDeployAdapter();
    const config = { accountId: "test1234", projectName: "sunlit", apiToken: "test_token" };
    try {
      // The upload ceiling is on each raw file, not on the ZIP or total package.
      await writeFile(path.join(dir, "game.wasm"), Buffer.alloc(25 * 1024 * 1024 + 1));
      const audit = await auditPublishDirectory(dir);
      expect(audit.warnings).toContainEqual(expect.stringMatching(/game\.wasm.*uncompressed.*not measured download size/));
      await expect(adapter.deploy({ artifactDir: dir, fetchImpl }, config)).rejects.toThrow(
        /game\.wasm.*26214401 bytes.*per-file limit is 25 MiB.*S3\/R2.*No upload was started/,
      );
      expect(requests).toBe(0);

      await writeFile(path.join(dir, "game.wasm"), Buffer.alloc(25 * 1024 * 1024));
      await expect(adapter.deploy({ artifactDir: dir, fetchImpl }, config)).rejects.toThrow(/network reached/);
      expect(requests).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("executes the full 6-step Direct Upload REST flow, verifies live marker, and never leaks secrets", async () => {
    const dir = await createFixtureArtifactDir();
    try {
      const adapter = new CloudflarePagesDeployAdapter();
      const apiToken = "cf_super_secret_token_987654321";
      const uploadJwt = "eyJhbGciOiJIUzI1NiJ9.cf_upload_jwt_secret.sig";
      const steps: string[] = [];
      const uploadedByHash = new Map<string, { value: string; contentType: string }>();
      let deployedManifest: Record<string, string> = {};
      let deployedBranch: string | null = null;

      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        const headers = new Headers(init?.headers);

        if (url.endsWith("/upload-token") && method === "GET") {
          steps.push("upload-token");
          expect(headers.get("authorization")).toBe(`Bearer ${apiToken}`);
          expect(init?.redirect).toBe("manual");
          return new Response(JSON.stringify({ success: true, result: { jwt: uploadJwt } }), { status: 200 });
        }
        if (url.endsWith("/pages/assets/check-missing") && method === "POST") {
          steps.push("check-missing");
          expect(headers.get("authorization")).toBe(`Bearer ${uploadJwt}`);
          const body = JSON.parse(String(init?.body)) as { hashes: string[] };
          // Pretend the last hash (an already-cached static asset) exists in Cloudflare CAS so skippedFileCount === 1
          return new Response(JSON.stringify({ success: true, result: body.hashes.slice(0, -1) }), { status: 200 });
        }
        if (url.endsWith("/pages/assets/upload") && method === "POST") {
          steps.push("upload");
          expect(headers.get("authorization")).toBe(`Bearer ${uploadJwt}`);
          const items = JSON.parse(String(init?.body)) as Array<{
            key: string;
            value: string;
            metadata: { contentType: string };
            base64: boolean;
          }>;
          for (const item of items) {
            expect(item.base64).toBe(true);
            uploadedByHash.set(item.key, { value: item.value, contentType: item.metadata.contentType });
          }
          return new Response(JSON.stringify({ success: true, result: null }), { status: 200 });
        }
        if (url.endsWith("/pages/assets/upsert-hashes") && method === "POST") {
          steps.push("upsert-hashes");
          expect(headers.get("authorization")).toBe(`Bearer ${uploadJwt}`);
          return new Response(JSON.stringify({ success: true, result: true }), { status: 200 });
        }
        if (url.endsWith("/deployments") && method === "POST") {
          steps.push("deployments");
          expect(headers.get("authorization")).toBe(`Bearer ${apiToken}`);
          const form = init?.body as FormData;
          deployedManifest = JSON.parse(String(form.get("manifest"))) as Record<string, string>;
          deployedBranch = form.get("branch") ? String(form.get("branch")) : null;
          return new Response(
            JSON.stringify({
              success: true,
              result: { id: "dep-cf-001", url: "https://sunlit-cove.pages.dev" },
            }),
            { status: 200 },
          );
        }
        if (url === "https://sunlit-cove.pages.dev/" || url === "https://sunlit-cove.pages.dev") {
          steps.push("verify-entry");
          expect(headers.get("cache-control")).toBe("no-cache");
          expect(init?.redirect).toBe("error");
          return new Response(await readFile(path.join(dir, "index.html"), "utf8"));
        }
        if (url === `https://sunlit-cove.pages.dev/${PUBLISH_RELEASE_MARKER_PATH}`) {
          steps.push("verify-marker");
          const markerHash = deployedManifest[`/${PUBLISH_RELEASE_MARKER_PATH}`]!;
          const uploaded = uploadedByHash.get(markerHash);
          const markerBody = uploaded
            ? Buffer.from(uploaded.value, "base64").toString("utf8")
            : "{}";
          return new Response(markerBody, { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url === "https://sunlit-cove.pages.dev/assets/main-deadbeef.js") {
          steps.push("verify-critical");
          return new Response('console.log("sunlit cove");', { status: 200 });
        }
        throw new Error(`Unexpected fetch URL: ${method} ${url}`);
      }) as typeof fetch;

      const receipt = await adapter.deploy(
        {
          artifactDir: dir,
          sourceDigestHex: "a".repeat(64),
          criticalPaths: ["assets/main-deadbeef.js"],
          fetchImpl: mockFetch,
        },
        {
          accountId: "0123456789abcdef0123456789abcdef",
          projectName: "sunlit-cove",
          apiToken,
          branch: "main",
          verifyMaxAttempts: 1,
          verifyRetryDelayMs: 0,
        },
      );

      expect(steps).toEqual([
        "upload-token",
        "check-missing",
        "upload",
        "upsert-hashes",
        "deployments",
        "verify-entry",
        "verify-marker",
        "verify-critical",
      ]);
      expect(deployedBranch).toBe("main");
      expect(Object.keys(deployedManifest)).toContain(`/${PUBLISH_RELEASE_MARKER_PATH}`);
      expect(receipt.verifiedLive).toBe(true);
      expect(receipt.liveUrl).toBe("https://sunlit-cove.pages.dev/");
      expect(receipt.qrSvg).toContain("<svg");
      expect(receipt.skippedFileCount).toBe(1);
      expect(receipt.uploadedFileCount).toBe(3);
      expect(receipt.sourceDigestHex).toBe("a".repeat(64));

      const serialized = JSON.stringify(receipt);
      expect(serialized).not.toContain(apiToken);
      expect(serialized).not.toContain(uploadJwt);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when live verification sees stale marker and redacts tokens from API errors", async () => {
    const dir = await createFixtureArtifactDir();
    try {
      const adapter = new CloudflarePagesDeployAdapter();
      const apiToken = "cf_secret_token_abc12345";
      const uploadJwt = "cf_jwt_secret_xyz98765";

      const staleVerifyFetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/upload-token")) {
          return new Response(JSON.stringify({ success: true, result: { jwt: uploadJwt } }), { status: 200 });
        }
        if (url.endsWith("/check-missing")) {
          return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
        }
        if (url.endsWith("/upsert-hashes")) {
          return new Response(JSON.stringify({ success: true, result: true }), { status: 200 });
        }
        if (url.endsWith("/deployments")) {
          return new Response(
            JSON.stringify({ success: true, result: { id: "dep-stale", url: "https://stale.pages.dev" } }),
            { status: 200 },
          );
        }
        if (url.endsWith(PUBLISH_RELEASE_MARKER_PATH)) {
          return new Response(
            JSON.stringify({ releaseId: "old-release", artifactDigestHex: "0".repeat(64), contentFingerprint: "0".repeat(64) }),
            { status: 200 },
          );
        }
        return new Response(await readFile(path.join(dir, "index.html"), "utf8"));
      }) as typeof fetch;

      await expect(
        adapter.deploy(
          { artifactDir: dir, fetchImpl: staleVerifyFetch },
          {
            accountId: "0123456789abcdef0123456789abcdef",
            projectName: "stale-site",
            apiToken,
            verifyMaxAttempts: 1,
            verifyRetryDelayMs: 0,
          },
        ),
      ).rejects.toThrow(/live verification failed/i);

      const leakyErrorFetch = (async () =>
        new Response(
          JSON.stringify({ success: false, errors: [{ code: 10000, message: `Invalid token ${apiToken}` }] }),
          { status: 401 },
        )) as typeof fetch;

      try {
        await adapter.deploy(
          { artifactDir: dir, fetchImpl: leakyErrorFetch },
          {
            accountId: "0123456789abcdef0123456789abcdef",
            projectName: "err-site",
            apiToken,
          },
        );
        expect.unreachable("Expected error");
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        expect(msg).toContain("[REDACTED]");
        expect(msg).not.toContain(apiToken);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("deploy/s3-r2", () => {
  it("signs AWS SigV4 requests deterministically and validates bucket/HTTPS constraints", () => {
    const signed = signAwsSigV4Request({
      method: "PUT",
      url: new URL("https://acct.r2.cloudflarestorage.com/my-game-bucket/index.html"),
      region: "auto",
      service: "s3",
      accessKeyId: "AKIAEXAMPLE123456",
      secretAccessKey: "secret-key-example-abcdef",
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache, max-age=0" },
      body: Buffer.from("<h1>Hi</h1>", "utf8"),
      now: new Date("2026-01-15T12:34:56.000Z"),
    });
    expect(signed.amzDate).toBe("20260115T123456Z");
    expect(signed.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE123456\/20260115\/auto\/s3\/aws4_request, SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );

    const adapter = new S3R2DeployAdapter();
    expect(() =>
      adapter.validateConfig({
        endpoint: "http://insecure.example.com",
        bucket: "valid-bucket",
        region: "auto",
        accessKeyId: "AKIA1234",
        secretAccessKey: "SECRET1234",
        publicBaseUrl: "https://cdn.example.com/",
      }),
    ).toThrow(/https:\/\//i);
    expect(() =>
      adapter.validateConfig({
        endpoint: "https://acct.r2.cloudflarestorage.com",
        bucket: "Invalid_Bucket.Name",
        region: "auto",
        accessKeyId: "AKIA1234",
        secretAccessKey: "SECRET1234",
        publicBaseUrl: "https://cdn.example.com/",
      }),
    ).toThrow(/bucket/i);
  });

  it("uploads with immutable vs no-cache Cache-Control, verifies live URL, and redacts credentials", async () => {
    const dir = await createFixtureArtifactDir();
    try {
      const adapter = new S3R2DeployAdapter();
      const accessKeyId = "AKIA_SENSITIVE_KEY_1111";
      const secretAccessKey = "S3_SUPER_SECRET_ACCESS_2222";
      const uploadedKeys: string[] = [];
      const uploadedHeaders = new Map<string, Headers>();
      let markerJson = "";

      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        const headers = new Headers(init?.headers);

        if (method === "PUT") {
          expect(headers.get("authorization")).toContain("AWS4-HMAC-SHA256");
          expect(init?.redirect).toBe("manual");
          const parsed = new URL(url);
          uploadedKeys.push(parsed.pathname);
          uploadedHeaders.set(parsed.pathname, headers);
          if (parsed.pathname.endsWith(PUBLISH_RELEASE_MARKER_PATH)) {
            markerJson = Buffer.from(init?.body as Uint8Array).toString("utf8");
          }
          return new Response(null, { status: 200 });
        }
        if (url === "https://games.example.com/sunlit/") {
          return new Response(await readFile(path.join(dir, "index.html"), "utf8"));
        }
        if (url === `https://games.example.com/sunlit/${PUBLISH_RELEASE_MARKER_PATH}`) {
          return new Response(markerJson, { status: 200 });
        }
        if (url === "https://games.example.com/sunlit/assets/main-deadbeef.js") {
          return new Response(await readFile(path.join(dir, "assets/main-deadbeef.js"), "utf8"));
        }
        throw new Error(`Unexpected S3 fetch: ${method} ${url}`);
      }) as typeof fetch;

      const receipt = await adapter.deploy(
        { artifactDir: dir, fetchImpl: mockFetch },
        {
          endpoint: "https://acct.r2.cloudflarestorage.com",
          bucket: "pressmake-games",
          region: "auto",
          accessKeyId,
          secretAccessKey,
          keyPrefix: "sunlit",
          publicBaseUrl: "https://games.example.com/sunlit/",
          verifyMaxAttempts: 1,
          verifyRetryDelayMs: 0,
        },
      );

      expect(uploadedKeys[uploadedKeys.length - 1]).toBe(
        `/pressmake-games/sunlit/${PUBLISH_RELEASE_MARKER_PATH}`,
      );
      expect(
        uploadedHeaders.get("/pressmake-games/sunlit/assets/main-deadbeef.js")?.get("cache-control"),
      ).toBe("public, max-age=31536000, immutable");
      expect(
        uploadedHeaders.get("/pressmake-games/sunlit/index.html")?.get("cache-control"),
      ).toBe("no-cache, max-age=0");
      expect(
        uploadedHeaders.get(`/pressmake-games/sunlit/${PUBLISH_RELEASE_MARKER_PATH}`)?.get("cache-control"),
      ).toBe("no-cache, max-age=0");

      expect(receipt.verifiedLive).toBe(true);
      expect(receipt.qrSvg).toContain("<svg");
      const receiptJson = JSON.stringify(receipt);
      expect(receiptJson).not.toContain(accessKeyId);
      expect(receiptJson).not.toContain(secretAccessKey);

      const failingFetch = (async () =>
        new Response(`AccessDenied for ${accessKeyId} / ${secretAccessKey}`, { status: 403 })) as typeof fetch;
      try {
        await adapter.deploy(
          { artifactDir: dir, fetchImpl: failingFetch },
          {
            endpoint: "https://acct.r2.cloudflarestorage.com",
            bucket: "pressmake-games",
            region: "auto",
            accessKeyId,
            secretAccessKey,
            publicBaseUrl: "https://games.example.com/",
          },
        );
        expect.unreachable("Expected error");
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        expect(msg).not.toContain(accessKeyId);
        expect(msg).not.toContain(secretAccessKey);
        expect(msg).toContain("[REDACTED]");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("deploy/github-pages", () => {
  it("rejects source branches and refuses an unrelated existing branch before uploading blobs", async () => {
    const dir = await createFixtureArtifactDir();
    try {
      const adapter = new GitHubPagesDeployAdapter();
      const config = { owner: "owner", repo: "project", token: "test-deploy-token" };
      const requests: string[] = [];
      const fetchImpl: typeof fetch = async (request, init) => {
        expect(init?.method).toBe("GET");
        const url = String(request);
        requests.push(url);
        if (url.endsWith("/git/ref/heads/gh-pages")) return Response.json({ object: { sha: "existing" } });
        if (url.endsWith("/git/commits/existing")) return Response.json({ tree: { sha: "current-tree" } });
        return Response.json({ tree: [{ path: "README.md", type: "blob", mode: "100644", sha: "existing-file" }] });
      };
      for (const branch of ["main", "master", "develop", "HEAD"]) {
        await expect(adapter.deploy({ artifactDir: dir, fetchImpl }, { ...config, branch })).rejects.toThrow(/dedicated/);
      }
      expect(requests).toEqual([]);
      await expect(adapter.deploy({ artifactDir: dir, fetchImpl }, config)).rejects.toThrow(/existing files/);
      expect(requests).toHaveLength(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("commits blobs, tree, commit, updates ref with CNAME, and verifies live Pages URL", async () => {
    const dir = await createFixtureArtifactDir();
    try {
      const adapter = new GitHubPagesDeployAdapter();
      const token = "ghp_secret_deploy_token_9999";
      let blobIdx = 0;
      const blobContentBySha = new Map<string, string>();
      let treePaths: string[] = [];
      let updatedRefSha = "";
      let markerJson = "";

      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        const headers = new Headers(init?.headers);

        if (url.endsWith("/git/ref/heads/gh-pages") && method === "GET") {
          expect(headers.get("authorization")).toBe(`Bearer ${token}`);
          expect(init?.redirect).toBe("manual");
          return new Response(JSON.stringify({ object: { sha: "parent-commit-sha" } }), { status: 200 });
        }
        if (url.endsWith("/git/commits/parent-commit-sha") && method === "GET") {
          return Response.json({ tree: { sha: "parent-tree" } });
        }
        if (url.endsWith("/git/trees/parent-tree") && method === "GET") {
          return Response.json({ tree: [{ path: PUBLISH_RELEASE_MARKER_PATH, type: "blob", mode: "100644", sha: "previous-marker" }] });
        }
        if (url.endsWith("/git/blobs/previous-marker")) {
          return Response.json({
            encoding: "base64",
            content: Buffer.from(JSON.stringify({
              schemaVersion: 1, provider: "github-pages", releaseId: "previous",
              artifactDigestHex: "a".repeat(64), contentFingerprint: "b".repeat(64),
            })).toString("base64"),
          });
        }
        if (url.endsWith("/git/blobs") && method === "POST") {
          const body = JSON.parse(String(init?.body)) as { content: string; encoding: string };
          const sha = `blob-sha-${++blobIdx}`;
          const decoded = Buffer.from(body.content, "base64").toString("utf8");
          blobContentBySha.set(sha, decoded);
          if (decoded.includes('"schemaVersion": 1')) markerJson = decoded;
          return new Response(JSON.stringify({ sha }), { status: 201 });
        }
        if (url.endsWith("/git/trees") && method === "POST") {
          const body = JSON.parse(String(init?.body)) as { tree: Array<{ path: string; sha: string }> };
          treePaths = body.tree.map((t) => t.path);
          return new Response(JSON.stringify({ sha: "tree-sha-1" }), { status: 201 });
        }
        if (url.endsWith("/git/commits") && method === "POST") {
          return new Response(JSON.stringify({ sha: "commit-sha-final" }), { status: 201 });
        }
        if (url.endsWith("/git/refs/heads/gh-pages") && method === "PATCH") {
          const body = JSON.parse(String(init?.body)) as { sha: string };
          expect(body).toEqual({ sha: "commit-sha-final", force: false });
          updatedRefSha = body.sha;
          return new Response(JSON.stringify({ object: { sha: body.sha } }), { status: 200 });
        }
        if (url === "https://play.sunlit.example/") {
          return new Response(await readFile(path.join(dir, "index.html"), "utf8"));
        }
        if (url === `https://play.sunlit.example/${PUBLISH_RELEASE_MARKER_PATH}`) {
          return new Response(markerJson, { status: 200 });
        }
        if (url === "https://play.sunlit.example/assets/main-deadbeef.js") {
          return new Response(await readFile(path.join(dir, "assets/main-deadbeef.js"), "utf8"));
        }
        throw new Error(`Unexpected GitHub fetch: ${method} ${url}`);
      }) as typeof fetch;

      const receipt = await adapter.deploy(
        { artifactDir: dir, fetchImpl: mockFetch },
        {
          owner: "example-studio",
          repo: "sunlit-cove",
          token,
          cname: "play.sunlit.example",
          verifyMaxAttempts: 1,
          verifyRetryDelayMs: 0,
        },
      );

      expect(updatedRefSha).toBe("commit-sha-final");
      expect(treePaths).toContain("CNAME");
      expect(treePaths).toContain(".nojekyll");
      expect(treePaths).toContain(PUBLISH_RELEASE_MARKER_PATH);
      expect(receipt.deploymentId).toBe("commit-sha-final");
      expect(receipt.liveUrl).toBe("https://play.sunlit.example/");
      expect(receipt.verifiedLive).toBe(true);
      expect(JSON.stringify(receipt)).not.toContain(token);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates CNAME when artifact includes CNAME and omits /<repo>/ for <owner>.github.io repos", async () => {
    const dir = await createFixtureArtifactDir();
    try {
      await writeFile(path.join(dir, "CNAME"), "old.example.com\n", "utf8");
      const adapter = new GitHubPagesDeployAdapter();
      const token = "ghp_secret_user_site_token_1234";
      let blobIdx = 0;
      let treePaths: string[] = [];
      let markerJson = "";

      const makeMockFetch = (expectedOrigin: string) =>
        (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.endsWith("/git/ref/heads/gh-pages") && method === "GET") {
            return new Response(JSON.stringify({ object: { sha: "parent-sha" } }), { status: 200 });
          }
          if (url.endsWith("/git/commits/parent-sha") && method === "GET") {
            return Response.json({ tree: { sha: "parent-tree" } });
          }
          if (url.endsWith("/git/trees/parent-tree") && method === "GET") {
            return Response.json({ tree: [] });
          }
          if (url.endsWith("/git/blobs") && method === "POST") {
            const body = JSON.parse(String(init?.body)) as { content: string };
            const decoded = Buffer.from(body.content, "base64").toString("utf8");
            if (decoded.includes('"schemaVersion": 1')) markerJson = decoded;
            return new Response(JSON.stringify({ sha: `blob-${++blobIdx}` }), { status: 201 });
          }
          if (url.endsWith("/git/trees") && method === "POST") {
            const body = JSON.parse(String(init?.body)) as { tree: Array<{ path: string }> };
            treePaths = body.tree.map((t) => t.path);
            return new Response(JSON.stringify({ sha: "tree-sha" }), { status: 201 });
          }
          if (url.endsWith("/git/commits") && method === "POST") {
            return new Response(JSON.stringify({ sha: "commit-sha" }), { status: 201 });
          }
          if (url.endsWith("/git/refs/heads/gh-pages") && method === "PATCH") {
            return new Response(JSON.stringify({ object: { sha: "commit-sha" } }), { status: 200 });
          }
          if (url === `${expectedOrigin}/`) {
            return new Response(await readFile(path.join(dir, "index.html"), "utf8"));
          }
          if (url === `${expectedOrigin}/${PUBLISH_RELEASE_MARKER_PATH}`) {
            return new Response(markerJson, { status: 200 });
          }
          if (url === `${expectedOrigin}/assets/main-deadbeef.js`) {
            return new Response(await readFile(path.join(dir, "assets/main-deadbeef.js"), "utf8"));
          }
          throw new Error(`Unexpected GitHub fetch: ${method} ${url}`);
        }) as typeof fetch;

      // 1) Duplicate CNAME in artifact + config.cname must produce strictly 1 CNAME entry in git tree
      await adapter.deploy(
        { artifactDir: dir, fetchImpl: makeMockFetch("https://new.example.com") },
        {
          owner: "ExampleStudio",
          repo: "sunlit-cove",
          token,
          cname: "new.example.com",
          verifyMaxAttempts: 1,
          verifyRetryDelayMs: 0,
        },
      );
      expect(treePaths.filter((p) => p === "CNAME")).toHaveLength(1);

      // 2) User/org Pages repo <owner>.github.io omits /<repo>/ in defaultLiveUrl
      await rm(path.join(dir, "CNAME"));
      const userSiteReceipt = await adapter.deploy(
        { artifactDir: dir, fetchImpl: makeMockFetch("https://examplestudio.github.io") },
        {
          owner: "ExampleStudio",
          repo: "ExampleStudio.github.io",
          token,
          verifyMaxAttempts: 1,
          verifyRetryDelayMs: 0,
        },
      );
      expect(userSiteReceipt.liveUrl).toBe("https://examplestudio.github.io/");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("deploy/byo-zip", () => {
  it("writes deterministic deployable ZIP atomically with release marker and optional launchers", async () => {
    const dir = await createFixtureArtifactDir();
    const outDir = await mkdtemp(path.join(os.tmpdir(), "pm-byo-zip-out-"));
    try {
      const adapter = new ByoZipDeployAdapter();
      const outZipPath = path.join(outDir, "sunlit-cove.zip");
      const receipt = await adapter.deploy(
        { artifactDir: dir, projectTitle: "Sunlit Cove" },
        {
          outZipPath,
          authorizedRoot: outDir,
          includeDoubleClickLaunchers: true,
          plannedLiveUrl: "https://sunlit.example.com/",
        },
      );

      expect(receipt.provider).toBe("byo-zip");
      expect(receipt.verifiedLive).toBe(false);
      expect(receipt.localOutputPath).toBeTruthy();
      expect(receipt.qrSvg).toContain("<svg");

      const zipBytes = await readFile(receipt.localOutputPath!);
      const extracted = extractZipEntries(zipBytes);
      expect(extracted.has("index.html")).toBe(true);
      expect(extracted.has("assets/main-deadbeef.js")).toBe(true);
      expect(extracted.has(PUBLISH_RELEASE_MARKER_PATH)).toBe(true);
      expect(extracted.has("Launch-macOS.command")).toBe(true);
      expect(extracted.has("Launch-Windows.bat")).toBe(true);
      expect(extracted.has("Launch-Linux.sh")).toBe(true);
      expect(extracted.has("README-PLAY.txt")).toBe(true);

      const modes = new Map<string, number>();
      let offset = zipBytes.readUInt32LE(zipBytes.length - 6);
      while (zipBytes.readUInt32LE(offset) === 0x02014b50) {
        const nameLength = zipBytes.readUInt16LE(offset + 28);
        const name = zipBytes.toString("utf8", offset + 46, offset + 46 + nameLength);
        expect(zipBytes.readUInt16LE(offset + 4)).toBe((3 << 8) | 20);
        modes.set(name, zipBytes.readUInt32LE(offset + 38) >>> 16);
        offset += 46 + nameLength + zipBytes.readUInt16LE(offset + 30) + zipBytes.readUInt16LE(offset + 32);
      }
      expect(modes.get("Launch-macOS.command")).toBe(0o100755);
      expect(modes.get("Launch-Linux.sh")).toBe(0o100755);
      expect(modes.get("index.html")).toBe(0o100644);
      await writeFile(path.join(dir, "launch-linux.SH"), "fixture");
      await expect(adapter.deploy({ artifactDir: dir }, {
        outZipPath: path.join(outDir, "collision.zip"), includeDoubleClickLaunchers: true,
      })).rejects.toThrow(/collides with a generated launcher/i);

      const marker = JSON.parse(extracted.get(PUBLISH_RELEASE_MARKER_PATH)!.toString("utf8")) as {
        releaseId: string;
        contentFingerprint: string;
      };
      expect(marker.releaseId).toBe(receipt.releaseMarker.releaseId);
      expect(marker.contentFingerprint).toBe(receipt.contentFingerprint);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(outDir, { recursive: true, force: true });
    }
  });
});
