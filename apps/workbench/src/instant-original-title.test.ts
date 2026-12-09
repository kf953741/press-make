import { describe, expect, it } from "vitest";
import {
  deriveInstantOriginalTitle,
  hasLoneSurrogate,
  resolveInstantOriginalPromptStart,
  truncateUtf16Safe,
  validateManualProjectName,
} from "./instant-original-title.js";

describe("deriveInstantOriginalTitle", () => {
  it("passes the fixed F1 regression case exactly", () => {
    expect(deriveInstantOriginalTitle("帮我做个写实f1赛车游戏")).toBe("写实 F1 赛车游戏");
    expect(deriveInstantOriginalTitle("请帮我做一个写实F1赛车游戏，带进站换胎和雨战")).toBe("写实 F1 赛车游戏");
    expect(deriveInstantOriginalTitle("写实风格 F1 赛车")).toBe("写实风格 F1 赛车");
  });

  it("strips anchored Chinese and English outer command prefixes", () => {
    expect(deriveInstantOriginalTitle("做一个 2D 像素风霓虹屋顶跳跃游戏")).toBe("2D 像素风霓虹屋顶跳跃游戏");
    expect(deriveInstantOriginalTitle("制作一款极光雪山机甲竞速")).toBe("极光雪山机甲竞速");
    expect(deriveInstantOriginalTitle("Make a neon rooftop runner with wall jumps")).toBe(
      "neon rooftop runner with wall jumps",
    );
    expect(deriveInstantOriginalTitle("Please build an F1 cockpit racer")).toBe("F1 cockpit racer");
    expect(deriveInstantOriginalTitle("Create a cozy island ferry game")).toBe("cozy island ferry game");
  });

  it("extracts explicit user-provided titles in Chinese and English quotes", () => {
    expect(deriveInstantOriginalTitle("帮我做个赛车游戏，叫《极速光轮 F1》")).toBe("极速光轮 F1");
    expect(deriveInstantOriginalTitle('Make a 3D mech racer named "Apex Horizon" with drift')).toBe("Apex Horizon");
    expect(deriveInstantOriginalTitle('Create an arcade shooter called "Star Pulse"')).toBe("Star Pulse");
  });

  it("normalizes word-boundary F1 without mutating unrelated tokens and preserves punctuation/emoji", () => {
    expect(deriveInstantOriginalTitle("做一个f1方程式大奖赛！")).toBe("F1 方程式大奖赛");
    expect(deriveInstantOriginalTitle("做一个 🚀 太空猫猫冒险（双人）")).toBe("🚀 太空猫猫冒险（双人）");
    expect(deriveInstantOriginalTitle("Make a retro f100 fighter jet")).toBe("retro f100 fighter jet");
  });

  it("strips control chars and lone surrogates and falls back when empty", () => {
    expect(deriveInstantOriginalTitle("   \u0000\uD800  ")).toBe("原创游戏");
    expect(deriveInstantOriginalTitle("   \u0000\uD800  ", { locale: "en-US" })).toBe("Original Game");
    expect(deriveInstantOriginalTitle("请帮我做一个")).toBe("原创游戏");
    expect(deriveInstantOriginalTitle("帮我做个\u0007写实\uD800f1\u0000赛车游戏")).toBe("写实 F1 赛车游戏");
  });

  it("truncates strictly at 48 UTF-16 code units without splitting surrogate pairs", () => {
    const emojiTitle = deriveInstantOriginalTitle(`做一个 ${"🏎".repeat(30)}`);
    expect(emojiTitle.length).toBeLessThanOrEqual(48);
    expect(hasLoneSurrogate(emojiTitle)).toBe(false);
    // "🏎" is 2 UTF-16 code units -> max 24 copies = 48 UTF-16 units
    expect(emojiTitle).toBe("🏎".repeat(24));

    const boundaryOdd = truncateUtf16Safe("A" + "🚀".repeat(25), 48);
    expect(boundaryOdd.length).toBe(47);
    expect(hasLoneSurrogate(boundaryOdd)).toBe(false);
  });
});

describe("validateManualProjectName", () => {
  it("enforces 1..80 UTF-16 units, trims edges, rejects controls/lone surrogates, and keeps valid punctuation/emoji", () => {
    expect(validateManualProjectName("   ")).toEqual({ ok: false, code: "empty" });
    expect(validateManualProjectName("x".repeat(81))).toEqual({ ok: false, code: "too_long" });
    expect(validateManualProjectName("line1\nline2")).toEqual({ ok: false, code: "invalid_chars" });
    expect(validateManualProjectName("bad\u0000name")).toEqual({ ok: false, code: "invalid_chars" });
    expect(validateManualProjectName("lone\uD800surrogate")).toEqual({ ok: false, code: "invalid_chars" });
    expect(validateManualProjectName("  写实 F1 🏎️ <img> 标题  ")).toEqual({
      ok: true,
      name: "写实 F1 🏎️ <img> 标题",
    });
    expect(validateManualProjectName("x".repeat(80))).toEqual({ ok: true, name: "x".repeat(80) });
  });
});

describe("resolveInstantOriginalPromptStart", () => {
  it("routes F1 racing to three-3d, explicit 2D/3D/Godot accurately, and handles negated dimension/engine cues", () => {
    expect(resolveInstantOriginalPromptStart("帮我做个写实f1赛车游戏")).toMatchObject({
      engineId: "three-3d",
      skeletonId: "blank",
    });
    expect(resolveInstantOriginalPromptStart("不要 2D，做一个 3D 机甲竞速游戏")).toMatchObject({
      engineId: "three-3d",
      skeletonId: "blank",
    });
    expect(resolveInstantOriginalPromptStart("不要 3D，做一个 2D 赛车游戏")).toMatchObject({
      engineId: "phaser-2d",
      skeletonId: "blank",
    });
    expect(resolveInstantOriginalPromptStart("Not 2D, build a 3D racing game")).toMatchObject({
      engineId: "three-3d",
      skeletonId: "blank",
    });
    expect(resolveInstantOriginalPromptStart("不是 3D，做一个像素平台跳跃")).toMatchObject({
      engineId: "phaser-2d",
      skeletonId: "blank",
    });
    expect(resolveInstantOriginalPromptStart("做一个 Godot 4 平台跳跃游戏")).toMatchObject({
      engineId: "godot-4",
      skeletonId: "blank",
    });
    // Explicit template remix stays intact
    expect(resolveInstantOriginalPromptStart("改编 sunlit-cove 模板")).toMatchObject({
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
    });
  });
});
