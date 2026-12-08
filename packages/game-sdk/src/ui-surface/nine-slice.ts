/**
 * Engine-agnostic 9-slice art skin mounting for DOM (`border-image` decorative layer)
 * and Canvas/Phaser 9-draw rect computation + resize cache.
 */

export interface UiSkinInsetsLike {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface UiSkinDescriptorLike {
  readonly schemaVersion?: 1;
  readonly role: "emblem" | "frame" | "button" | "icon";
  readonly path: string;
  readonly sha256?: string;
  readonly width: number;
  readonly height: number;
  readonly dpr?: number;
  readonly insets: UiSkinInsetsLike;
  readonly contentPadding?: UiSkinInsetsLike;
  readonly edgeMode: "stretch" | "repeat" | "round";
  readonly confidence: "validated" | "ornament-only";
}

export interface NineSliceRegionRect {
  readonly region:
    | "top-left"
    | "top"
    | "top-right"
    | "left"
    | "center"
    | "right"
    | "bottom-left"
    | "bottom"
    | "bottom-right";
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
  readonly dx: number;
  readonly dy: number;
  readonly dw: number;
  readonly dh: number;
}

export interface MountedNineSliceHandle {
  readonly layer: HTMLElement;
  readonly mode: "nine-slice" | "ornament-only";
  /** True when the verified stretchable offline base frame on the host element is preserved intact. */
  readonly preservesOfflineBaseFrame: boolean;
  update(nextSkin: UiSkinDescriptorLike, assetUrl?: string): void;
  dispose(): void;
}

export interface UiSkinBundleDescriptorLike {
  readonly schemaVersion?: 1;
  readonly kind?: "pressmake.ui-skin.bundle";
  readonly bundleId?: string;
  readonly emblem?: UiSkinDescriptorLike;
  readonly frame?: UiSkinDescriptorLike;
  readonly button?: UiSkinDescriptorLike;
  readonly frameRenderMode?: "nine-slice" | "ornament-only";
}

export interface MountedUiSkinBundleHandle {
  readonly emblem?: MountedNineSliceHandle;
  readonly frame?: MountedNineSliceHandle;
  readonly button?: MountedNineSliceHandle;
  readonly frameMode: "nine-slice" | "ornament-only" | "none";
  readonly preservesOfflineBaseFrame: boolean;
  dispose(): void;
}

/**
 * Computes exact source/destination rectangles for 9-slice Canvas 2D / Phaser rendering.
 */
export function computeNineSliceRegions(
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  insets: UiSkinInsetsLike,
  dpr = 1,
): NineSliceRegionRect[] {
  const safeDpr = Math.max(0.25, Number.isFinite(dpr) ? dpr : 1);
  const sL = Math.max(0, Math.min(srcW, Math.round(insets.left)));
  const sR = Math.max(0, Math.min(srcW - sL, Math.round(insets.right)));
  const sT = Math.max(0, Math.min(srcH, Math.round(insets.top)));
  const sB = Math.max(0, Math.min(srcH - sT, Math.round(insets.bottom)));
  const sCW = Math.max(0, srcW - sL - sR);
  const sCH = Math.max(0, srcH - sT - sB);

  const rawDL = sL / safeDpr;
  const rawDR = sR / safeDpr;
  const rawDT = sT / safeDpr;
  const rawDB = sB / safeDpr;

  const hScale = rawDL + rawDR > dstW && rawDL + rawDR > 0 ? dstW / (rawDL + rawDR) : 1;
  const vScale = rawDT + rawDB > dstH && rawDT + rawDB > 0 ? dstH / (rawDT + rawDB) : 1;

  const dL = rawDL * hScale;
  const dR = rawDR * hScale;
  const dT = rawDT * vScale;
  const dB = rawDB * vScale;
  const dCW = Math.max(0, dstW - dL - dR);
  const dCH = Math.max(0, dstH - dT - dB);

  const rects: NineSliceRegionRect[] = [
    { region: "top-left", sx: 0, sy: 0, sw: sL, sh: sT, dx: 0, dy: 0, dw: dL, dh: dT },
    { region: "top", sx: sL, sy: 0, sw: sCW, sh: sT, dx: dL, dy: 0, dw: dCW, dh: dT },
    { region: "top-right", sx: srcW - sR, sy: 0, sw: sR, sh: sT, dx: dstW - dR, dy: 0, dw: dR, dh: dT },
    { region: "left", sx: 0, sy: sT, sw: sL, sh: sCH, dx: 0, dy: dT, dw: dL, dh: dCH },
    { region: "center", sx: sL, sy: sT, sw: sCW, sh: sCH, dx: dL, dy: dT, dw: dCW, dh: dCH },
    { region: "right", sx: srcW - sR, sy: sT, sw: sR, sh: sCH, dx: dstW - dR, dy: dT, dw: dR, dh: dCH },
    { region: "bottom-left", sx: 0, sy: srcH - sB, sw: sL, sh: sB, dx: 0, dy: dstH - dB, dw: dL, dh: dB },
    { region: "bottom", sx: sL, sy: srcH - sB, sw: sCW, sh: sB, dx: dL, dy: dstH - dB, dw: dCW, dh: dB },
    { region: "bottom-right", sx: srcW - sR, sy: srcH - sB, sw: sR, sh: sB, dx: dstW - dR, dy: dstH - dB, dw: dR, dh: dB },
  ];
  return rects.filter((r) => r.sw > 0 && r.sh > 0 && r.dw > 0 && r.dh > 0);
}

/**
 * Mounts an art-backed 9-slice skin on a decorative `pointer-events: none` overlay layer
 * so live text, localization, and button hitboxes stay completely independent of art geometry.
 */
export function mountNineSliceSkinLayer(
  host: HTMLElement,
  skin: UiSkinDescriptorLike,
  opts: { readonly assetUrl?: string; readonly fillCenter?: boolean } = {},
): MountedNineSliceHandle {
  const doc = host.ownerDocument;
  const layer = doc.createElement("div");
  layer.className = "pm-ui-skin-layer";
  layer.setAttribute("aria-hidden", "true");
  layer.setAttribute("data-pm-decorative", "true");
  layer.setAttribute("data-pm-skin-role", skin.role);
  layer.style.position = "absolute";
  layer.style.inset = "0";
  layer.style.pointerEvents = "none";
  layer.style.boxSizing = "border-box";
  layer.style.zIndex = "0";

  let currentMode: "nine-slice" | "ornament-only" = "ornament-only";
  let preservesOfflineBaseFrame = true;
  const previousPosition = host.style.position;
  const previousBaseFrameAttr = host.getAttribute("data-pm-base-frame-preserved");
  const needsPosition = (doc.defaultView?.getComputedStyle(host).position || previousPosition || "static") === "static";
  const edges = ["top", "right", "bottom", "left"] as const;
  const previousPadding = edges.map((edge) => {
    const property = `--pm-skin-pad-${edge}`;
    return [property, host.style.getPropertyValue(property), host.style.getPropertyPriority(property)] as const;
  });
  const restorePadding = () => {
    for (const [property, value, priority] of previousPadding) {
      if (value) host.style.setProperty(property, value, priority);
      else host.style.removeProperty(property);
    }
  };

  const applySkin = (next: UiSkinDescriptorLike, assetUrl?: string) => {
    const srcUrl = (assetUrl ?? next.path).replace(/["\\]/g, "\\$&");
    const dpr = Math.max(1, Number.isFinite(next.dpr) ? Number(next.dpr) : 1);
    const isStretchableRole = next.role === "frame" || next.role === "button";
    const isValidatedSlice =
      next.confidence === "validated" &&
      isStretchableRole &&
      edges.every((edge) => Number.isFinite(next.insets[edge]) && next.insets[edge] >= 1) &&
      next.insets.top + next.insets.bottom < next.height &&
      next.insets.left + next.insets.right < next.width;

    layer.setAttribute("data-pm-skin-role", next.role);
    restorePadding();
    if (isValidatedSlice) {
      currentMode = "nine-slice";
      preservesOfflineBaseFrame = false;
      host.setAttribute("data-pm-base-frame-preserved", "false");
      layer.setAttribute("data-pm-skin-mode", "nine-slice");
      layer.removeAttribute("data-pm-ornament-safe-contrast");
      layer.removeAttribute("data-pm-fallback-reason");
      layer.style.inset = "0";
      layer.style.top = "0";
      layer.style.right = "0";
      layer.style.bottom = "0";
      layer.style.left = "0";
      layer.style.height = "";
      layer.style.opacity = "1";
      layer.style.backgroundImage = "none";
      layer.style.borderStyle = "solid";
      layer.style.borderColor = "transparent";
      layer.style.borderWidth = edges.map((edge) => `${next.insets[edge] / dpr}px`).join(" ");
      layer.style.borderImageSource = `url("${srcUrl}")`;
      layer.style.borderImageSlice = `${Math.round(next.insets.top)} ${Math.round(next.insets.right)} ${Math.round(next.insets.bottom)} ${Math.round(next.insets.left)}${opts.fillCenter !== false ? " fill" : ""}`;
      layer.style.borderImageRepeat = next.edgeMode;
      if (next.contentPadding) {
        for (const edge of edges) {
          const padding = next.contentPadding[edge];
          if (Number.isFinite(padding) && padding >= 0) host.style.setProperty(`--pm-skin-pad-${edge}`, `${padding / dpr}px`);
        }
      }
    } else {
      currentMode = "ornament-only";
      preservesOfflineBaseFrame = true;
      layer.setAttribute("data-pm-skin-mode", "ornament-only");
      layer.style.borderWidth = "0px";
      layer.style.borderImageSource = "none";
      layer.style.backgroundImage = `url("${srcUrl}")`;
      layer.style.backgroundRepeat = "no-repeat";
      if (isStretchableRole) {
        // Safe ornament-only fallback: keep the verified stretchable offline base frame,
        // live text contrast, keyboard focus rings, and >=44x44 touch hitboxes untouched.
        host.setAttribute("data-pm-base-frame-preserved", "true");
        layer.setAttribute("data-pm-ornament-safe-contrast", "true");
        layer.setAttribute("data-pm-fallback-reason", "ornament-only");
        if (next.role === "frame") {
          layer.style.top = "4px";
          layer.style.left = "12px";
          layer.style.right = "12px";
          layer.style.bottom = "auto";
          layer.style.height = "28px";
          layer.style.backgroundPosition = "top center";
          layer.style.backgroundSize = "contain";
          layer.style.opacity = "0.28";
        } else {
          layer.style.inset = "0";
          layer.style.top = "0";
          layer.style.right = "0";
          layer.style.bottom = "0";
          layer.style.left = "0";
          layer.style.height = "";
          layer.style.backgroundPosition = "right 8px center";
          layer.style.backgroundSize = "auto 70%";
          layer.style.opacity = "0.22";
        }
      } else {
        // Dedicated emblem / icon box renders centered at full clarity.
        host.removeAttribute("data-pm-base-frame-preserved");
        layer.removeAttribute("data-pm-ornament-safe-contrast");
        layer.removeAttribute("data-pm-fallback-reason");
        layer.style.inset = "0";
        layer.style.top = "0";
        layer.style.right = "0";
        layer.style.bottom = "0";
        layer.style.left = "0";
        layer.style.height = "";
        layer.style.opacity = "1";
        layer.style.backgroundPosition = "center";
        layer.style.backgroundSize = `min(100%, ${Math.max(1, next.width / dpr)}px) auto`;
      }
    }
  };

  if (needsPosition) host.style.position = "relative";
  applySkin(skin, opts.assetUrl);
  if (host.firstChild) {
    host.insertBefore(layer, host.firstChild);
  } else {
    host.appendChild(layer);
  }

  return {
    layer,
    get mode() {
      return currentMode;
    },
    get preservesOfflineBaseFrame() {
      return preservesOfflineBaseFrame;
    },
    update(nextSkin, assetUrl) {
      applySkin(nextSkin, assetUrl);
    },
    dispose() {
      layer.parentNode?.removeChild(layer);
      restorePadding();
      if (previousBaseFrameAttr === null) host.removeAttribute("data-pm-base-frame-preserved");
      else host.setAttribute("data-pm-base-frame-preserved", previousBaseFrameAttr);
      if (needsPosition && host.style.position === "relative") host.style.position = previousPosition;
    },
  };
}

/**
 * Mounts a 2-asset UI skin bundle (emblem + frame, plus optional button skin) onto host elements.
 * When `bundle.frame` is classified `ornament-only`, the frame host's verified stretchable offline
 * base frame, text contrast, focus rings, and touch hitboxes remain strictly preserved.
 */
export function mountUiSkinBundle(
  hosts: {
    readonly emblemHost?: HTMLElement | null;
    readonly frameHost?: HTMLElement | null;
    readonly buttonHost?: HTMLElement | null;
  },
  bundle: UiSkinBundleDescriptorLike,
  opts: {
    readonly emblemUrl?: string;
    readonly frameUrl?: string;
    readonly buttonUrl?: string;
    readonly fillCenter?: boolean;
  } = {},
): MountedUiSkinBundleHandle {
  const emblem =
    hosts.emblemHost && bundle.emblem
      ? mountNineSliceSkinLayer(hosts.emblemHost, bundle.emblem, {
          ...(opts.emblemUrl ? { assetUrl: opts.emblemUrl } : {}),
        })
      : undefined;
  const frame =
    hosts.frameHost && bundle.frame
      ? mountNineSliceSkinLayer(hosts.frameHost, bundle.frame, {
          ...(opts.frameUrl ? { assetUrl: opts.frameUrl } : {}),
          ...(opts.fillCenter !== undefined ? { fillCenter: opts.fillCenter } : {}),
        })
      : undefined;
  const button =
    hosts.buttonHost && bundle.button
      ? mountNineSliceSkinLayer(hosts.buttonHost, bundle.button, {
          ...(opts.buttonUrl ? { assetUrl: opts.buttonUrl } : {}),
          ...(opts.fillCenter !== undefined ? { fillCenter: opts.fillCenter } : {}),
        })
      : undefined;

  return {
    ...(emblem ? { emblem } : {}),
    ...(frame ? { frame } : {}),
    ...(button ? { button } : {}),
    get frameMode() {
      return frame ? frame.mode : "none";
    },
    get preservesOfflineBaseFrame() {
      return frame ? frame.preservesOfflineBaseFrame : true;
    },
    dispose() {
      emblem?.dispose();
      frame?.dispose();
      button?.dispose();
    },
  };
}

/**
 * Resize-keyed 9-slice draw cache for Canvas 2D renderers (or Phaser Canvas fallback).
 */
export function createCanvasNineSliceCache<TImage extends CanvasImageSource>(maxEntries = 16) {
  const cache = new Map<string, HTMLCanvasElement>();

  return {
    getOrRender(
      key: string,
      image: TImage,
      srcW: number,
      srcH: number,
      dstW: number,
      dstH: number,
      insets: UiSkinInsetsLike,
      dpr = 1,
      doc: Document | null = typeof document !== "undefined" ? document : null,
      sourceDpr = 1,
    ): HTMLCanvasElement | null {
      if (!doc || ![srcW, srcH, dstW, dstH].every((size) => Number.isFinite(size) && size > 0)) return null;
      const rw = Math.max(1, Math.round(dstW));
      const rh = Math.max(1, Math.round(dstH));
      const rdpr = Math.max(1, Math.min(3, Number.isFinite(dpr) ? dpr : 1));
      const cacheKey = JSON.stringify([key, srcW, srcH, rw, rh, rdpr, sourceDpr, insets.top, insets.right, insets.bottom, insets.left]);
      const hit = cache.get(cacheKey);
      if (hit?.ownerDocument === doc) {
        cache.delete(cacheKey);
        cache.set(cacheKey, hit);
        return hit;
      }
      const canvas = doc.createElement("canvas");
      canvas.width = Math.round(rw * rdpr);
      canvas.height = Math.round(rh * rdpr);
      const ctx = canvas.getContext?.("2d");
      if (!ctx) return null;
      ctx.scale(rdpr, rdpr);
      const rects = computeNineSliceRegions(srcW, srcH, rw, rh, insets, sourceDpr);
      for (const r of rects) {
        ctx.drawImage(image, r.sx, r.sy, r.sw, r.sh, r.dx, r.dy, r.dw, r.dh);
      }
      if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(cacheKey, canvas);
      return canvas;
    },
    clear() {
      cache.clear();
    },
    get size() {
      return cache.size;
    },
  };
}
