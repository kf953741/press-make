import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { probeClaudeCodeStatus, probeCodexStatus } from "@pressmake/agent";
import type { AiSettings } from "@pressmake/protocol";
import { InMemorySecretStore } from "@pressmake/studio-host/main";
import { expect, it, vi } from "vitest";
import { DesktopAiRuntime } from "../ai-runtime.js";

vi.mock("electron", () => ({ app: { getPath: () => os.tmpdir() } }));
vi.mock("@pressmake/agent", async (importOriginal) => ({
  ...await importOriginal<typeof import("@pressmake/agent")>(),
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
