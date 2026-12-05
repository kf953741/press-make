import {
  HostMcpBridge,
  createHostPrivateDir,
  type HostMcpBridgeOptions,
  type HostMcpToolFinishedInfo,
  type HostMcpToolStartedInfo,
} from "../mcp/host-mcp-bridge.js";

export type ClaudeHostMcpToolStartedInfo = HostMcpToolStartedInfo;
export type ClaudeHostMcpToolFinishedInfo = HostMcpToolFinishedInfo;
export type ClaudeHostMcpBridgeOptions = HostMcpBridgeOptions;
export { HostMcpBridge as ClaudeHostMcpBridge };

export async function createClaudePrivateDir(root: string, kind: "turn" | "mcp"): Promise<string> {
  return createHostPrivateDir(root, "claude", kind);
}
