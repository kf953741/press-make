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

export const WELCOME_ATTACHMENT_STORE_DB = "pressmake-welcome-attachments-v1";
export const WELCOME_ATTACHMENT_STORE_NAME = "drafts";
export const WELCOME_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000;

export interface StoredWelcomeAttachmentsRecord {
  readonly key: string;
  readonly attachments: readonly UserPromptImageAttachment[];
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export type LoadWelcomeAttachmentsResult =
  | { ok: true; attachments: UserPromptImageAttachment[] }
  | { ok: false; reason: "unavailable" | "not_found" | "expired" | "corrupt" };

export function createWelcomeAttachmentDraftKey(): string {
  const random = globalThis.crypto;
  if (typeof random?.randomUUID === "function") return `wa-${random.randomUUID()}`;
  return `wa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function getIndexedDbFactory(override?: IDBFactory | null): IDBFactory | null {
  if (override !== undefined) return override;
  try {
    return typeof globalThis !== "undefined" && "indexedDB" in globalThis
      ? (globalThis.indexedDB ?? null)
      : null;
  } catch {
    return null;
  }
}

function openWelcomeAttachmentsDb(factoryOverride?: IDBFactory | null): Promise<IDBDatabase | null> {
  const idb = getIndexedDbFactory(factoryOverride);
  if (!idb || typeof idb.open !== "function") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = idb.open(WELCOME_ATTACHMENT_STORE_DB, 1);
      let blocked = false;
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(WELCOME_ATTACHMENT_STORE_NAME)) {
          db.createObjectStore(WELCOME_ATTACHMENT_STORE_NAME, { keyPath: "key" });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (blocked) {
          db.close();
          return;
        }
        db.onversionchange = () => db.close();
        resolve(db);
      };
      req.onerror = () => resolve(null);
      req.onblocked = () => {
        blocked = true;
        resolve(null);
      };
    } catch {
      resolve(null);
    }
  });
}

export async function saveWelcomeDraftAttachments(
  key: string,
  attachments: readonly UserPromptImageAttachment[],
  opts?: { nowMs?: number; expiresAtMs?: number; indexedDB?: IDBFactory | null },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const cleanKey = key.trim();
  if (!cleanKey || cleanKey.length > 128) {
    return { ok: false, reason: "附件草稿标识无效" };
  }
  const validated: UserPromptImageAttachment[] = [];
  for (const item of attachments.slice(0, MAX_COMPOSER_ATTACHMENTS)) {
    const check = validateComposerAttachment(item);
    if (!check.ok) return check;
    validated.push(check.attachment);
  }
  if (validated.length === 0) {
    return { ok: false, reason: "没有可保存的参考图" };
  }
  const db = await openWelcomeAttachmentsDb(opts?.indexedDB);
  if (!db) {
    return { ok: false, reason: "本地图片暂存不可用" };
  }
  const now = opts?.nowMs ?? Date.now();
  const record: StoredWelcomeAttachmentsRecord = {
    key: cleanKey,
    attachments: validated,
    createdAtMs: now,
    expiresAtMs: opts?.expiresAtMs ?? now + WELCOME_ATTACHMENT_TTL_MS,
  };
  return await new Promise((resolve) => {
    try {
      const tx = db.transaction(WELCOME_ATTACHMENT_STORE_NAME, "readwrite");
      tx.objectStore(WELCOME_ATTACHMENT_STORE_NAME).put(record);
      tx.oncomplete = () => {
        db.close();
        resolve({ ok: true });
      };
      tx.onerror = () => {
        db.close();
        resolve({ ok: false, reason: "保存参考图草稿失败" });
      };
      tx.onabort = () => {
        db.close();
        resolve({ ok: false, reason: "保存参考图草稿被中断" });
      };
    } catch {
      db.close();
      resolve({ ok: false, reason: "保存参考图草稿异常" });
    }
  });
}

export async function loadWelcomeDraftAttachments(
  key: string,
  opts?: { nowMs?: number; expectedCount?: number; indexedDB?: IDBFactory | null },
): Promise<LoadWelcomeAttachmentsResult> {
  const cleanKey = key.trim();
  if (!cleanKey) return { ok: false, reason: "not_found" };
  const db = await openWelcomeAttachmentsDb(opts?.indexedDB);
  if (!db) return { ok: false, reason: "unavailable" };
  const now = opts?.nowMs ?? Date.now();
  return await new Promise((resolve) => {
    try {
      const tx = db.transaction(WELCOME_ATTACHMENT_STORE_NAME, "readonly");
      const req = tx.objectStore(WELCOME_ATTACHMENT_STORE_NAME).get(cleanKey);
      req.onsuccess = () => {
        const raw = req.result as Partial<StoredWelcomeAttachmentsRecord> | undefined;
        db.close();
        if (!raw || typeof raw !== "object") {
          resolve({ ok: false, reason: "not_found" });
          return;
        }
        if (typeof raw.expiresAtMs !== "number" || !Number.isFinite(raw.expiresAtMs)) {
          resolve({ ok: false, reason: "corrupt" });
          return;
        }
        if (now >= raw.expiresAtMs) {
          void deleteWelcomeDraftAttachments(
            cleanKey,
            opts?.indexedDB !== undefined ? { indexedDB: opts.indexedDB } : undefined,
          );
          resolve({ ok: false, reason: "expired" });
          return;
        }
        if (!Array.isArray(raw.attachments) || raw.attachments.length === 0 || raw.attachments.length > MAX_COMPOSER_ATTACHMENTS) {
          resolve({ ok: false, reason: "corrupt" });
          return;
        }
        const validated: UserPromptImageAttachment[] = [];
        for (const item of raw.attachments) {
          const check = validateComposerAttachment(item);
          if (!check.ok) {
            resolve({ ok: false, reason: "corrupt" });
            return;
          }
          validated.push(check.attachment);
        }
        if (opts?.expectedCount !== undefined && validated.length !== opts.expectedCount) {
          resolve({ ok: false, reason: "corrupt" });
          return;
        }
        resolve({ ok: true, attachments: validated });
      };
      req.onerror = () => {
        db.close();
        resolve({ ok: false, reason: "unavailable" });
      };
    } catch {
      db.close();
      resolve({ ok: false, reason: "unavailable" });
    }
  });
}

export async function deleteWelcomeDraftAttachments(
  key: string,
  opts?: { indexedDB?: IDBFactory | null },
): Promise<void> {
  const cleanKey = key.trim();
  if (!cleanKey) return;
  const db = await openWelcomeAttachmentsDb(opts?.indexedDB);
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(WELCOME_ATTACHMENT_STORE_NAME, "readwrite");
      tx.objectStore(WELCOME_ATTACHMENT_STORE_NAME).delete(cleanKey);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); resolve(); };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function pruneWelcomeDraftAttachments(
  keepKey?: string | null,
  opts?: { nowMs?: number; indexedDB?: IDBFactory | null },
): Promise<void> {
  const db = await openWelcomeAttachmentsDb(opts?.indexedDB);
  if (!db) return;
  const now = opts?.nowMs ?? Date.now();
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(WELCOME_ATTACHMENT_STORE_NAME, "readwrite");
      const store = tx.objectStore(WELCOME_ATTACHMENT_STORE_NAME);
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const val = cursor.value as Partial<StoredWelcomeAttachmentsRecord> | undefined;
        const entryKey = typeof val?.key === "string" ? val.key : String(cursor.key);
        const expired = typeof val?.expiresAtMs !== "number" || now >= val.expiresAtMs;
        if (expired || (keepKey !== undefined && entryKey !== keepKey)) {
          cursor.delete();
        }
        cursor.continue();
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); resolve(); };
    } catch {
      db.close();
      resolve();
    }
  });
}
