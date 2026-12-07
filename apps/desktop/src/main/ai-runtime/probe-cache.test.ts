import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { probeAcpAgentStatus, probeClaudeCodeStatus, probeCodexStatus } from "@pressmake/agent";
import type { AcpDiscoveryStatus, AiSettings } from "@pressmake/protocol";
import { InMemorySecretStore } from "@pressmake/studio-host/main";
import { expect, it, vi } from "vitest";
import { DesktopAiRuntime } from "../ai-runtime.js";
import { probeAcpAgentForRuntime } from "./probe-and-diagnostics.js";

vi.mock("electron", () => ({ app: { getPath: () => os.tmpdir() } }));
vi.mock("@pressmake/agent", async (importOriginal) => ({
  ...await importOriginal<typeof import("@pressmake/agent")>(),
  probeAcpAgentStatus: vi.fn(),
  probeClaudeCodeStatus: vi.fn(),
  probeCodexStatus: vi.fn(),
}));

it.each([
  { section: "codex", probeMethod: "probeCodex", probe: probeCodexStatus },
  { section: "claudeCode", probeMethod: "probeClaudeCode", probe: probeClaudeCodeStatus },
] as const)("uses the current $section probe cache after a save overtakes the settings read", async ({ section, probeMethod, probe }) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-probe-cache-"));
  const runtime = new DesktopAiRuntime(new InMemorySecretStore(), { settingsFilePath: path.join(tempDir, "ai-settings.json") });
  const oldPath = path.join(tempDir, "old-cli");
  const newPath = path.join(tempDir, "new-cli");
  const oldStatus = {
    found: false,
    binaryPath: oldPath,
    realPath: null,
    source: "manual" as const,
    version: null,
    compatible: false,
    signedIn: false,
    accountEmail: null,
    models: [],
    discoveredMcpServers: [],
    imageGenerationAvailable: false,
    diagnostic: null,
    checkedAt: new Date().toISOString(),
  };
  const newStatus = { ...oldStatus, binaryPath: newPath };
  const probeMock = vi.mocked(probe);
  probeMock.mockResolvedValueOnce(oldStatus).mockResolvedValueOnce(newStatus);

  let finishSettingsRead!: (settings: AiSettings) => void;
  const settingsRead = new Promise<AiSettings>((resolve) => { finishSettingsRead = resolve; });
  try {
    const oldSettings = await runtime.saveSettings({ [section]: { binaryPath: oldPath } });
    await expect(runtime[probeMethod]()).resolves.toMatchObject({ binaryPath: oldPath });
    const getSettings = vi.spyOn(runtime, "getSettings").mockImplementationOnce(() => settingsRead);
    try {
      const overlappingProbe = runtime[probeMethod]();
      await runtime.saveSettings({ [section]: { binaryPath: newPath } });
      finishSettingsRead(oldSettings);

      await expect(overlappingProbe).resolves.toMatchObject({ binaryPath: newPath });
      await expect(runtime[probeMethod]()).resolves.toMatchObject({ binaryPath: newPath });
      expect(probeMock.mock.calls).toEqual([[{ binaryPath: oldPath }], [{ binaryPath: newPath }]]);
    } finally {
      finishSettingsRead(oldSettings);
      getSettings.mockRestore();
    }
  } finally {
    probeMock.mockReset();
    await runtime.disposeAll();
    await rm(tempDir, { recursive: true, force: true });
  }
});

it("passes includeQuotas: false through probeAcpAgentForRuntime without poisoning the full-quota cache and reuses full cache when present", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-acp-quota-cache-"));
  const runtime = new DesktopAiRuntime(new InMemorySecretStore(), {
    settingsFilePath: path.join(tempDir, "ai-settings.json"),
  });
  const baseStatus: AcpDiscoveryStatus = {
    agentId: "antigravity",
    displayName: "Antigravity CLI",
    found: true,
    binaryPath: "/opt/homebrew/bin/agy",
    realPath: "/opt/homebrew/bin/agy",
    source: "path",
    version: "1.5.0",
    compatible: true,
    signedIn: true,
    authStatus: "signed-in",
    tierName: "pro",
    supportsHttpMcp: true,
    supportsFork: true,
    supportsImages: true,
    models: [],
    modes: [],
    diagnostic: null,
    checkedAt: new Date().toISOString(),
  };
  const withQuotas: AcpDiscoveryStatus = {
    ...baseStatus,
    quotas: [{ label: "Gemini", remainingPercent: 85 }],
  };
  const acpMock = vi.mocked(probeAcpAgentStatus);
  let enterFull!: () => void;
  const fullEntered = new Promise<void>((resolve) => { enterFull = resolve; });
  let finishFull!: (status: AcpDiscoveryStatus) => void;
  const pendingFull = new Promise<AcpDiscoveryStatus>((resolve) => { finishFull = resolve; });
  acpMock.mockResolvedValueOnce(baseStatus).mockImplementationOnce(() => {
    enterFull();
    return pendingFull;
  });

  try {
    // 1. Onboarding probe passes includeQuotas: false and caches in the lightweight bucket.
    const lite1 = await probeAcpAgentForRuntime(runtime, { agentId: "antigravity", includeQuotas: false });
    const lite2 = await probeAcpAgentForRuntime(runtime, { agentId: "antigravity", includeQuotas: false });
    expect(lite1.quotas).toBeUndefined();
    expect(lite2.quotas).toBeUndefined();
    expect(acpMock).toHaveBeenCalledTimes(1);
    expect(acpMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "antigravity" }),
      { includeQuotas: false },
    );

    // 2. Subsequent full probe for Settings Modal is NOT poisoned by the quota-less entry!
    const settingsProbe = runtime.probeAcpAgent({ agentId: "antigravity" });
    await fullEntered;
    // Onboarding can use its quota-free result while Settings is waiting on quotas.
    const liteDuringFull = await probeAcpAgentForRuntime(runtime, { agentId: "antigravity", includeQuotas: false });
    expect(liteDuringFull.quotas).toBeUndefined();
    finishFull(withQuotas);
    const full = await settingsProbe;
    expect(full.quotas).toEqual([{ label: "Gemini", remainingPercent: 85 }]);
    expect(acpMock).toHaveBeenCalledTimes(2);
    expect(acpMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: "antigravity" }), {});

    // 3. Once full cache exists, subsequent includeQuotas: false calls reuse the full cache directly.
    const liteAfterFull = await probeAcpAgentForRuntime(runtime, {
      agentId: "antigravity",
      includeQuotas: false,
    });
    expect(liteAfterFull.quotas).toEqual([{ label: "Gemini", remainingPercent: 85 }]);
    expect(acpMock).toHaveBeenCalledTimes(2);

    // 4. saveSettings invalidates both full and quota-less buckets.
    acpMock.mockResolvedValueOnce(baseStatus);
    await runtime.saveSettings({ activeEngine: "acp-cli" });
    await probeAcpAgentForRuntime(runtime, { agentId: "antigravity", includeQuotas: false });
    expect(acpMock).toHaveBeenCalledTimes(3);
  } finally {
    finishFull(withQuotas);
    acpMock.mockReset();
    await runtime.disposeAll();
    await rm(tempDir, { recursive: true, force: true });
  }
});
