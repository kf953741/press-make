import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initLocalProject, openLocalProject, runCliCommand } from "./workspace.js";

describe("@pressmake/cli — local zero-cloud-compute workflow, repeat-init guard, invalid-domain publish & symlink bin", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-cli-test-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }, 30_000);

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

  it("runs init, repeat-init rejection, build, standalone playtest, commit, tune, rollback, safe publish, and symlink bin", async () => {
    const projDir = path.join(tmpDir, "my-cove");

    const initRes = await runCliCommand(["init", projDir, "--name", "My Sunlit Cove"]);
    expect(initRes.exitCode).toBe(0);
    expect(initRes.stdout).toContain("My Sunlit Cove");

    const projectJsonBefore = await readFile(path.join(projDir, ".pressmake/project.json"), "utf8");
    const htmlPath = path.join(projDir, "index.html");
    const origHtml = await readFile(htmlPath, "utf8");
    const editedHtml = origHtml.replace("日落海湾", "用户自定义日落海湾");
    await writeFile(htmlPath, editedHtml, "utf8");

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

    // P1-4: Standalone `pressmake playtest` command with seed=0!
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
});
