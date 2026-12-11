import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalCasStore } from "@pressmake/core";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { formatCreatorJsonFileSchemaHint } from "@pressmake/protocol";
import {
  buildCandidateInspectionOp,
  formatCandidateValidationErrors,
  formatCandidateValidationFailure,
  handlePlaySessionActionOp,
} from "./candidate-build.js";
import type { OpenProjectSession, StudioHostOpsContext } from "../types.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("candidate-build SCHEMA_INVALID minimal JSON schema hints", () => {
  it("attaches protocol and minimal valid JSON schema hints for config.json, design-constraints.json, and assets.manifest.json", () => {
    const secretMarker = "SECRET_USER_INPUT_SHOULD_NOT_ECHO";
    const errors = formatCandidateValidationErrors([
      {
        severity: "error",
        code: "SCHEMA_INVALID",
        file: "src/config.json",
        message: `specs.0.category: Invalid enum value`,
      },
      {
        severity: "error",
        code: "SCHEMA_INVALID",
        file: "design-constraints.json",
        message: `experienceProbe.metric.equals: Required`,
      },
      {
        severity: "error",
        code: "SCHEMA_INVALID",
        file: "design-constraints.json",
        message: `visualDirection.palette: Array must contain at least 2 element(s)`,
      },
      {
        severity: "error",
        code: "SCHEMA_INVALID",
        file: "src/assets.manifest.json",
        message: `slots.0.kind: Expected one of sprite, audio`,
      },
    ]);

    const joined = errors.join("\n");
    expect(joined).toContain("SCHEMA_INVALID (src/config.json)");
    expect(joined).toContain('Schema hint (src/config.json):');
    expect(joined).toContain('"schemaVersion":1,"specs":[');
    expect(joined).toContain('"values":{"moveSpeed":240}');

    const expectedProbeHint = formatCreatorJsonFileSchemaHint("design-constraints.json", ["experienceProbe", "metric", "equals"])!;
    expect(joined).toContain(`Schema hint (design-constraints.json): ${expectedProbeHint}`);
    expect(joined).toContain('"visualDirection":{"palette":["#0D1117","#E6EDF3"]');

    const expectedManifestHint = formatCreatorJsonFileSchemaHint("src/assets.manifest.json", ["slots", 0, "kind"])!;
    expect(joined).toContain(`Schema hint (src/assets.manifest.json): ${expectedManifestHint}`);
    expect(joined).not.toContain(secretMarker);
  });

  it("does not duplicate schema hints already embedded by engine adapters", () => {
    const manifestHint = formatCreatorJsonFileSchemaHint("src/assets.manifest.json", ["slots", 0, "kind"])!;
    const errors = formatCandidateValidationErrors([
      {
        severity: "error",
        code: "SCHEMA_INVALID",
        file: "src/assets.manifest.json",
        message: `slots: Expected one of sprite, audio — ${manifestHint}`,
      },
    ]);

    expect(errors).toHaveLength(1);
    const formatted = formatCandidateValidationFailure(errors);
    expect(formatted.split(manifestHint).length - 1).toBe(1);
  });

  it("returns minimal JSON schema examples in play_session:open when candidate JSON validation fails", async () => {
    const tmpRoot = await makeTempDir("pm-cand-schema-hint-");
    const workspaceDir = path.join(tmpRoot, "workspace");
    const store = new LocalCasStore(path.join(tmpRoot, "cas"));
    const engine = new Phaser2DEngineAdapter();

    await engine.scaffold(workspaceDir, "blank", "Schema Hint Test");

    // Break src/config.json, design-constraints.json (experienceProbe), and src/assets.manifest.json
    await writeFile(
      path.join(workspaceDir, "src", "config.json"),
      JSON.stringify({ schemaVersion: 1, specs: [], values: { undeclaredSpeed: 999 } }, null, 2),
      "utf8",
    );
    const dc = JSON.parse(await readFile(path.join(workspaceDir, "design-constraints.json"), "utf8")) as Record<string, unknown>;
    dc.experienceProbe = {
      action: "Boost",
      expected: "Boost triggers",
      metric: { name: "boostActive", value: true },
      desktop: [{ type: "key", code: "Space", holdMs: 120 }],
      mobile: [{ type: "tap", at: { target: "boost" }, holdMs: 120 }],
    };
    await writeFile(path.join(workspaceDir, "design-constraints.json"), JSON.stringify(dc, null, 2), "utf8");
    await writeFile(
      path.join(workspaceDir, "src", "assets.manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        slots: [
          {
            slotId: "boost-sfx",
            kind: "sfx",
            label: "Boost",
            adoptedHash: "not-a-sha256",
            adoptedPath: "assets/audio/boost.wav",
            provenance: { source: "generated", license: "CC0" },
          },
        ],
      }, null, 2),
      "utf8",
    );

    // Direct buildCandidateInspectionOp check
    const inspectResult = await buildCandidateInspectionOp(
      { engine, store },
      workspaceDir,
      path.join(tmpRoot, "inspect-tmp"),
    );
    expect("errors" in inspectResult).toBe(true);
    if ("errors" in inspectResult) {
      const joined = inspectResult.errors.join("\n");
      expect(joined).toContain("Schema hint (src/config.json):");
      expect(joined).toContain("Schema hint (design-constraints.json):");
      expect(joined).toContain("metric.equals");
      expect(joined).toContain("Schema hint (src/assets.manifest.json):");
      expect(joined).toContain('kind:"audio"');
    }

    // End-to-end handlePlaySessionActionOp({ action: "open" }) check
    let buildsInFlight = 0;
    const mockCtx = {
      engine,
      store,
      canonicalWorkspaceDir: workspaceDir,
    } as unknown as OpenProjectSession;
    const mockHost = {
      requireProject: () => mockCtx,
      assertNotClosing: () => {},
      getOrCreatePlaySessionManager: async () => ({}) as never,
      getPlaySessionBuildsInFlight: () => buildsInFlight,
      setPlaySessionBuildsInFlight: (n: number) => {
        buildsInFlight = n;
      },
      playSessionTmpDirs: new Map<string, string>(),
    } as unknown as StudioHostOpsContext;

    const openResult = await handlePlaySessionActionOp(mockHost, {
      action: "open",
      candidateWorkspaceDir: workspaceDir,
    });

    expect(openResult.ok).toBe(false);
    expect(openResult.action).toBe("open");
    expect(openResult.errorMessage).toContain("Candidate validation failed:");
    expect(openResult.errorMessage).toContain("SCHEMA_INVALID (src/config.json)");
    expect(openResult.errorMessage).toContain("Schema hint (src/config.json):");
    expect(openResult.errorMessage).toContain("Schema hint (design-constraints.json):");
    expect(openResult.errorMessage).toContain("until.condition.value");
    expect(openResult.errorMessage).toContain("Schema hint (src/assets.manifest.json):");
    expect(openResult.errorMessage).toContain('{"schemaVersion":1,"slots":[]}');
    expect(openResult.summary).toBe(openResult.errorMessage);
    expect(buildsInFlight).toBe(0);
  });
});
