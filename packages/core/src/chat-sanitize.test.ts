import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { ChatHistoryItem, ProjectMeta, SessionSnapshot } from "@pressmake/protocol";
import {
  SafePrefixStreamBuffer,
  buildCreatorFallbackSummary,
  sanitizeCreatorChatText,
  sanitizeCreatorDisplayText,
  sanitizeLocalPathsForStorage,
  sanitizeSessionSnapshotVisibleText,
  sanitizeStagingPathsInChatText,
  sanitizeVisibleChatItems,
  sanitizeVisibleErrorMessage,
  sanitizeVisibleSummaryLine,
} from "./chat-sanitize.js";
import { LocalLedger } from "./ledger.js";

describe("chat-sanitize — POSIX/Windows/UNC/file://, truncated tails, Creator projection, streaming & legacy DB", () => {
  it("normalizes all staging variants (POSIX, Windows drive, UNC, file:// variants, quotes, URL-encoding, truncated tails) while staying backward compatible", () => {
    const cases: Array<[string, string]> = [
      [
        "已更新 [src/main.ts](file:///private/var/folders/ab/cd/T/pressmake-staging/run-42-abcd/work/src/main.ts#L10-L20)。",
        "已更新 src/main.ts#L10-L20。",
      ],
      [
        "查看 file://localhost/Users/alice/Library/Application%20Support/Press%20Make/candidate-staging/run-7/work/assets/f1%20car.glb。",
        "查看 assets/f1 car.glb。",
      ],
      [
        "查看 file:/C:/Users/Alice/App%20Data/PressMake/candidate-staging/run-9/work/src/race.ts。",
        "查看 src/race.ts。",
      ],
      [
        "查看 file:///C%3A/Users/Alice/PressMake/pressmake-staging/run-11/work/src/config.json。",
        "查看 src/config.json。",
      ],
      [
        String.raw`Windows: "C:\Users\Alice Smith\App Data\PressMake\candidate-staging\run-12\work\src\main.ts"`,
        "Windows: src/main.ts",
      ],
      [
        String.raw`UNC: \\fileserver\share\PressMake\candidate-staging\run-15\work\src\track.ts。`,
        "UNC: src/track.ts。",
      ],
      [
        "UNC file URL: file://fileserver/share/PressMake/pressmake-staging/run-15/work/src/hud.ts。",
        "UNC file URL: src/hud.ts。",
      ],
      [
        "Encoded: file:///private/var/%70ressmake-staging/run-123-a/work/src/main.ts",
        "Encoded: src/main.ts",
      ],
      [
        "Truncated staging tail: file:///Users/alice/Library/Application Support/PressMake/candidate-staging/run-42-abcd12…",
        "Truncated staging tail: ",
      ],
      [
        String.raw`Truncated Win staging: C:\Users\Alice\AppData\Local\PressMake\candidate-staging\run-42`,
        "Truncated Win staging: ",
      ],
      [
        "Truncated POSIX staging: /private/var/folders/ab/cd/T/pressmake-staging/run-42/wo",
        "Truncated POSIX staging: ",
      ],
    ];

    for (const [input, expected] of cases) {
      const actual = sanitizeStagingPathsInChatText(input);
      expect(actual).toBe(expected);
      expect(actual).not.toMatch(/pressmake-staging|candidate-staging|\.pressmake\/staging/i);
    }

    // Preserves external HTTPS links and non-staging relative/similarly-named paths
    const unrelated =
      "Read [docs](https://example.com/pressmake-staging/run-123-a/work/src/main.ts) " +
      "or fixtures/pressmake-staging/run-123-a/work/src/main.ts and /tmp/pressmake-staging/run-123-a/work.md.";
    expect(sanitizeStagingPathsInChatText(unrelated)).toBe(unrelated);
  });

  it("strips ALL non-staging local paths and file:// variants in storage mode while preserving safe HTTPS links and relative refs", () => {
    const raw = [
      "查看 [主入口](file:///Users/alice/Documents/F1Game/src/main.ts#L5) 与 <file:///Users/alice/secret.txt>。",
      "本地 macOS 路径：/Users/alice/Library/Application Support/Press Make/projects/f1/src/main.ts 和 /private/var/folders/xx/yy/T/scratch.log。",
      String.raw`本地 Windows 路径："C:\Users\Alice Smith\Documents\Press Make\src\track.ts" 以及 \\nas01\studio\f1\car.glb。`,
      "截断链接：file:///Users/alice/Documents/f1…",
      "安全外网链接：[参考文档](https://example.com/f1-guide) 与 https://example.com/Users/public/docs。",
    ].join("\n");

    const cleaned = sanitizeLocalPathsForStorage(raw);
    expect(cleaned).not.toMatch(/file:/i);
    expect(cleaned).not.toContain("/Users/alice");
    expect(cleaned).not.toContain("/private/var");
    expect(cleaned).not.toContain("C:\\Users");
    expect(cleaned).not.toContain("\\\\nas01");
    expect(cleaned).toContain("主入口");
    expect(cleaned).toContain("[参考文档](https://example.com/f1-guide)");
    expect(cleaned).toContain("https://example.com/Users/public/docs");
  });

  it("handles two adjacent local paths separated by English connectors without swallowing prose", () => {
    const raw = "Checked /Users/alice/foo.ts and /Users/bob/bar.ts, then tuned steering.";
    const cleaned = sanitizeLocalPathsForStorage(raw);
    expect(cleaned).not.toContain("/Users/alice");
    expect(cleaned).not.toContain("/Users/bob");
    expect(cleaned).toContain("then tuned steering.");
  });

  it("removes encoded and clipped roots, nested staging tokens and private filename segments", () => {
    const encoded = [
      "file%3A%2F%2F%2FUsers%2Falice%2Fprivate-notes.txt",
      "file:%2Ftmp%2Fprivate-notes.txt",
      "%252FUsers%252Falice%252Fprivate-notes.txt",
      "C%3A%5CUsers%5CAlice%5Cprivate-notes.txt",
      "%5C%5Cfileserver%5Cshare%5Cprivate-notes.txt",
      "file:///Users/alice/private%20notes/%E6%",
    ];
    for (const target of [
      ...encoded,
      "file:C:/Users/Alice/private-notes.txt",
      "修好/Users/alice/private-notes.txt",
      "/workspace/builds/private-notes.txt",
      "/tmp/staging/Very Private Screenshot.png",
      "file:///Users/Alice (Personal)/private-notes.txt",
      String.raw`\\fileserver`,
      "candidate-staging/run-secret/work/src/main.ts",
    ]) {
      for (const sanitize of [sanitizeLocalPathsForStorage, sanitizeCreatorChatText]) {
        const result = sanitize(`调整转向，位置：${target}。游戏可以重新开始。`);
        expect(result).not.toMatch(/file:|%2[f5]|private|fileserver|candidate-staging|personal|screenshot/i);
        expect(result).toContain("游戏可以重新开始");
      }
    }
  });

  it("keeps complete HTTPS destinations without retaining a dirty link label or error metadata", () => {
    const url = "https://example.com/guide(section)?promotable=true&file=src/main.ts";
    const reply = `玩法指南：[file:///tmp/private-notes.txt](${url})。`;
    const cleaned = sanitizeCreatorChatText(reply);
    expect(cleaned).toContain(url);
    expect(cleaned).not.toContain("private-notes");
    expect(sanitizeCreatorChatText(url)).toBe(url);
    expect(sanitizeVisibleErrorMessage(`TYPECHECK_ERROR: see ${url}`, "creator")).toContain(url);
  });

  it("projects Creator chat replies into clean player language, stripping relative filenames, code blocks, and internal gate jargon while preserving product names and HTTPS links", () => {
    const leaky = [
      "已更新 [src/main.ts](file:///Users/alice/Library/Application Support/PressMake/candidate-staging/run-99/work/src/main.ts#L12) 和 `src/config.json`。",
      "调用 `pressmake_verify` (`playtest_candidate`) 通过验证：promotable=true, score0to10=9.4, verificationLevel=gameplay_verified。",
      "```ts\nctx.setPhase('cleared', { title: 'Win' });\n```",
      "现在可以在《Sunlit Drift 3D》里用 `WASD` 或方向键漂移过弯，按 `Space` 开启氮气加速，体验完整 3 圈竞速。",
      "更多玩法说明见 [赛道指南](https://example.com/sunlit-drift/guide)。",
    ].join("\n");

    const projected = sanitizeCreatorChatText(leaky);
    expect(projected).not.toMatch(/file:/i);
    expect(projected).not.toContain("candidate-staging");
    expect(projected).not.toContain("/Users/alice");
    expect(projected).not.toContain("src/main.ts");
    expect(projected).not.toContain("src/config.json");
    expect(projected).not.toContain("pressmake_verify");
    expect(projected).not.toContain("playtest_candidate");
    expect(projected).not.toContain("promotable");
    expect(projected).not.toContain("score0to10");
    expect(projected).not.toContain("gameplay_verified");
    expect(projected).not.toContain("ctx.setPhase");
    expect(projected).not.toContain("```");
    expect(projected).toContain("Sunlit Drift 3D");
    expect(projected).toContain("WASD");
    expect(projected).toContain("Space");
    expect(projected).toContain("[赛道指南](https://example.com/sunlit-drift/guide)");
  });

  it("falls back to truthful structured natural-language sentences when raw text is pure engineering dump, and NEVER falsely claims gameplay verified", () => {
    const pureEngineering =
      "Updated [src/main.ts](file:///Users/alice/candidate-staging/run-1/work/src/main.ts) and `design-constraints.json` via `playtest_candidate` (promotable=true, score0to10=8.5).";

    const unverifiedSettled = sanitizeCreatorChatText(pureEngineering, {
      fallbackFacts: {
        outcome: "settled",
        projectName: "极速弯道",
        gameplayVerified: false,
        language: "zh",
      },
    });
    expect(unverifiedSettled).toContain("极速弯道");
    expect(unverifiedSettled).not.toContain("已通过");
    expect(unverifiedSettled).not.toMatch(/src\/main\.ts|playtest_candidate|promotable|score0to10|file:/i);

    const cancelled = buildCreatorFallbackSummary({
      outcome: "cancelled",
      projectName: "极速弯道",
      language: "zh",
    });
    expect(cancelled).toContain("已取消");
    expect(cancelled).not.toContain("验证");

    const failed = buildCreatorFallbackSummary({
      outcome: "failed",
      projectName: "Apex F1",
      knownIssue: "ENOENT at /Users/alice/candidate-staging/run-1/work/src/main.ts",
      language: "en",
    });
    expect(failed).toContain("Apex F1");
    expect(failed).not.toContain("/Users/alice");
    expect(failed).not.toContain("candidate-staging");
    expect(failed).not.toContain("src/main.ts");
    expect(failed).not.toContain("passed");
  });

  it("sanitizes BEFORE truncating at both 140-char summary and 1,200-char ACP boundaries", () => {
    const prefix = "已完成三圈竞速玩法调整。".repeat(98); // ~1,176 chars
    const longPath =
      "file:///Users/alice/Library/Application Support/PressMake/candidate-staging/run-42-abcdef12/work/src/main.ts";
    const full = `${prefix} ${longPath} 赛道手感已优化。`;
    expect(prefix.length).toBeGreaterThan(1150);
    expect(prefix.length).toBeLessThan(1200);

    // Sanitize FIRST, then slice to 1200 (like acp-session.ts)
    const sanitizedBeforeSlice = sanitizeLocalPathsForStorage(full).slice(0, 1200);
    expect(sanitizedBeforeSlice).not.toMatch(/file:/i);
    expect(sanitizedBeforeSlice).not.toContain("candidate-staging");
    expect(sanitizedBeforeSlice).not.toContain("/Users/alice");

    // Even if an upstream system ALREADY truncated mid-path at 1,200 chars, sanitizer strips the broken tail!
    const preTruncated = full.slice(0, 1200);
    expect(preTruncated).toContain("file:///Users/alice");
    const cleanedAfterPreTrunc = sanitizeLocalPathsForStorage(preTruncated);
    expect(cleanedAfterPreTrunc).not.toMatch(/file:/i);
    expect(cleanedAfterPreTrunc).not.toContain("/Users/alice");
    expect(cleanedAfterPreTrunc).not.toContain("candidate-staging");

    const summary = sanitizeVisibleSummaryLine(
      `[主入口](${longPath}) 极速弯道已可玩，支持方向键转向和空格氮气加速。`,
      40,
      "creator",
    );
    expect(summary.length).toBeLessThanOrEqual(40);
    expect(summary).not.toMatch(/file:|candidate-staging|\/Users|src\/main\.ts/i);
    expect(summary).toContain("主入口");
  });

  it("streams EVERY single possible 2-way split and 1-char split through SafePrefixStreamBuffer with ZERO leaky frames", () => {
    const samples = [
      "更新了 [主入口](file:///Users/alice/Library/Application Support/PressMake/candidate-staging/run-42/work/src/main.ts#L10) 完成。",
      "检查 /private/var/folders/ab/cd/T/pressmake-staging/run-99/work/src/race.ts 后已调整速度。",
      String.raw`Windows 路径 C:\Users\Alice Smith\AppData\Local\PressMake\candidate-staging\run-7\work\src\car.ts 已同步。`,
      String.raw`UNC 路径 \\fileserver\share\PressMake\candidate-staging\run-7\work\src\car.ts 已同步。`,
      "可查看安全文档 [文档](https://example.com/docs) 与 <file:///Users/alice/secret.txt>。",
      "可查看 https://example.com/docs(pad)?input=touch，路径是 file%3A%2F%2F%2FUsers%2Falice%2Fcandidate-staging%2Frun-7%2Fwor。",
    ];
    const forbiddenRe = /file:|candidate-staging|pressmake-staging|\/Users\/alice|\/private\/var|C:\\Users|\\\\fileserver/i;

    for (const sample of samples) {
      // 1. Character-by-character streaming (worst-case split at EVERY character boundary!)
      for (const mode of ["storage", "creator"] as const) {
        const gate = new SafePrefixStreamBuffer(mode);
        const emittedFrames: string[] = [];
        let cumulative = "";
        for (const ch of sample) {
          const piece = gate.push(ch);
          if (piece) {
            emittedFrames.push(piece);
            cumulative += piece;
            expect(piece).not.toMatch(forbiddenRe);
            expect(cumulative).not.toMatch(forbiddenRe);
          }
        }
        const tail = gate.flush();
        if (tail) {
          emittedFrames.push(tail);
          cumulative += tail;
        }
        expect(cumulative).not.toMatch(forbiddenRe);
        // Second flush is idempotent no-op
        expect(gate.flush()).toBe("");
        if (sample.includes("https://example.com/docs")) {
          expect(cumulative).toContain(sample.includes("?input=")
            ? "https://example.com/docs(pad)?input=touch"
            : "https://example.com/docs");
        }
      }

      // 2. Every possible 2-chunk split index i = 1..sample.length - 1
      for (let split = 1; split < sample.length; split += 1) {
        const gate = new SafePrefixStreamBuffer("storage");
        const p1 = gate.push(sample.slice(0, split));
        const p2 = gate.push(sample.slice(split));
        const p3 = gate.flush();
        const combined = p1 + p2 + p3;
        expect(p1).not.toMatch(forbiddenRe);
        expect(p2).not.toMatch(forbiddenRe);
        expect(p3).not.toMatch(forbiddenRe);
        expect(combined).not.toMatch(forbiddenRe);
      }
    }

    // 3. Discard on cancel NEVER flushes pending half-path fragments
    const cancelGate = new SafePrefixStreamBuffer("storage");
    const beforeCancel = cancelGate.push("正在保存 file:///Users/alice/candidate-staging/run-42");
    expect(beforeCancel).not.toMatch(forbiddenRe);
    cancelGate.discard();
    expect(cancelGate.push("/work/src/main.ts")).toBe("");
    expect(cancelGate.flush()).toBe("");

    // 4. Incremental safe-prefix streaming mode emits clean chunks live while still guaranteeing ZERO leaky frames on every 1-char & 2-way split
    const liveClean = new SafePrefixStreamBuffer("creator", { streamSafePrefixes: true });
    expect(liveClean.push("# 首帧镜头")).toBe("# 首帧镜头");
    expect(liveClean.push("\n像素微缩网球场")).toBe("\n像素微缩网球场");
    expect(liveClean.flush()).toBe("");

    for (const sample of samples) {
      for (const mode of ["storage", "creator"] as const) {
        const liveGate = new SafePrefixStreamBuffer(mode, { streamSafePrefixes: true });
        let cumulative = "";
        for (const ch of sample) {
          const piece = liveGate.push(ch);
          if (piece) {
            cumulative += piece;
            expect(piece).not.toMatch(forbiddenRe);
            expect(cumulative).not.toMatch(forbiddenRe);
          }
        }
        cumulative += liveGate.flush();
        expect(cumulative).not.toMatch(forbiddenRe);
      }
      for (let split = 1; split < sample.length; split += 1) {
        const liveGate = new SafePrefixStreamBuffer("creator", { streamSafePrefixes: true });
        const p1 = liveGate.push(sample.slice(0, split));
        const p2 = liveGate.push(sample.slice(split));
        const p3 = liveGate.flush();
        expect(p1).not.toMatch(forbiddenRe);
        expect(p2).not.toMatch(forbiddenRe);
        expect(p3).not.toMatch(forbiddenRe);
        expect(p1 + p2 + p3).not.toMatch(forbiddenRe);
      }
    }
  });

  it("keeps split credential fields, internal tokens and Unicode-adjacent paths out of live display", () => {
    const cases = [
      { privateText: "file:///tmp/pm-private-note.txt", forbidden: /file:|pm-private-note/i },
      { privateText: "file%3A%2F%2F%2Ftmp%2Fpm-private-note.txt", forbidden: /file%|pm-private-note/i },
      { privateText: "/tmp/candidate-staging/run-fixture/work/src/main.ts", forbidden: /\/tmp|candidate-staging/i },
      { privateText: String.raw`C:\Studio\pm-private-note.txt`, forbidden: /C:|pm-private-note/i },
      { privateText: String.raw`\\fixture-server\share\pm-private-note.txt`, forbidden: /fixture-server|pm-private-note/i },
      { privateText: "key \n = fixture-value", forbidden: /fixture-value/i },
      { privateText: "x-api-key \t : fixture-value", forbidden: /fixture-value/i },
      { privateText: "Bearer\n fixture-value", forbidden: /fixture-value/i },
      { privateText: "sk-fixture_1234567890", forbidden: /fixture_1234567890/i },
      { privateText: "action \n = fixture_internal_value", forbidden: /fixture_internal_value/i },
      { privateText: "TYPECHECK_ERROR", forbidden: /TYPECHECK_ERROR/i },
      { privateText: "#btn-restart", forbidden: /#btn-restart/i },
    ];
    for (const { privateText, forbidden } of cases) {
      const prefix = "镜头🎮";
      const sample = `${prefix}${privateText} 。玩法提示`;
      const inputs = [sample.split(""), [...sample]];
      for (let i = 1; i < sample.length; i++) inputs.push([sample.slice(0, i), sample.slice(i)]);
      for (const mode of ["storage", "creator"] as const) {
        for (const chunks of inputs) {
          const gate = new SafePrefixStreamBuffer(mode, { streamSafePrefixes: true });
          let visible = "";
          for (const chunk of chunks) {
            visible += gate.push(chunk);
            expect(prefix.startsWith(visible), privateText).toBe(true);
            expect(visible, privateText).not.toMatch(/[\uD800-\uDBFF]$/);
          }
          visible += gate.flush();
          expect(visible, privateText).not.toMatch(forbidden);
          expect(visible).toContain("玩法提示");
        }
      }
    }

    const contract = "用 `ContactBus` 和 AudioDirector 处理接触。TYPECHECK_ERROR，key = fixture-value";
    expect(sanitizeCreatorDisplayText(contract, true)).toContain("`ContactBus` 和 AudioDirector");
    expect(sanitizeCreatorDisplayText(contract, true)).not.toMatch(/TYPECHECK_ERROR|fixture-value/);
    expect(sanitizeCreatorChatText(contract)).not.toMatch(/ContactBus|AudioDirector|TYPECHECK_ERROR|fixture-value/);
    const planLinks = "参考 https://example.com/guide?input=touch " +
      "https://example.com/preview?target=file%3A%2F%2F%2Ftmp%2Fprivate.txt " +
      "https://example.com/preview?api%5Fkey=fixture-value https://example.com/TYPECHECK_ERROR";
    expect(sanitizeCreatorDisplayText(planLinks, true)).toContain("https://example.com/guide?input=touch");
    expect(sanitizeCreatorDisplayText(planLinks, true)).not.toMatch(/private\.txt|fixture-value|TYPECHECK_ERROR/);
  });

  it("preserves user messages verbatim and keeps Pi/ACP snapshot recovery semantics intact while cleaning assistant text", () => {
    const userText = "请把 /Users/alice/my-reference.png 和 file:///C:/Users/me/idea.txt 的配色风格做进赛车里";
    const items: ChatHistoryItem[] = [
      { id: "u1", role: "user", text: userText, timestamp: "2026-12-09T00:00:00.000Z", adapterKind: "acp-cli" },
      {
        id: "a1",
        role: "assistant",
        text: "已按参考风格更新，详情见 [main](file:///Users/alice/candidate-staging/run-1/work/src/main.ts) 和 /Users/alice/secret.log。",
        toolSummary: "执行了 2 次工具调用（/private/var/folders/x/pressmake-staging/run-1/work/src/main.ts）",
        timestamp: "2026-12-09T00:00:01.000Z",
        adapterKind: "acp-cli",
      },
    ];
    const cleanedItems = sanitizeVisibleChatItems(items, "storage");
    expect(cleanedItems[0]!.text).toBe(userText); // User input NEVER altered!
    expect(cleanedItems[1]!.text).not.toMatch(/file:|candidate-staging|\/Users\/alice/i);
    expect(cleanedItems[1]!.toolSummary).not.toContain("/private/var");

    // ACP snapshot: preserves cliSessionId, activeLeafId, agentId, revision, user entry; cleans assistant transcript
    const acpSnap: SessionSnapshot = {
      formatVersion: 1,
      adapterKind: "acp-cli",
      provider: "antigravity",
      modelId: "gemini-4-neon",
      restoreCapability: "full",
      cliSessionId: "remote-acp-sess-42",
      activeLeafId: "remote-acp-sess-42",
      payloadJson: JSON.stringify({
        agentId: "antigravity",
        revision: 3,
        transcript: [
          { role: "user", text: userText, at: "2026-12-09T00:00:00.000Z" },
          {
            role: "assistant",
            text: "已修改 file:///Users/alice/candidate-staging/run-42/work/src/main.ts 并调用 playtest_candidate (promotable=true)。",
            at: "2026-12-09T00:00:01.000Z",
          },
        ],
      }),
      savedAt: "2026-12-09T00:00:02.000Z",
    };
    const cleanedAcp = sanitizeSessionSnapshotVisibleText(acpSnap, "creator");
    expect(cleanedAcp.adapterKind).toBe("acp-cli");
    if (cleanedAcp.adapterKind !== "acp-cli") throw new Error("expected acp-cli");
    expect(cleanedAcp.cliSessionId).toBe("remote-acp-sess-42");
    expect(cleanedAcp.activeLeafId).toBe("remote-acp-sess-42");
    const parsedAcp = JSON.parse(cleanedAcp.payloadJson) as {
      agentId: string;
      revision: number;
      transcript: Array<{ role: string; text: string }>;
    };
    expect(parsedAcp.agentId).toBe("antigravity");
    expect(parsedAcp.revision).toBe(3);
    expect(parsedAcp.transcript[0]!.text).toBe(userText);
    expect(parsedAcp.transcript[1]!.text).not.toMatch(/file:|candidate-staging|\/Users\/alice|playtest_candidate|promotable/i);

    // Pi SDK snapshot: preserves toolCall payload & activeLeafId & user prompt, cleans assistant text block
    const piSnap: SessionSnapshot = {
      formatVersion: 1,
      adapterKind: "pi-sdk",
      provider: "openai",
      modelId: "gpt-5",
      headerJson: JSON.stringify({ id: "pi-sess-1", cwd: "/Users/alice/candidate-staging/run-1/work" }),
      entriesJson: JSON.stringify([
        { id: "u1", parentId: null, timestamp: "2026-12-09T00:00:00.000Z", type: "message", message: { role: "user", content: userText } },
        {
          id: "a1",
          parentId: "u1",
          timestamp: "2026-12-09T00:00:01.000Z",
          type: "message",
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", id: "tc-1", name: "edit", arguments: { path: "src/main.ts", oldText: "foo", newText: "bar" } },
              { type: "text", text: "更新了 file:///Users/alice/candidate-staging/run-1/work/src/main.ts，赛车手感更稳。" },
            ],
          },
        },
      ]),
      activeLeafId: "a1",
      savedAt: "2026-12-09T00:00:02.000Z",
    };
    const cleanedPi = sanitizeSessionSnapshotVisibleText(piSnap, "creator");
    if (cleanedPi.adapterKind !== "pi-sdk") throw new Error("expected pi-sdk");
    expect(cleanedPi.activeLeafId).toBe("a1");
    expect(cleanedPi.headerJson).toBe(piSnap.headerJson); // Opaque native header untouched!
    const piEntries = JSON.parse(cleanedPi.entriesJson) as Array<{
      id: string;
      message: { role: string; content: unknown };
    }>;
    expect(piEntries[0]!.message.content).toBe(userText);
    const assistantBlocks = piEntries[1]!.message.content as Array<{ type: string; arguments?: unknown; text?: string }>;
    // Tool call payload strictly preserved!
    expect(assistantBlocks[0]).toEqual({
      type: "toolCall",
      id: "tc-1",
      name: "edit",
      arguments: { path: "src/main.ts", oldText: "foo", newText: "bar" },
    });
    expect(assistantBlocks[1]!.text).not.toMatch(/file:|candidate-staging|\/Users\/alice|src\/main\.ts/i);
    expect(assistantBlocks[1]!.text).toContain("赛车手感更稳");
  });

  it("cleans legacy dirty SQLite ledger rows via idempotent migration AND read-back protection while preserving revision/CAS/entry chains", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pm-legacy-chat-sanitize-"));
    const dbPath = path.join(dir, "ledger.sqlite");
    const meta: ProjectMeta = {
      projectId: "proj-legacy-1",
      name: "Legacy F1",
      engineId: "three-3d",
      skeletonId: "blank",
      servingProfile: "standard-static",
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    try {
      // Create DB with initial schema, then simulate pre-fix dirty persisted rows directly in SQLite
      const first = new LocalLedger(dbPath);
      first.createProject(meta);
      first.close();

      const raw = new DatabaseSync(dbPath);
      try {
        // Delete migration marker to simulate upgrading an existing pre-fix database
        raw.exec(`DELETE FROM ledger_meta WHERE key = 'chat_sanitize_v2'`);
        const dirtyBaseline: SessionSnapshot = {
          formatVersion: 1,
          adapterKind: "acp-cli",
          provider: "antigravity",
          modelId: "gemini-4-neon",
          restoreCapability: "full",
          cliSessionId: "legacy-cli-1",
          activeLeafId: "legacy-cli-1",
          payloadJson: JSON.stringify({
            agentId: "antigravity",
            revision: 0,
            transcript: [
              { role: "user", text: "请保留我写的 /Users/me/ref.png" },
              {
                role: "assistant",
                text: "旧回复含 file:///Users/alice/Library/Application Support/PressMake/candidate-staging/run-5/work/src/main.ts 和 /Users/alice/private.txt。",
              },
            ],
          }),
          savedAt: "2026-12-01T00:00:01.000Z",
        };
        raw
          .prepare(`UPDATE projects SET baseline_session_json = ? WHERE project_id = ?`)
          .run(JSON.stringify(dirtyBaseline), meta.projectId);

        const dirtyItems: ChatHistoryItem[] = [
          { id: "u1", role: "user", text: "请保留我写的 /Users/me/ref.png", adapterKind: "acp-cli" },
          {
            id: "a1",
            role: "assistant",
            text: "历史消息：查看 file:///Users/alice/secret.ts 与 C:\\Users\\Bob\\AppData\\Local\\PressMake\\candidate-staging\\run-3\\work\\src\\main.ts。",
            adapterKind: "acp-cli",
          },
        ];
        const ins = raw
          .prepare(`INSERT INTO visible_chat_entries (previous_entry_id, items_json) VALUES (NULL, ?)`)
          .run(JSON.stringify(dirtyItems));
        const entryId = Number(ins.lastInsertRowid);
        raw
          .prepare(`INSERT INTO visible_chat_heads (project_id, revision, entry_id) VALUES (?, -1, ?)`)
          .run(meta.projectId, entryId);
      } finally {
        raw.close();
      }

      // Reopen LocalLedger -> migration runs idempotently and cleans persisted rows in place
      const reopened = new LocalLedger(dbPath);
      try {
        const visible = reopened.getVisibleChat(meta.projectId);
        expect(visible).toHaveLength(2);
        expect(visible![0]!.text).toBe("请保留我写的 /Users/me/ref.png");
        expect(visible![1]!.text).not.toMatch(/file:|\/Users\/alice|C:\\Users\\Bob|candidate-staging/i);

        const sync = reopened.getProjectSyncState(meta.projectId);
        expect(sync?.baselineSessionSnapshot?.adapterKind).toBe("acp-cli");
        if (sync?.baselineSessionSnapshot?.adapterKind === "acp-cli") {
          expect(sync.baselineSessionSnapshot.cliSessionId).toBe("legacy-cli-1");
          expect(sync.baselineSessionSnapshot.payloadJson).not.toMatch(/file:|\/Users\/alice|candidate-staging/i);
          expect(sync.baselineSessionSnapshot.payloadJson).toContain("请保留我写的 /Users/me/ref.png");
        }
      } finally {
        reopened.close();
      }

      // Even if dirty data is injected AFTER migration marker exists, read-back STILL protects!
      const rawAfter = new DatabaseSync(dbPath);
      try {
        const dirtyAfter: ChatHistoryItem[] = [
          { id: "a2", role: "assistant", text: "晚到脏数据 file:///Users/alice/leak.ts", adapterKind: "acp-cli" },
        ];
        rawAfter
          .prepare(`UPDATE visible_chat_entries SET items_json = ?`)
          .run(JSON.stringify(dirtyAfter));
      } finally {
        rawAfter.close();
      }

      const third = new LocalLedger(dbPath);
      try {
        const visibleAfter = third.getVisibleChat(meta.projectId);
        expect(visibleAfter?.[0]?.text).not.toMatch(/file:|\/Users\/alice/i);
      } finally {
        third.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sanitizes visible error messages while keeping clean HTTP/domain errors intact", () => {
    expect(sanitizeVisibleErrorMessage("HTTP 503 unavailable", "creator")).toBe("HTTP 503 unavailable");
    expect(sanitizeVisibleErrorMessage("Inspected the resumed brief", "creator")).toBe("Inspected the resumed brief");
    const dirtyErr =
      "Failed reading /Users/alice/Library/Application Support/PressMake/candidate-staging/run-8/work/src/main.ts during playtest_candidate";
    const cleaned = sanitizeVisibleErrorMessage(dirtyErr, "creator");
    expect(cleaned).not.toMatch(/\/Users\/alice|candidate-staging|src\/main\.ts|playtest_candidate/i);
  });
});
