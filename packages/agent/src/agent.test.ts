import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Type } from "typebox";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { defineTool, loadSkills, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getProjectSkillsDir, listAvailableSkills, resolveInvokedSkills } from "@pressmake/core";
import type { RuntimeEvent, TurnCommand } from "@pressmake/protocol";
import { CodexCodingSession, IsolatedPressMakeResourceLoader, PiCodingSession, resolveByokEndpointConfig } from "./index.js";
import { stageCodingSkills } from "./coding-skills.js";
import { CodexAppServer } from "./codex/app-server.js";
import { createStage1WorkspaceTools } from "./tools.js";

function makeCmd(commandId: string, expectedRevision: number, prompt: string): TurnCommand {
  const base = {
    commandId,
    projectId: "proj-pi-test",
    workerEpoch: 1,
    prompt,
    expiresAt: "2099-01-01T00:00:00.000Z",
    createdAt: "2026-11-28T02:30:00.000Z",
  };
  if (expectedRevision === 0) {
    return { ...base, kind: "create", expectedRevision: 0, expectedCasVersion: 0 };
  }
  return {
    ...base,
    kind: "edit",
    expectedRevision,
    expectedCasVersion: expectedRevision,
  };
}

describe("@pressmake/agent — Pi SDK 1.3.0 isolated resources, tools, cancel, 503 retry & activeLeafId restore", () => {
  let workspaceDir: string;

  beforeEach(async () => {
    workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-agent-test-"));
  });

  afterEach(async () => {
    await rm(workspaceDir, { recursive: true, force: true });
  });

  it.each([false, true])("enforces the Codex frame limit in UTF-8 bytes (oversized: %s)", async (oversized) => {
    const program = [
      "process.stdin.once('data', () => {",
      "  const ok = JSON.stringify({ id: 1, result: { ok: true } });",
      oversized
        ? "  const line = JSON.stringify({ id: 1, result: '界'.repeat(6_000_000) });"
        : "  const line = ok.padEnd(16 * 1024 * 1024, ' ');",
      "  process.stdout.write(line + '\\n' + JSON.stringify({ id: 2, result: {} }) + '\\n');",
      "});",
    ].join("\n");
    const server = new CodexAppServer(process.execPath, workspaceDir, {}, {}, {
      command: process.execPath,
      args: ["-e", program],
    });
    try {
      const result = server.request("fixture");
      if (oversized) await expect(result).rejects.toThrow(/stdout frame exceeded 16 MiB/);
      else await expect(result).resolves.toEqual({ ok: true });
    } finally {
      await server.stop();
    }
  });

  it("loads all ten built-in YAML skills and exposes only the staged catalog to Pi", async () => {
    const studioSkillsDir = fileURLToPath(new URL("../skills/", import.meta.url));
    const available = await listAvailableSkills({ studioSkillsDir });
    const original = loadSkills({ cwd: workspaceDir, agentDir: workspaceDir,
      includeDefaults: false, skillPaths: available.map((skill) => skill.filePath) });
    expect(available).toHaveLength(10);
    expect(original.skills).toHaveLength(10);
    expect(original.diagnostics).toEqual([]);

    const overridden = available.map((skill) => skill.slug === "platformer-3c"
      ? { ...skill, body: "Only this validated platformer override is visible." } : skill);
    const staged = (await stageCodingSkills(overridden))!;
    try {
      const rogue = path.join(staged.root, "extra.md");
      await writeFile(rogue, "---\nname: not-in-catalog\ndescription: never read this\n---\nrogue instructions");
      const loader = new IsolatedPressMakeResourceLoader("Turn prompt", staged.files);
      await loader.reload();
      expect(loader.getSkills().diagnostics).toEqual([]);
      expect(loader.getSkills().skills.map((skill) => skill.name)).toEqual(available.map((skill) => skill.slug));
      expect(loader.getAppendSystemPrompt()[0]).toContain("read_file");
      expect(loader.getAppendSystemPrompt()[0]).not.toContain("not-in-catalog");
      const opened = loader.getSkills().skills.find((skill) => skill.name === "platformer-3c")!;
      const read = createStage1WorkspaceTools(workspaceDir, staged.files).find((tool) => tool.name === "read_file")!;
      const result = await read.execute("read-skill", { path: opened.filePath }, undefined, undefined, {} as never);
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Only this validated platformer override") });
      await expect(read.execute("read-rogue", { path: rogue }, undefined, undefined, {} as never)).rejects.toThrow();
    } finally {
      await staged.cleanup();
    }
  });

  async function setupFauxPi(
    retrySettings?: { enabled?: boolean; maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number },
    apiKey?: string,
  ) {
    const faux = fauxProvider({
      provider: "faux-pressmake",
      models: [{ id: "faux-1", name: "Faux 1" }],
    });
    const runtime = await ModelRuntime.create({
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(faux.provider);
    const model = faux.getModel();

    const session = new PiCodingSession({
      cwd: workspaceDir,
      provider: "faux-pressmake",
      modelId: "faux-1",
      model,
      modelRuntime: runtime,
      ...(apiKey ? { apiKey } : {}),
      retrySettings: retrySettings ?? { enabled: true, maxRetries: 2, baseDelayMs: 10, maxDelayMs: 20 },
    });
    return { faux, runtime, model, session };
  }

  it("reads the indexed project reference through Pi's read-only workspace tool", async () => {
    const skillDir = path.join(getProjectSkillsDir(workspaceDir), "game-ui-frontend");
    const refDir = path.join(skillDir, "references");
    const referencePath = path.join(refDir, "mobile-control-matrix.md");
    const body = "Use the project's single-thumb gesture layout.\n".repeat(40).trim();
    await mkdir(refDir, { recursive: true });
    await writeFile(path.join(skillDir, "SKILL.md"), "# Project touch instructions");
    await writeFile(referencePath, body);
    const skills = await listAvailableSkills({ workspaceDir });
    const prompt = "$game-ui-frontend Use the mobile-control-matrix";
    const { block } = resolveInvokedSkills(prompt, skills, {
      projectId: "proj-pi-test", name: "Pi Test", engineId: "phaser-2d", skeletonId: "blank",
      servingProfile: "standard-static", createdAt: "2026-11-28T02:30:00.000Z",
    });
    const indexedPath = block.match(/Read full reference \(staged path\): `([^`]+)`/)?.[1];
    expect(indexedPath).toBe("game-ui-frontend/references/mobile-control-matrix.md");
    await writeFile(referencePath, "A later edit that was never included in this turn's snapshot.");

    const { faux, session } = await setupFauxPi();
    let stagedPath: string | undefined;
    faux.setResponses([
      async ({ messages }) => {
        const text = messages.filter((message) => message.role === "system").flatMap((message) => [
          typeof message.content === "string" ? message.content : message.content.map((part) => part.text).join("\n"),
          ...Object.values(message.sections ?? {}),
        ]).join("\n");
        const root = text.match(/Staged skill directory for this turn: `([^`]+)`/)?.[1];
        expect(root).toBeDefined();
        stagedPath = path.join(root!, indexedPath!);
        await expect(readFile(stagedPath, "utf8")).resolves.toBe(body);
        return fauxAssistantMessage(fauxToolCall("read_file", { path: `${root}/${indexedPath}` }));
      },
      ({ messages }) => {
        const readResult = messages.find((message) => message.role === "toolResult" && message.toolName === "read_file");
        expect(readResult).toMatchObject({ isError: false, content: [{ type: "text", text: body }] });
        return fauxAssistantMessage("Reference read");
      },
    ]);
    const result = await session.run({
      attemptId: "plan-skill-reference",
      command: makeCmd("plan-skill-reference", 1, prompt),
      workspaceDir,
      mode: "plan",
      systemPrompt: block,
      skills,
      userPrompt: prompt,
    });
    expect(result.finalText, result.errorMessage).toBe("Reference read");
    await expect(readFile(stagedPath!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not execute custom write tools while Pi is planning", async () => {
    const { faux, runtime, model } = await setupFauxPi();
    const output = path.join(workspaceDir, "unauthorized.txt");
    const session = new PiCodingSession({
      cwd: workspaceDir, provider: "faux-pressmake", modelId: model.id, model, modelRuntime: runtime,
      extraTools: [defineTool({
        name: "custom_write",
        label: "Custom write",
        description: "Write a fixture",
        parameters: Type.Object({}),
        async execute() {
          await writeFile(output, "unexpected");
          return { content: [{ type: "text" as const, text: "wrote a file" }], details: {} };
        },
      })],
    });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("custom_write", {})]),
      fauxAssistantMessage("Finished planning"),
    ]);
    await session.run({
      attemptId: "plan-custom-write",
      command: makeCmd("plan-custom-write", 1, "Plan edits"),
      workspaceDir,
      mode: "plan",
      systemPrompt: "Read-only project planning",
      userPrompt: "Plan edits",
    });
    await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("redacts a streamed Pi credential split across tool execution", async () => {
    const secret = "fixture-key-9876";
    const { faux, session } = await setupFauxPi(undefined, secret);
    faux.setResponses([
      fauxAssistantMessage([
        fauxText("before " + secret.slice(0, 5)),
        fauxToolCall("read_file", { path: "example.txt" }),
      ]),
      fauxAssistantMessage(secret.slice(5) + " after"),
    ]);
    await writeFile(path.join(workspaceDir, "example.txt"), "tool fixture");

    const events: RuntimeEvent[] = [];
    const result = await session.run({
      attemptId: "att-redact",
      command: makeCmd("cmd-redact", 1, "Check tool output"),
      workspaceDir,
      systemPrompt: "Game agent",
      userPrompt: "Check tool output",
    }, (event) => events.push(event));

    expect(result.disposition).toBe("settled");
    const toolStartIdx = events.findIndex((event) => event.type === "tool_started");
    const toolFinishIdx = events.findIndex((event) => event.type === "tool_finished");
    expect(toolStartIdx).toBeGreaterThan(0);
    expect(toolFinishIdx).toBeGreaterThan(toolStartIdx);
    const beforeToolText = events
      .slice(0, toolStartIdx)
      .filter((event) => event.type === "assistant_delta")
      .map((event) => event.text)
      .join("");
    // Safe prefix before the secret streams immediately without leaking any character of the split secret
    expect(beforeToolText).toBe("before ");
    const streamed = events.filter((event) => event.type === "assistant_delta");
    expect(streamed.map((event) => event.text).join("")).toBe("before [REDACTED_SECRET] after");
  });

  it("executes restricted tools, rejects ambiguous edit_file, blocks path escape, and isolates external resources", async () => {
    // Plant external Pi files that MUST NOT be auto-discovered (P1-3)
    await writeFile(path.join(workspaceDir, "APPEND_SYSTEM.md"), "INJECTED_EXTERNAL_PROMPT");
    await writeFile(path.join(workspaceDir, "AGENTS.md"), "INJECTED_AGENTS_MD");
    await mkdir(path.join(workspaceDir, ".pi"), { recursive: true });
    await writeFile(path.join(workspaceDir, ".pi", "APPEND_SYSTEM.md"), "INJECTED_DOT_PI");

    const loader = new IsolatedPressMakeResourceLoader("Strict literal system prompt");
    await loader.reload();
    expect(loader.getSystemPrompt()).toBe("Strict literal system prompt");
    expect(loader.getAppendSystemPrompt()).toEqual([]);
    expect(loader.getAgentsFiles().agentsFiles).toEqual([]);
    expect(loader.getExtensions().extensions).toEqual([]);

    const { faux, session } = await setupFauxPi();
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("write_file", {
          path: "src/hello.ts",
          content: "export const a = 1;\nexport const b = 1;\n",
        }),
        fauxToolCall("read_file", { path: "../outside-secret.txt" }),
      ]),
      fauxAssistantMessage([
        // Ambiguous edit_file without replaceAll=true must fail!
        fauxToolCall("edit_file", { path: "src/hello.ts", target: "= 1;", replacement: "= 2;" }),
      ]),
      fauxAssistantMessage("Created src/hello.ts and respected workspace boundary."),
    ]);

    const events: RuntimeEvent[] = [];
    const res = await session.run(
      {
        attemptId: "att-1",
        command: makeCmd("cmd-1", 0, "Create hello.ts"),
        workspaceDir,
        systemPrompt: "You are a game agent.",
        userPrompt: "Create src/hello.ts",
      },
      (e) => events.push(e),
    );
    await session.awaitSettled("att-1");

    expect(res.settled).toBe(true);
    expect(res.disposition).toBe("settled");
    expect(await readFile(path.join(workspaceDir, "src", "hello.ts"), "utf8")).toBe(
      "export const a = 1;\nexport const b = 1;\n",
    );

    const toolEnds = events.filter((e) => e.type === "tool_finished");
    expect(toolEnds.find((e) => e.toolName === "write_file")?.ok).toBe(true);
    expect(toolEnds.find((e) => e.toolName === "read_file")?.ok).toBe(false);
    expect(toolEnds.find((e) => e.toolName === "edit_file")?.ok).toBe(false);
  });

  it("handles pre-aborted signal and immediate initialization cancel cleanly without leaking activeAttempt (P1-1)", async () => {
    const { faux, session } = await setupFauxPi();
    faux.setResponses([fauxAssistantMessage("Should never run when pre-aborted")]);

    const controller = new AbortController();
    controller.abort();

    const res = await session.run({
      attemptId: "att-pre-aborted",
      command: makeCmd("cmd-pre-aborted", 0, "Aborted before start"),
      workspaceDir,
      systemPrompt: "Game agent",
      userPrompt: "Do work",
      signal: controller.signal,
    });
    await session.awaitSettled("att-pre-aborted");

    expect(res.cancelled).toBe(true);
    expect(res.settled).toBe(false);
    expect(res.disposition).toBe("cancelled");
    expect(faux.state.callCount).toBe(0);

    // Mid-init cancel immediately after run() starts MUST also settle cleanly and unlock session!
    const runPromise = session.run({
      attemptId: "att-init-cancel",
      command: makeCmd("cmd-init-cancel", 0, "Cancel during init"),
      workspaceDir,
      systemPrompt: "Game agent",
      userPrompt: "Do work",
    });
    await session.cancel("att-init-cancel");
    const res2 = await runPromise;
    expect(res2.cancelled).toBe(true);
    expect(res2.disposition).toBe("cancelled");

    // Subsequent run proves zero leaked activeAttempt lock!
    faux.setResponses([fauxAssistantMessage("Fresh run succeeded")]);
    const res3 = await session.run({
      attemptId: "att-after-cancel",
      command: makeCmd("cmd-after-cancel", 0, "Fresh run"),
      workspaceDir,
      systemPrompt: "Game agent",
      userPrompt: "Fresh run",
    });
    expect(res3.settled).toBe(true);
    expect(res3.finalText).toBe("Fresh run succeeded");
  });

  it("restores exact activeLeafId so failed Turn 2 branch NEVER resurrects on reload or Turn 3", async () => {
    const { faux, runtime, model, session } = await setupFauxPi();

    faux.setResponses([fauxAssistantMessage("Built v1 of Sunlit Cove")]);
    const r1 = await session.run({
      attemptId: "att-v1",
      command: makeCmd("cmd-v1", 0, "Create v1"),
      workspaceDir,
      systemPrompt: "Game agent",
      userPrompt: "Create v1",
    });
    const snapV1 = r1.snapshot;
    expect(snapV1.activeLeafId).toBeTruthy();

    faux.setResponses([fauxAssistantMessage("Broken v2 attempt that must not survive")]);
    const r2 = await session.run({
      attemptId: "att-v2-bad",
      command: makeCmd("cmd-v2-bad", 1, "Break game"),
      workspaceDir,
      systemPrompt: "Game agent",
      userPrompt: "Break game",
    });
    expect(r2.snapshot.activeLeafId).not.toBe(snapV1.activeLeafId);

    const restarted = new PiCodingSession({
      cwd: workspaceDir,
      provider: "faux-pressmake",
      modelId: "faux-1",
      model,
      modelRuntime: runtime,
      initialSnapshot: snapV1,
    });
    const ctxText = JSON.stringify(restarted.getInternalSessionManager().buildSessionContext().messages);
    expect(ctxText).toContain("Built v1 of Sunlit Cove");
    expect(ctxText).not.toContain("Broken v2 attempt");

    const pollutedSnapshot = {
      ...r2.snapshot,
      activeLeafId: snapV1.activeLeafId,
    };
    await restarted.restore(pollutedSnapshot);
    expect(restarted.getInternalSessionManager().getLeafId()).toBe(snapV1.activeLeafId);
    const branchCtx = JSON.stringify(restarted.getInternalSessionManager().buildSessionContext().messages);
    expect(branchCtx).toContain("Built v1 of Sunlit Cove");
    expect(branchCtx).not.toContain("Broken v2 attempt");
  });

  it("waits past transient 503 auto-retry (multiple agent_end) until agent_settled before returning", async () => {
    const { faux, session } = await setupFauxPi({
      enabled: true,
      maxRetries: 2,
      baseDelayMs: 5,
      maxDelayMs: 10,
    });

    faux.setResponses([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
      }),
      fauxAssistantMessage([fauxText("Recovered after 503 retry!")]),
    ]);

    const res = await session.run({
      attemptId: "att-retry",
      command: makeCmd("cmd-retry", 0, "Build with transient 503"),
      workspaceDir,
      systemPrompt: "Game agent",
      userPrompt: "Build with transient 503",
    });

    expect(faux.state.callCount).toBe(2);
    expect(res.settled).toBe(true);
    expect(res.finalText).toBe("Recovered after 503 retry!");
    expect(res.errorMessage).toBeUndefined();
  });

  it("preserves Pi compaction summaries cleanly across snapshot export and restore", async () => {
    const { session, runtime, model } = await setupFauxPi();
    const sm = session.getInternalSessionManager();
    const m1 = sm.appendMessage({
      role: "user",
      content: "Turn 1 prompt",
      timestamp: Date.now(),
    });
    sm.appendCompaction("Summary of Turn 1 creative decisions", m1, 1200);
    const snap = await session.exportSnapshot();

    const restored = new PiCodingSession({
      cwd: workspaceDir,
      provider: "faux-pressmake",
      modelId: "faux-1",
      model,
      modelRuntime: runtime,
    });
    await restored.restore(snap);

    const ctx = JSON.stringify(restored.getInternalSessionManager().buildSessionContext().messages);
    expect(ctx).toContain("Summary of Turn 1 creative decisions");
  });

  it("exports no Codex transcript after Pi resets a branch with only root entries", async () => {
    const { session } = await setupFauxPi();
    const manager = session.getInternalSessionManager();
    manager.appendMessage({
      role: "user",
      content: "Discarded first-branch prompt",
      timestamp: Date.now(),
    });
    manager.resetLeaf();
    const pi = await session.exportSnapshot();
    if (pi.adapterKind !== "pi-sdk") throw new Error("Expected a Pi snapshot");
    expect(pi.activeLeafId).toBeNull();
    expect(JSON.parse(pi.entriesJson)).toEqual([
      expect.objectContaining({ type: "message", parentId: null }),
    ]);

    const codex = await new CodexCodingSession({ initialSnapshot: pi }).exportSnapshot();
    if (codex.adapterKind !== "codex-cli") throw new Error("Expected a Codex snapshot");
    expect(JSON.parse(codex.payloadJson)).toEqual({ transcript: [] });
  });

  it("resolves built-in BYOK providerId to its canonical preset when presetId is omitted", () => {
    expect(resolveByokEndpointConfig({ providerId: "anthropic", modelId: "claude-sonnet-5-5" })).toMatchObject({
      presetId: "anthropic",
      providerId: "anthropic",
      apiProtocol: "anthropic-messages",
      modelId: "claude-sonnet-5-5",
    });
    expect(resolveByokEndpointConfig({ providerId: "google" })).toMatchObject({
      presetId: "google",
      providerId: "google",
      apiProtocol: "google-generative-ai",
    });
    expect(resolveByokEndpointConfig({ providerId: "deepseek" })).toMatchObject({
      presetId: "deepseek",
      providerId: "deepseek",
    });
    expect(resolveByokEndpointConfig({ providerId: "openrouter" })).toMatchObject({
      presetId: "openrouter",
      providerId: "openrouter",
    });
    expect(resolveByokEndpointConfig({ providerId: "my-local-gw", baseUrl: "http://127.0.0.1:8000/v1" })).toMatchObject({
      presetId: "custom-openai",
      providerId: "my-local-gw",
      baseUrl: "http://127.0.0.1:8000/v1",
    });
  });

  it("recursively stages skill references/ (including three-runtime-api.md) while blocking symlink escapes", async () => {
    const engineSkillsDir = fileURLToPath(new URL("../../engines/three-3d/skills/", import.meta.url));
    const available = await listAvailableSkills({ engineSkillsDir, engineId: "three-3d" });
    const threeSkill = available.find((s) => s.slug === "three-3d-creator")!;
    expect(threeSkill).toBeDefined();

    // 1. Staging with LoadedSkillEntry (with filePath) copies references/ including three-runtime-api.md
    const stagedWithPath = (await stageCodingSkills([threeSkill]))!;
    try {
      const refDir = path.join(stagedWithPath.root, "three-3d-creator", "references");
      const entries = (await readdir(refDir)).sort();
      expect(entries).toEqual([
        "combat-and-telemetry.md",
        "custom-vfx-authoring.md",
        "driving-presets.md",
        "live-growth-workflow.md",
        "racing-audio.md",
        "three-runtime-api.md",
        "vib3-visual-kits.md",
      ]);
      const apiDoc = await readFile(path.join(refDir, "three-runtime-api.md"), "utf8");
      expect(apiDoc).toContain("createOriginalThreeGame");
      expect(apiDoc).toContain("onFixedStep");
      expect(apiDoc).toContain("onReset");
      expect(apiDoc).toContain("bindSceneLiveArtRecipe");
      expect(apiDoc).toContain("createStylizedCelMaterial");
      expect(apiDoc).toContain("attachSmoothOutline");
      expect(apiDoc).toContain("createMergedCelSmoke");
      expect(apiDoc).toContain("createActorAnimationGraph");
      expect(apiDoc).toContain("createHumanoidPoseController");
      expect(stagedWithPath.referenceFiles.has(path.join(refDir, "three-runtime-api.md"))).toBe(true);
      // staged.files stays strictly SKILL.md entries so IsolatedPressMakeResourceLoader loads cleanly with 0 diagnostics
      const loader = new IsolatedPressMakeResourceLoader("Turn prompt", stagedWithPath.files);
      await loader.reload();
      expect(loader.getSkills().diagnostics).toEqual([]);
      expect(loader.getSkills().skills.map((s) => s.name)).toEqual(["three-3d-creator"]);
    } finally {
      await stagedWithPath.cleanup();
    }

    // 2. Staging stripped CodingSkill (like studio-host toCodingSkills) still resolves built-in three-3d-creator references/
    const stripped = {
      slug: threeSkill.slug,
      description: threeSkill.description,
      body: threeSkill.body,
      disableModelInvocation: threeSkill.disableModelInvocation,
    };
    const stagedStripped = (await stageCodingSkills([stripped]))!;
    try {
      const refDir = path.join(stagedStripped.root, "three-3d-creator", "references");
      const entries = (await readdir(refDir)).sort();
      expect(entries).toContain("three-runtime-api.md");
      expect(entries).toContain("combat-and-telemetry.md");
    } finally {
      await stagedStripped.cleanup();
    }

    // 3. Recursive nested references + anti-symlink escape guard
    const customRoot = path.join(workspaceDir, "custom-skill");
    const secretFile = path.join(workspaceDir, "outside-secret.txt");
    await mkdir(path.join(customRoot, "references", "nested"), { recursive: true });
    await writeFile(secretFile, "TOP_SECRET", "utf8");
    await writeFile(path.join(customRoot, "references", "nested", "guide.md"), "# Nested Guide\n", "utf8");
    await writeFile(path.join(customRoot, "references", "captured.md"), "Updated after capture");
    const outsideDir = path.join(workspaceDir, "outside-directory");
    await mkdir(outsideDir);
    await writeFile(path.join(outsideDir, "secret.md"), "TOP_SECRET", "utf8");
    await symlink(outsideDir, path.join(customRoot, "references", "escape-dir"), "junction");
    const linkedRoot = path.join(workspaceDir, "linked-skill");
    await symlink(customRoot, linkedRoot, "junction");
    if (process.platform !== "win32") {
      await symlink(secretFile, path.join(customRoot, "references", "escape.md"));
      for (const unsafeName of ["..\\outside.md", "good.md:stream", "NUL.md", "trailing."]) {
        await writeFile(path.join(customRoot, "references", unsafeName), "unsafe", "utf8");
      }
    }

    const stagedCustom = (await stageCodingSkills([
      {
        slug: "custom-skill",
        description: "Custom",
        body: "Use references/nested/guide.md",
        disableModelInvocation: false,
        sourceDir: customRoot,
        references: [{ slug: "captured", body: "Captured before the update" }],
      },
      {
        slug: "linked-skill",
        description: "Linked",
        body: "Do not stage files through a linked skill root",
        disableModelInvocation: false,
        sourceDir: linkedRoot,
      },
    ]))!;
    try {
      const nestedContent = await readFile(
        path.join(stagedCustom.root, "custom-skill", "references", "nested", "guide.md"),
        "utf8",
      );
      expect(nestedContent).toContain("Nested Guide");
      const capturedPath = path.join(stagedCustom.root, "custom-skill", "references", "captured.md");
      await expect(readFile(capturedPath, "utf8")).resolves.toBe("Captured before the update");
      const topEntries = await readdir(path.join(stagedCustom.root, "custom-skill", "references"));
      expect(topEntries.sort()).toEqual(["captured.md", "nested"]);
      expect(await readdir(path.join(stagedCustom.root, "linked-skill"))).toEqual(["SKILL.md"]);
    } finally {
      await stagedCustom.cleanup();
    }
  });
});
