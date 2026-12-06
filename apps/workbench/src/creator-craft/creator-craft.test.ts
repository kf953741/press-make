import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  computeStageMorePopoverLayout,
  createCraftEmptyStreamIntro,
  createCraftVerifyIcon,
  resolveStageHudDensity,
  resolveTimelineToneClass,
  STAGE_HUD_COMPACT_BREAKPOINT_PX,
  type CraftDomDocument,
} from "./index.js";

class FakeDomNode {
  readonly tagName: string;
  readonly namespaceURI: string | null;
  className = "";
  textContent: string | null = "";
  readonly attributes = new Map<string, string>();
  readonly children: FakeDomNode[] = [];

  constructor(tagName: string, namespaceURI: string | null = null) {
    this.tagName = tagName;
    this.namespaceURI = namespaceURI;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild<T extends FakeDomNode>(child: T): T {
    this.children.push(child);
    return child;
  }
}

function createFakeDoc(): CraftDomDocument {
  return {
    createElement(tagName: string) {
      return new FakeDomNode(tagName) as unknown as HTMLElement;
    },
    createElementNS(ns: string, qualifiedName: string) {
      return new FakeDomNode(qualifiedName, ns) as unknown as Element;
    },
  };
}

describe("Wave 1B creator-craft pure-DOM helpers & stylesheet contract", () => {
  it("builds pure-DOM SVG verification icons with zero innerHTML for all statuses", () => {
    const doc = createFakeDoc();
    for (const [status, expectedPath] of [
      ["passed", "M5.3 8.2l1.8 1.8 3.6-3.8"],
      ["failed", "M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4"],
      ["unchecked", "M5.6 8h4.8"],
    ] as const) {
      const icon = createCraftVerifyIcon(status, doc) as unknown as FakeDomNode;
      expect(icon.tagName).toBe("span");
      expect(icon.className).toContain("turn-verify-icon");
      expect(icon.className).toContain(`is-${status}`);
      expect(icon.getAttribute("aria-hidden")).toBe("true");
      expect(icon.children).toHaveLength(1);
      const svg = icon.children[0]!;
      expect(svg.tagName).toBe("svg");
      expect(svg.namespaceURI).toBe("http://www.w3.org/2000/svg");
      expect(svg.children.map((c) => c.tagName)).toEqual(["circle", "path"]);
      expect(svg.children[1]!.getAttribute("d")).toBe(expectedPath);
    }
  });

  it("builds empty stream intro via pure textContent without innerHTML", () => {
    const doc = createFakeDoc();
    const intro = createCraftEmptyStreamIntro("安静的创作流欢迎提示", doc) as unknown as FakeDomNode;
    expect(intro.className).toContain("msg-agent");
    expect(intro.children).toHaveLength(1);
    expect(intro.children[0]!.className).toBe("agent-prose");
    expect(intro.children[0]!.textContent).toBe("安静的创作流欢迎提示");
  });

  it("maps timeline overall statuses to semantic craft tone classes", () => {
    expect(resolveTimelineToneClass("running")).toBe("is-running");
    expect(resolveTimelineToneClass("done")).toBe("is-done");
    expect(resolveTimelineToneClass("error")).toBe("is-error");
    expect(resolveTimelineToneClass("cancelled")).toBe("is-cancelled");
  });

  it("computes viewport-clamped stage More popover placement above bottom HUD at 960x720 and 1440x900", () => {
    const bottomAnchor = { top: 682, bottom: 708, left: 880, right: 946, width: 66, height: 26 };
    const layout960 = computeStageMorePopoverLayout(
      bottomAnchor,
      { width: 184, height: 190 },
      { width: 960, height: 720 },
    );
    expect(layout960.placement).toBe("above");
    expect(layout960.top).toBe(682 - 190 - 8);
    expect(layout960.right).toBe(14);
    expect(layout960.top).toBeGreaterThanOrEqual(10);

    const topAnchor = { top: 44, bottom: 70, left: 1350, right: 1420, width: 70, height: 26 };
    const layoutTop = computeStageMorePopoverLayout(
      topAnchor,
      { width: 184, height: 190 },
      { width: 1440, height: 900 },
    );
    expect(layoutTop.placement).toBe("below");
    expect(layoutTop.top).toBe(78);
    expect(layoutTop.right).toBe(20);

    // Clamps right edge cleanly even on ultra-narrow viewports
    const narrowLayout = computeStageMorePopoverLayout(
      { top: 600, bottom: 626, left: 20, right: 80, width: 60, height: 26 },
      { width: 184, height: 180 },
      { width: 320, height: 680 },
    );
    expect(narrowLayout.right).toBeLessThanOrEqual(320 - 184 - 10);
    expect(narrowLayout.top).toBeGreaterThanOrEqual(10);
  });

  it("resolves stage HUD compact density below the narrow-stage threshold", () => {
    expect(resolveStageHudDensity(STAGE_HUD_COMPACT_BREAKPOINT_PX + 80)).toBe("regular");
    expect(resolveStageHudDensity(STAGE_HUD_COMPACT_BREAKPOINT_PX)).toBe("compact");
    expect(resolveStageHudDensity(540)).toBe("compact");
    expect(resolveStageHudDensity(0)).toBe("regular");
  });

  it("declares Apple Craft dark elevation tokens, frosted glass bars, and light theme parity in creator-craft.css", async () => {
    const css = await readFile(new URL("./creator-craft.css", import.meta.url), "utf8");
    expect(css).toContain("--pm-app: #0b0c0f;");
    expect(css).toContain("--pm-pane: #101217;");
    expect(css).toContain("--pm-stage-bg: #090a0d;");
    expect(css).toContain("rgba(255, 255, 255, 0.065)");
    expect(css).toContain("rgba(255, 255, 255, 0.075)");
    expect(css).toContain("rgba(255, 255, 255, 0.035)");
    expect(css).toContain("rgba(255, 255, 255, 0.045)");
    expect(css).toContain("rgba(255, 255, 255, 0.16)");
    expect(css).toContain("rgba(16, 18, 23, 0.78)");
    expect(css).toContain("backdrop-filter: blur(18px)");
    expect(css).toContain('[data-theme="light"]');
    expect(css).toContain("tabular-nums");

    const streamTs = await readFile(new URL("../stream-view.ts", import.meta.url), "utf8");
    expect(streamTs).not.toMatch(/\.innerHTML\s*=/);
  });
});
