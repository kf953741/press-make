import { sha256Hex } from "@pressmake/protocol/node";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkForAppUpdates,
  compareSemver,
  DEFAULT_GITHUB_REPO_SLUG,
  MAX_STAGED_ART_KIT_BYTES,
  runDesktopReleaseCheck,
} from "./release-check.js";
import { closeSmokeHttpServer, listenSmokeHttpServer } from "./smoke-http-server.js";

const dirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-release-check-"));
  dirs.push(dir);
  return dir;
}

async function writeEngineFixtures(stageDir: string): Promise<void> {
  for (const relative of [
    "dist/combat-feel-2d.js",
    "engine-libs/phaser/package.json",
    "engine-libs/phaser/dist/phaser.js",
    "engine-libs/phaser/dist/phaser.esm.js",
    "engine-libs/phaser/src/phaser.js",
    "engine-libs/three/package.json",
    "engine-libs/three/build/three.module.js",
    "engine-libs/three/build/three.core.js",
    "engine-libs/three/build/three.cjs",
    "engine-libs/three/build/three.webgpu.js",
    "engine-libs/three/build/three.tsl.js",
    "engine-libs/three/examples/jsm/libs/draco/gltf/draco_wasm_wrapper.js",
    "engine-libs/three/examples/jsm/libs/draco/gltf/draco_decoder.wasm",
    "engine-libs/@pressmake/game-sdk/dist/index.js",
    "engine-libs/@pressmake/three-runtime/dist/index.js",
    "typecheck/manifest.json",
    "typecheck/node_modules/typescript/package.json",
    "typecheck/node_modules/typescript/lib/typescript.js",
    "typecheck/node_modules/typescript/lib/lib.es2022.d.ts",
    "typecheck/node_modules/typescript/lib/lib.dom.d.ts",
    "typecheck/node_modules/typescript/lib/lib.dom.iterable.d.ts",
    "typecheck/node_modules/@types/three/package.json",
    "typecheck/node_modules/@types/three/index.d.ts",
    "typecheck/node_modules/@types/webxr/package.json",
    "typecheck/node_modules/@webgpu/types/package.json",
    "typecheck/node_modules/@types/stats.js/package.json",
    "typecheck/node_modules/fflate/package.json",
    "typecheck/node_modules/meshoptimizer/package.json",
  ]) {
    const file = path.join(stageDir, "extra-runtime", relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "fixture");
  }
}

afterEach(async () => {
  for (const d of dirs.splice(0)) {
    await rm(d, { recursive: true, force: true });
  }
});

describe("packaged smoke HTTP fixtures", () => {
  it.each(["request headers", "response"] as const)("closes the listener with unfinished %s on a keep-alive connection", async (part) => {
    const server = createServer((_req, res) => res.write("Preview response still in progress"));
    const port = await listenSmokeHttpServer(server);
    const accepted = once(server, "connection");
    const client = createConnection(port, "127.0.0.1");
    try {
      const [[serverSocket]] = await Promise.all([accepted, once(client, "connect")]);
      const request = "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n";
      if (part === "request headers") {
        const received = once(serverSocket, "data");
        client.write(request);
        await received;
      } else {
        const received = once(client, "data");
        client.write(request + "\r\n");
        const [headers] = await received;
        expect(String(headers)).toContain("HTTP/1.1 200 OK");
      }

      const closed = once(server, "close", { signal: AbortSignal.timeout(2_000) });
      await Promise.all([closed, closeSmokeHttpServer(server)]);
      expect(server.listening).toBe(false);
    } finally {
      client.destroy();
      server.closeAllConnections();
      await closeSmokeHttpServer(server);
    }
  });
});

describe("compareSemver", () => {
  it("compares standard and prerelease SemVer 2.0 versions accurately", () => {
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
    expect(compareSemver("v1.2.3", "1.2.3+build.9")).toBe(0);
    expect(compareSemver("1.2.3", "1.2.4")).toBe(-1);
    expect(compareSemver("2.0.0", "1.9.9")).toBe(1);
    expect(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.2")).toBe(-1);
    expect(compareSemver("1.0.0-alpha.2", "1.0.0-beta.1")).toBe(-1);
    expect(compareSemver("1.0.0-beta.1", "1.0.0")).toBe(-1);
    expect(() => compareSemver("not-a-version", "1.0.0")).toThrow(/Invalid SemVer/);
  });
});

describe("checkForAppUpdates", () => {
  it("stays strictly disabled during smoke tests and opt-out with zero network calls", async () => {
    const dir = await makeTempDir();
    const fetchImpl = vi.fn();

    const smoke = await checkForAppUpdates({
      currentVersion: "0.1.0",
      cacheFilePath: path.join(dir, "cache.json"),
      isSmokeTest: true,
      fetchImpl,
    });
    expect(smoke.status).toBe("disabled");
    expect(smoke.reason).toBe("smoke_test");

    const optedOut = await checkForAppUpdates({
      currentVersion: "0.1.0",
      cacheFilePath: path.join(dir, "cache.json"),
      optOut: true,
      fetchImpl,
    });
    expect(optedOut.status).toBe("disabled");
    expect(optedOut.reason).toBe("opt_out");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fetches GitHub latest release with redirect:manual, caches for TTL, and refreshes after TTL", async () => {
    const dir = await makeTempDir();
    const cacheFilePath = path.join(dir, "update-cache.json");
    const calls: Array<{ url: string; redirect: string | undefined }> = [];

    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, redirect: init?.redirect });
      return new Response(
        JSON.stringify({
          tag_name: "v0.4.0",
          html_url: "https://github.com/kf953741/press-make/releases/tag/v0.4.0",
          published_at: "2026-11-30T10:00:00Z",
          body: "Multiplayer SDK & Export Factory",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    expect(DEFAULT_GITHUB_REPO_SLUG).toBe("kf953741/press-make");

    const t0 = 1_700_000_000_000;
    const first = await checkForAppUpdates({
      currentVersion: "0.1.0",
      cacheFilePath,
      fetchImpl,
      nowMs: t0,
      ttlMs: 6 * 60 * 60 * 1000,
    });

    expect(first.status).toBe("update_available");
    expect(first.updateAvailable).toBe(true);
    expect(first.latestVersion).toBe("0.4.0");
    expect(first.fromCache).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.github.com/repos/kf953741/press-make/releases/latest");
    expect(calls[0]!.redirect).toBe("manual");

    // Within 6h TTL -> served from cache with 0 network calls
    const cached = await checkForAppUpdates({
      currentVersion: "0.1.0",
      repoSlug: "kf953741/press-make",
      cacheFilePath,
      fetchImpl,
      nowMs: t0 + 60_000,
      ttlMs: 6 * 60 * 60 * 1000,
    });
    expect(cached.fromCache).toBe(true);
    expect(cached.status).toBe("update_available");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // After TTL -> re-fetches; if currentVersion is already 0.4.0 -> up_to_date
    const refreshed = await checkForAppUpdates({
      currentVersion: "0.4.0",
      repoSlug: "kf953741/press-make",
      cacheFilePath,
      fetchImpl,
      nowMs: t0 + 7 * 60 * 60 * 1000,
      ttlMs: 6 * 60 * 60 * 1000,
    });
    expect(refreshed.fromCache).toBe(false);
    expect(refreshed.status).toBe("up_to_date");
    expect(refreshed.updateAvailable).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("aborts a stalled response body after the headers arrive", async () => {
    const dir = await makeTempDir();
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"tag_name":')); },
    });
    let signal: AbortSignal | null | undefined;
    const result = await checkForAppUpdates({
      currentVersion: "0.1.0", cacheFilePath: path.join(dir, "updates.json"), timeoutMs: 20,
      fetchImpl: async (_url, init) => {
        signal = init?.signal;
        return new Response(body, { status: 200 });
      },
    });
    expect(result).toMatchObject({ status: "error", error: expect.stringMatching(/timed out/i) });
    expect(signal?.aborted).toBe(true);
  });

  it("blocks 3xx redirects and handles offline/network errors gracefully without throwing", async () => {
    const dir = await makeTempDir();

    const redirectRes = await checkForAppUpdates({
      currentVersion: "0.1.0",
      cacheFilePath: path.join(dir, "c1.json"),
      fetchImpl: async () => new Response(null, { status: 302, headers: { Location: "http://evil.invalid" } }),
    });
    expect(redirectRes.status).toBe("error");
    expect(redirectRes.error).toMatch(/redirect/i);

    const offlineRes = await checkForAppUpdates({
      currentVersion: "0.1.0",
      cacheFilePath: path.join(dir, "c2.json"),
      fetchImpl: async () => {
        throw new Error("ENOTFOUND api.github.com");
      },
    });
    expect(offlineRes.status).toBe("error");
    expect(offlineRes.updateAvailable).toBe(false);
    expect(offlineRes.error).toContain("ENOTFOUND");

    const fetchSpy = vi.fn();
    for (const badSlug of ["./repo", "../repo", "owner/.", "owner/..", "owner/foo..bar", "a..b/repo"]) {
      const res = await checkForAppUpdates({
        currentVersion: "0.1.0",
        repoSlug: badSlug,
        cacheFilePath: path.join(dir, "c-bad.json"),
        fetchImpl: fetchSpy,
      });
      expect(res.status).toBe("error");
      expect(res.error).toMatch(/Invalid GitHub repository slug/i);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("handles timeout aborts without leaking unhandled promise rejections", async () => {
    const dir = await makeTempDir();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const res = await checkForAppUpdates({
        currentVersion: "0.1.0",
        cacheFilePath: path.join(dir, "c-timeout.json"),
        timeoutMs: 25,
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                setTimeout(() => reject(new Error("late abort failure")), 10);
              },
              { once: true },
            );
          }),
      });
      expect(res.status).toBe("error");
      expect(res.error).toMatch(/Timed out/i);
      await new Promise((r) => setTimeout(r, 40));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("runDesktopReleaseCheck", () => {
  it("audits version parity, required build & staged artifacts, art-kit parity & 12 MB budget, smoke flag hygiene, and signing readiness", async () => {
    const root = await makeTempDir();
    const desktopDir = path.join(root, "apps", "desktop");
    const stageDir = path.join(root, "stage");

    await mkdir(path.join(desktopDir, "dist", "main"), { recursive: true });
    await mkdir(path.join(desktopDir, "dist", "preload"), { recursive: true });
    await mkdir(path.join(stageDir, "renderer"), { recursive: true });
    await mkdir(path.join(stageDir, "dist"), { recursive: true });
    await writeEngineFixtures(stageDir);
    for (const relative of [
      "extra-runtime/scripts/process_actor_glb.py",
      "extra-runtime/worker/behavior-module-quickjs.wasm",
    ]) {
      const staged = path.join(stageDir, relative);
      await mkdir(path.dirname(staged), { recursive: true });
      await writeFile(staged, "fixture");
    }
    const payloadBytes = Buffer.from("Verified offline art-kit fixture");
    const relativePath = "hdri/fixture.hdr";
    const manifestFixture = JSON.stringify({
      schemaVersion: 1, generator: "fixture", totalBytes: payloadBytes.length, maxBudgetBytes: 2 * payloadBytes.length,
      entries: [{ id: "fixture", kind: "hdri", relativePath, bytes: payloadBytes.length, sha256: sha256Hex(payloadBytes), format: "hdr" }],
    }, null, 2) + "\n";
    const kitbashFixture = "# PressMake parametric kitbash builder\nprint('ok')\n";
    await mkdir(path.join(root, "packages", "core", "assets", "art-kit"), { recursive: true });
    await mkdir(path.join(root, "packages", "core", "scripts", "kitbash"), { recursive: true });
    await mkdir(path.join(stageDir, "extra-runtime", "art-kit"), { recursive: true });
    await mkdir(path.join(stageDir, "extra-runtime", "kitbash"), { recursive: true });
    const sourceArtKit = path.join(root, "packages", "core", "assets", "art-kit");
    const stagedArtKit = path.join(stageDir, "extra-runtime", "art-kit");
    for (const dir of [sourceArtKit, stagedArtKit]) {
      await mkdir(path.join(dir, "hdri"));
      await writeFile(path.join(dir, "manifest.json"), manifestFixture);
      await writeFile(path.join(dir, relativePath), payloadBytes);
    }
    await writeFile(path.join(root, "packages", "core", "scripts", "kitbash", "build_kitbash.py"), kitbashFixture);
    await writeFile(path.join(stageDir, "extra-runtime", "kitbash", "build_kitbash.py"), kitbashFixture);

    await writeFile(path.join(stageDir, "dist", "main.mjs"), "// staged main");
    await writeFile(path.join(stageDir, "dist", "packaged-smoke.mjs"), "// staged smoke");
    await writeFile(path.join(stageDir, "dist", "preload.cjs"), "// staged preload");
    await mkdir(path.join(stageDir, "extra-runtime", "worker"), { recursive: true });

    await writeFile(path.join(desktopDir, "package.json"), JSON.stringify({ version: "1.0.0" }));
    await writeFile(path.join(desktopDir, "dist", "main", "index.js"), "// main");
    await writeFile(path.join(desktopDir, "dist", "main", "packaged-smoke.js"), "// dev smoke");
    await writeFile(path.join(desktopDir, "dist", "preload", "index.cjs"), "// preload");
    await writeFile(path.join(stageDir, "renderer", "index.html"), "<!doctype html>");
    await writeFile(path.join(stageDir, "renderer", "app.js"), "// app");
    await writeFile(path.join(stageDir, "renderer", "glb-webgl.js"), "// webgl");
    await writeFile(path.join(stageDir, "extra-runtime", "worker", "pressmake-mcp.mjs"), "// mcp");
    await writeFile(path.join(stageDir, "extra-runtime", "worker", "studio-worker.mjs"), "// studio worker");
    await writeFile(path.join(stageDir, "extra-runtime", "worker", "acp-stdio-relay.mjs"), "// acp relay");

    const okReport = await runDesktopReleaseCheck({
      appVersion: "1.0.0",
      desktopDir,
      repoRoot: root,
      stageDir,
      platform: "darwin",
      env: {},
    });
    expect(okReport.ok, JSON.stringify(okReport.errors)).toBe(true);
    expect(okReport.errors).toEqual([]);
    expect(okReport.warnings.length).toBeGreaterThan(0); // missing signing creds advisory
    expect(okReport.engineLibsBreakdown).toBeDefined();
    expect(okReport.engineLibsBreakdown?.phaser.files).toBe(4);
    expect(okReport.engineLibsBreakdown?.three.files).toBe(8);
    expect(okReport.engineLibsBreakdown?.gameSdk.files).toBe(1);
    expect(okReport.engineLibsBreakdown?.threeRuntime.files).toBe(1);
    expect(okReport.engineLibsBreakdown?.total.files).toBe(14);
    expect(okReport.checks.find((c) => c.id === "staged_budget:engine-libs")?.status).toBe("pass");
    expect(okReport.checks.find((c) => c.id === "staged_budget:engine-libs/phaser")?.status).toBe("pass");
    expect(okReport.checks.find((c) => c.id === "staged_budget:engine-libs/three")?.status).toBe("pass");
    expect(okReport.checks.find((c) => c.id === "staged_budget:typecheck")?.status).toBe("pass");
    expect(okReport.typecheckMetrics?.files).toBe(13);
    expect(okReport.checks.find((c) => c.id === "staged_hygiene:no_duplicate_main_quickjs_wasm")?.status).toBe("pass");

    const stagedPayload = path.join(stagedArtKit, relativePath);
    async function auditPayloadFailure(message: RegExp) {
      const report = await runDesktopReleaseCheck({
        appVersion: "1.0.0", desktopDir, repoRoot: root, stageDir, platform: "darwin", env: {},
      });
      expect(report.ok).toBe(false);
      expect(report.checks.find(check => check.id === "staged_integrity:art-kit")).toMatchObject({
        status: "fail", message: expect.stringMatching(message),
      });
      expect(report.checks.find(check => check.id === "staged_parity:art-kit/manifest.json")?.status).toBe("pass");
    }
    await rm(stagedPayload);
    await auditPayloadFailure(/ENOENT/);
    const wrong = Buffer.from(payloadBytes);
    wrong[0] = 0;
    await writeFile(stagedPayload, wrong);
    await auditPayloadFailure(/integrity check failed.*sha256/);
    if (process.platform !== "win32") {
      await rm(stagedPayload);
      await symlink(path.join(sourceArtKit, relativePath), stagedPayload);
      await auditPayloadFailure(/symlink/i);
      await rm(stagedPayload);
    }
    await writeFile(stagedPayload, payloadBytes);

    // Tampered manifest / kitbash script and over-budget art-kit must fail release check
    await writeFile(path.join(stageDir, "extra-runtime", "art-kit", "manifest.json"), "{\"tampered\":true}\n");
    await writeFile(path.join(stageDir, "extra-runtime", "art-kit", "oversized.bin"), Buffer.alloc(MAX_STAGED_ART_KIT_BYTES + 1024));
    await rm(path.join(stageDir, "extra-runtime/scripts/process_actor_glb.py"));
    await rm(path.join(stageDir, "extra-runtime/engine-libs/@pressmake/three-runtime/dist/index.js"));
    const badReport = await runDesktopReleaseCheck({
      appVersion: "2.0.0",
      desktopDir,
      repoRoot: root,
      stageDir,
      platform: "darwin",
      env: { PRESSMAKE_SMOKE_TEST: "1" },
      requireSigning: true,
    });
    expect(badReport.ok).toBe(false);
    expect(badReport.errors.join(" ")).toContain("process_actor_glb.py");
    expect(badReport.errors.join(" ")).toContain("three-runtime/dist/index.js");
    expect(badReport.errors.join(" ")).toContain("differs from source");
    expect(badReport.errors.join(" ")).toContain("exceeds 12.00 MB budget");
    expect(badReport.errors.some((e) => e.includes("does not match"))).toBe(true);
    expect(badReport.errors.some((e) => e.includes("Smoke test"))).toBe(true);
    expect(badReport.errors.some((e) => e.includes("Code signing"))).toBe(true);
  });

  it("verifies staged Desktop bundles include Electron shared verification transport without playwright-core", async () => {
    const root = await makeTempDir();
    const desktopDir = path.join(root, "apps", "desktop");
    const stageDir = path.join(root, "stage");

    await mkdir(path.join(desktopDir, "dist", "main"), { recursive: true });
    await mkdir(path.join(desktopDir, "dist", "preload"), { recursive: true });
    await mkdir(path.join(stageDir, "renderer"), { recursive: true });
    await mkdir(path.join(stageDir, "dist"), { recursive: true });
    await mkdir(path.join(stageDir, "extra-runtime", "worker"), { recursive: true });
    await writeEngineFixtures(stageDir);
    await mkdir(path.join(stageDir, "extra-runtime", "scripts"), { recursive: true });
    await mkdir(path.join(root, "packages", "core", "assets", "art-kit", "hdri"), { recursive: true });
    await mkdir(path.join(stageDir, "extra-runtime", "art-kit", "hdri"), { recursive: true });
    await mkdir(path.join(root, "packages", "core", "scripts", "kitbash"), { recursive: true });
    await mkdir(path.join(stageDir, "extra-runtime", "kitbash"), { recursive: true });

    const payloadBytes = Buffer.from("art-kit-bytes");
    const manifestFixture = JSON.stringify({
      schemaVersion: 1,
      generator: "fixture",
      totalBytes: payloadBytes.length,
      maxBudgetBytes: 1024,
      entries: [{ id: "h", kind: "hdri", relativePath: "hdri/a.hdr", bytes: payloadBytes.length, sha256: sha256Hex(payloadBytes), format: "hdr" }],
    });
    for (const dir of [path.join(root, "packages", "core", "assets", "art-kit"), path.join(stageDir, "extra-runtime", "art-kit")]) {
      await writeFile(path.join(dir, "manifest.json"), manifestFixture);
      await writeFile(path.join(dir, "hdri/a.hdr"), payloadBytes);
    }
    for (const f of [
      path.join(root, "packages", "core", "scripts", "kitbash", "build_kitbash.py"),
      path.join(stageDir, "extra-runtime", "kitbash", "build_kitbash.py"),
    ]) {
      await writeFile(f, "print('ok')\n");
    }
    await writeFile(path.join(desktopDir, "package.json"), JSON.stringify({ version: "1.0.0" }));
    await writeFile(path.join(desktopDir, "dist", "main", "index.js"), "// main");
    await writeFile(path.join(desktopDir, "dist", "main", "packaged-smoke.js"), "// dev smoke");
    await writeFile(path.join(desktopDir, "dist", "preload", "index.cjs"), "// preload");
    await writeFile(path.join(stageDir, "renderer", "index.html"), "<!doctype html>");
    await writeFile(path.join(stageDir, "renderer", "app.js"), "// app");
    await writeFile(path.join(stageDir, "renderer", "glb-webgl.js"), "// webgl");
    await writeFile(path.join(stageDir, "extra-runtime", "scripts", "process_actor_glb.py"), "# py");
    await writeFile(path.join(stageDir, "extra-runtime", "worker", "pressmake-mcp.mjs"), "// mcp");
    await writeFile(path.join(stageDir, "extra-runtime", "worker", "acp-stdio-relay.mjs"), "// acp");
    await writeFile(path.join(stageDir, "extra-runtime", "worker", "behavior-module-quickjs.wasm"), "wasm");
    await writeFile(path.join(stageDir, "dist", "main.mjs"), 'const DRIVER = "electron-shared-verification@1.0.0";');
    const smokePath = path.join(stageDir, "dist", "packaged-smoke.mjs");
    const smokeFixture = 'const CHECK = "safe_storage_byok_canary_zero_leak";';
    await writeFile(smokePath, smokeFixture);
    await writeFile(path.join(stageDir, "dist", "preload.cjs"), "// preload");
    await writeFile(path.join(stageDir, "extra-runtime", "worker", "studio-worker.mjs"), 'const MSG = "run_shared_verification";');

    const okReport = await runDesktopReleaseCheck({
      appVersion: "1.0.0",
      desktopDir,
      repoRoot: root,
      stageDir,
      platform: "darwin",
      env: {},
      verifySharedVerificationBundle: true,
    });
    expect(okReport.ok, JSON.stringify(okReport.errors)).toBe(true);

    await writeFile(smokePath, `import "playwright-core/package.json"; ${smokeFixture}`);
    const smokeLeak = await runDesktopReleaseCheck({
      appVersion: "1.0.0", desktopDir, repoRoot: root, stageDir, env: {}, verifySharedVerificationBundle: true,
    });
    expect(smokeLeak.checks.find((c) => c.id === "staged_shared_verification:dist/packaged-smoke.mjs"))
      .toMatchObject({ status: "fail", message: expect.stringContaining("illegally imports playwright-core") });
    await writeFile(smokePath, smokeFixture);

    // Injecting playwright-core into studio-worker.mjs MUST fail release check
    await writeFile(
      path.join(stageDir, "extra-runtime", "worker", "studio-worker.mjs"),
      'import pw from "playwright-core"; const MSG = "run_shared_verification";',
    );
    const pwFail = await runDesktopReleaseCheck({
      appVersion: "1.0.0",
      desktopDir,
      repoRoot: root,
      stageDir,
      platform: "darwin",
      env: {},
      verifySharedVerificationBundle: true,
    });
    expect(pwFail.ok).toBe(false);
    expect(pwFail.errors.join(" ")).toContain("illegally imports playwright-core");

    // Missing shared verification marker in main.mjs MUST fail release check
    await writeFile(path.join(stageDir, "extra-runtime", "worker", "studio-worker.mjs"), 'const MSG = "run_shared_verification";');
    await writeFile(path.join(stageDir, "dist", "main.mjs"), "// stripped main");
    const missingMarker = await runDesktopReleaseCheck({
      appVersion: "1.0.0",
      desktopDir,
      repoRoot: root,
      stageDir,
      platform: "darwin",
      env: {},
      verifySharedVerificationBundle: true,
    });
    expect(missingMarker.ok).toBe(false);
    expect(missingMarker.errors.join(" ")).toContain("electron-shared-verification@");

    // Embedding smoke harness marker in dist/main.mjs MUST fail release check
    await writeFile(
      path.join(stageDir, "dist", "main.mjs"),
      'const DRIVER = "electron-shared-verification@1.0.0"; const LEAK = "safe_storage_byok_canary_zero_leak";',
    );
    const embeddedSmoke = await runDesktopReleaseCheck({
      appVersion: "1.0.0",
      desktopDir,
      repoRoot: root,
      stageDir,
      platform: "darwin",
      env: {},
      verifySharedVerificationBundle: true,
    });
    expect(embeddedSmoke.ok).toBe(false);
    expect(embeddedSmoke.errors.join(" ")).toContain("safe_storage_byok_canary_zero_leak");
  });

  it("enforces engine-libs size ceilings, breakdown telemetry, symlink protection, and deduplicated QuickJS WASM", async () => {
    const root = await makeTempDir();
    const desktopDir = path.join(root, "apps", "desktop");
    const stageDir = path.join(root, "stage");

    const requiredStagedFiles = [
      "dist/main.mjs",
      "dist/packaged-smoke.mjs",
      "dist/preload.cjs",
      "renderer/index.html",
      "renderer/app.js",
      "renderer/glb-webgl.js",
      "extra-runtime/worker/studio-worker.mjs",
      "extra-runtime/worker/pressmake-mcp.mjs",
      "extra-runtime/worker/acp-stdio-relay.mjs",
      "extra-runtime/worker/behavior-module-quickjs.wasm",
      "extra-runtime/scripts/process_actor_glb.py",
    ];
    for (const rel of requiredStagedFiles) {
      const abs = path.join(stageDir, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, "ok");
    }
    await writeEngineFixtures(stageDir);
    await mkdir(path.join(desktopDir, "dist", "main"), { recursive: true });
    await mkdir(path.join(desktopDir, "dist", "preload"), { recursive: true });
    await writeFile(path.join(desktopDir, "package.json"), JSON.stringify({ version: "1.0.0" }));
    await writeFile(path.join(desktopDir, "dist", "main", "index.js"), "// main");
    await writeFile(path.join(desktopDir, "dist", "main", "packaged-smoke.js"), "// dev smoke");
    await writeFile(path.join(desktopDir, "dist", "preload", "index.cjs"), "// preload");

    const payloadBytes = Buffer.from("art-kit-fixture");
    const manifest = JSON.stringify({
      schemaVersion: 1,
      generator: "fixture",
      totalBytes: payloadBytes.length,
      maxBudgetBytes: 1024,
      entries: [{ id: "h", kind: "hdri", relativePath: "hdri/a.hdr", bytes: payloadBytes.length, sha256: sha256Hex(payloadBytes), format: "hdr" }],
    });
    for (const dir of [path.join(root, "packages", "core", "assets", "art-kit"), path.join(stageDir, "extra-runtime", "art-kit")]) {
      await mkdir(path.join(dir, "hdri"), { recursive: true });
      await writeFile(path.join(dir, "manifest.json"), manifest);
      await writeFile(path.join(dir, "hdri", "a.hdr"), payloadBytes);
    }
    for (const f of [
      path.join(root, "packages", "core", "scripts", "kitbash", "build_kitbash.py"),
      path.join(stageDir, "extra-runtime", "kitbash", "build_kitbash.py"),
    ]) {
      await mkdir(path.dirname(f), { recursive: true });
      await writeFile(f, "print('ok')\n");
    }

    // Over-budget phaser, three, total engine-libs, and redundant dist WASM must all fail cleanly
    await writeFile(path.join(stageDir, "extra-runtime", "engine-libs", "phaser", "dist", "phaser.js"), Buffer.alloc(1024));
    await writeFile(path.join(stageDir, "extra-runtime", "engine-libs", "three", "build", "three.core.js"), Buffer.alloc(2048));
    await writeFile(path.join(stageDir, "dist", "behavior-module-quickjs.wasm"), "duplicate-wasm");

    const overBudget = await runDesktopReleaseCheck({
      appVersion: "1.0.0",
      desktopDir,
      repoRoot: root,
      stageDir,
      platform: "darwin",
      env: {},
      maxPhaserBytes: 512,
      maxThreeBytes: 1024,
      maxEngineLibsBytes: 2048,
    });
    expect(overBudget.ok).toBe(false);
    expect(overBudget.checks.find((c) => c.id === "staged_budget:engine-libs/phaser")?.status).toBe("fail");
    expect(overBudget.checks.find((c) => c.id === "staged_budget:engine-libs/three")?.status).toBe("fail");
    expect(overBudget.checks.find((c) => c.id === "staged_budget:engine-libs")?.status).toBe("fail");
    expect(overBudget.checks.find((c) => c.id === "staged_hygiene:no_duplicate_main_quickjs_wasm")?.status).toBe("fail");
    expect(overBudget.engineLibsBreakdown?.phaser.bytes).toBeGreaterThanOrEqual(1024);
    expect(overBudget.engineLibsBreakdown?.three.bytes).toBeGreaterThanOrEqual(2048);

    await rm(path.join(stageDir, "dist", "behavior-module-quickjs.wasm"));
    const fixtureOpts = { appVersion: "1.0.0", desktopDir, repoRoot: root, stageDir, env: {} };
    for (const platform of ["darwin", "win32", "linux"] as const) {
      const exactFit = await runDesktopReleaseCheck({
        ...fixtureOpts, platform, maxPhaserFiles: 4, maxThreeFiles: 8, maxEngineLibsFiles: 14,
      });
      expect(exactFit.ok, JSON.stringify(exactFit.errors)).toBe(true);
    }

    const engineDir = path.join(stageDir, "extra-runtime", "engine-libs");
    await writeFile(path.join(engineDir, "phaser", "extra.js"), "");
    await writeFile(path.join(engineDir, "three", "extra.js"), "");
    const tooManyFiles = await runDesktopReleaseCheck({
      ...fixtureOpts, maxPhaserFiles: 4, maxThreeFiles: 8, maxEngineLibsFiles: 14,
    });
    expect(tooManyFiles.ok).toBe(false);
    expect(tooManyFiles.errors.length).toBe(3);
    expect(tooManyFiles.engineLibsBreakdown?.total.bytes).toBe(overBudget.engineLibsBreakdown?.total.bytes);
    expect(tooManyFiles.engineLibsBreakdown?.total.files).toBe(16);

    const symlinkPath = path.join(engineDir, "phaser", "evil-link");
    await symlink(desktopDir, symlinkPath, process.platform === "win32" ? "junction" : "dir");
    const symReport = await runDesktopReleaseCheck(fixtureOpts);
    expect(symReport.ok).toBe(false);
    expect(symReport.checks.find((c) => c.id === "staged_budget:engine-libs/phaser")?.message).toMatch(/symlink/i);
    expect(symReport.checks.find((c) => c.id === "staged_budget:engine-libs")?.message).toMatch(/symlink/i);
  });
});
