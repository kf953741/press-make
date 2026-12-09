import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  LocalCasStore,
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  readDesignConstraintsFromSourceRev,
  readRegularFileBounded,
} from "@pressmake/core";
import { SessionSnapshotSchema } from "@pressmake/protocol";

export type InstantOriginalErrorCode =
  | "INSTANT_PROJECT_ROOT_MISMATCH"
  | "INSTANT_PROJECT_ABSENT"
  | "INSTANT_PROJECT_MISSING"
  | "INSTANT_PROJECT_INCOMPLETE"
  | "INSTANT_PROJECT_MISMATCH"
  | "INSTANT_PROJECT_DISK_UNVERIFIED";

export function instantOriginalError(
  code: InstantOriginalErrorCode,
  message: string,
): Error & { code: InstantOriginalErrorCode } {
  return Object.assign(new Error(`${message} [${code}]`), { code });
}

export interface InspectInstantOriginalTargetParams {
  targetDir: string;
  expectedEngineId: string;
  expectedInitialPrompt: string;
  expectedProjectId?: string;
  driveHelperPath?: string;
}

export type InspectInstantOriginalTargetResult =
  | { status: "absent" }
  | {
      status: "verified";
      canonicalDir: string;
      projectId: string;
      engineId: string;
      previewRev: number | null;
      assertUnchanged: () => Promise<void>;
    };

const MAX_MARKER_BYTES = 256 * 1024;

function isCodedInstantError(err: unknown): err is Error & { code: InstantOriginalErrorCode } {
  if (!(err instanceof Error)) return false;
  const code = (err as Error & { code?: unknown }).code;
  return typeof code === "string" && code.startsWith("INSTANT_PROJECT_");
}

/**
 * Pure read-only verification helper for Item 95 instant-original project directories.
 * Never creates, repairs, opens, or mutates disk state or the active Host project.
 */
export async function inspectInstantOriginalTargetDir(
  params: InspectInstantOriginalTargetParams,
): Promise<InspectInstantOriginalTargetResult> {
  let absDir: string;
  try {
    absDir = await assertLocalNonNetworkRootAsync(params.targetDir, {
      ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
    });
    await assertNoSymlinkPath(absDir, { leaf: "directory", allowMissing: true });
  } catch {
    throw instantOriginalError(
      "INSTANT_PROJECT_DISK_UNVERIFIED",
      "无法确认目标项目的落盘状态或路径安全性，已暂停建项。",
    );
  }

  let entries: string[];
  try {
    entries = await readdir(absDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "absent" };
    }
    throw instantOriginalError(
      "INSTANT_PROJECT_DISK_UNVERIFIED",
      "无法读取目标项目目录，已暂停建项。",
    );
  }

  if (entries.every((entry) => entry === ".DS_Store")) {
    return { status: "absent" };
  }

  const incomplete = () =>
    instantOriginalError(
      "INSTANT_PROJECT_INCOMPLETE",
      "检测到目标目录的项目不完整或无法验证，已保留现场并暂停建项。",
    );

  let canonicalDir: string;
  let assertUnchanged: () => Promise<void>;
  let projectId: string;
  let markerEngineId: string;
  let markerSkeletonId: string;
  let markerPreparedOriginal: boolean;
  let rowEngineId: string;
  let rowSkeletonId: string;
  let previewRev: number | null;
  let baselineConstraints: Awaited<ReturnType<typeof readDesignConstraintsFromSourceRev>>;

  try {
    await assertNoSymlinkPath(absDir, { leaf: "directory" });
    canonicalDir = await realpath(absDir);
    await assertLocalNonNetworkRootAsync(canonicalDir, {
      ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
    });
    const dirStat = await lstat(canonicalDir, { bigint: true });
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw incomplete();
    }
    const metaDir = path.join(canonicalDir, ".pressmake");
    const projectJson = path.join(metaDir, "project.json");
    const ledgerPath = path.join(metaDir, "ledger.sqlite");
    const casDir = path.join(metaDir, "cas");

    try {
      await assertNoSymlinkPath(metaDir, { leaf: "directory" });
      await assertNoSymlinkPath(projectJson, { leaf: "file" });
      await assertNoSymlinkPath(ledgerPath, { leaf: "file" });
      await assertNoSymlinkPath(casDir, { leaf: "directory" });
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        await assertNoSymlinkPath(ledgerPath + suffix, { leaf: "file", allowMissing: true });
      }
    } catch (symErr) {
      const msg = symErr instanceof Error ? symErr.message : String(symErr);
      if (/symlink|junction|reparse/i.test(msg)) {
        throw instantOriginalError(
          "INSTANT_PROJECT_DISK_UNVERIFIED",
          "目标项目包含不受支持的符号链接，已保留现场并暂停建项。",
        );
      }
      throw incomplete();
    }

    const markerStat = await lstat(projectJson);
    if (!markerStat.isFile() || markerStat.size <= 0 || markerStat.size > MAX_MARKER_BYTES) {
      throw incomplete();
    }
    const ledgerStat = await lstat(ledgerPath, { bigint: true });
    if (!ledgerStat.isFile() || ledgerStat.size === 0n) {
      throw incomplete();
    }
    const casStat = await lstat(casDir, { bigint: true });
    assertUnchanged = async () => {
      try {
        for (const [entry, leaf, before] of [
          [canonicalDir, "directory", dirStat],
          [ledgerPath, "file", ledgerStat],
          [casDir, "directory", casStat],
        ] as const) {
          await assertNoSymlinkPath(entry, { leaf });
          const now = await lstat(entry, { bigint: true });
          if (now.dev !== before.dev || (before.ino > 0n && now.ino !== before.ino)) {
            throw new Error("Project filesystem identity changed");
          }
        }
        await assertNoSymlinkPath(projectJson, { leaf: "file" });
        const marker = JSON.parse((await readRegularFileBounded(projectJson, MAX_MARKER_BYTES)).toString("utf8"));
        if (marker?.projectId !== projectId || marker.engineId !== markerEngineId ||
            marker.skeletonId !== markerSkeletonId || (marker.preparedOriginal === true) !== markerPreparedOriginal) {
          throw new Error("Project marker identity changed");
        }
        for (const suffix of ["-wal", "-shm", "-journal"]) {
          await assertNoSymlinkPath(ledgerPath + suffix, { leaf: "file", allowMissing: true });
        }
      } catch {
        throw instantOriginalError(
          "INSTANT_PROJECT_DISK_UNVERIFIED",
          "目标项目的磁盘目录或文件已变化，已中止恢复。",
        );
      }
    };

    const metaRaw = (await readRegularFileBounded(projectJson, MAX_MARKER_BYTES)).toString("utf8");
    const meta = JSON.parse(metaRaw) as {
      projectId?: unknown;
      engineId?: unknown;
      skeletonId?: unknown;
      preparedOriginal?: unknown;
    };
    if (
      !meta ||
      typeof meta !== "object" ||
      typeof meta.projectId !== "string" ||
      meta.projectId.trim().length === 0 ||
      typeof meta.engineId !== "string" ||
      meta.engineId.trim().length === 0 ||
      typeof meta.skeletonId !== "string" ||
      meta.skeletonId.trim().length === 0
    ) {
      throw incomplete();
    }
    projectId = meta.projectId;
    markerEngineId = meta.engineId;
    markerSkeletonId = meta.skeletonId;
    markerPreparedOriginal = meta.preparedOriginal === true;

    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      assertNoSymlinkPathSync(ledgerPath + suffix, { leaf: "file", allowMissing: suffix !== "" });
    }
    const db = new DatabaseSync(ledgerPath, { readOnly: true });
    let row:
      | {
          engineId?: unknown;
          skeletonId?: unknown;
          previewRev?: unknown;
          baselineSession?: unknown;
          baselineSourceRev?: unknown;
          currentSourceRev?: unknown;
        }
      | undefined;
    try {
      row = db
        .prepare(
          `SELECT projects.engine_id AS engineId,
                  projects.skeleton_id AS skeletonId,
                  projects.preview_rev AS previewRev,
                  projects.baseline_session_json AS baselineSession,
                  projects.baseline_source_rev AS baselineSourceRev,
                  CASE WHEN projects.preview_rev IS NULL THEN projects.baseline_source_rev
                       ELSE revisions.source_rev END AS currentSourceRev
           FROM projects
           LEFT JOIN revisions ON revisions.project_id = projects.project_id
             AND revisions.revision = projects.preview_rev
           WHERE projects.project_id = ?`,
        )
        .get(projectId) as typeof row;
    } finally {
      db.close();
    }

    if (
      !row ||
      typeof row.engineId !== "string" ||
      typeof row.skeletonId !== "string" ||
      typeof row.baselineSourceRev !== "string" ||
      row.baselineSourceRev.trim().length === 0 ||
      typeof row.currentSourceRev !== "string" ||
      row.currentSourceRev.trim().length === 0 ||
      (row.previewRev !== null &&
        (typeof row.previewRev !== "number" || !Number.isInteger(row.previewRev) || row.previewRev < 1))
    ) {
      throw incomplete();
    }
    rowEngineId = row.engineId;
    rowSkeletonId = row.skeletonId;
    previewRev = row.previewRev === null ? null : (row.previewRev as number);

    const store = new LocalCasStore(casDir);
    await store.verifySealedSource(row.baselineSourceRev);
    if (typeof row.baselineSession !== "string") throw incomplete();
    SessionSnapshotSchema.parse(JSON.parse(row.baselineSession));
    if (row.currentSourceRev !== row.baselineSourceRev) {
      await store.verifySealedSource(row.currentSourceRev);
    }

    baselineConstraints = await readDesignConstraintsFromSourceRev(store, row.baselineSourceRev);
    if (!baselineConstraints?.creatorRequest) {
      throw incomplete();
    }
    await assertUnchanged();
  } catch (err) {
    if (isCodedInstantError(err)) throw err;
    throw incomplete();
  }

  const mismatch = () =>
    instantOriginalError(
      "INSTANT_PROJECT_MISMATCH",
      "目标目录的项目与当前创意、引擎或身份不匹配，已暂停建项。",
    );

  if (
    markerPreparedOriginal ||
    markerSkeletonId !== "blank" ||
    rowSkeletonId !== "blank" ||
    markerEngineId !== params.expectedEngineId ||
    rowEngineId !== params.expectedEngineId ||
    baselineConstraints.engineId !== params.expectedEngineId
  ) {
    throw mismatch();
  }

  if (params.expectedProjectId) {
    if (projectId !== params.expectedProjectId) {
      throw mismatch();
    }
  } else if (baselineConstraints.creatorRequest !== params.expectedInitialPrompt) {
    throw mismatch();
  }

  return {
    status: "verified",
    canonicalDir,
    projectId,
    engineId: rowEngineId,
    previewRev,
    assertUnchanged,
  };
}
