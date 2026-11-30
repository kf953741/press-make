#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createMcpStudioSession,
  servePressMakeMcpStdio,
  type CreateMcpStudioSessionOptions,
} from "./mcp-core.js";

export * from "./mcp-core.js";

export function parseMcpEntryArgs(argv: readonly string[]): {
  help: boolean;
  workspaceDir: string;
} {
  let workspaceDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      return { help: true, workspaceDir: workspaceDir ?? "." };
    }
    if (arg === "--workspace") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--workspace requires a project directory path");
      }
      workspaceDir = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--workspace=")) {
      const value = arg.slice("--workspace=".length).trim();
      if (!value) {
        throw new Error("--workspace requires a non-empty project directory path");
      }
      workspaceDir = value;
      continue;
    }
    if (!arg.startsWith("--") && workspaceDir === undefined) {
      workspaceDir = arg;
    }
  }
  return { help: false, workspaceDir: workspaceDir ?? "." };
}

export function resolvePackagedMcpOptions(moduleUrl = import.meta.url): CreateMcpStudioSessionOptions {
  const entry = fileURLToPath(moduleUrl);
  const workerDir = path.dirname(entry);
  const runtimeDir = path.dirname(workerDir);
  if (path.basename(entry) !== "pressmake-mcp.mjs" || path.basename(workerDir) !== "worker") return {};
  const runtimeName = path.basename(runtimeDir);
  if (runtimeName !== "pressmake-runtime" && runtimeName !== "extra-runtime") return {};
  const nodeModulesDir = path.join(runtimeDir, "engine-libs");
  return {
    studioSkillsDir: path.join(runtimeDir, "studio-skills"),
    enginesOptions: {
      phaser: { templatesDir: path.join(runtimeDir, "templates"), skillsDir: path.join(runtimeDir, "skills"), nodeModulesDir },
      three: { templatesDir: path.join(runtimeDir, "three-templates"), skillsDir: path.join(runtimeDir, "three-skills"), nodeModulesDir },
      godot: { templatesDir: path.join(runtimeDir, "godot-templates"), skillsDir: path.join(runtimeDir, "godot-skills") },
    },
  };
}

export async function runStandaloneMcpEntry(
  argv: readonly string[],
  opts?: CreateMcpStudioSessionOptions,
): Promise<number> {
  const parsed = parseMcpEntryArgs(argv);
  if (parsed.help) {
    process.stderr.write(
      "Usage: pressmake-mcp [--workspace <projectDir>] [projectDir]\n",
    );
    return 0;
  }
  const session = await createMcpStudioSession(parsed.workspaceDir, { ...resolvePackagedMcpOptions(), ...opts });
  await servePressMakeMcpStdio({ session }).done;
  return 0;
}

function isDirectEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1];
  }
}

if (isDirectEntrypoint()) {
  runStandaloneMcpEntry(process.argv.slice(2)).then(
    (exitCode) => {
      process.exitCode = exitCode;
    },
    (err) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`pressmake-mcp error: ${message}\n`);
      process.exitCode = 1;
    },
  );
}
