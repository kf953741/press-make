import { describe, expect, it } from "vitest";
import {
  DEFAULT_WORKBENCH_LOCALE,
  I18N_DICTIONARIES,
  I18N_STORAGE_KEY,
  createWorkbenchI18n,
  detectPreferredLocale,
  setLocalizedText,
  type I18nDomRoot,
  type I18nElementLike,
  type I18nKey,
  type I18nStorageLike,
} from "./i18n.js";

function createMemoryStorage(): I18nStorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

class FakeElement implements I18nElementLike {
  textContent: string | null = "";
  private readonly attrs = new Map<string, string>();
  constructor(initialAttrs: Record<string, string>, initialText = "") {
    this.textContent = initialText;
    for (const [k, v] of Object.entries(initialAttrs)) {
      this.attrs.set(k, v);
    }
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
}

describe("Workbench i18n (zh-CN default / en-US)", () => {
  it("defaults strictly to zh-CN and persists locale selection", () => {
    const storage = createMemoryStorage();
    expect(detectPreferredLocale({ storage, navigatorLanguage: "en-US" })).toBe("zh-CN");
    expect(
      detectPreferredLocale({ storage, navigatorLanguage: "en-US", useNavigatorFallback: true }),
    ).toBe("en-US");

    const i18n = createWorkbenchI18n({ storage });
    expect(i18n.getLocale()).toBe(DEFAULT_WORKBENCH_LOCALE);
    expect(i18n.t("stage.tabGame")).toBe("试玩");

    i18n.setLocale("en-US");
    expect(storage.getItem(I18N_STORAGE_KEY)).toBe("en-US");
    expect(i18n.t("stage.tabGame")).toBe("Play");
    expect(i18n.t("artRecipe.switcherTitle")).toBe("Style");
    expect(i18n.t("artRecipe.family.sunlit-craft-ceramic.name")).toBe("Warm Clay");
    expect(i18n.t("artRecipe.family.sunlit-craft-ceramic.desc")).toBe("Sunlit matte craft");
    expect(i18n.t("artRecipe.family.kinetic-arcade-coastal.desc")).toBe("Crisp vibrant cel");
    expect(i18n.t("artRecipe.family.tactile-clockwork-diorama.desc")).toBe("Brass toy diorama");
    expect(i18n.t("artRecipe.family.atmospheric-twilight-noir.desc")).toBe("Moody neon dusk");
    expect(i18n.t("artRecipe.switcherOriginal")).toBe("Original");
    expect(i18n.t("newProj.subtitle")).toBe("Start with a blank canvas or remix a playable template in the studio");
    expect(i18n.t("newProj.modeBlank")).toBe("Blank Project");
    expect(i18n.t("newProj.modeTemplate")).toBe("From Template");
    expect(i18n.t("newProj.footBlankReady")).toBe("Create and iterate via chat once inside the studio.");
    expect(i18n.t("newProj.engineDescPhaser2d")).toBe(
      "Clean 2D blank canvas for crisp platformers, arcade, and pixel games",
    );
    expect(i18n.t("newProj.engineDescThree3d")).toBe(
      "Clean 3D spatial scene ready out of the box for racing, action, and worlds",
    );
    expect(i18n.t("newProj.engineDescThree3d")).not.toContain("@pressmake/three-runtime");

    const reloaded = createWorkbenchI18n({ storage });
    expect(reloaded.getLocale()).toBe("en-US");
  });

  it("provides plain-language zh-CN copy for the simplified New Project Modal without internal package names", () => {
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    expect(i18n.t("newProj.subtitle")).toBe("创建空白画布，或选一套可玩模板直接进入工作台");
    expect(i18n.t("newProj.modeBlank")).toBe("空白项目");
    expect(i18n.t("newProj.modeTemplate")).toBe("从模板改编");
    expect(i18n.t("newProj.footBlankReady")).toBe("进入工作台后即可用对话继续创作。");
    expect(i18n.t("newProj.engineDescPhaser2d")).toBe("纯净 2D 空白画布，轻快流畅，适合横竖屏与像素游戏");
    expect(i18n.t("newProj.engineDescThree3d")).toBe("纯净 3D 立体场景，开箱即用，适合赛车、探索与动作游戏");
    expect(i18n.t("newProj.engineDescThree3d")).not.toContain("@pressmake/three-runtime");
  });

  it("matches every protected zh-CN E2E string from wave2-4-contracts.md character-for-character", () => {
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });

    expect(i18n.t("welcome.headline")).toBe("先玩一分钟，亲手改一处");
    expect(i18n.t("welcome.browseTemplatesCount", { count: 9 })).toBe("浏览全部 9 套可玩模板");
    expect(i18n.t("template.runeVault3d")).toBe("符文密室 3D");
    expect(i18n.t("template.healingCourtyard")).toBe("疗愈庭院");
    expect(i18n.t("template.sunlitCoveFull")).toBe("阳光海湾 · Sunlit Cove");
    expect(i18n.t("welcome.createAndStart")).toBe("创建并开始");
    expect(i18n.t("revision.saveAsVersion", { version: 2 })).toBe("保存为 v2");
    expect(i18n.t("revision.saveAsVersion", { version: 3 })).toBe("保存为 v3");
    expect(i18n.t("ai.disconnected")).toBe("尚未连接 AI 引擎");
    expect(i18n.t("ai.connectEngine")).toBe("连接 AI 引擎");
    expect(i18n.t("ai.saveUseLocalCodex")).toBe("保存并使用本机 Codex");
    expect(i18n.t("turn.repairWithError")).toBe("带上报错让 AI 定向续修");
    expect(i18n.t("turn.retryFromRevision", { version: 3 })).toBe("基于当前 v3 重新修改");
    expect(i18n.t("revision.readyBanner", { version: 4 })).toBe("v4 已可试玩，当前这局正在继续。");
    expect(i18n.t("revision.playVersion", { version: 4 })).toBe("试玩 v4");
    expect(i18n.t("ab.compareTitle")).toBe("同起点对比");
    expect(i18n.t("revision.undo")).toBe("撤回");
    expect(i18n.t("ab.sideA", { version: 3 })).toBe("A · v3");
    expect(i18n.t("ab.sideB", { version: 4 })).toBe("B · v4");
    expect(i18n.t("ab.exit")).toBe("退出对比");
    expect(i18n.t("ab.exportTarget", { side: "A", version: 3 })).toBe("导出目标：A 侧 · v3");
    expect(i18n.t("stage.lanPreview")).toBe("手机扫码");
    expect(i18n.t("stage.captureCover")).toBe("抓拍封面");
    expect(i18n.t("stage.recordClip")).toBe("录制");
    expect(i18n.t("stage.console")).toBe("控制台");
    expect(i18n.t("stage.diagnostics")).toBe("诊断");
    expect(i18n.t("stage.pickMode")).toBe("选元素");
    expect(i18n.t("stage.selTune")).toBe("调手感");
    expect(i18n.t("stage.selAsset")).toBe("换素材");
    expect(i18n.t("stage.selectedObject", { label: "Boat (hero-boat)" })).toBe(
      "已选中：Boat (hero-boat)",
    );
    expect(i18n.t("tuning.turnRate")).toBe("舵向灵敏度");
    expect(i18n.t("stage.draftPreviewUnsaved")).toBe("草稿预览 · 未保存");
  });

  it("applies translations to [data-i18n], [data-i18n-title], [data-i18n-placeholder] without altering id or data-testid", () => {
    const btnPick = new FakeElement({
      id: "btn-pick-mode",
      "data-testid": "stage-pick",
      "data-i18n": "stage.pickMode",
      "data-i18n-title": "titlebar.themeToggleTitle",
    });
    const input = new FakeElement({
      id: "composer-input",
      "data-testid": "composer-box",
      "data-i18n-placeholder": "composer.placeholderExecute",
    });
    const versionBadge = new FakeElement({
      id: "btn-play-v4",
      "data-i18n": "revision.playVersion",
      "data-i18n-params": '{"version":4}',
    });
    const all = [btnPick, input, versionBadge];

    const root: I18nDomRoot = {
      documentElement: { lang: "zh-CN" },
      querySelectorAll(selector: string) {
        const attr = selector.slice(1, -1);
        return all.filter((el) => el.getAttribute(attr) !== null);
      },
    };

    const i18n = createWorkbenchI18n({ storage: createMemoryStorage() });
    i18n.setLocale("en-US", root);

    expect(root.documentElement?.lang).toBe("en-US");
    expect(btnPick.textContent).toBe("Pick");
    expect(btnPick.getAttribute("title")).toBe("Switch Dark / Warm Light theme");
    expect(btnPick.getAttribute("id")).toBe("btn-pick-mode");
    expect(btnPick.getAttribute("data-testid")).toBe("stage-pick");
    expect(input.getAttribute("placeholder")).toContain("Describe how to change the game");
    expect(input.getAttribute("id")).toBe("composer-input");
    expect(versionBadge.textContent).toBe("Play v4");
  });

  it("retranslates open Wave 4 surfaces and dynamic results in place", () => {
    const queue = new FakeElement({ "data-i18n": "composer.queueCount", "data-i18n-params": '{"count":2}' });
    const retry = new FakeElement({ "data-i18n": "composer.retryDetail", "data-i18n-params": '{"seconds":4,"attempt":1,"max":3}' });
    const factory = new FakeElement({ "data-i18n": "export.title" });
    const cloud = new FakeElement({ "data-i18n": "cloud.title" });
    const studio = new FakeElement({ "data-i18n": "studio.panelTitle" });
    const options = new FakeElement({ "data-i18n-label": "export.adGroup" });
    const status = new FakeElement({ id: "cloud-publish-status" });
    const all = [queue, retry, factory, cloud, studio, options, status];
    const root: I18nDomRoot = {
      querySelectorAll: (selector) => all.filter((node) => node.getAttribute(selector.slice(1, -1)) !== null),
    };
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    setLocalizedText(status as unknown as HTMLElement, i18n.t, "cloud.pendingTitle", { provider: "s3-r2" });
    expect(status.textContent).toContain("等待线上验证");
    i18n.setLocale("en-US", root);
    expect(all.slice(0, 5).map((node) => node.textContent)).toEqual([
      "Queued Prompts (2)", "Rate limited. Retrying in 4s (attempt 1/3).",
      "Export Factory", "Cloud Publish", "Studio settings and extensions",
    ]);
    expect(options.getAttribute("label")).toBe("Ad networks");
    expect(status.textContent).toBe("Uploaded, live verification pending (s3-r2)");
    i18n.setLocale("zh-CN", root);
    expect(queue.textContent).toBe("待发送队列 (2)");
    expect(status.getAttribute("id")).toBe("cloud-publish-status");
    expect(status.textContent).toContain("等待线上验证");
  });

  it("maintains full key and interpolation placeholder parity between zh-CN and en-US", () => {
    const zhKeys = Object.keys(I18N_DICTIONARIES["zh-CN"]).sort() as I18nKey[];
    const enKeys = Object.keys(I18N_DICTIONARIES["en-US"]).sort() as I18nKey[];
    expect(enKeys).toEqual(zhKeys);
    expect(zhKeys.length).toBeGreaterThanOrEqual(40);

    const extractPlaceholders = (s: string) =>
      [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!).sort();

    for (const key of zhKeys) {
      expect(extractPlaceholders(I18N_DICTIONARIES["en-US"][key])).toEqual(
        extractPlaceholders(I18N_DICTIONARIES["zh-CN"][key]),
      );
    }
  });
});
