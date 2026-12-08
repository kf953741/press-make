import { z } from "zod";
import { assertTrackedSourcePath, isOfflineArtSourcePath, isValidSha256Hex } from "./codec.js";

export const DEFAULT_UI_SKIN_EMBLEM_SLOT_ID = "ui-skin-emblem";
export const DEFAULT_UI_SKIN_FRAME_SLOT_ID = "ui-skin-frame";
export const DEFAULT_UI_SKIN_EMBLEM_PATH = "assets/ui/skin-emblem.png";
export const DEFAULT_UI_SKIN_FRAME_PATH = "assets/ui/skin-frame.png";
export const DEFAULT_UI_SKIN_DESCRIPTOR_PATH = "assets/ui/ui-skin.descriptor.json";

function isUiAssetPath(path: string, extension: string): boolean {
  try {
    assertTrackedSourcePath(path);
    return path.startsWith("assets/") && path.toLowerCase().endsWith(extension) && !isOfflineArtSourcePath(path);
  } catch {
    return false;
  }
}

export const UiSkinPngPathSchema = z.string().trim().max(256)
  .transform((path) => path.replace(/^\.\//, ""))
  .refine((path) => isUiAssetPath(path, ".png"), "UI skin PNG must be a safe runtime path under assets/");
export const UiSkinDescriptorPathSchema = z.string().trim().max(256)
  .transform((path) => path.replace(/^\.\//, ""))
  .refine((path) => isUiAssetPath(path, ".json"), "UI skin descriptor must be a safe JSON path under assets/");
export const UiSkinSlotIdSchema = z.string().trim().min(1).max(128)
  .refine((id) => !id.includes("/") && isUiAssetPath(`assets/${id}.png`, ".png"), "Invalid UI skin slot ID");

export const UiSkinOutputsSchema = z.object({
  emblemPath: UiSkinPngPathSchema.optional(),
  framePath: UiSkinPngPathSchema.optional(),
  descriptorPath: UiSkinDescriptorPathSchema.optional(),
  emblemSlotId: UiSkinSlotIdSchema.optional(),
  frameSlotId: UiSkinSlotIdSchema.optional(),
});

export function resolveUiSkinOutputs(raw: unknown) {
  const {
    emblemPath = DEFAULT_UI_SKIN_EMBLEM_PATH,
    framePath = DEFAULT_UI_SKIN_FRAME_PATH,
    descriptorPath = DEFAULT_UI_SKIN_DESCRIPTOR_PATH,
    emblemSlotId = DEFAULT_UI_SKIN_EMBLEM_SLOT_ID,
    frameSlotId = DEFAULT_UI_SKIN_FRAME_SLOT_ID,
  } = UiSkinOutputsSchema.parse(raw);
  if (emblemPath.toLowerCase() === framePath.toLowerCase()) {
    throw new Error("emblemPath and framePath must be distinct files");
  }
  if (emblemSlotId.toLowerCase() === frameSlotId.toLowerCase()) {
    throw new Error("emblemSlotId and frameSlotId must be distinct");
  }
  return { emblemPath, framePath, descriptorPath, emblemSlotId, frameSlotId };
}

export type UiSkinAssetRole = "emblem" | "frame" | "button" | "icon";
export type UiSkinEdgeMode = "stretch" | "repeat" | "round";
export type UiSkinConfidence = "validated" | "ornament-only";
export type UiSkinAlphaMode = "native-alpha" | "chroma-keyed" | "opaque";

export interface UiSkinInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export type UiSkinContentPadding = UiSkinInsets;

export type UiNineSliceRejectReason =
  | "IMAGE_TOO_SMALL"
  | "INVALID_INSETS"
  | "EMPTY_FRAME"
  | "NON_POSITIVE_CENTER"
  | "INSUFFICIENT_CONTENT_PADDING"
  | "CENTER_ORNAMENT_DETECTED"
  | "SKEWED_FRAME_DETECTED"
  | "CORNER_EDGE_JOIN_MISMATCH"
  | "STRETCH_DISTORTION_DETECTED";

export interface UiSkinDescriptor {
  readonly schemaVersion: 1;
  readonly role: UiSkinAssetRole;
  readonly path: string;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly insets: UiSkinInsets;
  readonly contentPadding: UiSkinContentPadding;
  readonly edgeMode: UiSkinEdgeMode;
  readonly confidence: UiSkinConfidence;
  readonly alphaMode: UiSkinAlphaMode;
  readonly warnings?: readonly string[];
}

export interface UiSkinFallbackContract {
  readonly preserveOfflineBaseFrame: boolean;
  readonly ornamentPlacement: "header-crest" | "none";
  readonly minTouchHitboxPx: 44;
  readonly preserveLiveTextContrast: true;
  readonly preserveFocusRings: true;
  readonly reasons: readonly UiNineSliceRejectReason[];
}

export interface UiSkinBundleDescriptor {
  readonly schemaVersion: 1;
  readonly kind: "pressmake.ui-skin.bundle";
  readonly bundleId: string;
  readonly createdAt: string;
  readonly themePrompt?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly descriptorPath: string;
  readonly emblemSlotId: string;
  readonly frameSlotId: string;
  readonly emblem: UiSkinDescriptor;
  readonly frame: UiSkinDescriptor;
  readonly frameRenderMode: "nine-slice" | "ornament-only";
  readonly fallbackContract: UiSkinFallbackContract;
  readonly bundleSha256: string;
}

// The active descriptor can be restored independently of the files left by earlier revisions.
export const UiSkinSha256Schema = z.string().refine(isValidSha256Hex).transform((hash) => hash.toLowerCase());
export const UiSkinDescriptorBindingsSchema = z.record(UiSkinDescriptorPathSchema, UiSkinSha256Schema.nullable());

const uiSkinImageBindingSchema = z.object({ path: UiSkinPngPathSchema, sha256: UiSkinSha256Schema });
export const UiSkinBundleBindingSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("pressmake.ui-skin.bundle"),
  descriptorPath: UiSkinDescriptorPathSchema,
  emblemSlotId: UiSkinSlotIdSchema,
  frameSlotId: UiSkinSlotIdSchema,
  emblem: uiSkinImageBindingSchema.extend({ role: z.literal("emblem") }),
  frame: uiSkinImageBindingSchema.extend({ role: z.literal("frame") }),
});
