import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DesignConstraintsSchema,
  type ExecutionPlanProposal,
  type ProjectMeta,
} from "@pressmake/protocol";
import { LockedRuleViolationError, buildSystemPrompt, formatDesignConstraintsPromptBlock, verifyDesignConstraintsPreserved } from "./orchestrator.js";
import { LocalCasStore } from "./store.js";
import { createRestrictedWorkspaceOps } from "./sandbox.js";
import { listAvailableSkills, resolveInvokedSkills } from "./skills.js";

function makeProject(overrides: Partial<ProjectMeta> = {}): ProjectMeta {
  return {
    projectId: "proj-director-spec-1",
    name: "Diorama Tennis 3D",
    engineId: "three-3d",
    skeletonId: "blank",
    archetypeId: "custom-3d-runtime",
    servingProfile: "standard-static",
    createdAt: "2026-12-03T12:00:00.000Z",
    ...overrides,
  };
}

interface HostToolsModule {
  buildCodexDynamicToolSpecs(ctx: { mode: "plan" | "execute" }): Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
  executeUnifiedHostTool(
    ctx: {
      workspaceDir: string;
      ops: ReturnType<typeof createRestrictedWorkspaceOps>;
      mode: "plan" | "execute";
      engineId?: string;
      baseSourceRev?: string;
      baseRevision?: number;
      userPrompt?: string;
      callbacks?: {
        onPlanProposed?: (plan: ExecutionPlanProposal) => void;
      };
    },
    toolName: string,
    rawArgs: Record<string, unknown>,
  ): Promise<{
    ok: boolean;
    text: string;
    details?: Record<string, unknown>;
  }>;
}

async function loadHostTools(): Promise<HostToolsModule> {
  const modUrl = new URL("../../agent/src/host-tools.ts", import.meta.url).href;
  return (await import(modUrl)) as HostToolsModule;
}

describe("Director Production Spec prompt wiring, pixel-diorama skills, and pressmake_submit_plan", () => {
  it("includes full locked directorSpec inside formatDesignConstraintsPromptBlock without truncation", () => {
    const longFeel = "Serve bounce restitution 0.78, slice topspin drag 0.14, lunge impulse 9.2m/s, comic POP! cue on ace. ".repeat(45);
    const constraints = DesignConstraintsSchema.parse({
      schemaVersion: 1,
      gameTitle: "Pixel Court 3D",
      engineId: "three-3d",
      coreFantasy: "Crisp 3D pixel-art stadium rallies inside a sunlit miniature diorama",
      coreLoop: "Serve, read bounce ring, position footwork, strike topspin or lob to win the tiebreak",
      keyChoices: ["Deep cross-court drive vs short drop shot", "Net rush vs baseline rally"],
      lockedRules: [],
      visualDirection: {
        palette: ["#2E7D32", "#D97706", "#F8FAFC"],
        camera: "31-degree orthographic pixel-snapped diorama camera",
        readabilityHierarchy: ["Tennis ball shadow & bounce ring", "Player & opponent silhouettes", "Baseline & net tape"],
        uiSafeZones: "Top compact score bug, bottom touch D-pad & swing buttons",
      },
      audioDirection: {
        mood: "Crisp sunny stadium applause and snappy racket pops",
        eventCues: ["racket_hit", "ball_bounce", "point_scored"],
      },
      directorSpec: {
        openingShot: "Elevated 31° isometric stadium reveal showing waving pixelated spectators, drifting clouds, and swaying net tape with floating title over live attract rally",
        paletteAndLighting: "Sky #7DD3FC, warm key sun #FFF4CC, cool shadow tint #3B4CCA, 90-color OKLab quantized 4x4 Bayer dither",
        landmarksAndLife: ["Animated scoreboard clock & towel rack", "Cheering pixelated stadium crowd", "Cutaway near grandstand"],
        distinctSilhouettes: ["Player hero in cobalt jacket with fluttering headband & back number 7", "Rival in crimson visor with tall racket backswing"],
        feelAndSecondaryMotion: longFeel,
        moduleContract: "+Y up, court centered at (0,0,0), shared SURFACE_TABLE driving bounce/dust/SFX",
        verificationChecklist: [
          "Near grandstand fades cleanly via createCutawayController without hiding baseline",
          "Ball bounce shadow stays grounded under ball at all arc heights",
          "9:16 mobile portrait keeps both player and opponent court halves visible",
        ],
      },
    });

    const block = formatDesignConstraintsPromptBlock(constraints);
    expect(block).toContain("[Director Production Specification — MUST HONOR]");
    expect(block).toContain("Opening Shot (First 2 Seconds):");
    expect(block).toContain("Elevated 31° isometric stadium reveal");
    expect(block).toContain("Palette & Lighting:");
    expect(block).toContain("Landmarks & Living World:");
    expect(block).toContain("Distinct Silhouettes & Hero Back Details:");
    expect(block).toContain(longFeel.trim());
    expect(block).toContain("Near grandstand fades cleanly via createCutawayController");
  });

  it("injects opening-shot, live-world, silhouette, contract, and expanded Three.js visual kits into buildSystemPrompt cleanly", () => {
    const threePrompt = buildSystemPrompt(
      makeProject({ engineId: "three-3d", skeletonId: "blank", lookPreset: "pixel-diorama-3d" }),
      "## Versioned Design Constraints (Diorama Tennis 3D)",
    );
    expect(threePrompt).toContain("First-2-seconds opening shot & live world menu");
    expect(threePrompt).toContain("live moving attract-mode scene");
    expect(threePrompt).toContain("zero auto-driving");
    expect(threePrompt).toContain("third-person hero back, shoulders, tail");
    expect(threePrompt).toContain("Contract-first & single-table coupling");
    expect(threePrompt).toContain("design-constraints.json.directorSpec.verificationChecklist");
    expect(threePrompt).toContain("createPixelDioramaPipeline");
    expect(threePrompt).toContain("createCutawayController");
    expect(threePrompt).toContain("createMirrorWaterSurface");
    expect(threePrompt).toContain("halftoneShadows: true");
    expect(threePrompt).toContain("createComicOnomatopoeiaSystem");

    // Non-Three engines receive universal Director craft guidance without leaking Three.js runtime symbols.
    const phaserPrompt = buildSystemPrompt(
      makeProject({ engineId: "phaser-2d", skeletonId: "blank", archetypeId: "custom-2d-runtime", name: "Mirror Pond 2D" }),
      "## Versioned Design Constraints (Mirror Pond 2D)",
    );
    expect(phaserPrompt).toContain("First-2-seconds opening shot & live world menu");
    expect(phaserPrompt).toContain("design-constraints.json.directorSpec.verificationChecklist");
    expect(phaserPrompt).not.toMatch(/createPixelDioramaPipeline|createMirrorWaterSurface|@pressmake\/three-runtime/i);
  });

  it("auto-invokes three-3d-creator and injects pixel-diorama-3d look-spec block in resolveInvokedSkills", async () => {
    const skills = await listAvailableSkills({
      engineId: "three-3d",
      engineSkillsDir: fileURLToPath(new URL("../../engines/three-3d/skills/", import.meta.url)),
      studioSkillsDir: fileURLToPath(new URL("../../agent/skills/", import.meta.url)),
    });
    const fromPrompt = resolveInvokedSkills(
      "3D pixel-art diorama of a tennis stadium with cutaway grandstands",
      skills,
      makeProject({ engineId: "three-3d", skeletonId: "blank", archetypeId: "custom-3d-runtime" }),
    );
    expect(fromPrompt.block).toContain('<pressmake-look-spec preset="pixel-diorama-3d"');
    expect(fromPrompt.block).toContain("@pressmake/three-runtime/pixel-diorama");
    expect(fromPrompt.block).toContain("### $three-3d-creator");

    const fromProjectPreset = resolveInvokedSkills(
      "Tune serve bounce speed slightly faster",
      skills,
      makeProject({
        engineId: "three-3d",
        skeletonId: "blank",
        archetypeId: "custom-3d-runtime",
        lookPreset: "pixel-diorama-3d",
        sceneAuditPolicy: { lighting: "nocturnal", setting: "land" },
      }),
    );
    expect(fromProjectPreset.block).toContain('<pressmake-look-spec preset="pixel-diorama-3d" ibl="night-city"');
    expect(fromProjectPreset.block).toContain("### $three-3d-creator");
  });

  it("exposes directorSpec schema on pressmake_submit_plan and parses full unthrottled directorSpec cleanly", async () => {
    const { buildCodexDynamicToolSpecs, executeUnifiedHostTool } = await loadHostTools();
    const specs = buildCodexDynamicToolSpecs({ mode: "plan" });
    const submitPlanSpec = specs.find((s) => s.name === "pressmake_submit_plan");
    expect(submitPlanSpec).toBeDefined();
    expect(submitPlanSpec!.description).toContain("directorSpec");
    const props = (submitPlanSpec!.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    expect(props.directorSpec).toBeDefined();
    expect((props.steps as { maxItems?: number }).maxItems).toBe(16);

    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pm-director-plan-"));
    try {
      const ops = createRestrictedWorkspaceOps(workspaceDir);
      let capturedPlan: ExecutionPlanProposal | undefined;
      const longOpening = "Sunlit 3D pixel-art floating tennis arena with animated biplane shadow and drifting clouds. ".repeat(80);
      const longFeel = "Topspin arc gravity -24m/s^2, volley hit-stop 55ms, racket swoosh + crowd swell on ContactBus. ".repeat(70);

      const res = await executeUnifiedHostTool(
        {
          workspaceDir,
          ops,
          mode: "plan",
          engineId: "three-3d",
          baseSourceRev: "b".repeat(64),
          baseRevision: 0,
          userPrompt: "Make a 3D pixel-art diorama tennis game",
          callbacks: {
            onPlanProposed: (p) => {
              capturedPlan = p;
            },
          },
        },
        "pressmake_submit_plan",
        {
          title: "Pixel Stadium Tennis 3D",
          summary: "Build a sunlit 3D pixel-art diorama tennis duel with cutaway stands and live attract rally.",
          directorSpec: {
            openingShot: `  ${longOpening}  `,
            paletteAndLighting: "  Sky #60A5FA, sun #FFF3C4, cool indigo shadows #312E81, OKLab 90-color Bayer dither  ",
            landmarksAndLife: ["  Rotating blimp overhead  ", "", "   ", "Animated stadium crowd wave"],
            distinctSilhouettes: ["Hero back headband & jersey #7", "  "],
            feelAndSecondaryMotion: longFeel,
            moduleContract: "+Y up, court centered at origin, single SURFACE_TABLE",
            verificationChecklist: [
              "Near grandstand fades cleanly via cutaway controller",
              "",
              "9:16 mobile portrait keeps player & net readable",
            ],
          },
          steps: [
            { id: "s1", title: "Lock Director Spec & Surface Table", detail: "Write design-constraints.json and shared constants." },
            { id: "s2", title: "Build Pixel Diorama Arena & Cutaway", detail: "Wire createWorldPresentation pixel-diorama-3d and cutaway stands." },
          ],
        },
      );

      expect(res.ok).toBe(true);
      expect(res.text).toContain("with Director Spec");
      expect(capturedPlan).toBeDefined();
      expect(capturedPlan!.directorSpec?.openingShot).toBe(longOpening.trim());
      expect(capturedPlan!.directorSpec?.openingShot?.length).toBeGreaterThan(6_000);
      expect(capturedPlan!.directorSpec?.feelAndSecondaryMotion).toBe(longFeel.trim());
      expect(capturedPlan!.directorSpec?.landmarksAndLife).toEqual([
        "Rotating blimp overhead",
        "Animated stadium crowd wave",
      ]);
      expect(capturedPlan!.directorSpec?.distinctSilhouettes).toEqual(["Hero back headband & jersey #7"]);
      expect(capturedPlan!.directorSpec?.verificationChecklist).toEqual([
        "Near grandstand fades cleanly via cutaway controller",
        "9:16 mobile portrait keeps player & net readable",
      ]);
      expect(res.details?.directorSpec).toEqual(capturedPlan!.directorSpec);

      // Empty directorSpec object is ignored cleanly without failing validation.
      let emptyCaptured: ExecutionPlanProposal | undefined;
      const emptyRes = await executeUnifiedHostTool(
        {
          workspaceDir,
          ops,
          mode: "plan",
          baseSourceRev: "c".repeat(64),
          baseRevision: 1,
          userPrompt: "Quick tweak",
          callbacks: {
            onPlanProposed: (p) => {
              emptyCaptured = p;
            },
          },
        },
        "pressmake_submit_plan",
        {
          title: "Minor Ball Speed Tweak",
          summary: "Adjust serve velocity slider default.",
          directorSpec: { openingShot: "   ", landmarksAndLife: ["", "  "] },
          steps: [{ id: "s1", title: "Update config", detail: "Tune serveSpeed default in src/config.json." }],
        },
      );
      expect(emptyRes.ok).toBe(true);
      expect(emptyCaptured?.directorSpec).toBeUndefined();
      expect(emptyRes.details?.directorSpec).toBeUndefined();
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it("formats multi-genre depth fields and enforces append-only regressionProbes preservation", async () => {
    const probe1 = {
      action: "Solve rune dial pair",
      expected: "Gate unlocks and chime sounds",
      metric: { name: "doorsUnlocked", equals: 1 },
      desktop: [{ type: "tap" as const, at: { x: 0.4, y: 0.6 } }],
      mobile: [{ type: "tap" as const, at: { x: 0.4, y: 0.6 } }],
    };
    const probe2 = {
      action: "Trigger undo after misstep",
      expected: "Rune returns to prior slot",
      metric: { name: "moves", equals: 0 },
      desktop: [{ type: "key" as const, code: "KeyZ" }],
      mobile: [{ type: "tap" as const, at: { target: "btn-undo" } }],
    };

    const baseConstraints = DesignConstraintsSchema.parse({
      schemaVersion: 1,
      gameTitle: "Clockwork Cipher",
      engineId: "phaser-2d",
      coreFantasy: "Decode mechanical ciphers in a cozy watchmaker study",
      coreLoop: "Inspect clues, rotate concentric rings, verify harmonic lock",
      keyChoices: ["Deduce pattern from notes vs test notch resonance"],
      lockedRules: [],
      visualDirection: {
        palette: ["#1E293B", "#F59E0B", "#F8FAFC"],
        camera: "Centered desk diorama",
        readabilityHierarchy: ["Brass cipher rings", "Notebook clue cards"],
        uiSafeZones: "Top case bar, bottom undo/submit",
      },
      audioDirection: {
        mood: "Ticking escapements and warm chimes",
        eventCues: ["dial_click", "vault_open"],
      },
      genreAnchor: {
        firstGlance: "Brass cipher desk with clue notebook",
        nativeFun: "Deduce wheel offsets without guessing",
        outcome: "Unlock all 3 master timepieces",
        rejectedCliche: "No countdown racing or generic 30s arcade timer",
        signatureTwist: "Each notch chimes an interval hinting how close it is",
        peakMoment: "All three rings align and chime a chord",
      },
      progressionArc: {
        beats: ["onboarding", "escalation", "climax"],
        difficultyCurve: "2-ring cipher -> 3-ring coupled cipher -> mirrored escapement",
        contentInventory: ["3 handcrafted cases", "9 clue notes"],
        winLoseLoop: "Mistakes jam one pin; undo restores ring cleanly",
      },
      assetPlan: [
        { id: "cipher-wheel", role: "Concentric brass rings", kind: "sprite", targetPath: "assets/sprites/wheel.png" },
      ],
      regressionProbes: [probe1],
    });

    const promptBlock = formatDesignConstraintsPromptBlock(baseConstraints);
    expect(promptBlock).toContain("Genre Anchor:");
    expect(promptBlock).toContain("Progression Arc:");
    expect(promptBlock).toContain("Asset Plan");
    expect(promptBlock).toContain("Locked Regression Probes");
    expect(promptBlock).toContain("Solve rune dial pair");

    const sysPrompt = buildSystemPrompt(makeProject({ engineId: "three-3d", skeletonId: "sand-kite-rescue" }), promptBlock);
    expect(sysPrompt).not.toContain("Lock 30s core loop");
    expect(sysPrompt).toContain("genreAnchor");
    expect(sysPrompt).toContain("progressionArc");
    expect(sysPrompt).toContain("assetPlan");

    const root = await mkdtemp(path.join(os.tmpdir(), "pm-reg-probes-"));
    try {
      const store = new LocalCasStore(path.join(root, "cas"));
      await store.init();
      const workDir = path.join(root, "work");
      await mkdir(workDir, { recursive: true });

      const writeConstraints = async (doc: unknown) => {
        await writeFile(path.join(workDir, "design-constraints.json"), JSON.stringify(doc, null, 2), "utf8");
        return (await store.snapshotSource(workDir)).sourceRev;
      };

      // Appending a second regression probe preserves the baseline lock cleanly.
      const appendRev = await writeConstraints({ ...baseConstraints, regressionProbes: [probe1, probe2] });
      const kept = await verifyDesignConstraintsPreserved({
        store,
        sourceRev: appendRev,
        baseline: baseConstraints,
        allowCustomInstructionsChange: false,
        allowArtDirectionChange: false,
      });
      expect(kept?.regressionProbes).toHaveLength(2);

      // Deleting baseline regressionProbes is rejected.
      const deletedRev = await writeConstraints({ ...baseConstraints, regressionProbes: [] });
      await expect(verifyDesignConstraintsPreserved({
        store,
        sourceRev: deletedRev,
        baseline: baseConstraints,
        allowCustomInstructionsChange: false,
        allowArtDirectionChange: false,
      })).rejects.toThrow(LockedRuleViolationError);

      // Mutating a locked baseline regressionProbe in-place is rejected.
      const mutatedRev = await writeConstraints({
        ...baseConstraints,
        regressionProbes: [{ ...probe1, expected: "Weakened expectation" }],
      });
      await expect(verifyDesignConstraintsPreserved({
        store,
        sourceRev: mutatedRev,
        baseline: baseConstraints,
        allowCustomInstructionsChange: false,
        allowArtDirectionChange: false,
      })).rejects.toThrow(/regressionProbes\[0\]/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
