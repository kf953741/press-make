import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import type { ArtDirection, ProjectSkillSummary } from "@pressmake/protocol";
import { resolveChromiumBinary } from "./browser.js";

interface M10Fixture {
  session: string;
  revision: number;
  casVersion: number;
  style: string;
  skillDigest: string;
  failNextSnapshot: boolean;
  holdCatalog: boolean;
  releaseCatalog?: () => void;
  releaseOpen?: () => void;
  saves: Array<{ projectSessionId: string; slug: string; body: string; expectedSha256Hex: string }>;
  deletes: string[];
  artSaves: Array<{ artDirection: ArtDirection; expectedRevision: number; expectedCasVersion: number }>;
}

type M10Window = Window & {
  fixture: M10Fixture;
  __PM_WORKBENCH_TEST__: {
    waitForInit(): Promise<void>;
    syncFromHost(): Promise<unknown>;
  };
};

it("binds skill drafts and Art Style Bible fields to the current project/session and completes mentions at the live caret", async () => {
  const dir = new URL("../../../apps/workbench/dist/", import.meta.url);
  const [index, js, css] = await Promise.all(["index.html", "app.js", "styles.css"].map((file) => readFile(new URL(file, dir))));
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1380, height: 900 } });
    page.setDefaultTimeout(5000);
    const origin = "http://workbench.fixture";
    const previewOrigin = "http://game.fixture";
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === previewOrigin) return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Game</title>" });
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/") return route.fulfill({ body: index!, contentType: "text/html" });
      if (url.pathname === "/app.js") return route.fulfill({ body: js!, contentType: "application/javascript" });
      if (url.pathname === "/styles.css") return route.fulfill({ body: css!, contentType: "text/css" });
      return route.abort();
    });
    await page.addInitScript(({ previewOrigin }) => {
      const fixture: M10Fixture = {
        session: "session-a", revision: 2, casVersion: 2, style: "v2 sketch", skillDigest: "a".repeat(64),
        failNextSnapshot: false, holdCatalog: false, saves: [], deletes: [], artSaves: [],
      };
      const revisions = [1, 2, 3].map((revision) => ({
        revision, parentRevision: revision - 1, summary: `Revision ${revision}`, artifactDigestLabel: `fixture-v${revision}`,
      }));
      const snapshot = () => ({
        projectSessionId: fixture.session,
        project: { projectId: "same-project-id", name: fixture.session, engineId: "phaser-2d", skeletonId: "sunlit-cove" },
        workspaceDir: `/fixture/${fixture.session}`,
        pointers: { previewRev: fixture.revision, casVersion: fixture.casVersion, updatedAt: new Date().toISOString() },
        syncState: { syncedCasVersion: fixture.casVersion },
        bootstrapState: "ready", config: null, assetsManifest: null, preview: null,
        constraints: { lockedRules: [], artDirection: {
          presetId: "custom", stylePrompt: fixture.style, paletteHex: [], lighting: "", cameraStyle: "", avoidList: [],
        } },
        revisions: revisions.filter((rev) => rev.revision <= fixture.casVersion),
        busyByOtherProcess: false, needsRepair: false, activeTurn: null,
      });
      Object.assign(window, {
        fixture,
        pressmakeDesktop: {
          setWindowTheme: async () => ({}),
          onStudioEvent() {},
          getDesktopInfo: async () => null,
          getAiSettings: async () => ({
            activeEngine: "pi-byok",
            byok: { presetId: "openai", providerId: "openai", modelId: "gpt-4.1" },
            codex: { enabled: false, imageGenerationEnabled: true, projectPermissions: {} },
            claudeCode: { enabled: false },
          }),
          getByokPresets: async () => [], listConfiguredProviders: async () => [], listEngineCatalog: async () => [],
          listManagedProjects: async () => [], getProjectStorageStats: async () => null,
          listWorkspaceFiles: async () => [], getChatHistory: async () => ({ items: [], revision: fixture.revision }),
          getProjectState: async () => {
            if (!fixture.session || fixture.failNextSnapshot) {
              fixture.failNextSnapshot = false;
              throw new Error("Fixture snapshot unavailable");
            }
            return snapshot();
          },
          listProjectSkills: async ({ projectSessionId }: { projectSessionId: string }) => {
            const skills: ProjectSkillSummary[] = [
              { slug: "hud-style", name: "HUD Style", description: "Use consistent HUD", scope: "project", editable: true,
                body: `HUD body for ${projectSessionId}`, sha256Hex: fixture.skillDigest },
              { slug: "camera-shake", name: "Camera Shake", description: "Shake guidance", scope: "studio", editable: false, body: "# Camera" },
            ];
            if (fixture.holdCatalog) {
              fixture.holdCatalog = false;
              await new Promise<void>((resolve) => { fixture.releaseCatalog = resolve; });
            }
            return { skills };
          },
          saveProjectSkill: async (req: M10Fixture["saves"][number]) => {
            fixture.saves.push(req);
            throw new Error("Skill changed on disk");
          },
          deleteProjectSkill: async ({ projectSessionId }: { projectSessionId: string }) => {
            fixture.deletes.push(projectSessionId);
            return { deleted: true };
          },
          pickProjectDirectory: async () => ({ canceled: false, path: "/fixture/session-b" }),
          openProject: async () => {
            await new Promise<void>((resolve) => { fixture.releaseOpen = resolve; });
            fixture.session = "session-b";
            return snapshot();
          },
          startPreview: async ({ revision }: { revision?: number }) => ({
            projectSessionId: fixture.session, baseUrl: previewOrigin + "/", origin: previewOrigin,
            bridgeNonce: "", revision: revision ?? fixture.revision, seed: 1, sceneId: "main",
          }),
          updateArtDirection: async (req: M10Fixture["artSaves"][number]) => {
            fixture.artSaves.push(req);
            fixture.revision++;
            fixture.casVersion++;
            fixture.style = req.artDirection.stylePrompt;
            fixture.failNextSnapshot = true;
            return { committed: true, revision: revisions[fixture.revision - 1] };
          },
          submitRollback: async ({ targetRevision }: { targetRevision: number }) => {
            fixture.revision = targetRevision;
            fixture.casVersion++;
            fixture.style = "v1 ink";
            return { committed: true, revision: revisions[targetRevision - 1] };
          },
        },
      });
    }, { previewOrigin });
    await page.goto(`${origin}/?uiMode=developer`);
    await page.evaluate(() => (window as unknown as M10Window).__PM_WORKBENCH_TEST__.waitForInit());

    const composer = page.locator("#composer-input");
    const mentionList = page.locator("#skill-mention-list");
    await composer.fill("use $hud and $cam");
    await expect.poll(() => mentionList.textContent()).toContain("$camera-shake");
    await composer.evaluate((input: HTMLTextAreaElement) => {
      input.setSelectionRange(7, 7);
      input.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowLeft" }));
    });
    await expect.poll(() => mentionList.textContent()).toContain("$hud-style");
    await composer.evaluate((input: HTMLTextAreaElement) => {
      input.setSelectionRange(input.value.length, input.value.length);
      input.dispatchEvent(new Event("selectionchange", { bubbles: true }));
    });
    await expect.poll(() => mentionList.textContent()).toContain("$camera-shake");
    const imeConsumed = await composer.evaluate((input: HTMLTextAreaElement) => {
      const event = new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, cancelable: true });
      input.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(imeConsumed).toBe(false);
    expect(await composer.inputValue()).toBe("use $hud and $cam");
    await composer.evaluate(async (input: HTMLTextAreaElement) => {
      input.blur();
      input.focus();
      await new Promise((resolve) => setTimeout(resolve, 180));
    });
    expect(await page.locator("#skill-mention-popover").isVisible()).toBe(true);
    await composer.evaluate((input: HTMLTextAreaElement) => {
      // Complete immediately after a caret move, before asynchronous selectionchange can be delivered.
      input.setSelectionRange(7, 7);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", cancelable: true }));
    });
    expect(await composer.inputValue()).toBe("use $hud-style and $cam");

    const openSkills = page.locator("#btn-composer-skills");
    const editor = page.locator("#inp-skill-body");
    const rows = page.locator(".skills-list-item");
    await openSkills.click();
    await expect.poll(() => editor.inputValue()).toBe("HUD body for session-a");
    await editor.fill("unsaved A Markdown");
    await rows.filter({ hasText: "$camera-shake" }).click();
    expect(await editor.inputValue()).toBe("# Camera");
    await rows.filter({ hasText: "$hud-style" }).click();
    expect(await editor.inputValue()).toBe("unsaved A Markdown");
    await page.locator("#btn-close-skills-modal").click();
    await page.evaluate(() => { (window as unknown as M10Window).fixture.skillDigest = "b".repeat(64); });
    await openSkills.click();
    await expect.poll(() => editor.inputValue()).toBe("unsaved A Markdown");
    await page.locator("#btn-skill-save").press("Enter");
    await expect.poll(() => page.locator("#toast").textContent()).toContain("Skill changed on disk");
    expect(await page.evaluate(() => (window as unknown as M10Window).fixture.saves)).toMatchObject([
      { projectSessionId: "session-a", slug: "hud-style", body: "unsaved A Markdown", expectedSha256Hex: "a".repeat(64) },
    ]);
    expect(await editor.inputValue()).toBe("unsaved A Markdown");

    // Synchronize the modal hit-test region over the sandboxed game iframe.
    await page.screenshot();
    await page.locator("#btn-close-skills-modal").click();
    await page.evaluate(() => { (window as unknown as M10Window).fixture.holdCatalog = true; });
    await openSkills.click();
    await page.waitForFunction(() => Boolean((window as unknown as M10Window).fixture.releaseCatalog));
    await page.evaluate(() => document.querySelector<HTMLButtonElement>("#btn-rail-open")!.click());
    await page.waitForFunction(() => Boolean((window as unknown as M10Window).fixture.releaseOpen));
    expect(await editor.inputValue()).toBe("");
    expect(await page.locator("#inp-skill-slug").inputValue()).toBe("");
    const duringSwitch = await page.evaluate(() => {
      for (const id of ["btn-skill-save", "btn-skill-delete"]) {
        document.getElementById(id)!.dispatchEvent(new MouseEvent("click"));
      }
      const { fixture } = window as unknown as M10Window;
      return [fixture.saves.length, fixture.deletes.length];
    });
    expect(duringSwitch).toEqual([1, 0]);
    await page.evaluate(() => {
      const { fixture } = window as unknown as M10Window;
      fixture.releaseOpen!();
      fixture.releaseCatalog!();
    });
    await expect.poll(() => page.locator("#top-project-name").textContent()).toBe("session-b");
    await openSkills.click();
    await expect.poll(() => editor.inputValue()).toBe("HUD body for session-b");
    await page.locator("#btn-close-skills-modal").click();

    await page.locator('[data-tab="assets"]').click();
    expect(await page.locator("#assets-cat-pills [data-assets-cat='visual']").getAttribute("aria-selected")).toBe("true");
    await page.locator("#assets-cat-pills [data-assets-cat='audio']").click();
    expect(await page.locator("#assets-art-bible-section").isVisible()).toBe(false);
    expect(await page.locator("#assets-sfx-section").isVisible()).toBe(true);
    await page.locator("#assets-cat-pills [data-assets-cat='visual']").click();
    expect(await page.locator("#assets-art-bible-section").isVisible()).toBe(true);
    await page.locator("#art-bible-details summary").click();
    await page.locator("#btn-mode-plan").click();
    expect(await page.locator("#composer-plan-banner").isVisible()).toBe(true);
    await page.locator("#btn-mode-execute").click();
    expect(await page.locator("#composer-plan-banner").isVisible()).toBe(false);
    const style = page.locator("#art-bible-style-input");
    const saveArt = page.locator("#btn-art-bible-save");
    const palette = page.locator("#art-bible-palette-input");
    expect(await style.inputValue()).toBe("v2 sketch");
    await palette.fill("111111 222222 333333 444444 555555 666666 777777 888888 999999 invalid-tail");
    await saveArt.click();
    expect(await page.locator("#toast").textContent()).toContain("invalid-tail");
    expect(await page.locator("#toast").textContent()).toContain("超出 1 色");
    expect(await page.evaluate(() => (window as unknown as M10Window).fixture.artSaves)).toEqual([]);
    await palette.clear();
    await style.fill("v3 saved even without refresh");
    await saveArt.click();
    await expect.poll(() => page.locator("#toast").textContent()).toContain("画风圣经已保存");
    expect(await style.inputValue()).toBe("v3 saved even without refresh");
    expect(await saveArt.isDisabled()).toBe(true);
    await page.evaluate(() => (window as unknown as M10Window).__PM_WORKBENCH_TEST__.syncFromHost());
    expect(await saveArt.isDisabled()).toBe(false);

    await page.locator("#verBtn").click();
    await page.locator("#ver-list .pop-row").filter({ hasText: "v1 ·" }).getByRole("button", { name: "回退" }).click();
    await expect.poll(() => style.inputValue()).toBe("v1 ink");
    await page.locator('[data-tab="assets"]').click();
    // Wait for Chromium's compositor frame commit so the hidden cross-origin preview OOPIF releases hit-testing.
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect.poll(() => saveArt.isDisabled()).toBe(false);
    await saveArt.click();
    await expect.poll(() => page.evaluate(() => (window as unknown as M10Window).fixture.artSaves.length)).toBe(2);
    expect(await page.evaluate(() => (window as unknown as M10Window).fixture.artSaves[1])).toMatchObject({
      expectedRevision: 1, expectedCasVersion: 4, artDirection: { stylePrompt: "v1 ink" },
    });
  } finally {
    await browser.close();
  }
}, 45_000);
