import { describe, expect, it } from "vitest";
import {
  classifyWorkspaceFileKind,
  resolveSafeInflate3DOutputPath,
  resolveSafeProcedural3DPropOutputPath,
  resolveSafeProceduralAudioOutputPath,
  resolveSafeTtsOutputPath,
} from "./asset-ops.js";
import { stripMatchingAuthorizedExportRoot } from "./export-ops.js";
import { buildUpdatedGodotEnginesOptions } from "./godot-ops.js";
import { deriveProjectPreviewPort, lanIpv4Priority } from "./project-helpers.js";
import {
  buildBriefFidelityChecklist,
  compactMockSessionSnapshot,
  stripOuterMarkdownFence,
} from "./turn-helpers.js";

describe("decomposed host domain helpers", () => {
  it("strips outer markdown fences without touching nested code fences", () => {
    expect(stripOuterMarkdownFence("```md\nhello world\n```")).toBe("hello world");
    expect(stripOuterMarkdownFence("```\nline1\n```nested\n```\n```")).toContain("```nested");
  });

  it("builds deduplicated brief fidelity checklists", () => {
    const list = buildBriefFidelityChecklist({
      creatorRequest: "Cozy mountain kart racer",
      worldTheme: "alpine",
      directorVerificationChecklist: ["Check drift trail particles", "check drift trail particles"],
    });
    expect(list.length).toBeGreaterThanOrEqual(4);
    expect(list.filter((line) => /drift trail/i.test(line))).toHaveLength(1);
  });

  it("classifies workspace files and resolves safe asset output paths", () => {
    expect(classifyWorkspaceFileKind("src/main.ts")).toBe("code");
    expect(classifyWorkspaceFileKind("src/config.json")).toBe("json");
    expect(classifyWorkspaceFileKind("assets/hero.glb")).toBe("model3d");
    expect(classifyWorkspaceFileKind("assets/sfx/jump.wav")).toBe("audio");
    expect(classifyWorkspaceFileKind("assets/audio/track.flac")).toBe("audio");
    expect(classifyWorkspaceFileKind("assets/audio/menu.m4a")).toBe("audio");
    expect(resolveSafeTtsOutputPath(undefined, "intro", "Hello", "Leda", "audio/mpeg")).toBe(
      "assets/audio/tts-intro.mp3",
    );
    expect(resolveSafeProceduralAudioOutputPath(undefined, "jump")).toBe("assets/audio/sfx-jump.wav");
    expect(resolveSafeProcedural3DPropOutputPath(undefined, "crate")).toBe("assets/models/prop-crate.glb");
    expect(resolveSafeInflate3DOutputPath(undefined, "assets/props/neon-sign.png", "sign")).toBe(
      "assets/models/neon-sign.glb",
    );
    expect(resolveSafeInflate3DOutputPath("assets/models/custom-plush.glb", "assets/a.png", "plush")).toBe(
      "assets/models/custom-plush.glb",
    );
    expect(() => resolveSafeInflate3DOutputPath("assets/outside.glb", "assets/a.png", "sign")).toThrow(/assets\/models\//);
    expect(() => resolveSafeInflate3DOutputPath("assets/models/bad.png", "assets/a.png", "sign")).toThrow(/\.glb/);
  });

  it("strips matching authorizedExportRoot and updates Godot engine options cleanly", () => {
    expect(
      stripMatchingAuthorizedExportRoot({ revision: 1, authorizedExportRoot: "/tmp/out" }, "/tmp/out"),
    ).toEqual({ revision: 1 });
    expect(
      stripMatchingAuthorizedExportRoot({ revision: 1, authorizedExportRoot: "/other" }, "/tmp/out"),
    ).toEqual({ revision: 1, authorizedExportRoot: "/other" });

    const updated = buildUpdatedGodotEnginesOptions(
      { godot: { templatesDir: "/tpl" } },
      " /Applications/Godot.app ",
      " /Users/me/templates ",
    );
    expect(updated.godot).toEqual({
      templatesDir: "/tpl",
      godotPath: "/Applications/Godot.app",
      templatesFolder: "/Users/me/templates",
    });
  });

  it("computes deterministic preview ports, LAN priorities, and mock session compaction", () => {
    const port = deriveProjectPreviewPort("proj-123");
    expect(port).toBeGreaterThanOrEqual(41000);
    expect(port).toBeLessThan(59000);
    expect(deriveProjectPreviewPort("proj-123")).toBe(port);
    expect(lanIpv4Priority("192.168.1.5")).toBeLessThan(lanIpv4Priority("10.0.0.2"));
    expect(lanIpv4Priority("10.0.0.2")).toBeLessThan(lanIpv4Priority("172.20.0.1"));

    const compacted = compactMockSessionSnapshot({
      formatVersion: 1,
      adapterKind: "mock",
      provider: "mock",
      modelId: "mock",
      headerJson: "{}",
      activeLeafId: null,
      entriesJson: JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ id: i }))),
      savedAt: "2026-12-04T00:00:00.000Z",
    }, "keep controls");
    expect(compacted.result.beforeEntries).toBe(10);
    expect(compacted.result.afterEntries).toBe(5);
    expect(compacted.result.summary).toContain("keep controls");
  });
});
