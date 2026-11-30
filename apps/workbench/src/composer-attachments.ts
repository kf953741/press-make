import type { UserPromptImageAttachment } from "@pressmake/protocol";

export const MAX_COMPOSER_ATTACHMENTS = 4;

export const MAX_ATTACHMENT_DATA_URL_LENGTH = 12 * 1024 * 1024;

export const ALLOWED_ATTACHMENT_MIME_TYPES = new Set<UserPromptImageAttachment["mediaType"]>([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

export function validateComposerAttachment(
  input: unknown,
): { ok: true; attachment: UserPromptImageAttachment } | { ok: false; reason: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, reason: "附件格式无效" };
  }
  const obj = input as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!id || id.length > 64) {
    return { ok: false, reason: "附件 ID 无效" };
  }
  const mediaType = typeof obj.mediaType === "string" ? obj.mediaType.toLowerCase() : "";
  if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(mediaType as UserPromptImageAttachment["mediaType"])) {
    return { ok: false, reason: "仅支持 PNG、JPEG 或 WebP 格式图片" };
  }
  const dataUrl = typeof obj.dataUrl === "string" ? obj.dataUrl.trim() : "";
  if (dataUrl.length < 20 || dataUrl.length > MAX_ATTACHMENT_DATA_URL_LENGTH) {
    return { ok: false, reason: "图片大小超出限制" };
  }
  const prefixMatch = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
  if (!prefixMatch) {
    return { ok: false, reason: "图片必须是有效的 base64 PNG/JPEG/WebP Data URL" };
  }
  if (prefixMatch[1]!.toLowerCase() !== mediaType) {
    return { ok: false, reason: "图片 MIME 类型与 Data URL 不一致" };
  }
  const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim().slice(0, 160) : undefined;
  return {
    ok: true,
    attachment: {
      id,
      ...(name ? { name } : {}),
      mediaType: mediaType as UserPromptImageAttachment["mediaType"],
      dataUrl,
    },
  };
}

export function appendComposerAttachment(
  list: readonly UserPromptImageAttachment[],
  candidate: unknown,
): { ok: true; next: UserPromptImageAttachment[] } | { ok: false; reason: string } {
  if (list.length >= MAX_COMPOSER_ATTACHMENTS) {
    return { ok: false, reason: `最多附带 ${MAX_COMPOSER_ATTACHMENTS} 张参考图片` };
  }
  const validated = validateComposerAttachment(candidate);
  if (!validated.ok) return validated;
  return { ok: true, next: [...list, validated.attachment] };
}
