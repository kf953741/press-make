import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AiRequestErrorDiagnosis,
  ChatHistoryItem,
  ExecutionPlanProposal,
  FailedPlaytestDiagnosis,
  InterruptedTurnSummary,
  TurnQuestionnaire,
} from "@pressmake/protocol";
import { createWorkbenchI18n } from "./i18n.js";
import {
  projectSafeStreamingText,
  renderSafeMarkdown,
  sanitizeLocalPathsForDisplay,
} from "./markdown.js";
import { createWorkbenchState } from "./state.js";
import { createStreamView } from "./stream-view.js";
import type { StudioProjectSnapshot } from "./types.js";
import {
  WELCOME_ORIGINAL_DRAFT_TTL_MS,
  upsertInstantOriginalDraft,
  writeWelcomeOriginalDraft,
} from "./welcome-original.js";

class FakeClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]) {
    for (const token of tokens) {
      if (token) this.set.add(token);
    }
  }
  remove(...tokens: string[]) {
    for (const token of tokens) this.set.delete(token);
  }
  toggle(token: string, force?: boolean) {
    const next = force ?? !this.set.has(token);
    if (next) this.set.add(token);
    else this.set.delete(token);
    return next;
  }
  contains(token: string) {
    return this.set.has(token);
  }
}

class FakeNode {
  tagName: string;
  id: string;
  private _className = "";
  classList = new FakeClassList();
  private _textContent = "";
  value = "";
  title = "";
  type = "";
  src = "";
  alt = "";
  hidden = false;
  open = false;
  disabled = false;
  scrollTop = 0;
  scrollHeight = 400;
  clientHeight = 400;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  children: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(tagName = "div", id = "") {
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  get className(): string {
    return this._className;
  }
  set className(val: string) {
    this._className = val;
    this.classList = new FakeClassList();
    for (const token of val.split(/\s+/)) {
      if (token) this.classList.add(token);
    }
  }

  get childElementCount(): number {
    return this.children.filter((child) => child.tagName !== "#TEXT").length;
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((child) => child.textContent).join("");
  }
  set textContent(val: string) {
    this.children = [];
    this._textContent = val;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.appendChild(node);
  }
  prepend(...nodes: FakeNode[]): void {
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const node = nodes[i]!;
      if (node.parentElement) node.remove();
      node.parentElement = this;
      this.children.unshift(node);
    }
  }
  replaceChildren(...nodes: FakeNode[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this._textContent = "";
    this.append(...nodes);
  }
  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  click(): void {
    const list = this.listeners.get("click") ?? [];
    for (const fn of [...list]) fn({ type: "click" });
  }
  focus(): void {}
  setSelectionRange(_start: number, _end: number): void {}

  private matchesSimpleSelector(selector: string): boolean {
    const trimmed = selector.trim();
    if (!trimmed) return false;
    const dotParts = trimmed.split(".");
    const head = dotParts[0] ?? "";
    const classes = dotParts.slice(1).filter(Boolean);
    if (head.startsWith("#")) {
      if (this.id !== head.slice(1)) return false;
    } else if (head) {
      if (this.tagName.toLowerCase() !== head.toLowerCase()) return false;
    }
    for (const cls of classes) {
      if (!this.classList.contains(cls)) return false;
    }
    return true;
  }

  querySelectorAll(selector: string): FakeNode[] {
    const parts = selector.trim().split(/\s+/);
    const out: FakeNode[] = [];
    const walk = (node: FakeNode, ancestors: FakeNode[]) => {
      for (const child of node.children) {
        const last = parts[parts.length - 1]!;
        if (child.matchesSimpleSelector(last)) {
          let ok = true;
          if (parts.length > 1) {
            let ancIdx = ancestors.length - 1;
            for (let p = parts.length - 2; p >= 0; p -= 1) {
              let found = false;
              while (ancIdx >= 0) {
                if (ancestors[ancIdx]!.matchesSimpleSelector(parts[p]!)) {
                  found = true;
                  ancIdx -= 1;
                  break;
                }
                ancIdx -= 1;
              }
              if (!found) {
                ok = false;
                break;
              }
            }
          }
          if (ok) out.push(child);
        }
        walk(child, [...ancestors, child]);
      }
    };
    walk(this, []);
    return out;
  }

  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function makeSnapshot(opts: {
  projectId: string;
  projectSessionId: string;
  name?: string;
  workspaceDir?: string;
  previewRev?: number | null;
  casVersion?: number;
  revisions?: Array<{ revision: number; parentRevision: number | null; summary: string }>;
}): StudioProjectSnapshot {
  return {
    projectSessionId: opts.projectSessionId,
    workspaceDir: opts.workspaceDir ?? `/tmp/${opts.projectId}`,
    project: {
      projectId: opts.projectId,
      name: opts.name ?? opts.projectId,
      engineId: "three-3d",
      skeletonId: "blank",
      servingProfile: "standard-static",
      createdAt: "2026-12-09T00:00:00.000Z",
    },
    pointers: {
      projectId: opts.projectId,
      previewRev: opts.previewRev === undefined ? 1 : opts.previewRev,
      casVersion: opts.casVersion ?? 2,
      workerEpoch: 1,
      publishedRev: null,
      publishedDigestLabel: null,
      updatedAt: "2026-12-09T00:00:00.000Z",
    },
    syncState: {
      projectId: opts.projectId,
      syncedCasVersion: opts.casVersion ?? 2,
      activeAttemptId: null,
      updatedAt: "2026-12-09T00:00:00.000Z",
    },
    bootstrapState: "ready",
    busyByOtherProcess: false,
    needsRepair: false,
    activeTurn: null,
    revisions: (opts.revisions ?? []).map((rev) => ({
      ...rev,
      sourceRev: String(rev.revision).repeat(64),
      createdAt: "2026-12-09T00:00:00.000Z",
    })),
    config: null,
    assetsManifest: null,
    preview: null,
  } as unknown as StudioProjectSnapshot;
}

const FORBIDDEN_LOCAL_PATH_RE =
  /file:(?:\/\/?|[^\s]|$)|file%3a|\/Users\/|\/tmp\/|\/private\/var\/folders|\.pressmake-runtime|\.pressmake\/(?:cas\/)?staging|candidate-staging|pressmake-staging|C:\\|D:\/|\\\\fileserver|\/\/fileserver|Application Support|Alice Smith|%2FUsers|%2Ftmp|%5CUsers|C%3A%5C|%LOCALAPPDATA%/i;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Lane F — Workbench browser-safe local-path sanitization & streaming safety net", () => {
  beforeEach(() => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (text: string) => {
        const n = new FakeNode("#text");
        n.textContent = text;
        return n;
      },
      createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
    });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("strips file:// URLs, POSIX/staging paths, Windows drive/UNC paths, URL-encoded paths, and truncated tails while preserving https:// and project-relative references", () => {
    const cases: Array<{ input: string; expectContains?: string[]; expectNotContains?: string[] }> = [
      {
        input: "已优化 [赛道转向手感](file:///Users/alice/Library/Application Support/Press Make/candidate-staging/run-42/work/src/main.ts#L10-L35)，请试玩！",
        expectContains: ["已优化", "赛道转向手感", "请试玩"],
      },
      {
        input: "详见 [file:///Users/alice/main.ts](file:///Users/alice/main.ts) 与 <file://localhost/tmp/pressmake-staging/run-9/work/src/track.ts>。",
        expectContains: ["详见"],
      },
      {
        input: "查看 [Windows构建](file:///C:/Users/Alice%20Smith/AppData/Local/PressMake/src/main.ts) 及 [目录](<file:///Users/alice/My Game (v2)/src/main.ts>)",
        expectContains: ["Windows构建", "目录"],
      },
      {
        input: "临时文件 /Users/alice/Library/Application Support/Press Make/projects/f1/src/main.ts 和 /tmp/pressmake-staging/run-1/work/src/hud.ts 已完成",
        expectContains: ["临时文件", "已完成"],
      },
      {
        input: "已检查/Users/alice/game/src/main.ts并更新，同时清理 .pressmake-runtime/candidate-staging/run-42/work/src/main.ts 和 .pressmake/cas/staging/build-9/work/src/car.ts。",
        expectContains: ["已检查", "并更新", "同时清理"],
      },
      {
        input: String.raw`Windows 路径 C:\Users\Alice Smith\AppData\Local\PressMake\candidate-staging\run-42\work\src\config.json 与 C:\Program Files (x86)\Press Make\app.asar 与 \\fileserver\share\PressMake\work\src\track.ts 已处理`,
        expectContains: ["Windows 路径", "已处理"],
      },
      {
        input: "UNC //fileserver/share/PressMake/src/track.ts 与 %LOCALAPPDATA%\\PressMake\\candidate-staging\\run-1\\work\\src\\main.ts 已同步",
        expectContains: ["UNC", "已同步"],
      },
      {
        input: "编码路径 file%3A%2F%2F%2FUsers%2Falice%2Fgame%2Fmain.ts 和 %2Ftmp%2Fprivate-fragment.ts 和 C%3A%5CUsers%5CAlice%5Cmain.ts",
        expectContains: ["编码路径"],
      },
      {
        input: "截断测试 file:///Users/al... 以及 /Users/alice/Library/Application Supp... 以及 C:\\Users\\Al… 以及 \\\\fileserver\\sha... 以及 .pressmake-runtime/candidate-st...",
        expectContains: ["截断测试"],
      },
      {
        input: "未闭合链接 [漂移物理](file:///Users/alice/Library/Application Support/Press Make/candidate-st",
        expectContains: ["未闭合链接", "漂移物理"],
      },
      {
        input: "粗体路径 **/Users/alice/game/src/main.ts** 以及 **已更新 /Users/alice/game/src/main.ts** 应保留粗体",
        expectContains: ["粗体路径", "**已更新**", "应保留粗体"],
      },
      {
        input: "未闭合尖括号 <file:///Users/alice/Library/Application 与未闭合反引号 `/Users/alice/Library/Application",
        expectContains: ["未闭合尖括号"],
      },
      {
        input: "已完成 **曲线石墙** 与 `src/config.json` 调优，查看 [设计文档](https://example.com/docs) 与 [F1 规则](https://en.wikipedia.org/wiki/Formula_One_(disambiguation)) 以及 https://example.com/Users/guide?path=/tmp/demo#L1",
        expectContains: [
          "src/config.json",
          "[设计文档](https://example.com/docs)",
          "[F1 规则](https://en.wikipedia.org/wiki/Formula_One_(disambiguation))",
          "https://example.com/Users/guide?path=/tmp/demo#L1",
        ],
      },
      {
        input: "低角度 3/4 镜头，12/12 passed，支持 PC/Mac/Linux，按键 W/A/S/D，已中断/取消，已修改/取消/重做，进度 100%，Check the file: steering feels great.",
        expectContains: [
          "3/4",
          "12/12 passed",
          "PC/Mac/Linux",
          "W/A/S/D",
          "已中断/取消",
          "已修改/取消/重做",
          "100%",
          "Check the file: steering feels great.",
        ],
      },
    ];

    for (const tc of cases) {
      const cleaned = sanitizeLocalPathsForDisplay(tc.input);
      // Skip the explicit https:// URL query param in the legitimate-URL test when checking FORBIDDEN_LOCAL_PATH_RE
      const withoutSafeUrls = cleaned.replace(/https?:\/\/\S+/gi, "");
      expect(withoutSafeUrls, `leaked local path for input: ${tc.input}`).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);
      for (const expected of tc.expectContains ?? []) {
        expect(cleaned).toContain(expected);
      }
    }
  });

  it("never flashes any local path across EVERY single character split boundary in projectSafeStreamingText", () => {
    const leakyPayloads = [
      "已优化 [赛道转向](file:///Users/alice/Library/Application Support/Press Make/candidate-staging/run-42/work/src/main.ts#L10-L35)，请试玩！",
      "已更新 /Users/alice/Library/Application Support/Press Make/game.ts 并提升手感。",
      "查看/Users/alice/Documents/f1/src/main.ts已完成！",
      "检查 .pressmake-runtime/candidate-staging/run-42/work/src/main.ts 完成。",
      String.raw`请查看 C:\Users\Alice Smith\AppData\Local\PressMake\candidate-staging\run-42\work\src\config.json，已保存。`,
      String.raw`查看C:\Users\Alice\game\main.ts完成`,
      String.raw`同步 \\fileserver\share\PressMake\pressmake-staging\run-42\work\src\track.ts 完毕`,
      "自动链接 <file:///Users/alice/Library/Application Support/Press Make/src/main.ts> 已清理。",
      "引用 `/Users/alice/Library/Application Support/Press Make/src/main.ts` 已处理。",
      "编码 file%3A%2F%2F%2FUsers%2Falice%2Fgame%2Fmain.ts 和 %2Ftmp%2Fprivate-fragment.ts 和 C%3A%5CUsers%5CAlice%5Cmain.ts 完成。",
      "环境变量 %LOCALAPPDATA%\\PressMake\\candidate-staging\\run-1\\work\\src\\main.ts 完成。",
      "粗体 **/Users/alice/Library/Application Support/Press Make/main.ts** 与 **已修复 C:\\Users\\Alice\\car.ts** 完成。",
      "混合 [参考文档](https://example.com/docs) 与 [秘密](file:///private/var/folders/ab/cd/T/candidate-staging/run-1/work/src/main.ts) 和 https://example.com/Users/guide 结束。",
    ];

    for (const payload of leakyPayloads) {
      for (let k = 0; k <= payload.length; k += 1) {
        const projected = projectSafeStreamingText(payload.slice(0, k));
        const withoutSafeUrls = projected.replace(/https?:\/\/\S+/gi, "");
        expect(withoutSafeUrls, `flash at split k=${k} of "${payload}" -> "${projected}"`).not.toMatch(
          FORBIDDEN_LOCAL_PATH_RE,
        );
      }
      // Once complete with a trailing space/newline, safe prose & HTTPS links are present
      const finalProjected = projectSafeStreamingText(`${payload}\n`);
      const finalWithoutSafeUrls = finalProjected.replace(/https?:\/\/\S+/gi, "");
      expect(finalWithoutSafeUrls).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);
      if (payload.includes("https://example.com/docs")) {
        expect(finalProjected).toContain("https://example.com/docs");
        expect(finalProjected).toContain("https://example.com/Users/guide");
      }
    }

    // Benign incremental streaming emits immediately without unnecessary holds
    expect(projectSafeStreamingText("First delta ")).toBe("First delta ");
    expect(projectSafeStreamingText("First delta second delta")).toBe("First delta second delta");
    expect(projectSafeStreamingText("First delta second delta" + "\nAnother line".repeat(4))).toBe(
      "First delta second delta" + "\nAnother line".repeat(4),
    );
  });

  it("holds every fragment of a space-containing, Unicode, truncated, or encoded path", () => {
    const paths = [
      "/tmp/Press and Make/a longer private build name/src.ts",
      "/Users/alice/工作目录/参考文件夹",
      "/tmp/Private Release Preview",
      "/其他目录/资源/草稿.txt",
      "/tmp/Long\u00a0Folder/Private.ts",
      String.raw`C:\Program Files (x86)\Press and Make\Private Build`,
      String.raw`C:\Users\O'Connor, Dev\Private.ts`,
      String.raw`\\?\C:\Users\Alice\Private.ts`,
      "//build-server",
      "./.pressmake-runtime/candidate-staging/private.ts",
      "file:///tmp/目录/秘密文件",
      "file:///tmp/My%2C%20Private%20Name.ts",
      "%66%69%6c%65%3a%2f%2f%2ftmp%2fsecret.ts",
      "file%253A%252F%252F%252FUsers%252Falice%252Fsecret.ts",
      "C%253A%255CUsers%255CAlice%2520Smith%255Csecret.ts",
      "<file%3A%2F%2F%2Ftmp%2FPrivate%20Directory>",
      ".pressmake-runt…",
    ];
    for (const localPath of paths) {
      for (let end = 0; end <= localPath.length; end++) {
        const raw = `Result ${localPath.slice(0, end)}`;
        expect(projectSafeStreamingText(raw).trimEnd(), JSON.stringify(raw)).toBe("Result");
      }
      expect(sanitizeLocalPathsForDisplay(`Result ${localPath}`), localPath).toBe("Result");
    }

    const ordinaryCode = "```ts\n  const  speed = 2;\n```";
    expect(sanitizeLocalPathsForDisplay(`Removed /tmp/private.ts\n\n${ordinaryCode}`)).toBe(`Removed\n\n${ordinaryCode}`);
  });

  it("handles long malformed Markdown, URL, and whitespace runs without blocking chat rendering", () => {
    const padding = " ".repeat(25_000);
    const malformed = "[x](".repeat(12_000) + "[unclosed](file:///tmp/private.ts";
    const angleRun = "<xx".repeat(12_000);
    const pathRun = "/tmp/private.ts ".repeat(12_000);
    const container = new FakeNode("div");
    const start = performance.now();
    expect(sanitizeLocalPathsForDisplay(`(${padding}cosmetic) /tmp/private.ts`)).toBe("(cosmetic)");
    expect(projectSafeStreamingText(`${angleRun} file:///tmp/private.ts`)).toBe(`${angleRun} `);
    expect(projectSafeStreamingText(`${pathRun}，继续。`)).toBe("，继续。");
    renderSafeMarkdown(container as unknown as HTMLElement, malformed);
    expect(container.textContent).not.toContain("private.ts");
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("renders safe Markdown with clickable https:// links, intact inline code, zero file:// links, and sanitized code fences", () => {
    const container = new FakeNode("div");
    const openedUrls: string[] = [];
    const md = [
      "### 本次更新",
      "已完成 **曲线石墙** 与 `src/config.json` 调优，详情见 [赛道物理](file:///Users/alice/candidate-staging/run-1/work/src/main.ts)",
      "- 查看 [设计文档](https://example.com/docs) 与 [拦截测试](javascript:alert(1))",
      "- /Users/alice/Library/Application Support/Press Make/secret.ts",
      "```ts",
      "/Users/alice/Library/Application Support/Press Make/secret.ts",
      "```",
      "```ts",
      "const grip = 1.25;",
      "```",
    ].join("\n");

    renderSafeMarkdown(container as unknown as HTMLElement, md, (url) => openedUrls.push(url));

    expect(container.querySelector(".md-heading")?.textContent).toBe("本次更新");
    expect(container.querySelector("code.md-inline-code")?.textContent).toBe("src/config.json");
    expect(container.querySelectorAll("a")).toHaveLength(0);
    const linkBtns = container.querySelectorAll("button");
    expect(linkBtns).toHaveLength(1);
    expect(linkBtns[0]!.textContent).toBe("设计文档");
    expect(linkBtns[0]!.title).toBe("https://example.com/docs");
    linkBtns[0]!.click();
    expect(openedUrls).toEqual(["https://example.com/docs"]);
    // Empty sanitized list item and empty sanitized fenced block were omitted cleanly
    expect(container.querySelectorAll("li")).toHaveLength(1);
    const codeBlocks = container.querySelectorAll("pre");
    expect(codeBlocks).toHaveLength(1);
    expect(codeBlocks[0]!.textContent).toBe("const grip = 1.25;");
    expect(container.textContent).toContain("赛道物理");
    expect(container.textContent).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);
  });

  it("opens valid HTTP, angle-wrapped HTTPS, and IPv6 links while treating HTML as text", () => {
    const container = new FakeNode("div");
    const openedUrls: string[] = [];
    const content = [
      '[Guide](<HTTPS://example.com/guide_(setup)> "Optional title with (parentheses)")',
      "[Local docs](http://[::1]:4173/Users/docs)",
      "<https://example.com/docs?path=/tmp/example>",
      '<img src=x onerror="unexpected()"> [Script](javascript:unexpected())',
    ].join("\n");
    renderSafeMarkdown(container as unknown as HTMLElement, content, (url) => openedUrls.push(url));

    const buttons = container.querySelectorAll("button.md-link");
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Guide", "Local docs", "https://example.com/docs?path=/tmp/example",
    ]);
    buttons.forEach((button) => button.click());
    expect(openedUrls).toEqual([
      "HTTPS://example.com/guide_(setup)", "http://[::1]:4173/Users/docs", "https://example.com/docs?path=/tmp/example",
    ]);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror="unexpected()">');
  });

  it("sanitizes all assistant/system cards in stream-view while keeping user input verbatim and isolating project switches, cancels, and stale restores", async () => {
    const chatScroll = new FakeNode("div", "chat-scroll");
    const composerInput = new FakeNode("textarea", "composer-input");
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    const state = createWorkbenchState();

    const snapA = makeSnapshot({
      projectId: "proj-a",
      projectSessionId: "sess-a-1",
      name: "Project A",
      previewRev: 1,
      casVersion: 2,
      revisions: [
        {
          revision: 1,
          parentRevision: null,
          summary: "保存了 [初版赛道](file:///Users/alice/candidate-staging/run-1/work/src/main.ts) 并附上 [在线手册](https://example.com/guide)",
        },
      ],
    });
    const snapB = makeSnapshot({
      projectId: "proj-b",
      projectSessionId: "sess-b-1",
      name: "Project B",
      previewRev: 1,
      casVersion: 2,
      revisions: [{ revision: 1, parentRevision: null, summary: "Project B clean summary" }],
    });

    const historyADeferred = deferred<{ revision: number; items: ChatHistoryItem[]; interruptedTurn?: InterruptedTurnSummary }>();
    const historyBDeferred = deferred<{ revision: number; items: ChatHistoryItem[]; interruptedTurn?: InterruptedTurnSummary }>();
    const openedUrls: string[] = [];

    const stream = createStreamView({
      dom: { chatScroll, composerInput } as never,
      desktop: {
        openExternalUrl: vi.fn(async ({ url }: { url: string }) => {
          openedUrls.push(url);
          return { ok: true };
        }),
        getChatHistory: vi.fn(({ projectSessionId }: { projectSessionId: string }) =>
          projectSessionId === "sess-a-1" ? historyADeferred.promise : historyBDeferred.promise,
        ),
      } as never,
      stage: { getAbState: () => null, getCurrentPreview: () => null } as never,
      shell: {
        isAnyWriteRunning: () => false,
        showToast: vi.fn(),
        updateStatusChrome: vi.fn(),
        isCurrentWorkspaceRevision: () => true,
        setActiveTab: vi.fn(),
        isSyncPendingSnapshot: () => false,
        copyTextWithToast: vi.fn(),
        writeClipboardText: vi.fn(async () => {}),
      } as never,
      state,
      settings: { t: i18n.t, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
      assets: { openAssetLightbox: vi.fn() } as never,
      preview: {} as never,
      projects: { recordWelcomeOriginalAttemptId: vi.fn() } as never,
      revisions: {
        readRevisionDrawers: () => ({ isProofOpen: false, isDiffOpen: false, evidence: undefined, diff: undefined }),
      } as never,
      tuning: {} as never,
      turns: { setComposerMode: vi.fn(), runAiAgentTurn: vi.fn(), runAiPlanTurn: vi.fn() } as never,
    });

    // 1. Project A: user input with raw local paths stays 100% verbatim; assistant/revision/cards sanitize paths
    state.project.snapshot = snapA;
    const rawUserInput = "请参考 /Users/me/f1-ref.png 和 C:\\Users\\me\\track.png 与 file:///tmp/demo.png 调整漂移";
    stream.addNote("user", rawUserInput);

    const plan: ExecutionPlanProposal = {
      planId: "plan-clean",
      title: "更新 /Users/alice/project/src/main.ts 的物理手感",
      summary: "基于 .pressmake-runtime/candidate-staging/run-2/work/src/main.ts 调整转向",
      directorSpec: {
        openingShot: "镜头参考 file:///Users/alice/shot.png，保留高架桥景观",
        paletteAndLighting: "晴空蓝 + 暖金主光",
        landmarksAndLife: ["高架桥列车 /Users/alice/ref.png"],
        distinctSilhouettes: ["宽体赛车"],
        feelAndSecondaryMotion: "车身侧倾 11 度",
        moduleContract: "surfaces.ts 统一管理抓地力",
        verificationChecklist: ["头盔不穿模防滚架"],
      },
      steps: [{ id: "s1", title: "调整漂移 C:\\Users\\Alice\\car.ts", detail: "增强过弯稳定性" }],
      prompt: "执行方案",
      baseSourceRev: "a".repeat(64),
      baseRevision: 1,
      createdAt: "2026-12-09T00:00:00.000Z",
    };
    const questionnaire: TurnQuestionnaire = {
      questionnaireId: "q-1",
      title: "确认 /Users/alice/tmp/style.png 风格",
      createdAt: "2026-12-09T00:00:00.000Z",
      questions: [
        {
          id: "q1",
          question: "偏向哪类手感（忽略 /tmp/candidate-staging/run-1）？",
          options: ["拟真竞速", "街机漂移 /Users/alice/secret"],
          multiSelect: false,
        },
      ],
    };
    const failedDiag: FailedPlaytestDiagnosis = {
      stage: "build",
      headlineZh: "构建失败 /Users/alice/candidate-staging/run-2/work/src/main.ts",
      summaryZh: "检查 file:///Users/alice/src/main.ts 报错",
      itemsZh: ["编译出错 C:\\Users\\Alice\\main.ts"],
      rawReasons: ["TS2339 at /Users/alice/Library/Application Support/Press Make/src/main.ts:12"],
      failedAssertions: [],
      consoleErrors: ["Uncaught at file:///tmp/pressmake-staging/run-1/work/src/main.ts"],
      pageErrors: [],
      frames: [],
    };
    const aiErrDiag: AiRequestErrorDiagnosis = {
      category: "server",
      titleZh: "服务异常 /Users/alice/secret",
      guidanceZh: "请稍后重试（忽略 \\\\fileserver\\share\\log.txt）",
      rawMessage: "Error reading file:///Users/alice/Library/Application Support/Press Make/candidate-staging/run-9/work/src/main.ts: timeout",
      diagnosticText: "diag /Users/alice/secret",
    };

    stream.addNote("agent", "方案已生成 [文档](https://example.com/plan) 忽略 /tmp/x.ts", {
      subtext: "临时输出 /Users/alice/tmp/out.log",
      plan,
      questionnaire,
      failedDiagnosis: failedDiag,
      timeline: [
        {
          id: "t1",
          kind: "tool",
          label: "修改文件 /Users/alice/secret",
          target: "file:///Users/alice/candidate-staging/run-1/work/src/main.ts",
          summary: "完成 .pressmake-runtime/candidate-staging/run-1/work/src/main.ts",
          status: "done",
          startedAtMs: Date.now(),
        },
      ],
    });
    stream.addNote("agent", "ai err", { aiErrorDiagnosis: aiErrDiag });

    const userBubble = chatScroll.querySelector(".msg-user-body");
    expect(userBubble?.textContent).toBe(rawUserInput);

    // Inspect EVERY non-user node in chatScroll -> zero local paths!
    const nonUserText = chatScroll.children
      .filter((child) => !child.classList.contains("msg-user"))
      .map((child) => child.textContent)
      .join("\n");
    expect(nonUserText).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);
    expect(nonUserText).toContain("初版赛道");
    expect(nonUserText).toContain("surfaces.ts 统一管理抓地力");

    // Safe HTTPS link buttons remain clickable
    const mdLinks = chatScroll.querySelectorAll("button.md-link");
    expect(mdLinks.map((b) => b.title)).toEqual(["https://example.com/guide", "https://example.com/plan"]);
    mdLinks[0]!.click();
    expect(openedUrls).toEqual(["https://example.com/guide"]);

    // 2. Live streaming holds partial local paths and reuses the same prose node
    state.turn.isMutatingTurn = true;
    state.turn.activeTurnToken = "turn-1";
    state.turn.liveTimeline = [
      {
        id: "live-1",
        kind: "tool",
        label: "读取文件",
        target: "src/main.ts",
        status: "running",
        startedAtMs: Date.now(),
      },
    ];
    state.turn.liveStreamText = "正在调整 [赛道](file:///Users/alice/Library/Application Support/Press Make";
    stream.renderLiveStream("all");
    const liveProseRef = chatScroll.querySelector(".live-stream-card .agent-prose");
    expect(liveProseRef).not.toBeNull();
    expect(liveProseRef!.textContent).toBe("正在调整 ");
    expect(chatScroll.querySelector(".live-stream-card")?.textContent).toContain("src/main.ts");

    state.turn.liveStreamText += "/candidate-staging/run-42/work/src/main.ts)，完成！";
    stream.renderLiveStream("text");
    expect(chatScroll.querySelector(".live-stream-card .agent-prose")).toBe(liveProseRef);
    expect(liveProseRef!.textContent).toBe("正在调整 赛道，完成！");
    expect(liveProseRef!.textContent).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);

    // 3. Local cancel immediately clears live streaming card
    state.turn.activeTurnCancelledLocally = true;
    stream.renderLiveStream("text");
    expect(chatScroll.querySelector(".live-stream-card")).toBeNull();
    state.turn.activeTurnCancelledLocally = false;
    stream.renderLiveStream("tick");
    expect(chatScroll.querySelector(".live-stream-card")).toBeNull();

    state.turn.activeTurnToken = "turn-before-switch";
    state.turn.liveStreamText = "OLD_LIVE_PREFIX file:///tmp/unfinished";
    stream.renderLiveStream("text");
    expect(chatScroll.querySelector(".live-stream-card")?.textContent).toContain("OLD_LIVE_PREFIX");

    // 4. Project switch A -> B discards in-flight Project A chat history and purges Project A notes without splicing
    const pendingHistoryA = stream.refreshChatHistory(snapA);
    state.project.snapshot = snapB;
    stream.renderStream();
    expect(chatScroll.textContent).toContain("Project B clean summary");
    expect(chatScroll.querySelector(".live-stream-card")).toBeNull();
    expect(chatScroll.textContent).not.toContain("OLD_LIVE_PREFIX");
    expect(chatScroll.textContent).not.toContain(rawUserInput);
    expect(chatScroll.textContent).not.toContain("初版赛道");

    const pendingHistoryB = stream.refreshChatHistory(snapB);
    historyBDeferred.resolve({
      revision: 1,
      items: [
        { id: "b-u1", role: "user", text: "Project B user /Users/me/b.png", timestamp: "2026-12-09T00:00:00Z", adapterKind: "mock" },
        { id: "b-a1", role: "assistant", text: "Project B assistant file:///Users/alice/b.ts 正常回复", toolSummary: "读取 /Users/alice/b.ts 完成", timestamp: "2026-12-09T00:00:01Z", adapterKind: "mock" },
      ],
    });
    await pendingHistoryB;

    // Now resolve stale Project A history AFTER switching to Project B -> MUST be discarded!
    historyADeferred.resolve({
      revision: 1,
      items: [
        { id: "a-stale", role: "assistant", text: "STALE PROJECT A MESSAGE", timestamp: "2026-12-09T00:00:00Z", adapterKind: "mock" },
      ],
    });
    await pendingHistoryA;

    expect(chatScroll.textContent).not.toContain("STALE PROJECT A MESSAGE");
    expect(chatScroll.querySelector(".msg-user.is-restored .msg-user-body")?.textContent).toBe(
      "Project B user /Users/me/b.png",
    );
    const restoredAgentB = chatScroll.querySelector(".msg-agent.is-restored")?.textContent ?? "";
    expect(restoredAgentB).toContain("Project B assistant");
    expect(restoredAgentB).toContain("正常回复");
    expect(restoredAgentB).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);

    state.turn.activeTurnToken = "turn-project-b";
    state.turn.liveStreamText = "Project B live response";
    stream.renderLiveStream("text");
    expect(chatScroll.querySelector(".live-stream-card .agent-prose")?.textContent).toBe("Project B live response");
  });

  it("preserves Item 95 dual-schema (schemaVersion:1 and schemaVersion:2) interrupted-turn attachment lookup and recovery cards verbatim", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    const now = Date.now();

    // Seed Item 95 schemaVersion:2 draft with matched attachment & attemptId
    upsertInstantOriginalDraft(
      {
        schemaVersion: 2,
        creationId: "11111111-1111-4111-8111-111111111111",
        rawPrompt: "参考 /Users/me/f1-ref.png 做一个 3D F1 赛车游戏",
        decoratedPrompt: "参考 /Users/me/f1-ref.png 做一个 3D F1 赛车游戏",
        style: null,
        initialName: "3D F1 赛车游戏",
        engineId: "three-3d",
        createdAtMs: now,
        updatedAtMs: now,
        expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
        state: "started",
        projectId: "proj-v2",
        workspaceDir: "/tmp/proj-v2",
        attachmentState: "ready",
        attachmentDraftKey: "att-v2-key",
        attachmentCount: 2,
        attemptId: "att-v2-exact",
      },
      storage,
      now,
    );

    // Seed legacy schemaVersion:1 draft for another project
    writeWelcomeOriginalDraft(
      {
        schemaVersion: 1,
        rawPrompt: "参考 C:\\Users\\me\\boat.png 做港湾小艇游戏",
        decoratedPrompt: "参考 C:\\Users\\me\\boat.png 做港湾小艇游戏",
        style: null,
        stage: "handed_off",
        createdAtMs: now,
        updatedAtMs: now,
        expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
        projectId: "proj-v1",
        workspaceDir: "/tmp/proj-v1",
        attachmentDraftKey: "att-v1-key",
        attachmentCount: 1,
        attemptId: "att-v1-exact",
      },
      storage,
    );

    const makeViewFor = (snap: StudioProjectSnapshot, interruptedTurn: InterruptedTurnSummary) => {
      const chatScroll = new FakeNode("div", "chat-scroll");
      const composerInput = new FakeNode("textarea", "composer-input");
      const state = createWorkbenchState();
      state.project.snapshot = snap;
      const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
      const stream = createStreamView({
        dom: { chatScroll, composerInput } as never,
        desktop: {
          getChatHistory: vi.fn(async () => ({
            revision: snap.pointers.previewRev ?? 0,
            items: [],
            interruptedTurn,
          })),
        } as never,
        stage: { getAbState: () => null, getCurrentPreview: () => null } as never,
        shell: {
          isAnyWriteRunning: () => false,
          showToast: vi.fn(),
          updateStatusChrome: vi.fn(),
          isCurrentWorkspaceRevision: () => true,
          setActiveTab: vi.fn(),
          isSyncPendingSnapshot: () => false,
          copyTextWithToast: vi.fn(),
          writeClipboardText: vi.fn(),
        } as never,
        state,
        settings: { t: i18n.t, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
        assets: {} as never,
        preview: {} as never,
        projects: { recordWelcomeOriginalAttemptId: vi.fn() } as never,
        revisions: {
          readRevisionDrawers: () => ({ isProofOpen: false, isDiffOpen: false, evidence: undefined, diff: undefined }),
        } as never,
        tuning: {} as never,
        turns: { setComposerMode: vi.fn(), setComposerPromptText: vi.fn(), runAiAgentTurn: vi.fn() } as never,
      });
      return { chatScroll, stream };
    };

    // 1. schemaVersion:2 exact match -> shows attachment count and preserves raw user prompt verbatim
    const snapV2 = makeSnapshot({ projectId: "proj-v2", projectSessionId: "sess-v2", workspaceDir: "/tmp/proj-v2", previewRev: null });
    const v2Matched = makeViewFor(snapV2, {
      attemptId: "att-v2-exact",
      kind: "create",
      status: "cancelled",
      baseRevision: 0,
      prompt: "参考 /Users/me/f1-ref.png 做一个 3D F1 赛车游戏",
      startedAt: "2026-12-09T00:00:00.000Z",
      finishedAt: "2026-12-09T00:00:30.000Z",
    });
    await v2Matched.stream.refreshChatHistory(snapV2);
    const v2Card = v2Matched.chatScroll.querySelector(".interrupted-turn-card");
    expect(v2Card).not.toBeNull();
    expect(v2Card!.querySelector(".interrupted-turn-prompt")?.textContent).toBe(
      "参考 /Users/me/f1-ref.png 做一个 3D F1 赛车游戏",
    );
    expect(v2Card!.textContent).toContain("包含 2 张参考图");

    // 2. schemaVersion:2 ambiguous attempt -> renders missing-attachment warning & explicit recovery actions
    const v2Ambiguous = makeViewFor(snapV2, {
      attemptId: "att-v2-different",
      kind: "create",
      status: "cancelled",
      baseRevision: 0,
      prompt: "参考 /Users/me/f1-ref.png 做一个 3D F1 赛车游戏",
      startedAt: "2026-12-09T00:00:00.000Z",
    });
    await v2Ambiguous.stream.refreshChatHistory(snapV2);
    const v2WarnCard = v2Ambiguous.chatScroll.querySelector(".interrupted-turn-card");
    expect(v2WarnCard?.textContent).toContain("原请求包含参考图（原 2 张）");
    expect(v2WarnCard?.textContent).toContain("填入输入框并重新添加参考图");
    expect(v2WarnCard?.textContent).toContain("仅用文字重试");

    // 3. schemaVersion:1 exact match -> shows attachment count and preserves raw user prompt verbatim
    const snapV1 = makeSnapshot({ projectId: "proj-v1", projectSessionId: "sess-v1", workspaceDir: "/tmp/proj-v1", previewRev: null });
    const v1Matched = makeViewFor(snapV1, {
      attemptId: "att-v1-exact",
      kind: "create",
      status: "failed",
      baseRevision: 0,
      prompt: "参考 C:\\Users\\me\\boat.png 做港湾小艇游戏",
      startedAt: "2026-12-09T00:00:00.000Z",
    });
    await v1Matched.stream.refreshChatHistory(snapV1);
    const v1Card = v1Matched.chatScroll.querySelector(".interrupted-turn-card");
    expect(v1Card).not.toBeNull();
    expect(v1Card!.querySelector(".interrupted-turn-prompt")?.textContent).toBe(
      "参考 C:\\Users\\me\\boat.png 做港湾小艇游戏",
    );
    expect(v1Card!.textContent).toContain("包含 1 张参考图");
  });
});
