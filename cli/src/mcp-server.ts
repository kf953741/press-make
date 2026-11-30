import { PlaywrightPlaytestRunner, runMultiSeedSimulation } from "@pressmake/playtest";
import {
  createMcpStudioSession as createCoreMcpStudioSession,
  type CreateMcpStudioSessionOptions,
  type McpStudioSession,
} from "./mcp-core.js";

export { createCoreMcpStudioSession };
export {
  PLAYTEST_RUNNER_UNAVAILABLE_CODE,
  PRESSMAKE_MCP_INSTRUCTIONS,
  PRESSMAKE_MCP_TOOLS,
  SIMULATE_RUNNER_UNAVAILABLE_CODE,
  createUnavailablePlaytestRunner,
  dispatchMcpStudioTool,
  resolveContainedMcpExportPath,
  servePressMakeMcpStdio,
  type CreateMcpStudioSessionOptions,
  type DispatchMcpStudioToolOptions,
  type McpSimulateRunner,
  type McpStudioSession,
  type McpToolCallResult,
  type McpToolSpec,
} from "./mcp-core.js";

export async function createMcpStudioSession(
  workspaceDir: string,
  opts?: CreateMcpStudioSessionOptions,
): Promise<McpStudioSession> {
  if (opts?.host) {
    return createCoreMcpStudioSession(workspaceDir, opts);
  }
  return createCoreMcpStudioSession(workspaceDir, {
    playtestRunner: opts?.playtestRunner ?? new PlaywrightPlaytestRunner(),
    simulateRunner: opts?.simulateRunner ?? runMultiSeedSimulation,
  });
}
