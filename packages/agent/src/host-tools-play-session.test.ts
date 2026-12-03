import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRestrictedWorkspaceOps, decodePngRgba, encodePngRgba } from "@pressmake/core";
import { ClaudeHostMcpBridge } from "./claude-code/host-mcp-bridge.js";
import {
  READ_ONLY_TOOLS,
  buildCodexDynamicToolSpecs,
  createUnifiedPiHostTools,
  executeUnifiedHostTool,
  listRegisteredHostToolNames,
  type UnifiedHostPlaySessionArgs,
  type UnifiedHostPlaySessionOutput,
} from "./host-tools.js";

function makeWidePngDataUrl(width = 1280, height = 720): string {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      rgba[idx] = (x * 2) & 255;
      rgba[idx + 1] = (y * 2) & 255;
      rgba[idx + 2] = 180;
      rgba[idx + 3] = 255;
    }
  }
  const png = encodePngRgba({ width, height, rgba });
  return `data:image/png;base64,${png.toString("base64")}`;
}

describe("pressmake_play_session unified host tool registration & execution", () => {
  let workspaceDir: string;

  beforeEach(async () => {
    workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pm-host-ps-"));
  });

  afterEach(async () => {
    await rm(workspaceDir, { recursive: true, force: true });
  });

  it("registers pressmake_play_session only in execute mode when playSession callback is present, and includes it in registry", () => {
    expect(listRegisteredHostToolNames()).toContain("pressmake_play_session");
    expect(READ_ONLY_TOOLS.has("pressmake_play_session")).toBe(false);

    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const playSession = vi.fn(async (args: UnifiedHostPlaySessionArgs): Promise<UnifiedHostPlaySessionOutput> => ({
      ok: true,
      action: args.action,
      sessionId: "ps-1",
    }));

    const withoutCb = buildCodexDynamicToolSpecs({ workspaceDir, ops, mode: "execute", callbacks: {} });
    expect(withoutCb.map((s) => s.name)).not.toContain("pressmake_play_session");

    const planSpecs = buildCodexDynamicToolSpecs({ workspaceDir, ops, mode: "plan", callbacks: { playSession } });
    expect(planSpecs.map((s) => s.name)).not.toContain("pressmake_play_session");

    const execSpecs = buildCodexDynamicToolSpecs({ workspaceDir, ops, mode: "execute", callbacks: { playSession } });
    expect(execSpecs.map((s) => s.name)).toContain("pressmake_play_session");

    const piTools = createUnifiedPiHostTools({ workspaceDir, ops, mode: "execute", callbacks: { playSession } });
    expect(piTools.map((t) => t.name)).toContain("pressmake_play_session");
  });

  it("executes open/act/inspect/capture/close, downscales capture images for AI context, and enforces plan-mode block", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const largeShot = makeWidePngDataUrl(1280, 720);
    const calls: UnifiedHostPlaySessionArgs[] = [];
    const playSession = vi.fn(async (args: UnifiedHostPlaySessionArgs): Promise<UnifiedHostPlaySessionOutput> => {
      calls.push(args);
      if (args.action === "capture") {
        return {
          ok: true,
          action: "capture",
          sessionId: args.sessionId ?? "ps-demo",
          viewport: "desktop",
          motionDeltas: [0.12],
          screenshotDataUrls: [largeShot, largeShot],
          consoleErrors: [],
          pageErrors: [],
        };
      }
      return {
        ok: true,
        action: args.action,
        sessionId: args.sessionId ?? "ps-demo",
        viewport: args.viewport ?? "desktop",
        snapshot: { schemaVersion: 1, phase: "playing", sceneId: "main", tick: 10, seed: 5, metrics: {}, recentEvents: [], objects: [] },
        consoleErrors: [],
        pageErrors: [],
      };
    });

    const planCtx = { workspaceDir, ops, mode: "plan" as const, callbacks: { playSession } };
    const planBlocked = await executeUnifiedHostTool(planCtx, "pressmake_play_session", { action: "open" });
    expect(planBlocked.ok).toBe(false);
    expect(planBlocked.text).toMatch(/blocked in Plan Mode/i);
    expect(playSession).not.toHaveBeenCalled();

    const execCtx = { workspaceDir, ops, mode: "execute" as const, callbacks: { playSession } };
    const openRes = await executeUnifiedHostTool(execCtx, "pressmake_play_session", {
      action: "open",
      candidateWorkspaceDir: "/tmp/evil-escape",
      viewport: "mobile",
      seed: 5,
      sceneId: "boss-room",
    });
    expect(openRes.ok).toBe(true);
    expect(calls[0]).toMatchObject({
      action: "open",
      candidateWorkspaceDir: workspaceDir,
      viewport: "mobile",
      seed: 5,
      sceneId: "boss-room",
    });

    const actRes = await executeUnifiedHostTool(execCtx, "pressmake_play_session", {
      action: "act",
      sessionId: "ps-demo",
      actions: [
        { type: "click", label: "Start" },
        { type: "key", code: "ArrowRight", holdMs: 250 },
        { type: "debug", command: "warp", level: 2, phase: "boss" },
      ],
    });
    expect(actRes.ok).toBe(true);

    const capRes = await executeUnifiedHostTool(execCtx, "pressmake_play_session", {
      action: "capture",
      sessionId: "ps-demo",
      burstCount: 2,
      intervalMs: 150,
    });
    expect(capRes.ok).toBe(true);
    expect(capRes.images).toHaveLength(2);
    const firstImgB64 = capRes.images![0]!.dataUrl.split(",")[1]!;
    const decoded = decodePngRgba(Buffer.from(firstImgB64, "base64"));
    expect(Math.max(decoded.width, decoded.height)).toBeLessThanOrEqual(640);
    expect(capRes.text).not.toContain(largeShot);
    expect(capRes.details).toMatchObject({ attachedScreenshots: 2, motionDeltas: [0.12] });

    // Validation guards
    await expect(
      executeUnifiedHostTool(execCtx, "pressmake_play_session", { action: "act", sessionId: "ps-demo", actions: [{ type: "wait", ms: 9000 }] }),
    ).resolves.toMatchObject({ ok: false, text: expect.stringMatching(/5000/) });
    await expect(
      executeUnifiedHostTool(execCtx, "pressmake_play_session", { action: "capture", sessionId: "ps-demo", burstCount: 9 }),
    ).resolves.toMatchObject({ ok: false, text: expect.stringMatching(/burstCount/) });

    // Pi tool wrapper & Claude MCP bridge tool list both expose and execute pressmake_play_session
    const piTool = createUnifiedPiHostTools(execCtx).find((t) => t.name === "pressmake_play_session")!;
    const piOut = await piTool.execute("call-1", { action: "capture", sessionId: "ps-demo", burstCount: 1 }, undefined, undefined, {} as never);
    expect(piOut.content.some((c: { type: string }) => c.type === "image")).toBe(true);

    const bridge = await ClaudeHostMcpBridge.start({
      workspaceDir,
      ops,
      mode: "execute",
      callbacks: { playSession },
    });
    try {
      const rpc = async (payload: unknown) => {
        const res = await fetch(bridge.url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${bridge.authToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        });
        expect(res.ok).toBe(true);
        return res.json();
      };
      const listed = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(listed.result.tools.map((t) => t.name)).toContain("pressmake_play_session");
      const mcpCall = (await rpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "pressmake_play_session", arguments: { action: "inspect", sessionId: "ps-demo" } },
      })) as { result: { isError: boolean } };
      expect(mcpCall.result.isError).toBe(false);
    } finally {
      await bridge.close();
    }
  });
});
