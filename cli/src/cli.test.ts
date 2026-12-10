import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import { PlaytestEvidenceSchema } from "@pressmake/protocol";
import { PUBLISH_RELEASE_MARKER_PATH, StudioHost, extractZipEntries } from "@pressmake/studio-host";
import {
  PLAYTEST_RUNNER_UNAVAILABLE_CODE,
  SIMULATE_RUNNER_UNAVAILABLE_CODE,
  createMcpStudioSession as createPlaywrightFreeMcpSession,
  servePressMakeMcpStdio,
} from "./mcp-core.js";
import { parseMcpEntryArgs } from "./mcp-entry.js";
import { initLocalProject, openLocalProject, runCliCommand } from "./workspace.js";

describe("@pressmake/cli — local zero-cloud-compute workflow, repeat-init guard, invalid-domain publish & symlink bin", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-cli-test-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }, 30_000);

  const cliBin = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const runCli = (args: string[]) => spawnSync(process.execPath, [cliBin, ...args], { encoding: "utf8", timeout: 45_000 });
  const runPlaytestCli = (args: string[]) => new Promise<{
    status: number | null; stdout: string; stderr: string; childError: string | undefined;
  }>((resolve) => {
    const startedAt = performance.now();
    const watchBrowserProgress = process.platform === "darwin" && process.env.CI === "true";
    let stalled = false;
    const child = execFile(process.execPath, [cliBin, "playtest", ...args], {
      encoding: "utf8", maxBuffer: 1024 * 1024,
      ...(watchBrowserProgress
        ? { env: { ...process.env, DEBUG: "pw:api" } }
        : { timeout: 45_000 }),
    }, (error, stdout, stderr) => {
      clearTimeout(watchdog);
      resolve({
        status: !error ? 0 : typeof error.code === "number" ? error.code : null,
        stdout,
        stderr,
        childError: error
          ? `${error.message} (elapsed=${Math.round(performance.now() - startedAt)}ms, killed=${error.killed}, signal=${error.signal ?? "none"}, stalled=${stalled})`
          : undefined,
      });
    });
    // Each viewport has its own bounded operations. On the Mac CI renderer a
    // completed desktop session plus mobile screenshots can take over 45s.
    // Preserve a 45s watchdog for loss of progress and the enclosing test limit.
    const watchdog = watchBrowserProgress && child.stderr
      ? setTimeout(() => { stalled = true; child.kill(); }, 45_000)
      : undefined;
    if (watchdog && child.stderr) {
      const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
      lines.on("line", line => {
        if (!stalled && /pw:api <= (?:browserType\.launch|browser\.newContext|browserContext\.close|page\.goto|page\.screenshot|page\.waitForFunction) succeeded$/.test(line)) {
          watchdog.refresh();
        }
      });
    }
  });

  async function prepareEditedCove(projDir: string) {
    const init = await runCliCommand(["init", projDir, "--name", "My Sunlit Cove"]);
    expect(init.exitCode).toBe(0);
    expect(init.stdout).toContain("My Sunlit Cove");
    const htmlPath = path.join(projDir, "index.html");
    const editedHtml = (await readFile(htmlPath, "utf8")).replace("日落海湾", "用户自定义日落海湾");
    await writeFile(htmlPath, editedHtml, "utf8");
    return { htmlPath, editedHtml };
  }

  it("rejects malformed prompt, quality, and JSON options before accessing a workspace", async () => {
    const absent = path.join(tmpDir, "absent");
    for (const args of [[], [""], ["  "], ["--name", "Example"], ["-h"], ["--prompt=-h"]]) {
      const invalid = runCli(["init", absent, ...(args[0]?.startsWith("--prompt=") ? args : ["--prompt", ...args])]);
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toMatch(/--prompt requires a non-empty value/);
      expect(invalid.stdout).toBe("");
    }
    for (const args of [[], [""], ["  "], ["--json"], ["-h"], ["best"]]) {
      const invalid = runCli(["playtest", absent, "--require-quality", ...args]);
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toMatch(/--require-quality/);
      expect(invalid.stdout).toBe("");
    }
    for (const args of [["--json=foo"], ["--json", "foo"]]) {
      const invalid = runCli(["playtest", absent, ...args]);
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toMatch(/--json does not take a value|Unexpected argument: foo/);
      expect(invalid.stdout).toBe("");
    }
    for (const extra of [["--measure-frame-cadence=yes"], ["--measure-frame-cadence", "--measure-frame-cadence"]]) {
      const invalid = runCli(["playtest", absent, ...extra]);
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toMatch(/--measure-frame-cadence/);
      expect(invalid.stdout).toBe("");
    }
    expect(await readdir(tmpDir)).toEqual([]);
  }, 90_000);

  it.each([
    ["A hydrofoil race over ocean waves", "ocean-skiff-3d"],
    ["A rainy midnight street racer with nitro", "street-racer-3d"],
  ] as const)("keeps the CLI route and playtest profile for %s after reopening", async (prompt, archetypeId) => {
    const dir = path.join(tmpDir, archetypeId);
    const init = runCli(["init", dir, "--prompt", prompt]);
    expect(init.status, init.stderr).toBe(0);
    const ctx = await openLocalProject(dir);
    try {
      expect(ctx.project).toMatchObject({ engineId: "three-3d", skeletonId: "blank", archetypeId });
      expect(ctx.ledger.getProjectPolicy(ctx.project.projectId)?.profile).toMatchObject({ archetypeId });
    } finally { ctx.ledger.close(); }
  });

  it("rejects empty, missing, and unknown skeleton IDs before claiming the workspace", async () => {
    const dir = path.join(tmpDir, "unclaimed");
    for (const flagArgs of [[], [""], ["  \t"], ["--name", "Example"], ["unknown-template"]]) {
      const result = await runCliCommand(["init", dir, "--skeleton", ...flagArgs]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/skeleton/i);
      expect(await readdir(tmpDir)).toEqual([]);
    }
    await mkdir(dir);
    await expect(initLocalProject({ targetDir: dir, name: "Example", skeletonId: " " }))
      .rejects.toThrow(/non-empty template ID/);
    await expect(initLocalProject({ targetDir: dir, name: "Example", skeletonId: "unknown-template" }))
      .rejects.toThrow(/Unknown skeleton/);
    expect(await readdir(dir)).toEqual([]);
    expect((await runCliCommand(["--help"])).stdout).toContain("lantern-hopper");
    const valid = await runCliCommand(["init", dir, "--skeleton", "lantern-hopper"]);
    expect(valid.exitCode, valid.stderr).toBe(0);
    expect(valid.stdout).toContain('project "Lantern Hopper"');
  });
  it("rejects a linked project metadata directory before reading project.json", async () => {
    const workspace = path.join(tmpDir, "project");
    const externalMetadata = path.join(tmpDir, "metadata");
    await mkdir(workspace);
    await mkdir(externalMetadata);
    await writeFile(path.join(externalMetadata, "project.json"), "not JSON");
    await symlink(externalMetadata, path.join(workspace, ".pressmake"),
      process.platform === "win32" ? "junction" : "dir");
    await expect(openLocalProject(workspace)).rejects.toThrow(/symlink\/junction/i);
  });

  it.each([
    { label: "verifies JSON playtest evidence", requireDeliverable: false, muted: false },
    { label: "accepts the deliverable quality floor", requireDeliverable: true, muted: false },
    { label: "rejects muted audio at the deliverable quality floor", requireDeliverable: true, muted: true },
  ])("standalone CLI $label with native Chromium", async ({ requireDeliverable, muted }) => {
    const projDir = path.join(tmpDir, "my-cove");
    await prepareEditedCove(projDir);
    const build = await runCliCommand(["build", projDir]);
    expect(build.exitCode).toBe(0);

    if (muted) {
      const audioPath = path.join(projDir, "src/game/audio.ts");
      const audio = await readFile(audioPath, "utf8");
      await writeFile(audioPath, audio.replace("private muted = false;", "private muted = true;"), "utf8");
    }
    const args = [projDir, "--seed", "0", "--json", ...(requireDeliverable ? ["--require-quality=deliverable"] : [])];
    const json = await runPlaytestCli(args);
    expect(json.status, `playtest failed: ${json.childError ?? ""}\nSTDOUT:\n${json.stdout}\nSTDERR:\n${json.stderr}`).toBe(muted ? 1 : 0);
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: !muted,
      promotable: true,
      verificationLevel: "gameplay_verified",
      ...(!muted ? { qualityAssessment: { tier: "deliverable" } } : {}),
    });
  }, 300_000);

  it("runs init, repeat-init rejection, build, playtest, commit, tune, rollback, safe publish, and symlink bin", async () => {
    const projDir = path.join(tmpDir, "my-cove");
    const { htmlPath, editedHtml } = await prepareEditedCove(projDir);
    const projectJsonBefore = await readFile(path.join(projDir, ".pressmake/project.json"), "utf8");

    // P0-7: Repeated `init` MUST fail WITHOUT overwriting index.html or changing projectId!
    const repeatInit = await runCliCommand(["init", projDir, "--name", "Hijack"]);
    expect(repeatInit.exitCode).toBe(1);
    expect(repeatInit.stderr).toMatch(/already an initialized Press Make project/);
    expect(await readFile(htmlPath, "utf8")).toBe(editedHtml);
    expect(await readFile(path.join(projDir, ".pressmake/project.json"), "utf8")).toBe(
      projectJsonBefore,
    );

    const buildRes = await runCliCommand(["build", projDir]);
    expect(buildRes.exitCode).toBe(0);
    expect(buildRes.stdout).toContain("digestLabel:");

    const statusRes = await runCliCommand(["status", projDir]);
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.stdout).toContain("My Sunlit Cove");

    const playRes = await runCliCommand(["playtest", projDir, "--seed", "0"]);
    expect(playRes.exitCode, `playtest failed:\nSTDOUT:\n${playRes.stdout}\nSTDERR:\n${playRes.stderr}`).toBe(0);
    expect(playRes.stdout).toContain("Playtest PASSED (gameplay_verified)");

    // Commit verified v1 (picks up user's edited index.html!)
    const commitRes = await runCliCommand(["commit", projDir, "--message", "Initial Sunlit Cove"]);
    expect(commitRes.exitCode, `commit failed:\nSTDOUT:\n${commitRes.stdout}\nSTDERR:\n${commitRes.stderr}`).toBe(0);
    expect(commitRes.stdout).toContain("Committed verified v1");

    // Tune cruiseSpeed -> v2
    const tuneRes = await runCliCommand(["tune", projDir, "cruiseSpeed=260"]);
    expect(tuneRes.exitCode, `tune failed:\nSTDOUT:\n${tuneRes.stdout}\nSTDERR:\n${tuneRes.stderr}`).toBe(0);
    expect(tuneRes.stdout).toContain("Committed v2");

    // Rollback v2 -> v1
    const rbRes = await runCliCommand(["rollback", projDir, "1"]);
    expect(rbRes.exitCode).toBe(0);
    expect(rbRes.stdout).toContain("Rolled back preview to v1");

    // P1-5: Invalid domain MUST fail publish WITHOUT mutating published_rev!
    const badPub = await runCliCommand(["publish", projDir, "1", "--domain", "not_a_valid_domain!"]);
    expect(badPub.exitCode).toBe(1);
    const ctxCheck = await openLocalProject(projDir);
    expect(ctxCheck.ledger.getProject(ctxCheck.project.projectId)?.pointers.publishedRev).toBeNull();
    ctxCheck.ledger.close();

    // Valid domain publish succeeds
    const pubRes = await runCliCommand(["publish", projDir, "1", "--domain", "pmplay.gg"]);
    expect(pubRes.exitCode).toBe(0);
    expect(pubRes.stdout).toMatch(/https:\/\/[a-z2-7]{52}\.pmplay\.gg/);

    // P0-7: Concurrent `init` on the SAME empty directory -> strictly ONE succeeds and ONE fails!
    const raceDir = path.join(tmpDir, "race-empty");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(raceDir, { recursive: true });
    const [raceA, raceB] = await Promise.all([
      runCliCommand(["init", raceDir, "--name", "Race A"]),
      runCliCommand(["init", raceDir, "--name", "Race B"]),
    ]);
    const okCount = [raceA, raceB].filter((r) => r.exitCode === 0).length;
    const failCount = [raceA, raceB].filter((r) => r.exitCode !== 0).length;
    expect(okCount).toBe(1);
    expect(failCount).toBe(1);

    // P0-2: Failed init on newly created dir uses non-recursive rmdir -> NEVER deletes a succeeding init's project!
    const cleanupRaceDir = path.join(tmpDir, "cleanup-race-proj");
    const badSkeletonInit = await runCliCommand([
      "init",
      cleanupRaceDir,
      "--name",
      "Bad Skeleton",
      "--skeleton",
      "nonexistent-skeleton",
    ]);
    expect(badSkeletonInit.exitCode).toBe(1);
    const validInitAfterFail = await runCliCommand(["init", cleanupRaceDir, "--name", "Clean Recovery"]);
    expect(validInitAfterFail.exitCode).toBe(0);
    expect(await readFile(path.join(cleanupRaceDir, ".pressmake/project.json"), "utf8")).toContain(
      "Clean Recovery",
    );

    // P0-7: Initializing an existing empty directory via a symlink/junction ancestor MUST be rejected!
    const realParent = path.join(tmpDir, "real-parent");
    const emptyChild = path.join(realParent, "empty-child");
    await mkdir(emptyChild, { recursive: true });
    const symParent = path.join(tmpDir, "sym-parent");
    await symlink(realParent, symParent, process.platform === "win32" ? "junction" : "dir");
    const symInit = await runCliCommand(["init", path.join(symParent, "empty-child")]);
    expect(symInit.exitCode).toBe(1);
    expect(symInit.stderr).toMatch(/Symlink ancestor forbidden/);

    // P2-2: Invoking compiled CLI directly AND via symlink (when OS permits file symlinks) works cleanly!
    const cliDistPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));
    const directRun = spawnSync(process.execPath, [cliDistPath, "--help"], { encoding: "utf8" });
    expect(directRun.status).toBe(0);
    expect(directRun.stdout).toContain("Press Make CLI");

    const binLink = path.join(tmpDir, "pressmake-symlink.mjs");
    let createdFileSymlink = false;
    try {
      await symlink(cliDistPath, binLink, "file");
      createdFileSymlink = true;
    } catch (err) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }
    if (createdFileSymlink) {
      const symRun = spawnSync(process.execPath, [binLink, "--help"], { encoding: "utf8" });
      expect(symRun.status).toBe(0);
      expect(symRun.stdout).toContain("Press Make CLI");
    }
  }, 300_000);

  it("Wave 4: supports real deploy targets (byo-zip, mocked s3-r2 --no-verify-live, fail-closed env guards) and Playwright-free mcp-core/mcp-entry", async () => {
    const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([34, 211, 238, 255]) });
    const mockPlaytest: PlaytestExecutor = {
      suiteVersion: "1.0.0",
      async run(params) {
        const frameDir = path.join(params.evidenceOutputDir, "frames");
        await mkdir(frameDir, { recursive: true });
        const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
        await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
        return PlaytestEvidenceSchema.parse({
          evidenceId: `ev-cli-w4-${Math.random().toString(36).slice(2)}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: "1.0.0",
          seed: params.seed,
          startSceneId: params.startSceneId,
          gameplayMode: params.profile.gameplayMode ?? "action",
          hookDetected: true,
          smokePromotionAuthorized: false,
          verificationLevel: "gameplay_verified",
          promotable: true,
          environments: params.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136.0.0.0",
            gpuBackend: "angle-metal",
            renderMode: "hardware",
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
          })),
          assertions: params.profile.viewports.flatMap((vp) =>
            params.profile.mandatoryAssertions.map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              screenshotPath: frameFor(vp.id),
            })),
          ),
          contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 10,
          createdAt: new Date().toISOString(),
        });
      },
    };

    // 1. Verify mcp-core.ts and mcp-entry.ts have ZERO Playwright imports
    const mcpCoreSrc = await readFile(fileURLToPath(new URL("./mcp-core.ts", import.meta.url)), "utf8");
    const mcpEntrySrc = await readFile(fileURLToPath(new URL("./mcp-entry.ts", import.meta.url)), "utf8");
    expect(mcpCoreSrc).not.toMatch(/@pressmake\/playtest|playwright-core/); // zero Playwright imports
    expect(mcpEntrySrc).not.toMatch(/@pressmake\/playtest|playwright-core/);
    expect(parseMcpEntryArgs(["--workspace", "/tmp/demo"])).toEqual({ help: false, workspaceDir: "/tmp/demo" });
    expect(parseMcpEntryArgs(["--workspace=/tmp/demo2"])).toEqual({ help: false, workspaceDir: "/tmp/demo2" });
    expect(parseMcpEntryArgs(["/tmp/positional"])).toEqual({ help: false, workspaceDir: "/tmp/positional" });

    // 2. Bootstrap a verified v1 project via StudioHost (fast deterministic mock playtest)
    const projDir = path.join(tmpDir, "cloud-cove");
    const setupHost = new StudioHost({ playtest: mockPlaytest });
    const created = await setupHost.createProject({
      targetDir: projDir,
      name: "Cloud Cove",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    const v1 = await setupHost.ensureV1Bootstrapped({ projectId: created.project.projectId });
    expect(v1?.committed).toBe(true);
    await setupHost.closeProject();

    // 3. Missing credentials MUST fail publish WITHOUT mutating publishedRev
    const missingCf = await runCliCommand(
      ["publish", projDir, "--target", "cloudflare-pages", "--account-id", "1234567890", "--project-name", "cloud-cove"],
      { env: {} },
    );
    expect(missingCf.exitCode).toBe(1);
    expect(missingCf.stderr).toContain("CLOUDFLARE_API_TOKEN");

    const missingGh = await runCliCommand(
      ["publish", projDir, "--target", "github-pages", "--repo", "octocat/cloud-cove"],
      { env: {} },
    );
    expect(missingGh.exitCode).toBe(1);
    expect(missingGh.stderr).toContain("GITHUB_TOKEN");

    // Failed remote upload MUST redact secrets and MUST NOT mutate publishedRev
    const failingFetch: typeof fetch = async () =>
      new Response("Unauthorized using secret-aws-value-9999", { status: 403 });
    const failedS3 = await runCliCommand(
      [
        "publish",
        projDir,
        "--target",
        "s3-r2",
        "--bucket",
        "my-games",
        "--endpoint",
        "https://acct.r2.cloudflarestorage.com",
        "--custom-domain",
        "https://play.example.com",
      ],
      {
        env: { AWS_ACCESS_KEY_ID: "AKIA_TEST", AWS_SECRET_ACCESS_KEY: "secret-aws-value-9999" },
        fetchImpl: failingFetch,
      },
    );
    expect(failedS3.exitCode).toBe(1);
    expect(failedS3.stderr).not.toContain("secret-aws-value-9999");
    const ctxUnpublished = await openLocalProject(projDir);
    expect(ctxUnpublished.ledger.getProject(ctxUnpublished.project.projectId)?.pointers.publishedRev).toBeNull();
    ctxUnpublished.ledger.close();

    // 4. Real offline `pressmake publish --target byo-zip --out <zip>` succeeds without creating a live publication
    const outZip = path.join(tmpDir, "release", "cloud-cove-byo.zip");
    const byoRes = await runCliCommand([
      "publish",
      projDir,
      "--target",
      "byo-zip",
      "--out",
      outZip,
      "--include-launchers",
    ]);
    expect(byoRes.exitCode, byoRes.stderr).toBe(0);
    expect(byoRes.stdout).toContain("Exported v1 as an offline deployment ZIP");
    expect(byoRes.stdout).toContain("cloud-cove-byo.zip");

    const zipEntries = extractZipEntries(await readFile(outZip));
    expect(zipEntries.has("index.html")).toBe(true);
    expect(zipEntries.has(PUBLISH_RELEASE_MARKER_PATH)).toBe(true);
    expect(zipEntries.has("Launch-macOS.command")).toBe(true);
    const marker = JSON.parse(zipEntries.get(PUBLISH_RELEASE_MARKER_PATH)!.toString("utf8")) as {
      provider: string;
      artifactDigestHex: string;
    };
    expect(marker.provider).toBe("byo-zip");
    expect(marker.artifactDigestHex).toBe(v1!.revision!.artifactDigestHex);

    const ctxPublished = await openLocalProject(projDir);
    expect(ctxPublished.ledger.getProject(ctxPublished.project.projectId)?.pointers.publishedRev).toBeNull();
    ctxPublished.ledger.close();

    // 5. Mocked S3/R2 deploy with --no-verify-live uploads PUTs without calling live verification URL
    const uploadedUrls: string[] = [];
    const uploaded = new Map<string, string>();
    const liveRequests: string[] = [];
    const okS3Fetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if ((init?.method ?? "GET").toUpperCase() === "PUT") {
        uploadedUrls.push(url);
        uploaded.set(new URL(url).pathname.replace("/my-games/releases/v1/", "/"), Buffer.from(init?.body as Uint8Array).toString("utf8"));
        return new Response("", { status: 200 });
      }
      throw new Error(`Unexpected live verify fetch when --no-verify-live is set: ${url}`);
    };
    const s3Res = await runCliCommand(
      [
        "publish",
        projDir,
        "1",
        "--target",
        "s3-r2",
        "--bucket",
        "my-games",
        "--endpoint",
        "https://acct.r2.cloudflarestorage.com",
        "--prefix",
        "releases/v1",
        "--custom-domain",
        "play.example.com",
        "--no-verify-live",
      ],
      {
        env: { AWS_ACCESS_KEY_ID: "AKIA_TEST", AWS_SECRET_ACCESS_KEY: "secret-s3-key" },
        fetchImpl: okS3Fetch,
      },
    );
    expect(s3Res.exitCode, s3Res.stderr).toBe(0);
    expect(s3Res.stdout).toContain("live verification pending");
    expect(s3Res.stdout).toContain("https://play.example.com/");
    expect(s3Res.stdout).toContain("Verified:     no");
    expect(uploadedUrls.some((u) => u.includes("releases/v1/index.html"))).toBe(true);

    const afterSkip = await openLocalProject(projDir);
    expect(afterSkip.ledger.getProject(afterSkip.project.projectId)?.pointers.publishedRev).toBeNull();
    afterSkip.ledger.close();

    const verified = await runCliCommand([
      "publish", projDir, "1", "--target", "s3-r2", "--bucket", "my-games",
      "--endpoint", "https://acct.r2.cloudflarestorage.com",
      "--prefix", "releases/v1", "--custom-domain", "play.example.com",
    ], {
      env: { AWS_ACCESS_KEY_ID: "AKIA_TEST", AWS_SECRET_ACCESS_KEY: "secret-s3-key" },
      fetchImpl: async (input, init) => {
        if (init?.method === "PUT") return okS3Fetch(input, init);
        const rel = new URL(String(input)).pathname;
        liveRequests.push(rel);
        return new Response(uploaded.get(rel === "/" ? "/index.html" : rel) ?? "", { status: 200 });
      },
    });
    expect(verified.exitCode, verified.stderr).toBe(0);
    expect(verified.stdout).toContain("Published verified v1 via s3-r2");
    expect(liveRequests).toEqual(expect.arrayContaining(["/", "/assets/main.js", "/assets/style.css", `/${PUBLISH_RELEASE_MARKER_PATH}`]));
    const afterVerification = await openLocalProject(projDir);
    expect(afterVerification.ledger.getProject(afterVerification.project.projectId)?.pointers.publishedRev).toBe(1);
    afterVerification.ledger.close();

    // 6. --local backward-compatibility flag
    const localRes = await runCliCommand(["publish", projDir, "1", "--local"]);
    expect(localRes.exitCode, localRes.stderr).toBe(0);
    expect(localRes.stdout).toContain("Prepared v1 (local). Live verification pending.");

    // 7. Playwright-free MCP session over stdio: offline tools work, playtest/simulate return structured non-crashing errors
    const session = await createPlaywrightFreeMcpSession(projDir);
    const input = new PassThrough();
    const output = new PassThrough();
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
    let buf = "";
    output.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        const id = msg.id as number;
        const w = waiters.get(id);
        if (w) {
          waiters.delete(id);
          w(msg);
        }
      }
    });
    const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        waiters.set(id, resolve);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
      });

    const server = servePressMakeMcpStdio({ session, input, output });
    try {
      const info = await rpc(1, "tools/call", { name: "pressmake_project_info", arguments: {} });
      expect((info.result as { isError: boolean }).isError).toBe(false);

      const list = await rpc(2, "tools/call", { name: "pressmake_list_files", arguments: {} });
      expect((list.result as { isError: boolean }).isError).toBe(false);

      const skills = await rpc(3, "tools/call", { name: "pressmake_list_skills", arguments: {} });
      expect((skills.result as { isError: boolean }).isError).toBe(false);

      const exp = await rpc(4, "tools/call", {
        name: "pressmake_export_zip",
        arguments: { outPath: ".pressmake/exports/offline-mcp.zip" },
      });
      expect((exp.result as { isError: boolean }).isError).toBe(false);

      const ptErr = await rpc(5, "tools/call", { name: "pressmake_playtest", arguments: {} });
      expect((ptErr.result as { isError: boolean }).isError).toBe(true);
      const ptPayload = JSON.parse((ptErr.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(ptPayload.errorCode).toBe(PLAYTEST_RUNNER_UNAVAILABLE_CODE);

      const simErr = await rpc(6, "tools/call", {
        name: "pressmake_simulate_game",
        arguments: { seeds: [1] },
      });
      expect((simErr.result as { isError: boolean }).isError).toBe(true);
      const simPayload = JSON.parse((simErr.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(simPayload.errorCode).toBe(SIMULATE_RUNNER_UNAVAILABLE_CODE);
    } finally {
      await server.close();
      await server.done;
    }

    // 8. Injecting playtestRunner + simulateRunner on mcp-core enables playtest & simulate cleanly
    const simulateRunner = vi.fn(async () => ({
      ok: true,
      seedsRun: 1,
      bootPassRate: 1,
      startPassRate: 1,
      inputDivergenceRate: 1,
      meanScore: 10,
      minScore: 10,
      maxScore: 10,
      meanTicks: 20,
      perSeed: [],
      summary: "injected-sim-ok",
      durationMs: 12,
    }));
    const injectedSession = await createPlaywrightFreeMcpSession(projDir, {
      playtestRunner: mockPlaytest,
      simulateRunner,
    });
    const in2 = new PassThrough();
    const out2 = new PassThrough();
    const waiters2 = new Map<number, (msg: Record<string, unknown>) => void>();
    let buf2 = "";
    out2.on("data", (chunk: Buffer) => {
      buf2 += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf2.indexOf("\n")) >= 0) {
        const line = buf2.slice(0, nl).trim();
        buf2 = buf2.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        const w = waiters2.get(msg.id as number);
        if (w) {
          waiters2.delete(msg.id as number);
          w(msg);
        }
      }
    });
    const rpc2 = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        waiters2.set(id, resolve);
        in2.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
      });
    const server2 = servePressMakeMcpStdio({ session: injectedSession, input: in2, output: out2 });
    try {
      const ptOk = await rpc2(1, "tools/call", { name: "pressmake_playtest", arguments: { seed: 7 } });
      expect((ptOk.result as { isError: boolean }).isError).toBe(false);
      const simOk = await rpc2(2, "tools/call", {
        name: "pressmake_simulate_game",
        arguments: { seeds: [7], strategies: ["weak", "idle"] },
      });
      expect((simOk.result as { isError: boolean }).isError).toBe(false);
      expect(simulateRunner).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ strategies: ["weak", "idle"] }));
    } finally {
      await server2.close();
      await server2.done;
    }

    // 3. Verify --prompt prompt routing and --json / --require-quality CLI help flags
    const helpRes = await runCliCommand(["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("--prompt");
    expect(helpRes.stdout).toContain("--require-quality");

    const promptProjDir = path.join(tmpDir, "prompt-nfs");
    const promptInit = await runCliCommand([
      "init",
      promptProjDir,
      "--name",
      "Midnight Drift",
      "--prompt",
      "做一个极品飞车风格的午夜雨夜霓虹漂移赛车 3D 游戏",
    ]);
    expect(promptInit.exitCode, promptInit.stderr).toBe(0);
    const promptProjJson = await readFile(path.join(promptProjDir, ".pressmake/project.json"), "utf8");
    expect(promptProjJson).toContain('"engineId": "three-3d"');
  }, 120_000);

  it("Round 3 Lane C: pressmake bind-fighting-ui binds trusted fighting-ui-v1 under maintenance lease/CAS, stays idempotent, rejects conflicts & active writes, and keeps normal init unbound", async () => {
    const projectDir = path.join(tmpDir, "fighting-cli-proj");

    // Normal init stays 2-viewport and does NOT opt into fighting-ui-v1
    const initRes = await runCliCommand([
      "init",
      projectDir,
      "--name",
      "Arena Duel",
      "--prompt",
      "做一个 3D 格斗对战游戏",
    ]);
    expect(initRes.exitCode, initRes.stderr).toBe(0);

    const ctxBefore = await openLocalProject(projectDir, { recoverOnOpen: false });
    try {
      const policyBefore = ctxBefore.ledger.getProjectPolicy(ctxBefore.project.projectId);
      expect(policyBefore?.profile.uiCraftProfile).toBeUndefined();
      expect(policyBefore?.profile.viewports.map((v) => v.id)).toEqual(["desktop", "mobile"]);
    } finally {
      ctxBefore.ledger.close();
    }

    // Missing required flags -> fails cleanly
    const missingFlags = await runCliCommand(["bind-fighting-ui", projectDir, "--fighters", "p1,p2"]);
    expect(missingFlags.exitCode).toBe(1);
    expect(missingFlags.stderr).toContain("Usage: pressmake bind-fighting-ui");

    // Wrong expected-revision -> CAS conflict rejection
    const staleRev = await runCliCommand([
      "bind-fighting-ui",
      projectDir,
      "--fighters",
      "hero,rival",
      "--defender-hud",
      "p2",
      "--defender-hp",
      "defenderHp",
      "--expected-revision",
      "5",
    ]);
    expect(staleRev.exitCode).toBe(1);
    expect(staleRev.stderr).toMatch(/CAS conflict/i);

    // Valid bind succeeds and adds fighting-ui-v1 + mobile-landscape
    const bindRes = await runCliCommand([
      "bind-fighting-ui",
      projectDir,
      "--fighters",
      "hero,rival",
      "--defender-hud",
      "p2",
      "--defender-hp",
      "defenderHp",
      "--expected-revision",
      "0",
    ]);
    expect(bindRes.exitCode, bindRes.stderr).toBe(0);
    expect(bindRes.stdout).toContain("fighting-ui-v1");
    expect(bindRes.stdout).toContain("desktop, mobile, mobile-landscape");

    // Idempotent repeat with identical binding succeeds
    const repeatRes = await runCliCommand([
      "bind-fighting-ui",
      projectDir,
      "--fighters",
      "hero,rival",
      "--defender-hud",
      "p2",
      "--defender-hp",
      "defenderHp",
      "--expected-revision",
      "0",
    ]);
    expect(repeatRes.exitCode, repeatRes.stderr).toBe(0);

    // Conflicting binding is rejected
    const conflictRes = await runCliCommand([
      "bind-fighting-ui",
      projectDir,
      "--fighters",
      "hero,other",
      "--defender-hud",
      "p2",
      "--defender-hp",
      "defenderHp",
      "--expected-revision",
      "0",
    ]);
    expect(conflictRes.exitCode).toBe(1);
    expect(conflictRes.stderr).toMatch(/Conflicting fighting-ui-v1 binding/i);

    // Active write lease blocks bind-fighting-ui
    const ctxBusy = await openLocalProject(projectDir, { recoverOnOpen: false });
    let leaseId: string | undefined;
    try {
      const policyAfter = ctxBusy.ledger.getProjectPolicy(ctxBusy.project.projectId)!;
      expect(policyAfter.profile.uiCraftProfile).toBe("fighting-ui-v1");
      expect(policyAfter.profile.fighterUiEvidence).toEqual({
        fighterIds: ["hero", "rival"],
        defenderHudId: "p2",
        defenderHpMetric: "defenderHp",
      });
      expect(policyAfter.profile.viewports.map((v) => v.id)).toEqual(["desktop", "mobile", "mobile-landscape"]);

      // Hold active lease while invoking bind-fighting-ui
      const lease = ctxBusy.ledger.acquireMaintenanceLease(ctxBusy.project.projectId);
      leaseId = lease.leaseId;
      const busyRes = await runCliCommand([
        "bind-fighting-ui",
        projectDir,
        "--fighters",
        "hero,rival",
        "--defender-hud",
        "p2",
        "--defender-hp",
        "defenderHp",
        "--expected-revision",
        "0",
      ]);
      expect(busyRes.exitCode).toBe(1);
      expect(busyRes.stderr).toMatch(/busy|active/i);
    } finally {
      if (leaseId) ctxBusy.ledger.releaseMaintenanceLease(ctxBusy.project.projectId, leaseId);
      ctxBusy.ledger.close();
    }
  });
});
