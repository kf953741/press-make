import path from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import { GameConfigSchema } from "@pressmake/protocol";

function textResult(text: string, details?: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    details: details ?? {},
  };
}

/**
 * Stage 1 restricted workspace tool set for Pi SDK (`noTools: "builtin"`).
 * Zero unrestricted shell access; all paths pass through hardened case-folded,
 * symlink-free (`O_NOFOLLOW`), per-file-serialized `createRestrictedWorkspaceOps`.
 */
export function createStage1WorkspaceTools(
  workspaceDir: string,
  skillFiles?: ReadonlyMap<string, string>,
): ToolDefinition<any, any, any>[] {
  const ops = createRestrictedWorkspaceOps(workspaceDir);

  const listFilesTool = defineTool({
    name: "list_files",
    label: "List Files",
    description: "List workspace-relative source files inside the project directory.",
    promptSnippet: "List project source files (workspace-relative POSIX paths).",
    parameters: Type.Object({
      subDir: Type.Optional(Type.String({ description: "Optional relative subdirectory" })),
    }),
    async execute(_id, params) {
      const files = await ops.listFiles(params.subDir);
      return textResult(files.join("\n") || "(empty)", { count: files.length });
    },
  });

  const readFileTool = defineTool({
    name: "read_file",
    label: "Read File",
    description: "Read a UTF-8 text file inside the project workspace or a listed skill file.",
    promptSnippet: "Read a project text file by workspace-relative path or a listed skill by its exact path.",
    parameters: Type.Object({
      path: Type.String({ description: "Workspace-relative POSIX file path or listed skill path" }),
    }),
    async execute(_id, params) {
      const stagedPath = path.isAbsolute(params.path) ? path.normalize(params.path) : params.path;
      const content = skillFiles?.get(stagedPath) ?? await ops.readText(params.path);
      return textResult(content, { path: params.path, bytes: Buffer.byteLength(content, "utf8") });
    },
  });

  const writeFileTool = defineTool({
    name: "write_file",
    label: "Write File",
    description: "Create or overwrite a UTF-8 text file inside the project workspace atomically.",
    promptSnippet: "Write a project text file atomically by workspace-relative path.",
    parameters: Type.Object({
      path: Type.String({ description: "Workspace-relative POSIX file path" }),
      content: Type.String({ description: "Full UTF-8 file content" }),
    }),
    async execute(_id, params) {
      const { bytes } = await ops.writeText(params.path, params.content);
      return textResult(`Wrote ${params.path} (${bytes} bytes)`, { path: params.path, bytes });
    },
  });

  const editFileTool = defineTool({
    name: "edit_file",
    label: "Edit File",
    description:
      "Replace an exact target snippet inside an existing workspace file. Requires a unique match by default unless replaceAll=true.",
    promptSnippet:
      "Replace an exact unique text snippet inside a workspace file (pass replaceAll=true to replace multiple matches).",
    parameters: Type.Object({
      path: Type.String({ description: "Workspace-relative POSIX file path" }),
      target: Type.String({ description: "Exact existing text to replace" }),
      replacement: Type.String({ description: "Replacement text" }),
      replaceAll: Type.Optional(
        Type.Boolean({ description: "Replace all occurrences (default false: requires unique match)" }),
      ),
    }),
    async execute(_id, params) {
      const { occurrences } = await ops.editText(params.path, params.target, params.replacement, {
        ...(params.replaceAll !== undefined ? { replaceAll: params.replaceAll } : {}),
      });
      return textResult(`Edited ${params.path} (${occurrences} replacement(s))`, {
        path: params.path,
        occurrences,
      });
    },
  });

  const deleteFileTool = defineTool({
    name: "delete_file",
    label: "Delete File",
    description: "Delete a file inside the project workspace.",
    promptSnippet: "Delete a file inside the project workspace.",
    parameters: Type.Object({
      path: Type.String({ description: "Workspace-relative POSIX file path" }),
    }),
    async execute(_id, params) {
      await ops.deleteFile(params.path);
      return textResult(`Deleted ${params.path}`, { path: params.path });
    },
  });

  const updateTuningConfigTool = defineTool({
    name: "update_tuning_config",
    label: "Update Tuning Config",
    description:
      "Atomically update numeric/boolean values in src/config.json with full schema & step-grid validation.",
    promptSnippet: "Atomically update src/config.json tuning parameters with range & step validation.",
    parameters: Type.Object({
      patch: Type.Record(Type.String(), Type.Union([Type.Number(), Type.Boolean()])),
    }),
    async execute(_id, params) {
      await ops.updateJsonFile("src/config.json", (parsed) => {
        const current = GameConfigSchema.parse(parsed);
        return GameConfigSchema.parse({
          ...current,
          values: { ...current.values, ...params.patch },
        });
      });
      return textResult(`Updated src/config.json keys: ${Object.keys(params.patch).join(", ")}`, {
        updatedKeys: Object.keys(params.patch),
      });
    },
  });

  const getStageContextTool = defineTool({
    name: "get_stage_context",
    label: "Get Stage Context",
    description:
      "Read src/config.json, src/assets.manifest.json, and design-constraints.json in one safe call to inspect live parameters, asset slots, and locked rules.",
    promptSnippet:
      "Inspect live tuning parameters, asset slots, and locked design rules for the current game.",
    parameters: Type.Object({}),
    async execute() {
      const readOpt = async (rel: string): Promise<unknown> => {
        try {
          return JSON.parse(await ops.readText(rel));
        } catch {
          return null;
        }
      };
      const [config, assets, constraints] = await Promise.all([
        readOpt("src/config.json"),
        readOpt("src/assets.manifest.json"),
        readOpt("design-constraints.json"),
      ]);
      return textResult(
        JSON.stringify({ config, assets, constraints }, null, 2),
        { hasConfig: Boolean(config), hasAssets: Boolean(assets), hasConstraints: Boolean(constraints) },
      );
    },
  });

  return [
    listFilesTool,
    readFileTool,
    writeFileTool,
    editFileTool,
    deleteFileTool,
    updateTuningConfigTool,
    getStageContextTool,
  ];
}

export interface GodotControlledToolsCallbacks {
  probeStatus: () => Promise<unknown>;
  runHeadless: (opts?: { quitAfterFrames?: number; timeoutMs?: number }) => Promise<unknown>;
}

/**
 * Controlled in-process Godot 4 tools for Pi SDK (`godot-4` projects only).
 * Avoids unrestricted shell access or external `npx` MCP servers while still allowing
 * the model to probe Godot installation/templates and execute bounded headless checks.
 */
export function createGodotControlledTools(
  callbacks: GodotControlledToolsCallbacks,
): ToolDefinition<any, any, any>[] {
  const godotStatusTool = defineTool({
    name: "godot_status",
    label: "Godot Environment Status",
    description:
      "Inspect installed Godot 4.3+ executable, version, diagnostics, and Web export template readiness.",
    promptSnippet: "Inspect local Godot 4.3+ binary and Web export template readiness.",
    parameters: Type.Object({}),
    async execute() {
      const status = await callbacks.probeStatus();
      return textResult(JSON.stringify(status, null, 2), { ok: true });
    },
  });

  const godotRunHeadlessTool = defineTool({
    name: "godot_run_headless",
    label: "Godot Headless Check",
    description:
      "Run the Godot 4 project in headless mode for a bounded number of frames to verify GDScript syntax, scenes, and runtime errors.",
    promptSnippet:
      "Run Godot 4 headless check (--headless --quit-after N) to catch GDScript/scene errors early.",
    parameters: Type.Object({
      quitAfterFrames: Type.Optional(
        Type.Number({ description: "Frames to simulate before quitting (1..180, default 60)" }),
      ),
      timeoutMs: Type.Optional(
        Type.Number({ description: "Timeout in milliseconds (1000..45000, default 20000)" }),
      ),
    }),
    async execute(_id, params) {
      const quitAfterFrames =
        typeof params.quitAfterFrames === "number" && Number.isFinite(params.quitAfterFrames)
          ? Math.max(1, Math.min(180, Math.round(params.quitAfterFrames)))
          : 60;
      const timeoutMs =
        typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
          ? Math.max(1_000, Math.min(45_000, Math.round(params.timeoutMs)))
          : 20_000;
      const result = await callbacks.runHeadless({ quitAfterFrames, timeoutMs });
      return textResult(JSON.stringify(result, null, 2), { quitAfterFrames, timeoutMs });
    },
  });

  return [godotStatusTool, godotRunHeadlessTool];
}
