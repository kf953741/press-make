import { describe, expect, it } from "vitest";
import { computeOnboardingCapabilities } from "./onboarding-capabilities.js";

describe("computeOnboardingCapabilities", () => {
  it("enables zero-key creation when PRESSMAKE_MANAGED_GATEWAY_URL is set", () => {
    const caps = computeOnboardingCapabilities({
      env: { PRESSMAKE_MANAGED_GATEWAY_URL: "https://gateway.pressmake.example/v1" },
      blenderInstalled: false,
      godotInstalled: false,
      godotEnabled: false,
    });

    expect(caps.aiReady).toBe(true);
    expect(caps.managedCloudConfigured).toBe(true);
    expect(caps.recommendedEngine).toBe("managed-cloud");
    expect(caps.quickStartSteps).toEqual([]);
    expect(caps.threeDAssetPipeline).toMatchObject({
      mode: "node-native",
      ready: true,
      blenderInstalled: false,
      needsSetup: false,
    });
    expect(caps.threeDAssetPipeline.summaryZh).toContain("无需安装 Blender");
    expect(caps.optionalPlugins).toMatchObject({
      godotInstalled: false,
      godotEnabled: false,
      requiredForWebCreation: false,
    });
    expect(caps.shareHosting).toMatchObject({
      instantLanReady: true,
      singleHtmlReady: true,
      oneClickCloudReady: false,
      configuredProviders: [],
    });
  });

  it("supports PRESSMAKE_CLOUD_API_URL and custom managed presets", () => {
    const viaCloudEnv = computeOnboardingCapabilities({
      env: { PRESSMAKE_CLOUD_API_URL: "https://cloud.pressmake.example/api" },
    });
    expect(viaCloudEnv.managedCloudConfigured).toBe(true);
    expect(viaCloudEnv.recommendedEngine).toBe("managed-cloud");
    expect(viaCloudEnv.quickStartSteps).toHaveLength(0);

    const viaPreset = computeOnboardingCapabilities({
      env: {},
      configuredCustomPresets: [
        { id: "pressmake-managed-trial", baseUrl: "https://trial.pressmake.example", managed: true },
      ],
    });
    expect(viaPreset.managedCloudConfigured).toBe(true);
    expect(viaPreset.aiReady).toBe(true);
    expect(viaPreset.recommendedEngine).toBe("managed-cloud");
  });

  it("auto-detects local Codex / Claude Code agents and respects user preference", () => {
    const auto = computeOnboardingCapabilities({
      env: {},
      codexCliDetected: true,
      claudeCodeDetected: true,
    });
    expect(auto.aiReady).toBe(true);
    expect(auto.detectedLocalAgents).toEqual(["codex-cli", "claude-code"]);
    expect(auto.recommendedEngine).toBe("codex-cli");
    expect(auto.quickStartSteps).toEqual([]);

    const preferClaude = computeOnboardingCapabilities({
      env: {},
      activeEngine: "claude-code",
      codexCliDetected: true,
      claudeCodeDetected: true,
    });
    expect(preferClaude.recommendedEngine).toBe("claude-code");
  });

  it("ignores deploy credentials when computing AI BYOK readiness and surfaces cloud share providers", () => {
    const onlyDeployKeys = computeOnboardingCapabilities({
      env: {},
      configuredAiProviders: ["cloudflare-pages", "deploy:s3-r2"],
      configuredDeployProviders: ["deploy:s3-r2", "cloudflare-pages", "github-pages"],
    });
    expect(onlyDeployKeys.aiReady).toBe(false);
    expect(onlyDeployKeys.recommendedEngine).toBe("none");
    expect(onlyDeployKeys.quickStartSteps).toHaveLength(1);
    expect(onlyDeployKeys.quickStartSteps[0]?.id).toBe("connect-ai");
    expect(onlyDeployKeys.shareHosting.oneClickCloudReady).toBe(true);
    expect(onlyDeployKeys.shareHosting.configuredProviders).toEqual([
      "cloudflare-pages",
      "github-pages",
      "s3-r2",
    ]);
  });

  it("never blocks ordinary users for missing Blender or Godot, and upgrades 3D mode when Blender is present", () => {
    const withBlender = computeOnboardingCapabilities({
      env: {},
      configuredAiProviders: ["openai"],
      blenderInstalled: true,
      godotInstalled: false,
      godotEnabled: false,
    });
    expect(withBlender.aiReady).toBe(true);
    expect(withBlender.recommendedEngine).toBe("pi-byok");
    expect(withBlender.quickStartSteps).toEqual([]);
    expect(withBlender.threeDAssetPipeline).toMatchObject({
      mode: "node-plus-blender",
      ready: true,
      blenderInstalled: true,
      needsSetup: false,
    });
  });

  it("rejects invalid/non-https remote managed gateway URLs while allowing localhost dev gateways", () => {
    const insecureRemote = computeOnboardingCapabilities({
      env: { PRESSMAKE_MANAGED_GATEWAY_URL: "http://evil.example.com" },
    });
    expect(insecureRemote.managedCloudConfigured).toBe(false);
    expect(insecureRemote.aiReady).toBe(false);

    const localDev = computeOnboardingCapabilities({
      env: { PRESSMAKE_MANAGED_GATEWAY_URL: "http://127.0.0.1:8787" },
    });
    expect(localDev.managedCloudConfigured).toBe(true);
    expect(localDev.aiReady).toBe(true);
  });

  it("detects local Antigravity CLI (acp-cli) and respects explicit activeEngine preference", () => {
    const onlyAntigravity = computeOnboardingCapabilities({
      env: {},
      antigravityDetected: true,
    });
    expect(onlyAntigravity.aiReady).toBe(true);
    expect(onlyAntigravity.detectedLocalAgents).toEqual(["antigravity-cli"]);
    expect(onlyAntigravity.recommendedEngine).toBe("acp-cli");
    expect(onlyAntigravity.summaryZh).toContain("Antigravity");

    const preferAcp = computeOnboardingCapabilities({
      env: {},
      activeEngine: "acp-cli",
      codexCliDetected: true,
      localAgents: { antigravity: true },
    });
    expect(preferAcp.detectedLocalAgents).toEqual(["codex-cli", "antigravity-cli"]);
    expect(preferAcp.recommendedEngine).toBe("acp-cli");
  });

  it("does not mark chat/coding AI ready when only non-LLM media providers are configured", () => {
    const mediaOnly = computeOnboardingCapabilities({
      env: {},
      configuredAiProviders: ["elevenlabs", "voxa3d", "tripo", "meshy", "pressmake-procedural", "pressmake-cloud-audio"],
      configuredCustomPresets: [{
        id: "pressmake-cloud-audio",
        managed: true,
        baseUrl: "https://audio.example.invalid/v1",
        capabilities: ["speech"],
      }],
    });
    expect(mediaOnly.aiReady).toBe(false);
    expect(mediaOnly.recommendedEngine).toBe("none");
    expect(mediaOnly.quickStartSteps).toHaveLength(1);
    expect(mediaOnly.quickStartSteps[0]?.id).toBe("connect-ai");

    const withLlm = computeOnboardingCapabilities({
      env: {},
      configuredAiProviders: ["voxa3d", "anthropic"],
    });
    expect(withLlm.aiReady).toBe(true);
    expect(withLlm.recommendedEngine).toBe("pi-byok");
  });
});
