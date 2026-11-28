import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { PlaytestExecutor } from "@pressmake/core";
import type { Phaser2DEngineOptions } from "@pressmake/engine-phaser-2d";
import type { PlaytestEvidence } from "@pressmake/protocol";
import { StudioHost } from "@pressmake/studio-host";
import type {
  MainToWorkerMessage,
  MainToWorkerRpcRequest,
  WorkerEnvAudit,
  WorkerToMainMessage,
} from "../shared/ipc-contract.js";

interface ParentPortLike {
  on(event: "message", listener: (event: { data: unknown; ports?: unknown[] }) => void): void;
  postMessage(message: unknown): void;
}

interface MessagePortLike {
  on(event: "message", listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
  start(): void;
}

const SENSITIVE_KEY_PATTERNS = [
  /API_KEY/i,
  /SECRET/i,
  /TOKEN/i,
  /^NODE_OPTIONS$/i,
  /^ESBUILD_BINARY_PATH$/i,
  /^HTTP_PROXY$/i,
  /^HTTPS_PROXY$/i,
  /^ALL_PROXY$/i,
  /^NO_PROXY$/i,
];

function runEnvAndSqliteAudit(): WorkerEnvAudit {
  const leakedKeys = Object.keys(process.env).filter((k) =>
    SENSITIVE_KEY_PATTERNS.some((re) => re.test(k)),
  );
  let sqliteNativeWorking = false;
  try {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);");
    db.prepare("INSERT INTO t (v) VALUES (?)").run("ok");
    const row = db.prepare("SELECT v FROM t WHERE id = 1").get() as { v?: string } | undefined;
    sqliteNativeWorking = row?.v === "ok";
    db.close();
  } catch {
    sqliteNativeWorking = false;
  }
  return {
    hasLeakedVars: leakedKeys.length > 0,
    leakedKeys,
    sqliteNativeWorking,
    nodeVersion: process.versions.node,
    platform: process.platform,
    arch: process.arch,
  };
}

function startWorker(): void {
  const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
  if (!parentPort) {
    throw new Error("studio-worker must run inside Electron UtilityProcess (missing process.parentPort)");
  }

  let initialized = false;
  parentPort.on("message", (event) => {
    if (initialized) return;
    const msg = event.data as { type?: string; engineOptions?: Phaser2DEngineOptions } | undefined;
    const port = event.ports?.[0] as MessagePortLike | undefined;
    if (msg?.type !== "init" || !port) return;
    initialized = true;
    attachStudioHost(port, msg.engineOptions);
  });
}

function attachStudioHost(port: MessagePortLike, engineOptions?: Phaser2DEngineOptions): void {
  const post = (msg: WorkerToMainMessage) => port.postMessage(msg);

  const pendingPlaytests = new Map<
    string,
    { resolve: (ev: PlaytestEvidence) => void; reject: (err: Error) => void }
  >();

  let hostRef: StudioHost | null = null;
  const proxyPlaytest: PlaytestExecutor = {
    suiteVersion: "1.0.0",
    run(params) {
      if (params.signal?.aborted) {
        const err = new Error("Playtest cancelled");
        err.name = "AbortError";
        return Promise.reject(err);
      }
      const runId = randomUUID();
      const turnToken = hostRef?.getActiveTurnToken() ?? undefined;
      return new Promise<PlaytestEvidence>((resolve, reject) => {
        const onAbort = () => {
          post({ type: "cancel_playtest", runId });
        };
        params.signal?.addEventListener("abort", onAbort, { once: true });

        pendingPlaytests.set(runId, {
          resolve: (ev) => {
            params.signal?.removeEventListener("abort", onAbort);
            resolve(ev);
          },
          reject: (err) => {
            params.signal?.removeEventListener("abort", onAbort);
            reject(err);
          },
        });

        post({
          type: "run_playtest",
          runId,
          ...(turnToken ? { turnToken } : {}),
          params: {
            artifact: params.artifact,
            profile: params.profile,
            seed: params.seed,
            startSceneId: params.startSceneId,
            evidenceOutputDir: params.evidenceOutputDir,
            ...(params.evidenceBaseDir ? { evidenceBaseDir: params.evidenceBaseDir } : {}),
          },
        });
      });
    },
  };

  const host = new StudioHost({
    playtest: proxyPlaytest,
    ...(engineOptions ? { engineOptions } : {}),
  });
  hostRef = host;

  host.subscribe((ev) => {
    post({ type: "studio_event", payload: ev });
  });

  const dispatchRpc = async (req: MainToWorkerRpcRequest): Promise<unknown> => {
    switch (req.method) {
      case "getHostStatus":
        return host.getHostStatus();
      case "createProject":
        return host.createProject(req.params as Parameters<StudioHost["createProject"]>[0]);
      case "openProject":
        return host.openProject(req.params as Parameters<StudioHost["openProject"]>[0]);
      case "closeProject":
        await host.closeProject();
        return { ok: true };
      case "ensureV1Bootstrapped":
        return host.ensureV1Bootstrapped(
          req.params as Parameters<StudioHost["ensureV1Bootstrapped"]>[0],
          { turnToken: req.id },
        );
      case "getProjectState":
        return host.getProjectState();
      case "startPreview":
        return host.startPreview(req.params as Parameters<StudioHost["startPreview"]>[0]);
      case "stopPreview":
        await host.stopPreview();
        return { ok: true };
      case "submitTuningSave":
        return host.submitTuningSave(
          req.params as Parameters<StudioHost["submitTuningSave"]>[0],
          { turnToken: req.id },
        );
      case "submitRollback":
        return host.submitRollback(
          req.params as Parameters<StudioHost["submitRollback"]>[0],
          { turnToken: req.id },
        );
      case "importAndAdoptLocalAsset":
        return host.importAndAdoptLocalAsset(
          req.params as Parameters<StudioHost["importAndAdoptLocalAsset"]>[0],
          { turnToken: req.id },
        );
      case "cancelActiveTurn":
        return host.cancelActiveTurn(
          req.params as Parameters<StudioHost["cancelActiveTurn"]>[0],
        );
      case "getRevisionEvidence":
        return host.getRevisionEvidence(
          req.params as Parameters<StudioHost["getRevisionEvidence"]>[0],
        );
      case "exportRevisionZip":
        return host.exportRevisionZip(req.params as Parameters<StudioHost["exportRevisionZip"]>[0]);
      case "auditEnvironment":
        return runEnvAndSqliteAudit();
      default:
        throw new Error(`Unknown StudioHost worker method: ${String((req as { method?: unknown }).method)}`);
    }
  };

  port.on("message", (event) => {
    const msg = event.data as MainToWorkerMessage;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "playtest_result") {
      const p = pendingPlaytests.get(msg.runId);
      if (p) {
        pendingPlaytests.delete(msg.runId);
        p.resolve(msg.evidence);
      }
      return;
    }

    if (msg.type === "playtest_error") {
      const p = pendingPlaytests.get(msg.runId);
      if (p) {
        pendingPlaytests.delete(msg.runId);
        const err = new Error(msg.message);
        err.name = msg.name || "Error";
        p.reject(err);
      }
      return;
    }

    if (msg.type === "rpc_request") {
      void dispatchRpc(msg)
        .then((result) => {
          post({ type: "rpc_response", id: msg.id, ok: true, result });
        })
        .catch((err) => {
          const e = err instanceof Error ? err : new Error(String(err));
          const code = (e as { code?: string }).code;
          post({
            type: "rpc_response",
            id: msg.id,
            ok: false,
            error: {
              name: e.name,
              message: e.message,
              ...(typeof code === "string" ? { code } : {}),
            },
          });
        });
    }
  });

  port.start();
  post({ type: "worker_ready", pid: process.pid });
}

startWorker();
