import { describe, expect, it } from "vitest";
import {
  mountDiegeticCardSurface,
  mountNineSliceSkinLayer,
  mountUiSkinBundle,
  mountUniversalUiSurface,
  type UiSkinBundleDescriptorLike,
  type UiSkinDescriptorLike,
} from "./index.js";

class MockStyle {
  private readonly props = new Map<string, { value: string; priority: string }>();
  position = "";
  inset = "";
  top = "";
  right = "";
  bottom = "";
  left = "";
  height = "";
  opacity = "";
  pointerEvents = "";
  boxSizing = "";
  zIndex = "";
  backgroundImage = "";
  backgroundRepeat = "";
  backgroundPosition = "";
  backgroundSize = "";
  borderStyle = "";
  borderColor = "";
  borderWidth = "";
  borderImageSource = "";
  borderImageSlice = "";
  borderImageRepeat = "";
  borderRadius = "";
  border = "";
  backgroundColor = "";
  clipPath = "";
  objectFit = "";
  display = "";
  fontSize = "";
  width = "";

  setProperty(name: string, value: string, priority = ""): void {
    this.props.set(name, { value, priority });
  }
  getPropertyValue(name: string): string {
    return this.props.get(name)?.value ?? "";
  }
  getPropertyPriority(name: string): string {
    return this.props.get(name)?.priority ?? "";
  }
  removeProperty(name: string): void {
    this.props.delete(name);
  }
}

class MockElement {
  readonly tagName: string;
  readonly ownerDocument: MockDocument;
  readonly style = new MockStyle();
  readonly attributes = new Map<string, string>();
  readonly children: MockElement[] = [];
  parentNode: MockElement | null = null;
  className = "";
  id = "";
  type = "";
  textContent = "";
  hidden = false;
  tabIndex = 0;
  alt = "";
  src = "";

  get nextSibling(): MockElement | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
  }

  constructor(tagName: string, ownerDocument: MockDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): MockElement | null {
    return this.children[0] ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  appendChild<T extends MockElement>(child: T): T {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore<T extends MockElement>(child: T, ref: MockElement | null): T {
    child.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    return child;
  }
  removeChild(child: MockElement): void {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
  focusCount = 0;
  addEventListener(): void {}
  removeEventListener(): void {}
  focus(): void {
    this.focusCount += 1;
  }
  querySelector(selector: string): MockElement | null {
    const all = this.querySelectorAll(selector);
    return all[0] ?? null;
  }
  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = [];
    const visit = (node: MockElement) => {
      for (const child of node.children) {
        if (matchesSimpleSelector(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function matchesSimpleSelector(el: MockElement, selector: string): boolean {
  const attrMatch = /^([a-z0-9_-]*)\[([a-z0-9_-]+)(?:="([^"]*)")?\]$/i.exec(selector.trim());
  if (attrMatch) {
    const [, tag, attr, expected] = attrMatch;
    if (tag && el.tagName !== tag.toUpperCase()) return false;
    const actual = el.getAttribute(attr!);
    if (actual === null) return false;
    return expected === undefined ? true : actual === expected;
  }
  if (selector.startsWith(".")) {
    const cls = selector.slice(1);
    return el.className.split(/\s+/).includes(cls);
  }
  return el.tagName === selector.toUpperCase();
}

class MockDocument {
  readonly head: MockElement;
  readonly body: MockElement;
  readonly defaultView = {
    devicePixelRatio: 2,
    getComputedStyle: () => ({ position: "static" }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  constructor() {
    this.head = new MockElement("head", this);
    this.body = new MockElement("body", this);
  }

  createElement(tag: string): MockElement {
    return new MockElement(tag, this);
  }
  createElementNS(_ns: string, tag: string): MockElement {
    return new MockElement(tag, this);
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

describe("@pressmake/game-sdk/ui-surface — Safe 9-Slice & ornament-only Fallback Contract", () => {
  const validatedFrame: UiSkinDescriptorLike = {
    schemaVersion: 1,
    role: "frame",
    path: "assets/ui/skin-frame.png",
    sha256: "a".repeat(64),
    width: 64,
    height: 64,
    dpr: 2,
    insets: { top: 12, right: 12, bottom: 12, left: 12 },
    contentPadding: { top: 10, right: 10, bottom: 10, left: 10 },
    edgeMode: "stretch",
    confidence: "validated",
  };

  const ornamentOnlyFrame: UiSkinDescriptorLike = {
    schemaVersion: 1,
    role: "frame",
    path: "assets/ui/skin-frame-crested.png",
    sha256: "b".repeat(64),
    width: 64,
    height: 64,
    dpr: 2,
    insets: { top: 12, right: 12, bottom: 12, left: 12 },
    contentPadding: { top: 10, right: 10, bottom: 10, left: 10 },
    edgeMode: "stretch",
    confidence: "ornament-only",
  };

  const emblemDescriptor: UiSkinDescriptorLike = {
    schemaVersion: 1,
    role: "emblem",
    path: "assets/ui/skin-emblem.png",
    sha256: "c".repeat(64),
    width: 48,
    height: 48,
    dpr: 2,
    insets: { top: 0, right: 0, bottom: 0, left: 0 },
    contentPadding: { top: 0, right: 0, bottom: 0, left: 0 },
    edgeMode: "stretch",
    confidence: "ornament-only",
  };

  it("mounts validated 9-slice frame via decorative border-image and falls back safely on ornament-only", () => {
    const doc = new MockDocument();
    const host = doc.createElement("div") as unknown as HTMLElement;

    // 1. Validated 9-slice frame
    const handle = mountNineSliceSkinLayer(host, validatedFrame);
    expect(handle.mode).toBe("nine-slice");
    expect(handle.preservesOfflineBaseFrame).toBe(false);
    expect(host.getAttribute("data-pm-base-frame-preserved")).toBe("false");
    expect(handle.layer.style.pointerEvents).toBe("none");
    expect(handle.layer.getAttribute("aria-hidden")).toBe("true");
    expect(handle.layer.style.borderImageSource).toBe('url("assets/ui/skin-frame.png")');
    expect(handle.layer.style.borderImageSlice).toBe("12 12 12 12 fill");
    expect(host.style.getPropertyValue("--pm-skin-pad-top")).toBe("5px");

    // 2. Downgrade / update to ornament-only frame -> MUST preserve offline base frame & contrast!
    handle.update(ornamentOnlyFrame);
    expect(handle.mode).toBe("ornament-only");
    expect(handle.preservesOfflineBaseFrame).toBe(true);
    expect(host.getAttribute("data-pm-base-frame-preserved")).toBe("true");
    expect(handle.layer.getAttribute("data-pm-skin-mode")).toBe("ornament-only");
    expect(handle.layer.getAttribute("data-pm-ornament-safe-contrast")).toBe("true");
    expect(handle.layer.style.pointerEvents).toBe("none");
    expect(handle.layer.style.borderImageSource).toBe("none");
    expect(handle.layer.style.borderWidth).toBe("0px");
    expect(handle.layer.hidden).toBe(true);
    expect(handle.layer.style.backgroundImage).toBe("none");
    expect(host.style.position).toBe("");
    // Skin padding override is cleared so the verified base frame padding stays intact
    expect(host.style.getPropertyValue("--pm-skin-pad-top")).toBe("");

    // 3. Dispose restores host attributes cleanly
    handle.dispose();
    expect(host.getAttribute("data-pm-base-frame-preserved")).toBeNull();
  });

  it("preserves verified stretchable base frame, live text contrast CSS, focus rings, and >=44x44 hitboxes in UniversalUiSurface on ornament-only bundle", () => {
    const doc = new MockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const bundle: UiSkinBundleDescriptorLike = {
      schemaVersion: 1,
      kind: "pressmake.ui-skin.bundle",
      bundleId: "uiskin-ornament-test",
      emblem: emblemDescriptor,
      // A bundle-level rejection still wins over an individually validated descriptor.
      frame: validatedFrame,
      frameRenderMode: "ornament-only",
    };

    const surface = mountUniversalUiSurface({
      container: container as unknown as HTMLElement,
      title: "Jade Duel",
      subtitle: "Defend the sunlit ridge",
      skinBundle: bundle,
    });

    const styleEl = doc.head.querySelector("style[data-pm-universal-ui-style]");
    expect(styleEl).not.toBeNull();
    const css = styleEl!.textContent;
    // Verified offline base frame styles, focus rings, and >=44x44 hitboxes remain intact
    expect(css).toContain(".pm-ui-panel");
    expect(css).toContain("border: 2px solid var(--pm-ui-border)");
    expect(css).toContain(".pm-ui-btn:focus-visible");
    expect(css).toContain("outline: 3px solid var(--pm-ui-focus)");
    expect(css).toContain("min-width: 48px;");
    expect(css).toContain("min-height: 48px;");
    expect(css).toContain("min-height: 44px;");
    expect(css).toContain(".pm-ui-btn > :not(.pm-ui-skin-layer)");
    expect(css).toContain(".pm-ui-panel > :not(.pm-ui-skin-layer)");

    // Panels preserved their offline base frame while mounting ornament-only layers non-destructively
    const panels = (surface.root as unknown as MockElement).querySelectorAll(".pm-ui-panel");
    expect(panels).toHaveLength(2);
    for (const panel of panels) {
      expect(panel.getAttribute("data-pm-base-frame-preserved")).toBe("true");
      const layer = panel.querySelector(".pm-ui-skin-layer");
      expect(layer).not.toBeNull();
      expect(layer!.getAttribute("data-pm-skin-mode")).toBe("ornament-only");
      expect(layer!.getAttribute("data-pm-ornament-safe-contrast")).toBe("true");
      expect(layer!.style.pointerEvents).toBe("none");
      expect(layer!.style.borderImageSource).toBe("none");
      expect(layer!.style.backgroundImage).toBe("none");
      expect(layer!.hidden).toBe(true);
    }

    // Dedicated emblem box mounts centered at full opacity
    const emblemBox = (surface.root as unknown as MockElement).querySelector(".pm-ui-emblem");
    expect(emblemBox).not.toBeNull();
    const emblemLayer = emblemBox!.querySelector(".pm-ui-skin-layer");
    expect(emblemLayer?.getAttribute("data-pm-skin-role")).toBe("emblem");
    expect(emblemLayer?.style.opacity).toBe("1");

    surface.unmount();
  });

  it("mounts a 2-asset bundle cleanly via mountUiSkinBundle and reports preservesOfflineBaseFrame", () => {
    const doc = new MockDocument();
    const emblemHost = doc.createElement("div") as unknown as HTMLElement;
    const frameHost = doc.createElement("div") as unknown as HTMLElement;
    const buttonHost = doc.createElement("button") as unknown as HTMLElement;

    const mounted = mountUiSkinBundle(
      { emblemHost, frameHost, buttonHost },
      {
        emblem: emblemDescriptor,
        frame: ornamentOnlyFrame,
        button: { ...ornamentOnlyFrame, role: "button" },
      },
    );

    expect(mounted.frameMode).toBe("ornament-only");
    expect(mounted.preservesOfflineBaseFrame).toBe(true);
    expect(frameHost.getAttribute("data-pm-base-frame-preserved")).toBe("true");
    expect(buttonHost.getAttribute("data-pm-base-frame-preserved")).toBe("true");
    expect(mounted.button?.layer.style.pointerEvents).toBe("none");
    expect(mounted.button?.layer.getAttribute("data-pm-ornament-safe-contrast")).toBe("true");
    mounted.dispose();
  });

  it("preserves focus in permitted frames and waits for activation or document focus in restricted frames", () => {
    const doc = new MockDocument() as MockDocument & { hasFocus?: () => boolean };
    const topWindow = {};
    let policyAllowsFocus = false;
    let isActive = false;
    let docFocused = false;
    doc.hasFocus = () => docFocused;
    Object.assign(doc, {
      featurePolicy: {
        features: () => ["focus-without-user-activation"],
        allowsFeature: (feature: string) => feature === "focus-without-user-activation" && policyAllowsFocus,
      },
    });
    Object.assign(doc.defaultView, {
      top: topWindow,
      navigator: {
        userActivation: {
          get isActive() {
            return isActive;
          },
        },
      },
    });
    const host = doc.createElement("div");
    doc.body.appendChild(host);
    const surface = mountUniversalUiSurface({
      container: host as unknown as HTMLElement,
      title: "Focus Policy Test",
    });

    const buttons = (surface.root as unknown as MockElement).querySelectorAll("button");
    const replayBtn = buttons.find((b) => b.id === "btn-restart")!;
    const startBtn = buttons.find((b) => b.id === "btn-start")!;
    expect(replayBtn).toBeDefined();
    expect(startBtn).toBeDefined();

    // Framed + unactivated + unfocused: phase transition must not trigger focus-without-user-activation
    surface.update({ phase: "failed" });
    expect(replayBtn.focusCount).toBe(0);
    surface.update({ phase: "menu" });
    expect(startBtn.focusCount).toBe(0);

    // Once user activation is active, focusing is allowed
    isActive = true;
    surface.update({ phase: "cleared" });
    expect(replayBtn.focusCount).toBe(1);

    // Once activation expires but the iframe already holds document focus, focusing remains allowed
    isActive = false;
    docFocused = true;
    surface.update({ phase: "menu" });
    expect(startBtn.focusCount).toBe(1);

    // A normal embed can move focus before receiving its first user gesture.
    docFocused = false;
    policyAllowsFocus = true;
    surface.update({ phase: "failed" });
    expect(replayBtn.focusCount).toBe(2);

    surface.unmount();
  });

  it("mounts diegetic in-game card surfaces with validated 9-slice skin and painted badge <img>, and cleans up on dispose", () => {
    const doc = new MockDocument();
    const host = doc.createElement("button") as unknown as HTMLElement;

    const handle = mountDiegeticCardSurface(host, {
      kind: "upgrade",
      direction: { preset: "arcade-fighting" },
      frameSkin: validatedFrame,
      badgeImageUrl: "assets/ui/badge-overdrive.png",
      badgeAlt: "Overdrive",
      badgeSizePx: 52,
    });

    expect(handle.usesNineSliceArt).toBe(true);
    expect(host.getAttribute("data-pm-card")).toBe("upgrade");
    expect(host.getAttribute("data-pm-surface")).toBe("card");
    expect(handle.frameHandle?.layer.style.borderImageSource).toBe('url("assets/ui/skin-frame.png")');
    expect(handle.badgeImage?.getAttribute("data-pm-card-badge")).toBe("true");
    expect(handle.badgeImage?.style.width).toBe("52px");
    expect(host.style.border).toBe("2px solid #c8a96e");

    handle.dispose();
    expect(host.getAttribute("data-pm-card")).toBeNull();
    expect(host.getAttribute("data-pm-surface")).toBeNull();
    expect((host as unknown as MockElement).children).toHaveLength(0);
  });
});
