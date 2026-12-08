import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CANONICAL_TEMPLATE_CATALOG, resolveArchetypeSkills } from "@pressmake/protocol";
import { encodePngRgba, formatInvokedSkillsPromptResult, listAvailableSkills, MAX_INVOKED_SKILLS_PROMPT_CHARS, MAX_SKILL_FILE_BYTES } from "@pressmake/core";
import { generateImageWithGemini } from "./gemini-media.js";
import { generateImageWithOpenAiCompat, generateImageWithOpenRouterChat } from "./media-adapters.js";
import {
  DEFAULT_OPENAI_UI_IMAGE_MODEL,
  RECOMMENDED_GOOGLE_UI_IMAGE_MODEL,
  REFRESHED_PROVIDER_IMAGE_MODEL_LISTS,
  REFRESHED_UI_IMAGE_MODELS,
  RETIRED_UI_IMAGE_MODELS,
  buildTransparentAssetPrompt,
  getRefreshedImageModelsForProvider,
  getReplacementImageModel,
  isRetiredImageModel,
  resolveImageModelCapability,
} from "./ui-image-models.js";

function makeTinyPng(): Buffer {
  return encodePngRgba({
    width: 4,
    height: 4,
    rgba: new Uint8Array(4 * 4 * 4).fill(180),
  });
}

describe("ui-image-models & universal game-ui-frontend skill budget", () => {
  it("replaces retired OpenAI/Google/OpenRouter stock IDs and exposes alpha/reference capabilities", () => {
    for (const retired of [
      "gpt-image-1",
      "gpt-image-1-mini",
      "dall-e-3",
      "gemini-3.1-flash-image-preview",
      "openai/gpt-5-image-mini",
    ]) {
      expect(isRetiredImageModel(retired), retired).toBe(true);
      expect(getReplacementImageModel(retired), retired).toBeTruthy();
    }

    expect(REFRESHED_UI_IMAGE_MODELS.every((m) => m.status !== "retired")).toBe(true);
    expect(RETIRED_UI_IMAGE_MODELS.length).toBeGreaterThanOrEqual(5);
    expect(REFRESHED_PROVIDER_IMAGE_MODEL_LISTS.openai).toContain(DEFAULT_OPENAI_UI_IMAGE_MODEL);
    expect(REFRESHED_PROVIDER_IMAGE_MODEL_LISTS.google).toContain(RECOMMENDED_GOOGLE_UI_IMAGE_MODEL);
    expect(REFRESHED_PROVIDER_IMAGE_MODEL_LISTS.openrouter).not.toContain("openai/gpt-5-image-mini");

    expect(resolveImageModelCapability("openai", "gpt-image-2.6")).toMatchObject({
      supportsNativeAlpha: true,
      supportsInlineReferences: false,
    });
    expect(resolveImageModelCapability("google", "nano-banana-2.1")).toMatchObject({
      supportsNativeAlpha: false,
      supportsInlineReferences: true,
    });
    expect(getRefreshedImageModelsForProvider("openai").length).toBeGreaterThanOrEqual(2);
  });

  it("sends native transparent output_format for gpt-image-* and clean anti-checkerboard chroma prompt for Gemini/OpenRouter", async () => {
    const png = makeTinyPng();
    const seenBodies: Record<string, unknown>[] = [];
    const openAiFetch = vi.fn<typeof fetch>(async (_url, init) => {
      seenBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }), { status: 200 });
    });

    await generateImageWithOpenAiCompat({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test-secret-0001",
      model: "gpt-image-2.6",
      prompt: "ornate bronze fighting game emblem",
      transparentBackground: true,
      fetchImpl: openAiFetch,
    });
    expect(seenBodies[0]).toMatchObject({
      model: "gpt-image-2.6",
      background: "transparent",
      output_format: "png",
    });
    expect(String(seenBodies[0]?.prompt)).toContain("true transparent alpha");
    expect(String(seenBodies[0]?.prompt)).toContain("Never draw a checkerboard");

    const geminiBodies: Record<string, unknown>[] = [];
    const geminiFetch = vi.fn<typeof fetch>(async (_url, init) => {
      geminiBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: png.toString("base64") } }] } }],
        }),
        { status: 200 },
      );
    });

    await generateImageWithGemini({
      apiKey: "AIzaSyTestKey1234567890",
      model: "nano-banana-2.1",
      prompt: "front-on lacquer UI frame",
      transparentBackground: true,
      fetchImpl: geminiFetch,
    });
    const textPart = ((geminiBodies[0]?.contents as Array<{ parts: Array<{ text?: string }> }>)[0]?.parts ?? []).find(
      (p) => typeof p.text === "string",
    )?.text;
    expect(textPart).toContain("single solid uniform background color");
    expect(textPart).toContain("Never draw a painted checkerboard");
    expect(textPart).toContain("baked UI text");

    const routerBodies: Record<string, unknown>[] = [];
    const routerFetch = vi.fn<typeof fetch>(async (_url, init) => {
      routerBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }] } }],
        }),
        { status: 200 },
      );
    });
    await generateImageWithOpenRouterChat({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-test-123",
      prompt: "isolated crystal emblem",
      transparentBackground: true,
      fetchImpl: routerFetch,
    });
    expect(JSON.stringify(routerBodies[0])).toContain("single solid uniform background color");
    expect(buildTransparentAssetPrompt("crest", { supportsNativeAlpha: false, chromaKeyLabel: "magenta" })).toContain(
      "magenta",
    );
    expect(buildTransparentAssetPrompt('A lettered "North Ridge" crest', { supportsNativeAlpha: true }))
      .toContain("Preserve lettering explicitly requested as part of the subject");
  });

  it("promotes game-ui-frontend across all creation routes and stays strictly within 32 KiB file and 48,000-char prompt budgets", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const uiSkillPath = path.join(repoRoot, "packages/agent/skills/game-ui-frontend/SKILL.md");
    const uiRefPath = path.join(repoRoot, "packages/agent/skills/game-ui-frontend/references/mobile-control-matrix.md");
    const [skillStat, refStat, skillContent] = await Promise.all([
      stat(uiSkillPath),
      stat(uiRefPath),
      readFile(uiSkillPath, "utf8"),
    ]);
    expect(skillStat.size).toBeLessThanOrEqual(MAX_SKILL_FILE_BYTES);
    expect(refStat.size).toBeLessThanOrEqual(MAX_SKILL_FILE_BYTES);
    expect(skillContent).toContain("one-thumb-gesture");
    expect(skillContent).toContain("split-gesture-fighter");
    expect(skillContent).toContain("9-Slice Frame");

    const engineSkillDirs = {
      "phaser-2d": path.join(repoRoot, "packages/engines/phaser-2d/skills"),
      "three-3d": path.join(repoRoot, "packages/engines/three-3d/skills"),
      "godot-4": path.join(repoRoot, "packages/engines/godot-4/skills"),
    } as const;
    const sharedSkillsDir = path.join(repoRoot, "packages/agent/skills");

    for (const tpl of CANONICAL_TEMPLATE_CATALOG) {
      const selected = resolveArchetypeSkills({ engineId: tpl.engineId, skeletonId: tpl.skeletonId });
      expect(selected.skillSlugs, tpl.skeletonId).toContain("game-ui-frontend");
      const loaded = await listAvailableSkills({
        engineSkillsDir: engineSkillDirs[tpl.engineId],
        studioSkillsDir: sharedSkillsDir,
        engineId: tpl.engineId,
      });
      const bySlug = new Map(loaded.map((s) => [s.slug, s]));
      const invoked = selected.skillSlugs.map((slug) => bySlug.get(slug)!);
      expect(invoked.every(Boolean)).toBe(true);
      const formatted = formatInvokedSkillsPromptResult(invoked, { matchText: "mobile fighting ui 9-slice" });
      expect(formatted.truncated, tpl.skeletonId).toBe(false);
      expect(formatted.totalChars, tpl.skeletonId).toBeLessThanOrEqual(MAX_INVOKED_SKILLS_PROMPT_CHARS);
    }

    for (const engineId of ["phaser-2d", "three-3d", "godot-4"] as const) {
      const blank = resolveArchetypeSkills({ engineId, prompt: "Build a brand new 3D martial arts duelist game" });
      expect(blank.skillSlugs, engineId).toContain("game-ui-frontend");
    }
  });
});
