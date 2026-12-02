import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CODEX_ISOLATION_CONFIG,
  CodexAppServer,
  asRecord,
  requireCodexPermissionProfile,
  type CodexSpawnSpec,
} from "./app-server.js";
import { buildCodexChildEnv, resolveCodexBinary, resolveHealthyTempDir } from "./discovery.js";
import {
  MAX_CODEX_IMAGE_BYTES,
  readCodexImage,
  sniffImageMediaType,
  type DecodedCodexImage,
} from "./images.js";

const IMAGE_GEN_TIMEOUT_MS = 180_000;

export interface CodexImageGenerateRequest {
  prompt: string;
  referenceImages?: Array<{ dataBase64: string }>;
  binaryPath?: string;
  env?: Record<string, string>;
  signal?: AbortSignal;
  /** Internal test hook to run a fake JSON-RPC server process. */
  spawnSpec?: CodexSpawnSpec;
}

/**
 * Dedicated ephemeral locked-down Codex image generator inspired by OhMyGame's CodexImageProvider:
 * - Spawns an isolated temporary `codex app-server` thread on demand and destroys it in `finally`
 * - Enables ONLY `features.image_generation`
 * - Disables shell, unified_exec, multi_agent, plugins, code_mode, web_search, external MCP, dynamicTools
 * - Supports inline reference images (e.g., current asset slot sprite)
 */
export async function generateImageWithCodex(
  req: CodexImageGenerateRequest,
): Promise<DecodedCodexImage> {
  req.signal?.throwIfAborted();
  const promptText = req.prompt.trim();
  if (!promptText) {
    throw new Error("Image prompt must not be empty");
  }

  const promptItems: Array<Record<string, unknown>> = [
    { type: "text", text: promptText, text_elements: [] },
  ];
  for (const ref of (req.referenceImages ?? []).slice(0, 4)) {
    const cleanB64 = ref.dataBase64.trim().replace(/^data:image\/(?:png|jpeg|webp);base64,/i, "");
    if (
      cleanB64.length > Math.ceil(MAX_CODEX_IMAGE_BYTES / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)
    ) {
      throw new Error("Invalid Codex reference image base64");
    }
    const bytes = Buffer.from(cleanB64, "base64");
    const mediaType = sniffImageMediaType(bytes);
    if (!mediaType || bytes.length > MAX_CODEX_IMAGE_BYTES) {
      throw new Error("Unsupported or oversized Codex reference image");
    }
    promptItems.push({ type: "image", url: `data:${mediaType};base64,${cleanB64}` });
  }

  const env = req.env ?? buildCodexChildEnv();
  const resolved = req.spawnSpec
    ? { path: req.spawnSpec.command, realPath: req.spawnSpec.command }
    : await resolveCodexBinary({
        ...(req.binaryPath ? { overridePath: req.binaryPath } : {}),
        env,
      });
  if (!resolved) {
    throw new Error("未检测到本机 Codex CLI，无法使用 Codex 生图。");
  }

  const workDir = await mkdtemp(path.join(resolveHealthyTempDir(env), "pressmake-codex-img-"));
  const abort = req.signal
    ? AbortSignal.any([req.signal, AbortSignal.timeout(IMAGE_GEN_TIMEOUT_MS)])
    : AbortSignal.timeout(IMAGE_GEN_TIMEOUT_MS);

  let server: CodexAppServer | undefined;
  let threadId: string | undefined;
  let finished = false;
  const images = new Map<string, Promise<DecodedCodexImage>>();

  let resolveDone!: (img: DecodedCodexImage) => void;
  let rejectDone!: (err: unknown) => void;
  const completed = new Promise<DecodedCodexImage>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  void completed.catch(() => {});

  const onAbort = () => {
    rejectDone(abort.reason ?? new Error("Codex image generation aborted"));
    void server?.stop();
  };
  abort.addEventListener("abort", onAbort, { once: true });

  try {
    abort.throwIfAborted();
    const executable = process.platform === "darwin" ? resolved.realPath : resolved.path;
    server = new CodexAppServer(
      executable,
      workDir,
      env,
      {
        onExit: (msg) => rejectDone(new Error(msg)),
        onNotification: (method, params) => {
          if (finished || !threadId || params.threadId !== threadId) return;
          const item = asRecord(params.item);
          if (
            method === "item/completed" &&
            item?.type === "imageGeneration" &&
            typeof item.id === "string" &&
            !images.has(item.id)
          ) {
            const p =
              item.status === "completed" && !item.failure
                ? readCodexImage(item, threadId, env, { signal: abort })
                : Promise.reject(
                    new Error("Codex image generation failed. Check Codex login and quota."),
                  );
            void p.catch(() => {});
            images.set(item.id, p);
          }
          if (method === "turn/completed") {
            finished = true;
            const turn = asRecord(params.turn);
            if (turn?.status !== "completed") {
              rejectDone(
                new Error(
                  String(asRecord(turn?.error)?.message ?? "Codex could not finish image generation"),
                ),
              );
              return;
            }
            void Promise.all(images.values()).then((list) => {
              if (abort.aborted) {
                rejectDone(abort.reason);
              } else if (list.length === 0) {
                rejectDone(
                  new Error("Codex returned no image; built-in image generation may be unavailable for this account."),
                );
              } else {
                resolveDone(list[0]!);
              }
            }, rejectDone);
          }
        },
      },
      req.spawnSpec,
    );

    await server.initialize(20_000);
    abort.throwIfAborted();

    const readCfg = await server.request<{ config?: Record<string, unknown> }>(
      "config/read",
      { cwd: workDir },
      15_000,
    );
    const profile = "pressmake-image";
    const filesystemPermissions: Record<string, unknown> =
      process.platform === "win32"
        ? { ":root": "read", ":workspace_roots": { ".": "read" } }
        : { ":minimal": "read", ":workspace_roots": { ".": "read" } };
    const config: Record<string, unknown> = {
      default_permissions: profile,
      permissions: {
        [profile]: {
          filesystem: filesystemPermissions,
          network: { enabled: true },
        },
      },
      ...CODEX_ISOLATION_CONFIG,
      "features.image_generation": true,
      "features.shell_tool": false,
      "features.unified_exec": false,
      "features.shell_snapshot": false,
      "features.multi_agent": false,
      "features.multi_agent_v2": false,
      "features.code_mode": false,
      "features.plugins": false,
      web_search: "disabled",
      notify: [],
      project_root_markers: [],
    };
    for (const name of Object.keys(asRecord(readCfg?.config?.mcp_servers) ?? {})) {
      config[`mcp_servers.${name}.enabled`] = false;
    }

    const started = await server.request<{
      thread?: { id?: string };
      activePermissionProfile?: { id?: string };
    }>(
      "thread/start",
      {
        cwd: workDir,
        ephemeral: true,
        approvalPolicy: "never",
        permissions: profile,
        config,
        developerInstructions:
          "Generate exactly one clean 2D game asset image using your built-in image generation tool. Use supplied reference images in order if present. Do not ask questions, run commands, edit files, or substitute code/SVG/text for an image.",
        dynamicTools: [],
      },
      20_000,
    );
    requireCodexPermissionProfile(started, profile);
    threadId = started.thread?.id;
    if (!threadId) {
      throw new Error("Codex did not start an ephemeral image generation thread");
    }
    abort.throwIfAborted();
    await server.request("turn/start", { threadId, input: promptItems }, 20_000);
    const result = await completed;
    abort.throwIfAborted();
    return result;
  } finally {
    finished = true;
    abort.removeEventListener("abort", onAbort);
    await server?.stop();
    if (!abort.aborted) {
      await Promise.allSettled(images.values());
    }
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
