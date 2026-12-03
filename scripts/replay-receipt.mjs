// Re-run a committed generation receipt without snapshotting/building a live workspace.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

const HELP = "Usage: node scripts/replay-receipt.mjs --receipt <native report.json> [--project <closed archive>] " +
  "[--revision <number>] [--run --out <fresh external dir> [--measure-frame-cadence] [--require-same-source-head]]";
const digest = v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const sha1 = v => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);
const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");
const json = async p => JSON.parse(await readFile(p, "utf8"));

function readCurrentRepoState() {
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const dirty = Boolean(execFileSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" }).trim());
    return { replaySourceHead: sha1(head) ? head : null, replaySourceDirty: dirty };
  } catch {
    return { replaySourceHead: null, replaySourceDirty: null };
  }
}

async function copyTreeWritable(srcDir, dstDir) {
  await mkdir(dstDir, { mode: 0o700 });
  const entries = await readdir(srcDir);
  for (const name of entries) {
    const src = path.join(srcDir, name);
    const dst = path.join(dstDir, name);
    const st = await lstat(src);
    if (st.isSymbolicLink()) throw new Error(`Refusing symlink inside sealed artifact tree: ${src}`);
    if (st.isDirectory()) await copyTreeWritable(src, dst);
    else if (st.isFile()) {
      await copyFile(src, dst);
      await chmod(dst, 0o600);
    } else throw new Error(`Refusing special file inside sealed artifact tree: ${src}`);
  }
}

export function parseReplayArgs(argv) {
  const { values } = parseArgs({ args: argv, options: {
    receipt: { type: "string" }, project: { type: "string" }, revision: { type: "string" },
    out: { type: "string" }, run: { type: "boolean" }, "measure-frame-cadence": { type: "boolean" },
    "require-same-source-head": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) return { help: true };
  if (!values.receipt?.trim()) throw new Error(HELP);
  if (values.project !== undefined && !values.project.trim()) throw new Error("--project must not be empty.");
  if (values.run && !values.out?.trim()) throw new Error("A live replay requires --run --out <fresh external dir>.");
  if (!values.run && (values.out !== undefined || values["measure-frame-cadence"] || values["require-same-source-head"]))
    throw new Error("--out, --measure-frame-cadence, and --require-same-source-head require explicitly asking for --run.");
  const revision = values.revision === undefined ? undefined : Number(values.revision);
  if (revision !== undefined && (!/^[1-9]\d*$/.test(values.revision) || !Number.isSafeInteger(revision)))
    throw new Error("--revision must be a positive integer.");
  return { receipt: path.resolve(values.receipt), project: values.project ? path.resolve(values.project) : undefined,
    revision, out: values.out ? path.resolve(values.out) : undefined, run: Boolean(values.run),
    measureFrameCadence: Boolean(values["measure-frame-cadence"]),
    requireSameSourceHead: Boolean(values["require-same-source-head"]) };
}

export function checkExternalOutput(root, candidate, pathOps = path) {
  // Case-fold on every platform: also protect case-insensitive macOS volumes
  // and avoid treating case-only spelling differences as an external location.
  const normalize = value => value.toLowerCase();
  const rel = pathOps.relative(normalize(root), normalize(candidate));
  if (!rel || (!pathOps.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + pathOps.sep)))
    throw new Error("Replay output must be outside the archived project and receipt directory.");
}

async function noLiveLedgerSidecars(db) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      await lstat(db + suffix);
      throw new Error("Ledger has SQLite sidecars. Close PressMake and use a closed project archive before replay.");
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}
const sameFileStat = (a, b) => ["dev", "ino", "size", "mtimeNs", "ctimeNs"].every(k => a[k] === b[k]);

// Use an existing ledger parser without letting SQLite touch any original file or sidecar.
async function copiedLedger(core, projectRoot, projectId, saved, expectedDigest, revision, temp) {
  const db = path.join(projectRoot, ".pressmake", "ledger.sqlite");
  await core.assertNoSymlinkPath(db, { leaf: "file" });
  await noLiveLedgerSidecars(db);
  const before = await lstat(db, { bigint: true });
  const copy = path.join(temp, "ledger.sqlite");
  await copyFile(db, copy);
  await chmod(copy, 0o600);
  const after = await lstat(db, { bigint: true });
  await noLiveLedgerSidecars(db);
  if (!sameFileStat(before, after)) throw new Error("Ledger changed while reading. Retry on a closed archive.");
  const ledger = new core.LocalLedger(copy);
  try {
    const project = ledger.getProject(projectId);
    const sync = ledger.getProjectSyncState(projectId);
    const policy = ledger.getProjectPolicy(projectId);
    if (!project || !policy || !sync || sync.activeAttemptId !== null || sync.pendingSyncSourceRev !== null)
      throw new Error("No stable trusted policy: use a closed committed project archive.");
    const revisions = ledger.listRevisions(projectId).filter(x => x.evidenceId === saved.evidenceId &&
      x.artifactDigestHex === expectedDigest && (revision === undefined || revision === x.revision));
    if (revisions.length !== 1) throw new Error("No unique committed revision matches receipt artifact/evidence IDs. Pass --revision if several match.");
    const prior = ledger.getEvidence(saved.evidenceId);
    if (!prior?.promotable || prior.verificationLevel !== "gameplay_verified" ||
        !["artifactDigestHex", "testSuiteVersion", "seed", "startSceneId", "gameplayMode", "verificationLevel"]
          .every(k => prior[k] === saved[k]))
      throw new Error("Receipt evidence does not match the committed ledger gameplay evidence.");
    return { project, revision: revisions[0], policy, prior };
  } finally { ledger.close(); }
}

export async function replayReceipt(args) {
  const [core, protocol, protocolNode] = await Promise.all([
    import("../packages/core/dist/index.js"),
    import("../packages/protocol/dist/index.js"),
    import("../packages/protocol/dist/node-hash.js"),
  ]);
  await core.assertLocalNonNetworkRootAsync(args.receipt);
  await core.assertNoSymlinkPath(args.receipt, { leaf: "file" });
  const receiptPath = await realpath(args.receipt);
  const root = args.project ?? path.join(path.dirname(receiptPath), "game");
  await core.assertLocalNonNetworkRootAsync(root);
  await core.assertNoSymlinkPath(root, { leaf: "directory" });
  const projectRoot = await realpath(root);

  let externalOutput;
  if (args.run) {
    if (!args.out) throw new Error("External replay output is required.");
    const p = path.dirname(args.out);
    await core.assertLocalNonNetworkRootAsync(p);
    await core.assertNoSymlinkPath(p, { leaf: "directory" });
    // Canonicalize the existing parent before checking containment (including case-insensitive volumes).
    const parent = await realpath(p);
    externalOutput = path.join(parent, path.basename(args.out));
    for (const protectedRoot of [projectRoot, path.dirname(receiptPath)])
      checkExternalOutput(protectedRoot, externalOutput);
  }
  const receipt = await json(receiptPath);
  if (receipt?.status !== "playable" || !digest(receipt.artifact) || !sha1(receipt.sourceHead) || receipt.sourceDirty !== false)
    throw new Error("Expected a clean native playable generation receipt with a sealed artifact.");
  const saved = protocol.PlaytestEvidenceSchema.parse(receipt.evidence);
  if (!saved.promotable || saved.verificationLevel !== "gameplay_verified" || saved.artifactDigestHex !== receipt.artifact)
    throw new Error("Receipt is not bound to promotable gameplay evidence for its exact artifact.");
  const projectFile = path.join(projectRoot, ".pressmake", "project.json");
  await core.assertNoSymlinkPath(projectFile, { leaf: "file" });
  const meta = await json(projectFile);
  if (typeof meta?.projectId !== "string" || !meta.projectId) throw new Error("Invalid archived project metadata.");

  const temp = await mkdtemp(path.join(await realpath(tmpdir()), "pressmake-replay-receipt-"));
  try {
    const { project, revision, policy, prior } = await copiedLedger(core, projectRoot, meta.projectId,
      saved, receipt.artifact, args.revision, temp);
    const originalStore = new core.LocalCasStore(path.join(projectRoot, ".pressmake", "cas"));
    // Use only read-only operations on the original store; never init() or recover() it.
    const original = await originalStore.verifySealedArtifact(receipt.artifact);
    const manifest = protocolNode.normalizeAndHashManifest(original.manifest);
    if (manifest.artifactDigestLabel !== revision.artifactDigestLabel || original.manifest.engineId !== project.engineId ||
        project.engineId !== meta.engineId || project.engineId !== policy.profile.engineId ||
        prior.startSceneId !== policy.profile.defaultSceneId || prior.testSuiteVersion !== policy.expectedSuiteVersion ||
        (prior.gameplayMode !== undefined && (policy.profile.gameplayMode ?? "action") !== prior.gameplayMode))
      throw new Error("Committed policy does not match the archive engine, suite or scene.");
    const design = await core.readDesignConstraintsFromSourceRev(originalStore, revision.sourceRev);
    const profile = { ...policy.profile, ...(design?.experienceProbe ? { experienceProbe: design.experienceProbe } : {}) };
    if (!isDeepStrictEqual(prior.experienceProbe ?? null, profile.experienceProbe ?? null))
      throw new Error("Saved experience probe does not match the committed design/profile.");
    const identity = { artifactDigestHex: receipt.artifact, artifactDigestLabel: manifest.artifactDigestLabel,
      revision: revision.revision, sourceRev: revision.sourceRev, generationSourceHead: receipt.sourceHead,
      fileCount: original.manifest.files.length, totalBytes: original.manifest.totalBytes,
      engine: project.engineId, suite: prior.testSuiteVersion, seed: prior.seed,
      startSceneId: prior.startSceneId, originalEvidenceId: prior.evidenceId };
    if (!args.run) return { status: "verified_archive_not_replayed", browserRun: false, ...identity,
      suggestedReplayArgv: [process.execPath, scriptPath, "--receipt", receiptPath, "--project", projectRoot,
        "--revision", String(revision.revision), "--run", "--out", "<fresh-external-dir>"] };

    // Reverify an isolated writable copy so read-only frozen archives never fail WAL or scratch cleanup.
    const staged = path.join(temp, "files");
    await copyTreeWritable(original.filesDir, staged);
    const artifact = { manifest: manifest.canonicalManifest, artifactDigestHex: manifest.artifactDigestHex,
      artifactDigestLabel: manifest.artifactDigestLabel, outDir: staged, durationMs: 0, warnings: [] };
    await protocolNode.verifyBuiltArtifactOnDisk(artifact);
    const { PlaywrightPlaytestRunner } = await import("../packages/playtest/dist/index.js");
    const runner = new PlaywrightPlaytestRunner();
    if (runner.suiteVersion !== prior.testSuiteVersion) throw new Error("Current runner has a different suite version; exact replay refused.");
    const { replaySourceHead, replaySourceDirty } = readCurrentRepoState();
    const sameSourceHead = replaySourceHead !== null && replaySourceDirty === false && replaySourceHead === receipt.sourceHead;
    if (args.requireSameSourceHead && !sameSourceHead) {
      throw new Error(`Current checkout (${replaySourceHead ?? "unknown"}, dirty=${replaySourceDirty}) does not match receipt sourceHead (${receipt.sourceHead}); exact suite-commit replay refused.`);
    }
    await core.assertNoSymlinkPath(path.dirname(externalOutput), { leaf: "directory" });
    await mkdir(externalOutput); // No recursive creation or overwrite.
    await core.assertNoSymlinkPath(externalOutput, { leaf: "directory" });
    const replay = await runner.run({
      artifact, profile, seed: prior.seed, startSceneId: prior.startSceneId,
      evidenceOutputDir: externalOutput, evidenceBaseDir: externalOutput,
      ...(args.measureFrameCadence ? { measureFrameCadence: true } : {}),
    });
    if (replay.artifactDigestHex !== identity.artifactDigestHex) throw new Error("Fresh replay unexpectedly reported a different artifact.");
    const result = { status: replay.promotable && replay.verificationLevel === "gameplay_verified"
      ? "replayed_gameplay_verified" : "replayed_not_gameplay_verified",
      browserRun: true, ...identity, replaySourceHead, replaySourceDirty, sameSourceHead,
      replayEvidenceId: replay.evidenceId, verificationLevel: replay.verificationLevel,
      promotable: replay.promotable, assertionsPassed: replay.assertions.filter(x => x.passed).length,
      assertionsTotal: replay.assertions.length, failed: replay.assertions.filter(x => !x.passed)
        .map(x => ({ id: x.id, viewport: x.viewportId, mandatory: x.mandatory })),
      evidenceDir: externalOutput };
    await writeFile(path.join(externalOutput, "replay.json"), JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
    return result;
  } finally { await rm(temp, { recursive: true, force: true }); }
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(scriptPath);
  } catch {
    return path.resolve(process.argv[1]) === scriptPath;
  }
}

if (isDirectEntrypoint()) {
  try {
    const args = parseReplayArgs(process.argv.slice(2));
    if (args.help) process.stdout.write(HELP + "\n");
    else {
      const result = await replayReceipt(args);
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      if (result.status === "replayed_not_gameplay_verified") process.exitCode = 1;
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
