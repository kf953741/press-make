/**
 * Diegetic in-game card surface mounting helper for choice, upgrade, shop, reward,
 * chapter, and settlement cards. Enforces world-material frames (9-slice art skin or
 * seeded procedural surface texture + shape motif) and painted badge artwork slots,
 * preventing fallback to generic dark-glass Web SaaS cards.
 */
import {
  applyUiSurfaceTokens,
  createVisualDirection,
  getShapeClipPathCss,
  getShapeRadiusCss,
  type GameVisualDirection,
  type GameVisualDirectionInput,
} from "./tokens.js";
import {
  mountNineSliceSkinLayer,
  type MountedNineSliceHandle,
  type UiSkinDescriptorLike,
} from "./nine-slice.js";
import { createProceduralSurfaceTexture } from "./procedural-texture.js";

export type DiegeticCardKind =
  | "upgrade"
  | "choice"
  | "shop"
  | "reward"
  | "card"
  | "dialog"
  | "settlement";

export interface DiegeticCardSurfaceOptions {
  readonly kind?: DiegeticCardKind;
  readonly direction?: GameVisualDirectionInput;
  readonly frameSkin?: UiSkinDescriptorLike;
  readonly frameAssetUrl?: string;
  readonly badgeImageUrl?: string;
  readonly badgeAlt?: string;
  readonly badgeSizePx?: number;
  readonly textureSeed?: number;
  readonly fillCenter?: boolean;
}

export interface MountedDiegeticCardHandle {
  readonly host: HTMLElement;
  readonly direction: GameVisualDirection;
  readonly frameHandle?: MountedNineSliceHandle;
  readonly badgeImage?: HTMLImageElement;
  readonly usesNineSliceArt: boolean;
  dispose(): void;
}

export function mountDiegeticCardSurface(
  host: HTMLElement,
  options: DiegeticCardSurfaceOptions = {},
): MountedDiegeticCardHandle {
  const direction = createVisualDirection(options.direction);
  const kind: DiegeticCardKind = options.kind ?? "card";
  host.setAttribute("data-pm-card", kind);
  host.setAttribute("data-pm-surface", "card");
  applyUiSurfaceTokens(host, direction);

  const prevClip = host.style.clipPath;
  const prevRadius = host.style.borderRadius;
  const prevBorder = host.style.border;
  const prevBgColor = host.style.backgroundColor;
  const prevBgImage = host.style.backgroundImage;

  const clipCss = getShapeClipPathCss(direction.shapeMotif);
  const radiusCss = getShapeRadiusCss(direction.shapeMotif);
  host.style.borderRadius = radiusCss;
  if (clipCss !== "none") host.style.clipPath = clipCss;
  host.style.backgroundColor = direction.surfaceElevated;
  host.style.border = `2px solid ${direction.surfaceBorder}`;

  let frameHandle: MountedNineSliceHandle | undefined;
  let usesNineSliceArt = false;
  if (options.frameSkin) {
    frameHandle = mountNineSliceSkinLayer(host, options.frameSkin, {
      ...(options.frameAssetUrl ? { assetUrl: options.frameAssetUrl } : {}),
      ...(options.fillCenter !== undefined ? { fillCenter: options.fillCenter } : {}),
    });
    usesNineSliceArt = frameHandle.mode === "nine-slice";
  }

  if (!usesNineSliceArt) {
    const tex = createProceduralSurfaceTexture({
      style: direction.materialWash === "none" ? "brushed-metal" : direction.materialWash,
      seed: options.textureSeed ?? 17,
      width: 96,
      height: 96,
      documentRef: host.ownerDocument,
    });
    if (tex.dataUrl) {
      host.style.backgroundImage = `url("${tex.dataUrl}")`;
    }
  }

  let badgeImage: HTMLImageElement | undefined;
  if (options.badgeImageUrl) {
    const doc = host.ownerDocument;
    const img = doc.createElement("img");
    img.className = "pm-ui-card-badge-art";
    img.setAttribute("data-pm-card-badge", "true");
    img.src = options.badgeImageUrl;
    img.alt = options.badgeAlt ?? "";
    const size = Math.max(24, Math.round(options.badgeSizePx ?? 56));
    img.style.width = `${size}px`;
    img.style.height = `${size}px`;
    img.style.objectFit = "contain";
    img.style.display = "block";
    img.style.position = "relative";
    img.style.zIndex = "1";
    badgeImage = img;
    const insertRef = frameHandle ? frameHandle.layer.nextSibling : host.firstChild;
    if (insertRef) host.insertBefore(img, insertRef);
    else host.appendChild(img);
  }

  return {
    host,
    direction,
    ...(frameHandle ? { frameHandle } : {}),
    ...(badgeImage ? { badgeImage } : {}),
    usesNineSliceArt,
    dispose() {
      frameHandle?.dispose();
      badgeImage?.parentNode?.removeChild(badgeImage);
      host.removeAttribute("data-pm-card");
      host.removeAttribute("data-pm-surface");
      host.style.clipPath = prevClip;
      host.style.borderRadius = prevRadius;
      host.style.border = prevBorder;
      host.style.backgroundColor = prevBgColor;
      host.style.backgroundImage = prevBgImage;
    },
  };
}
