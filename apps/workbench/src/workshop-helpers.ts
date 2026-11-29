import type { AudioPresetId } from "@pressmake/protocol";

export interface SfxPresetDescriptor {
  id: AudioPresetId;
  labelZh: string;
  defaultDurationSec: number;
  defaultFrequencyHz: number;
  defaultFileName: string;
  isBgm?: boolean;
}

export const SFX_STUDIO_PRESETS: readonly SfxPresetDescriptor[] = [
  { id: "jump", labelZh: "跳跃", defaultDurationSec: 0.22, defaultFrequencyHz: 440, defaultFileName: "sfx_jump.wav" },
  { id: "coin", labelZh: "金币/拾取", defaultDurationSec: 0.22, defaultFrequencyHz: 520, defaultFileName: "sfx_coin.wav" },
  { id: "laser", labelZh: "激光/射击", defaultDurationSec: 0.2, defaultFrequencyHz: 680, defaultFileName: "sfx_laser.wav" },
  { id: "hit", labelZh: "受击/碰撞", defaultDurationSec: 0.24, defaultFrequencyHz: 260, defaultFileName: "sfx_hit.wav" },
  { id: "explosion", labelZh: "爆炸", defaultDurationSec: 0.55, defaultFrequencyHz: 180, defaultFileName: "sfx_explosion.wav" },
  { id: "click", labelZh: "按钮点击", defaultDurationSec: 0.08, defaultFrequencyHz: 780, defaultFileName: "sfx_click.wav" },
  { id: "powerup", labelZh: "升级/强化", defaultDurationSec: 0.38, defaultFrequencyHz: 440, defaultFileName: "sfx_powerup.wav" },
  { id: "win", labelZh: "通关/胜利", defaultDurationSec: 0.65, defaultFrequencyHz: 523, defaultFileName: "sfx_win.wav" },
  { id: "bgm_chiptune", labelZh: "复古芯片 BGM", defaultDurationSec: 4.0, defaultFrequencyHz: 440, defaultFileName: "bgm_chiptune.wav", isBgm: true },
  { id: "bgm_ambient", labelZh: "氛围环境 BGM", defaultDurationSec: 4.0, defaultFrequencyHz: 330, defaultFileName: "bgm_ambient.wav", isBgm: true },
] as const;

export interface McpSetupSnippets {
  serverName: string;
  command: string;
  requiresCliInstall: boolean;
  args: string[];
  claudeCliCommand: string;
  codexCliCommand: string;
  mcpJson: string;
}

function quoteShellArg(arg: string, platform: string): string {
  if (platform === "win32") return `'${arg.replace(/'/g, "''")}'`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Generates copy-ready Claude Code, Codex CLI, and generic `mcp.json` configurations
 * for Press Make's zero-daemon local stdio MCP server (`pressmake mcp`).
 */
export function buildMcpSetupSnippets(params: {
  workspaceDir: string | null;
  mcpCliPath?: string | null;
  platform?: string;
}): McpSetupSnippets {
  const platform = params.platform ?? "darwin";
  const exampleWorkspace = platform === "win32" ? "C:\\path\\to\\your-pressmake-project" : "/path/to/your-pressmake-project";
  const ws = params.workspaceDir || exampleWorkspace;
  const cliPath = params.mcpCliPath?.trim() || "";
  const command = cliPath ? "node" : "pressmake";
  const args = cliPath ? [cliPath, "mcp", "--workspace", ws] : ["mcp", "--workspace", ws];
  const serverName = "pressmake-studio";
  const cmdPart = [command, ...args].map((a) => quoteShellArg(a, platform)).join(" ");

  const claudeCliCommand = `claude mcp add --transport stdio ${serverName} -- ${cmdPart}`;
  const codexCliCommand = `codex mcp add ${serverName} -- ${cmdPart}`;
  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        [serverName]: {
          command,
          args,
        },
      },
    },
    null,
    2,
  );

  return {
    serverName,
    command,
    requiresCliInstall: !cliPath,
    args,
    claudeCliCommand,
    codexCliCommand,
    mcpJson,
  };
}
