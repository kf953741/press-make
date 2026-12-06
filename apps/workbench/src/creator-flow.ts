import { isOnTuningStepGrid, type AssetSlotEntry, type TuningParamSpec } from "@pressmake/protocol";
import type { ProjectedStageObject } from "./types.js";

type ParameterValues = Record<string, number | boolean>;

const MOVE_SPEED_KEY = /^(?:(?:move|player|run|walk|cruise|glide|forward|mech|fly|sail)?speed|speed(?:pxs|persec))$/i;

// Aliases describe kinds of parameters. They can only match a key the current game exposes.
const TUNING_ALIASES: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [MOVE_SPEED_KEY, /移速|跑速|船速|航速|移动速度|奔跑|跑[得快慢]|[飞走开][得快慢]|巡航|滑翔速度|行军速度|移动|走路|\b(?:movement|run|walk|cruise|travel|move)\b/i],
  [/^turndamping$/i, /转向阻尼|舵向阻尼|turn damping/i],
  [/turn(?:rate|speed|sensitivity)?$|strafe(?:speed)?$/i, /转向|舵向|变道|转弯|\b(?:turn|steering|snappier)\b/i],
  [/(?:boost|dash)(?:duration|time)(?:ms|sec)?$/i, /冲刺持续时间|冲刺时长|boost duration|dash duration/i],
  [/(?:boost|dash)(?:multiplier|speed|strength)?$/i, /冲刺|加速倍率|闪避|\b(?:boost|dash)\b/i],
  [/doublejump/i, /二段跳|双段跳|double jump/i],
  [/jump(?:height|velocity|speed|force|power)?$/i, /跳跃|起跳|跳[得高低]|\bjump\b/i],
  [/gravity/i, /重力|gravity/i],
  [/fire(?:rate|interval(?:ms|sec)?|speed)|shoot(?:rate|interval(?:ms|sec)?|speed)/i, /射速|射击|开火|射得|射频|子弹频率|fire rate|shoot faster|shoot slower/i],
  [/reducedmotion/i, /(?:减弱|减少|降低|关闭).*(?:晃|震|闪)|reduced\s*motion/i],
];

const INCREASE = /提高|提升|调高|增[加大强多]|加[快高大重]|更[快高强灵敏大重厉]|[快高强灵敏多大重]一?[点些]|[快高强]一些|[快高强]一点|灵敏些|\b(?:increase|raise|faster|higher|stronger|more|snappier)\b/i;
const DECREASE = /降低|调低|减少|减[轻弱慢小]|更[慢低弱小轻钝]|[慢低弱少小轻稳]一?[点些]|\b(?:decrease|lower|slower|weaker|less|reduce)\b/i;
const EXACT_VALUE = /(?:调[到至成]|改[为成]|设[为成]|设置为|设定为|\bto\b|[=＝])\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))/i;

function compact(value: string): string {
  return value.toLowerCase().replace(/[\s_./-]+/g, "");
}

function tuneMentionScore(clause: string, spec: TuningParamSpec): number {
  const normalized = compact(clause);
  const key = compact(spec.key);
  const label = compact(spec.label);
  if (label.length >= 2 && normalized.includes(label)) return 100 + label.length;
  if (key.length >= 3 && normalized.includes(key)) return 100 + key.length;
  const aliases = TUNING_ALIASES.find(([pattern]) => pattern.test(key));
  if (aliases?.[1].test(clause)) return 50;
  if (MOVE_SPEED_KEY.test(key) && /速度|快|慢|\b(?:speed|faster|slower)\b/i.test(clause)) return 10;
  return 0;
}

function quantize(value: number, spec: Extract<TuningParamSpec, { type: "number" }>): number {
  if (value <= spec.min) return spec.min;
  if (value >= spec.max) return spec.max;
  const snapped = spec.min + Math.round((value - spec.min) / spec.step) * spec.step;
  return Math.max(spec.min, Math.min(spec.max, Number(snapped.toPrecision(15))));
}

/** A complete one-field request that can use the game's existing chase-camera slider. */
export function parseChaseCameraTuning(
  text: string,
  specs: readonly TuningParamSpec[],
  currentValues: ParameterValues,
): ParameterValues | undefined {
  const request = text.trim().replace(/[。.!！]$/, "").trim();
  const near = /^(?:请\s*)?(?:把\s*)?(?:追尾)?(?:镜头|相机)\s*再?(?:拉近|调近|近)(?:一点|一些|些)?$|^(?:please\s+)?(?:move|bring) (?:the )?(?:chase )?camera (?:a little )?closer$/i;
  const far = /^(?:请\s*)?(?:把\s*)?(?:追尾)?(?:镜头|相机)\s*再?(?:拉远|调远|远|往后)(?:一点|一些|些)?$|^(?:please\s+)?(?:move|bring) (?:the )?(?:chase )?camera (?:a little )?(?:back|farther away)$/i;
  const direction = Number(far.test(request)) - Number(near.test(request));
  if (!direction) return undefined;
  const spec = specs.find(({ key }) => key === "chaseDistance");
  if (spec?.type !== "number") return undefined;
  const current = currentValues[spec.key] ?? spec.defaultValue;
  if (typeof current !== "number" || !Number.isFinite(current)) return undefined;
  const increment = Math.max(spec.step, (spec.max - spec.min) * 0.1);
  return { [spec.key]: quantize(current + direction * increment, spec) };
}

export function parseZeroKeyTuning(
  text: string,
  specs: readonly TuningParamSpec[],
  currentValues: ParameterValues,
): ParameterValues {
  const patch = Object.create(null) as ParameterValues;
  for (const clause of text.split(/[，。；;,\n！!?？]|同时|并且|以及|然后|再把|\band\b/iu)) {
    const candidates = specs
      .map((spec) => ({ spec, score: tuneMentionScore(clause, spec) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score);
    const match = candidates[0];
    if (!match || match.score === candidates[1]?.score) continue;
    const { spec } = match;
    if (spec.type === "boolean") {
      if (/关闭|关掉|禁用|取消|\b(?:disable|off|false)\b/i.test(clause)) {
        patch[spec.key] = false;
      } else if (/启用|开启|打开|允许|\b(?:enable|on|true)\b/i.test(clause) ||
                 (/reducedmotion/i.test(spec.key) && match.score >= 50)) {
        patch[spec.key] = true;
      }
      continue;
    }

    const explicit = EXACT_VALUE.exec(clause);
    if (explicit) {
      const value = Number(explicit[1]);
      if (Number.isFinite(value)) patch[spec.key] = quantize(value, spec);
      continue;
    }
    let direction = Number(INCREASE.test(clause)) - Number(DECREASE.test(clause));
    if (direction === 0) continue;
    if (/fireinterval|shootinterval/i.test(spec.key) && !/间隔|interval/i.test(clause)) direction *= -1;
    const current = patch[spec.key] ?? currentValues[spec.key] ?? spec.defaultValue;
    if (typeof current !== "number") continue;
    const increment = Math.max(spec.step, (spec.max - spec.min) * 0.15);
    patch[spec.key] = quantize(current + direction * increment, spec);
  }
  return patch;
}

/** A complete, unambiguous request for one declared slider can bypass the coding model. */
export function parseDirectTuning(
  text: string,
  specs: readonly TuningParamSpec[],
  values: ParameterValues,
): ParameterValues | undefined {
  const camera = parseChaseCameraTuning(text, specs, values);
  if (camera) return camera;
  const request = text.trim().replace(/[。.!！]$/, "").trim();
  const exact = /^(?:请\s*)?(?:把\s*)?([\p{L}\p{N}_ -]{2,64}?)\s*(?:调[到至成]|改[为成]|设为|设置为|[=＝])\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))$/u.exec(request)
    ?? /^(?:please\s+)?(?:set|change)\s+([a-z0-9_ -]{2,64}?)\s+to\s+([+-]?(?:\d+(?:\.\d+)?|\.\d+))$/i.exec(request);
  if (exact) {
    const term = compact(exact[1]!);
    const matches = specs.filter(spec => compact(spec.key) === term || compact(spec.label) === term);
    const spec = matches[0];
    const value = Number(exact[2]);
    return matches.length === 1 && spec?.type === "number" && value >= spec.min && value <= spec.max
      ? { [spec.key]: quantize(value, spec) } : undefined;
  }
  if (!/^(?:请\s*)?(?:把\s*)?转向(?:再)?(?:灵敏|迟钝)(?:一点|一些|些)$/u.test(request)) return undefined;
  const matches = specs.filter(spec => spec.type === "number" && /^(?:steering|turn)(?:Sensitivity|Rate|Speed)$/i.test(spec.key));
  const spec = matches[0];
  if (matches.length !== 1 || spec?.type !== "number") return undefined;
  const current = values[spec.key] ?? spec.defaultValue;
  if (typeof current !== "number") return undefined;
  const increment = Math.max(spec.step, (spec.max - spec.min) * 0.1);
  return { [spec.key]: quantize(current + (request.includes("灵敏") ? increment : -increment), spec) };
}

export function rebaseTuningDraft(
  patch: ParameterValues,
  specs: readonly TuningParamSpec[],
): { compatible: ParameterValues; unapplied: ParameterValues } {
  const compatible = Object.create(null) as ParameterValues;
  const unapplied = Object.create(null) as ParameterValues;
  for (const [key, value] of Object.entries(patch)) {
    const spec = specs.find((candidate) => candidate.key === key);
    const valid = spec?.type === "boolean"
      ? typeof value === "boolean"
      : spec?.type === "number" && typeof value === "number" &&
        value >= spec.min && value <= spec.max && isOnTuningStepGrid(value, spec.min, spec.max, spec.step);
    (valid ? compatible : unapplied)[key] = value;
  }
  return { compatible, unapplied };
}

function objectWords(value: string): string[] {
  return value.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9\u3400-\u9fff]+/)
    .filter((word) => word.length >= 2 && !/^\d+$/.test(word));
}

function objectTargetScore(object: ProjectedStageObject, key: string, label: string): number {
  const identity = [compact(object.objectId), compact(object.label)].filter((part) => part.length >= 2);
  const target = [compact(key), compact(label)];
  if (identity.some((part) => target.some((value) => value.includes(part)))) return 3;
  const words = objectWords(object.objectId);
  const candidateWords = objectWords(key);
  const named = words.filter((word) => word !== object.kind && word !== "hero" && word !== "player");
  if (named.some((word) => candidateWords.includes(word) || compact(label).includes(word))) return 2;
  if (candidateWords.includes(object.kind)) return 1;
  if (object.kind === "player" && /^(?:hero|player)|主角|玩家/i.test(key + " " + label)) return 1;
  return 0;
}

export function getSelectedObjectTuningKeys(object: ProjectedStageObject, specs: readonly TuningParamSpec[]): string[] {
  // Phase 1: Prefer explicit stage-bridge declared `tuningKeys` over heuristic name guessing.
  if (object.tuningKeys && object.tuningKeys.length > 0) {
    const valid = new Set(specs.map((spec) => spec.key));
    const explicit = object.tuningKeys.filter((key) => valid.has(key));
    if (explicit.length > 0) return explicit;
  }
  const matching = specs.map((spec) => ({ spec, score: objectTargetScore(object, spec.key, spec.label) }));
  const bestScore = Math.max(0, ...matching.map(({ score }) => score));
  if (bestScore > 0) return matching.filter(({ score }) => score === bestScore).map(({ spec }) => spec.key);
  const group = object.kind === "player" ? "feel"
    : /^(?:enemy|hazard|goal)$/.test(object.kind) ? "difficulty"
      : /^(?:ui|fx)$/.test(object.kind) ? "presentation" : undefined;
  const inGroup = specs.filter((spec) => spec.category === group);
  if (inGroup.length) return inGroup.map((spec) => spec.key);
  return specs[0] ? [specs[0].key] : [];
}

export function getSelectedObjectAssetSlot(object: ProjectedStageObject, slots: readonly AssetSlotEntry[]): string | null {
  // Phase 1: Prefer explicit stage-bridge declared `assetSlotId` over heuristic name guessing.
  if (typeof object.assetSlotId === "string" && object.assetSlotId.trim()) {
    const exact = slots.find((slot) => slot.slotId === object.assetSlotId);
    if (exact) return exact.slotId;
  }
  let match: string | null = null;
  let bestScore = 0;
  for (const slot of slots) {
    const score = Math.max(
      objectTargetScore(object, slot.slotId, slot.label),
      objectTargetScore(object, slot.adoptedPath.split("/").pop() ?? "", slot.label),
    );
    if (score > bestScore) {
      bestScore = score;
      match = slot.slotId;
    }
  }
  return match;
}

/**
 * Resolves the declared `AssetSlotEntry` ONLY when the selected stage object explicitly
 * declares `assetSlotId` (used by stage-adjacent direct slot adoption and composer quick-apply).
 */
export function getExplicitSelectedObjectAssetSlot(
  object: ProjectedStageObject | null,
  slots: readonly AssetSlotEntry[],
): AssetSlotEntry | null {
  if (!object || typeof object.assetSlotId !== "string") return null;
  const slotId = object.assetSlotId.trim();
  if (!slotId) return null;
  return slots.find((slot) => slot.slotId === slotId) ?? null;
}

export interface ComposerQuickSlotAttachment {
  readonly id: string;
  readonly name?: string;
  readonly mediaType: "image/png" | "image/jpeg" | "image/webp";
  readonly dataUrl: string;
}

export interface ComposerQuickSlotApplyState {
  readonly visible: boolean;
  readonly slot: AssetSlotEntry | null;
  readonly primaryAttachment: ComposerQuickSlotAttachment | null;
  readonly attachmentCount: number;
}

/**
 * Determines whether the Creation Stream composer can expose a one-click
 * "apply attached reference image directly to selected slot" shortcut.
 */
export function resolveComposerQuickSlotApplyState(params: {
  readonly selectedObject: ProjectedStageObject | null;
  readonly slots: readonly AssetSlotEntry[];
  readonly attachments: readonly ComposerQuickSlotAttachment[];
}): ComposerQuickSlotApplyState {
  const slot = getExplicitSelectedObjectAssetSlot(params.selectedObject, params.slots);
  const primaryAttachment = params.attachments[0] ?? null;
  if (!slot || !primaryAttachment) {
    return {
      visible: false,
      slot: null,
      primaryAttachment: null,
      attachmentCount: params.attachments.length,
    };
  }
  return {
    visible: true,
    slot,
    primaryAttachment,
    attachmentCount: params.attachments.length,
  };
}
