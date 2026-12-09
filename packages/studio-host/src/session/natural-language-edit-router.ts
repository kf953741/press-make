import { randomUUID } from "node:crypto";
import {
  EditCommandSchema,
  NaturalLanguageEditResolutionSchema,
  type EditCommand,
  type EditPatchValue,
  type EditableDocumentView,
  type EditableEntityBinding,
  type EditablePropSpec,
  type NaturalLanguageEditResolution,
  type TuningParamSpec,
} from "@pressmake/protocol";

export interface ResolveNaturalLanguageEditInput {
  readonly text: string;
  readonly documentView: EditableDocumentView;
  readonly projectSessionEpoch: number;
  readonly selectedEntityId?: string | null;
  readonly operationId?: string;
}

const UNDO_RE =
  /^(?:请\s*)?(?:帮我\s*)?(?:撤销|撤回|退回上一步|恢复上一步|撤销上一步|撤销刚才的(?:修改|改动|操作))(?:\s*[。.!！])?$|^(?:please\s+)?undo(?:\s+(?:last|that|previous)(?:\s+(?:edit|change))?)?[!.]?$/i;

const REDO_RE =
  /^(?:请\s*)?(?:帮我\s*)?(?:重做|恢复撤销|取消撤销|再做一次刚才的(?:修改|改动))(?:\s*[。.!！])?$|^(?:please\s+)?redo(?:\s+(?:last|that)(?:\s+(?:edit|change))?)?[!.]?$/i;

// Strict honesty guardrail: requests asking for new mechanics, rules, systems, AI, or code refactors
// MUST route to the coding agent instead of being misclassified into a declared parameter/prop edit.
const BEHAVIOR_CODE_PATTERNS: readonly RegExp[] = [
  /(?:新增|添加|加上|加一个|加一套|做一个|设计一个|增加一个|加入|实现|引入).{0,16}(?:机制|规则|关卡|模式|技能|敌人|对手|怪物|道具|障碍|陷阱|系统|玩法|连击|二段跳|排行榜|存档|商店|任务|Boss|碰撞|物理|联机|多人|剧情|对话|音效|音乐|特效|UI|界面|菜单|血条|计分)/i,
  /(?:重写|重构|修改代码|改代码|改写逻辑|修改玩法|改变规则|支持双人|联机对战|添加.*逻辑|实现.*算法)/i,
  /\b(?:add|create|implement|build|introduce|write|refactor|rewrite|design)\s+(?:a|an|new|the)?\s*(?:mechanic|rule|gameplay|enemy|boss|level|stage|skill|ability|power[- ]?up|double[- ]?jump|combo|leaderboard|save\s*system|inventory|shop|quest|multiplayer|collision|physics|scoring|system|feature|mode|weapon|ai|obstacle|trap|npc|sound\s*effect|audio|hud|ui)\b/i,
  /\b(?:when|whenever|if\s+the\s+player)\b.{3,}\b(?:trigger|spawn|explode|award|deduct|damage|die|win|lose|unlock)\b/i,
  /(?:当|如果)(?:玩家|角色|车|球).{2,}(?:就|则|触发|生成|扣血|加分|得分|爆炸|失败|胜利|通关)/,
];

const COLOR_LEXICON: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/(?:天蓝|青蓝|青色|天青)|\b(?:cyan|sky\s*blue|aqua)\b/i, "#38bdf8", "天蓝色"],
  [/(?:深蓝|藏蓝|钴蓝|海蓝|蓝色)|\b(?:navy|cobalt|blue)\b/i, "#3b82f6", "蓝色"],
  [/(?:朱红|绯红|深红|大红|红色)|\b(?:crimson|scarlet|red)\b/i, "#ef4444", "红色"],
  [/(?:翠绿|森绿|草绿|翡翠|绿色)|\b(?:emerald|forest|green)\b/i, "#22c55e", "绿色"],
  [/(?:磨砂青瓷|青瓷|玉青)|\bceladon\b/i, "#7fb3a6", "青瓷色"],
  [/(?:陶土|赤陶|红陶|暖陶)|\b(?:terracotta|clay)\b/i, "#c26d48", "陶土色"],
  [/(?:黄铜|古铜|铜色)|\b(?:brass|bronze)\b/i, "#d4a24c", "黄铜色"],
  [/(?:金色|金黄|暖黄|明黄|黄色)|\b(?:gold|golden|amber|yellow)\b/i, "#facc15", "金黄色"],
  [/(?:橙红|橘色|橙色)|\b(?:orange|tangerine)\b/i, "#f97316", "橙色"],
  [/(?:紫罗兰|霓虹紫|紫色)|\b(?:purple|violet|indigo)\b/i, "#a855f7", "紫色"],
  [/(?:粉红|樱花粉|玫瑰粉|粉色)|\b(?:pink|rose|magenta)\b/i, "#ec4899", "粉色"],
  [/(?:象牙白|奶白|纯白|白色)|\b(?:ivory|white)\b/i, "#f8fafc", "白色"],
  [/(?:银灰|银色|金属银)|\b(?:silver|slate)\b/i, "#cbd5e1", "银色"],
  [/(?:炭黑|暗黑|深黑|黑色)|\b(?:charcoal|obsidian|black)\b/i, "#1e293b", "黑色"],
];

const HEX_COLOR_EXTRACT_RE = /#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/;
const EXACT_NUMBER_RE =
  /(?:调[到至成]|改[为成]|设[为成]|设置为|设定为|调整[为到至]|(?:放大|缩小|缩放)[到至成]|变成|等于|\bto\b|\bat\b|[=＝])\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))/i;
const INCREASE_RE =
  /提高|提升|调高|增[加大强多]|加[快高大重]|调[快大]|变[快大]|改[快大]|跑快|走快|移动快|更[快高强灵敏大重厉亮暖密广远]|拉远|调远|放大|抬高|上移|往右|向右|[快高强灵敏多大重远亮广]一?[点些]|\b(?:increase|raise|faster|higher|stronger|more|snappier|bigger|larger|wider|farther|further|back|brighter|up|enlarge|speed\s*up)\b/i;
const DECREASE_RE =
  /降低|调低|减少|减[轻弱慢小]|调[慢小]|变[慢小]|改[慢小]|跑慢|走慢|移动慢|更[慢低弱小轻钝暗窄近]|拉近|调近|缩小|压低|下移|往左|向左|[慢低弱少小轻钝近暗窄]一?[点些]|\b(?:decrease|lower|slower|weaker|less|reduce|smaller|narrower|closer|nearer|dimmer|down|shrink|slow\s*down)\b/i;

const CAMERA_FOLLOW_RE =
  /(?:跟随(?!缓动)|跟着|追踪|锁定到|看向|对准|环绕这个|围绕这个)|\b(?:follow|track|lock\s+onto|look\s+at|focus\s+on|orbit\s+this)\b/i;
const COMPOUND_OR_EXCLUSION_RE =
  /[，,；;\n?？]|同时|并且|并|以及|然后|顺便|另外|而且|或者|还是|但是|但|不过|而是|除了|除开|除外|之外|以外|不要|别|不想|不是|不用|不必|无须|无需|勿|禁止|能否|是否|可以吗|能不能|如果|要是|只要|全部|所有|全都|都改|都调|都变|其他|别的|另一个|另外一个|它们|他们|这些|那些|\b(?:and|also|then|but|or|not|don't|dont|never|without|except|besides|excluding|instead|if|when|whenever|while|unless|could|would|should|can\s+you|all|both|every|other|another|others|everything|them|these|those)\b/i;
const SPEED_KEY_RE =
  /^(?:(?:top|max|move|movement|player|hero|actor|char|character|run|running|walk|walking|cruise|glide|forward|carve|conveyor|boat|kart|car|ship|mech|enemy|strafe|dash|boost|sprint)?speed)$/i;
const SPEED_ALIAS_RE =
  /车速|移速|移动速度|速度|最高速|滑翔速度|传送带速度|跑速|巡航速度|跑快|跑慢|走快|走慢|移动快|移动慢|加快|减慢|调快|调慢|变快|变慢|[快慢]一?[点些]|\b(?:move(?:ment)?\s*speed|player\s*speed|run\s*speed|speed|faster|slower|speed\s*up|slow\s*down)\b/i;
const PLAYER_MENTION_RE = /主角|玩家|角色|\b(?:player|hero|character)\b/i;
const PLAYER_ENTITY_KIND_RE = /^(?:player|hero|character|actor|vehicle|kart|boat|ship|mech)$/i;

const PARAM_SEMANTIC_ALIASES: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [SPEED_KEY_RE, SPEED_ALIAS_RE],
  [/^wheelspinspeed$|^spinspeed$/i, /转盘速度|旋转速度|拉坯速度|转速|\b(?:wheel\s*spin|spin\s*speed)\b/i],
  [/^(?:turn|steer|steering)(?:rate|speed|sensitivity|grip)?$/i, /转向|舵向|过弯|切弯|灵敏度|\b(?:turn|steer|steering|snappier)\b/i],
  [/^driftgrip$|^grip$/i, /漂移抓地|抓地力|漂移手感|\b(?:drift\s*grip|grip)\b/i],
  [/(?:boost|dash|jetpack)(?:multiplier|speed|strength|thrust)?$/i, /冲刺|加速倍率|氮气|喷气|\b(?:boost|dash|nitro|thrust)\b/i],
  [/gravity/i, /重力|\bgravity\b/i],
  [/jump(?:height|velocity|speed|force|power)?$/i, /跳跃|起跳|\bjump\b/i],
  [/sculptstrength/i, /塑形力度|塑形强度|捏塑力度|\b(?:sculpt|sculpting)\s*(?:strength|force)\b/i],
  [/claysmoothness/i, /陶泥平滑|平滑度|细腻度|\b(?:clay\s*)?smoothness\b/i],
  [/^gearsnapangle$/i, /齿轮步进|齿轮角度|吸附角度|\b(?:gear\s*snap|snap\s*angle)\b/i],
  [/^hintdelaysec$/i, /提示延迟|提示等待|提示时间|\b(?:hint\s*delay)\b/i],
  [/^reducedmotion$/i, /(?:减弱|降低|关闭|开启).*(?:晃动|镜头晃动|震动|闪烁)|reduced\s*motion/i],
  [/volume$/i, /音量|声音大小|\bvolume\b/i],
  [/^(?:bgm|music|sound|audio)(?:enabled|on)?$/i, /背景音乐|音乐|\b(?:bgm|music)\b/i],
  [/^difficulty$/i, /难度|\bdifficulty\b/i],
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isSpeedKey(key: string): boolean {
  const c = compact(key);
  return SPEED_KEY_RE.test(c) && !/^wheelspinspeed$|^spinspeed$/i.test(c);
}

function compact(value: string): string {
  return value.toLowerCase().replace(/[\s_./-]+/g, "");
}

function quantize(value: number, min?: number, max?: number, step?: number): number {
  let clamped = value;
  if (typeof min === "number" && Number.isFinite(min)) clamped = Math.max(min, clamped);
  if (typeof max === "number" && Number.isFinite(max)) clamped = Math.min(max, clamped);
  if (typeof step === "number" && Number.isFinite(step) && step > 0) {
    const origin = typeof min === "number" && Number.isFinite(min) ? min : 0;
    clamped = Number((origin + Math.round((clamped - origin) / step) * step).toFixed(6));
    if (typeof min === "number" && Number.isFinite(min)) clamped = Math.max(min, clamped);
    if (typeof max === "number" && Number.isFinite(max)) clamped = Math.min(max, clamped);
  }
  return clamped;
}

function buildStepDelta(min?: number, max?: number, step?: number, ratio = 0.12): number {
  const safeStep = typeof step === "number" && step > 0 ? step : 0.1;
  if (typeof min === "number" && typeof max === "number" && max > min) {
    return Math.max(safeStep, (max - min) * ratio);
  }
  return safeStep * 2;
}

function findMentionedEntity(
  text: string,
  entities: readonly EditableEntityBinding[],
  selectedEntityId?: string | null,
): EditableEntityBinding | undefined {
  const norm = compact(text);
  let best: { entity: EditableEntityBinding; score: number } | undefined;

  for (const entity of entities) {
    let score = 0;
    const labelComp = compact(entity.label);
    const idComp = compact(entity.entityId);
    if (labelComp.length >= 2 && norm.includes(labelComp)) {
      score = Math.max(score, 100 + labelComp.length);
    }
    if (idComp.length >= 3 && norm.includes(idComp)) {
      score = Math.max(score, 95 + idComp.length);
    }
    for (const alias of entity.aliases ?? []) {
      const aliasComp = compact(alias);
      if (aliasComp.length >= 2 && norm.includes(aliasComp)) {
        score = Math.max(score, 85 + aliasComp.length);
      }
    }
    if (score > 0 && (!best || score > best.score)) {
      best = { entity, score };
    }
  }
  if (best) return best.entity;
  if (selectedEntityId) {
    return entities.find((e) => e.entityId === selectedEntityId);
  }
  return undefined;
}

function resolveDefaultNonCameraEntity(
  entities: readonly EditableEntityBinding[],
  predicate: (entity: EditableEntityBinding) => boolean,
): EditableEntityBinding | undefined {
  const candidates = entities.filter((e) => e.kind !== "camera" && predicate(e));
  if (candidates.length === 1) return candidates[0];
  return undefined;
}

function makeCommand(params: {
  operationId?: string;
  projectSessionEpoch: number;
  expectedDocumentRevision: number;
  target: EditCommand["target"];
  patch: Record<string, EditPatchValue>;
  applyPolicy?: "live" | "next_restart";
  label: string;
}): EditCommand {
  return EditCommandSchema.parse({
    operationId: params.operationId ?? `nl-${randomUUID().slice(0, 8)}`,
    projectSessionEpoch: params.projectSessionEpoch,
    expectedDocumentRevision: params.expectedDocumentRevision,
    target: params.target,
    patch: params.patch,
    applyPolicy: params.applyPolicy ?? "live",
    source: "chat",
    label: params.label,
  });
}

const GENERIC_CAMERA_TERMS = new Set(["镜头", "相机", "视角", "camera", "lens"]);

function resolveUniqueCameraEntity(
  text: string,
  doc: EditableDocumentView,
): { readonly ok: true; readonly entity: EditableEntityBinding | undefined } | { readonly ok: false } {
  const cameras = doc.entities.filter((e) => e.kind === "camera");
  if (cameras.length > 1) {
    const norm = compact(text);
    const termCounts = new Map<string, number>();
    for (const cam of cameras) {
      const terms = new Set(
        [cam.label, cam.entityId, ...(cam.aliases ?? [])]
          .map(compact)
          .filter((t) => t.length >= 2 && !GENERIC_CAMERA_TERMS.has(t)),
      );
      for (const term of terms) {
        termCounts.set(term, (termCounts.get(term) ?? 0) + 1);
      }
    }
    const uniquelyMatched = cameras.filter((cam) => {
      const terms = [cam.label, cam.entityId, ...(cam.aliases ?? [])]
        .map(compact)
        .filter((t) => t.length >= 2 && !GENERIC_CAMERA_TERMS.has(t) && termCounts.get(t) === 1);
      return terms.some((t) => norm.includes(t));
    });
    if (uniquelyMatched.length === 1) {
      return { ok: true, entity: uniquelyMatched[0] };
    }
    return { ok: false };
  }
  const camEntity =
    cameras[0] ??
    (doc.cameraEntityId ? doc.entities.find((e) => e.entityId === doc.cameraEntityId) : undefined);
  return { ok: true, entity: camEntity };
}

function tryResolveCameraEdit(
  text: string,
  doc: EditableDocumentView,
  epoch: number,
  operationId?: string,
): NaturalLanguageEditResolution | null {
  const isCameraMention = /镜头|相机|视角|视野|焦距|\b(?:camera|fov|zoom|chase|orbit)\b/i.test(text);
  if (!isCameraMention) return null;
  if (CAMERA_FOLLOW_RE.test(text)) return null;

  const resolvedCam = resolveUniqueCameraEntity(text, doc);
  if (!resolvedCam.ok) return null;
  const camEntity = resolvedCam.entity;

  const exactNumMatch = EXACT_NUMBER_RE.exec(text);
  const exactNum = exactNumMatch ? Number(exactNumMatch[1]) : undefined;

  const tryPickCameraProp = (
    keys: readonly string[],
  ): { entity?: EditableEntityBinding; prop?: EditablePropSpec; param?: TuningParamSpec } | null => {
    if (camEntity) {
      for (const k of keys) {
        const found = camEntity.editableProps.find((p) => p.key.toLowerCase() === k.toLowerCase());
        if (found) return { entity: camEntity, prop: found };
      }
    }
    for (const k of keys) {
      const found = doc.specs.find((s) => s.key.toLowerCase() === k.toLowerCase());
      if (found) return { ...(camEntity ? { entity: camEntity } : {}), param: found };
    }
    return null;
  };

  let picked: { entity?: EditableEntityBinding; prop?: EditablePropSpec; param?: TuningParamSpec } | null = null;
  let direction = 0;

  if (/视野|广角|焦距|\bfov\b/i.test(text)) {
    picked = tryPickCameraProp(["fov"]);
    const wider = /广|宽|大|高|拉宽|\b(?:wider|increase|higher|more)\b/i.test(text);
    const narrower = /窄|小|低|收窄|\b(?:narrower|decrease|lower|less)\b/i.test(text);
    direction = Number(wider) - Number(narrower);
  } else if (/缩放|放大|缩小|\bzoom\b/i.test(text)) {
    const wantsZoomIn = /放大|拉近|调近|高|大|\b(?:in|closer|nearer|increase|higher)\b/i.test(text);
    const wantsZoomOut = /缩小|拉远|调远|低|小|\b(?:out|farther|further|back|decrease|lower)\b/i.test(text);
    picked = tryPickCameraProp(
      /\bzoom\b/i.test(text) && !/缩放/i.test(text)
        ? ["zoom", "cameraZoom", "chaseDistance", "orbitDistance", "posZ", "distance"]
        : ["zoom", "cameraZoom"],
    );
    const isZoomKey = picked && /zoom/i.test(picked.prop?.key ?? picked.param?.key ?? "");
    if (wantsZoomIn && !wantsZoomOut) direction = isZoomKey ? 1 : -1;
    else if (wantsZoomOut && !wantsZoomIn) direction = isZoomKey ? -1 : 1;
  } else if (/俯仰|倾角|倾斜|\b(?:tilt|pitch)\b/i.test(text)) {
    picked = tryPickCameraProp(["cameraTilt", "cameraPitch", "tilt", "pitch"]);
    direction = Number(INCREASE_RE.test(text)) - Number(DECREASE_RE.test(text));
  } else if (/阻尼|平滑|跟随缓动|\bdamping\b/i.test(text)) {
    picked = tryPickCameraProp(["damping", "orbitDamping", "cameraDamping"]);
    direction = Number(INCREASE_RE.test(text)) - Number(DECREASE_RE.test(text));
  } else if (/高[一一点些]|抬高|调高|低[一一点些]|压低|调低|高度|\b(?:height|higher|lower|up|down)\b/i.test(text)) {
    picked = tryPickCameraProp(["cameraHeight", "posY", "height"]);
    const higher = /高|抬|上|\b(?:higher|raise|up|increase)\b/i.test(text);
    const lower = /低|压|下|\b(?:lower|down|decrease)\b/i.test(text);
    direction = Number(higher) - Number(lower);
  } else if (/近|远|后|前|距离|\b(?:closer|nearer|farther|further|back|pull|push|distance|zoom)\b/i.test(text)) {
    picked = tryPickCameraProp(["chaseDistance", "orbitDistance", "posZ", "distance", "zoom", "cameraZoom"]);
    const isZoomKey = picked && /zoom/i.test(picked.prop?.key ?? picked.param?.key ?? "");
    const wantsNear = /拉近|调近|近[一一点些]?|凑近|贴近|\b(?:closer|nearer|zoom\s*in|push(?:\s+(?:the\s+)?(?:main\s+)?camera)?\s+closer)\b/i.test(text);
    const wantsFar = /拉远|调远|远[一一点些]?|往后|退后|后退|\b(?:farther|further|back|zoom\s*out)\b/i.test(text);
    if (wantsNear && !wantsFar) direction = isZoomKey ? 1 : -1;
    else if (wantsFar && !wantsNear) direction = isZoomKey ? -1 : 1;
  }

  if (!picked) return null;

  if (picked.prop && picked.entity && picked.prop.type === "number") {
    const current = Number(picked.entity.props[picked.prop.key] ?? picked.prop.defaultValue ?? picked.prop.min ?? 0);
    if (!Number.isFinite(current)) return null;
    let nextValue: number | undefined;
    if (exactNum !== undefined && Number.isFinite(exactNum)) {
      nextValue = quantize(exactNum, picked.prop.min, picked.prop.max, picked.prop.step);
    } else if (direction !== 0) {
      const isWidePosZ =
        picked.prop.key.toLowerCase() === "posz" &&
        typeof picked.prop.min === "number" &&
        typeof picked.prop.max === "number" &&
        picked.prop.max - picked.prop.min > 40;
      const delta = isWidePosZ
        ? Math.min(4, Math.max(picked.prop.step ?? 0.2, Math.abs(current) * 0.18, 0.8))
        : buildStepDelta(picked.prop.min, picked.prop.max, picked.prop.step, 0.1);
      const effectiveDirection =
        picked.prop.key.toLowerCase() === "posz" && current < 0 ? -direction : direction;
      nextValue = quantize(
        current + effectiveDirection * delta,
        picked.prop.min,
        picked.prop.max,
        picked.prop.step,
      );
    }
    if (nextValue === undefined) return null;
    const cmd = makeCommand({
      ...(operationId ? { operationId } : {}),
      projectSessionEpoch: epoch,
      expectedDocumentRevision: doc.documentRevision,
      target: { kind: "camera", entityId: picked.entity.entityId },
      patch: { [picked.prop.key]: nextValue },
      applyPolicy: picked.prop.applyPolicy,
      label: `${picked.entity.label}.${picked.prop.label ?? picked.prop.key} → ${nextValue}`,
    });
    return NaturalLanguageEditResolutionSchema.parse({
      kind: "edit_command",
      command: cmd,
      summary: `已将 ${picked.entity.label} 的 ${picked.prop.label ?? picked.prop.key} 调整为 ${nextValue}${picked.prop.unit ?? ""}`,
      matchedField: `${picked.entity.entityId}.${picked.prop.key}`,
      confidence: exactNum !== undefined ? "exact" : "alias",
      usedRemoteModel: false,
    });
  }

  if (picked.param && picked.param.type === "number") {
    const current = Number(doc.values[picked.param.key] ?? picked.param.defaultValue);
    if (!Number.isFinite(current)) return null;
    let nextValue: number | undefined;
    if (exactNum !== undefined && Number.isFinite(exactNum)) {
      nextValue = quantize(exactNum, picked.param.min, picked.param.max, picked.param.step);
    } else if (direction !== 0) {
      const delta = buildStepDelta(picked.param.min, picked.param.max, picked.param.step, 0.1);
      nextValue = quantize(current + direction * delta, picked.param.min, picked.param.max, picked.param.step);
    }
    if (nextValue === undefined) return null;
    const cmd = makeCommand({
      ...(operationId ? { operationId } : {}),
      projectSessionEpoch: epoch,
      expectedDocumentRevision: doc.documentRevision,
      target: { kind: "param", key: picked.param.key },
      patch: { [picked.param.key]: nextValue },
      label: `${picked.param.label} → ${nextValue}`,
    });
    return NaturalLanguageEditResolutionSchema.parse({
      kind: "edit_command",
      command: cmd,
      summary: `已将 ${picked.param.label} 调整为 ${nextValue}${picked.param.unit ?? ""}`,
      matchedField: `param.${picked.param.key}`,
      confidence: exactNum !== undefined ? "exact" : "alias",
      usedRemoteModel: false,
    });
  }

  return null;
}

function tryResolveMaterialEdit(
  text: string,
  doc: EditableDocumentView,
  epoch: number,
  selectedEntityId?: string | null,
  operationId?: string,
): NaturalLanguageEditResolution | null {
  const hexMatch = HEX_COLOR_EXTRACT_RE.exec(text);
  const colorEntry = COLOR_LEXICON.find(([re]) => re.test(text));
  const wantsMatte = /磨砂|哑光|粗陶|\bmatte\b/i.test(text);
  const wantsGlossy = /光滑|亮面|抛光|釉面|光泽|\b(?:glossy|shiny|polished)\b/i.test(text);
  const mentionsRoughness = /粗糙度|粗糙|\broughness\b/i.test(text);
  const mentionsMetalness = /金属度|金属感|\b(?:metalness|metallic)\b/i.test(text);
  const mentionsOpacity = /不透明度|透明度|\bopacity\b/i.test(text);
  const mentionsColor = Boolean(hexMatch || colorEntry || /颜色|涂装|色调|着色|\b(?:color|tint)\b/i.test(text));

  if (!mentionsColor && !wantsMatte && !wantsGlossy && !mentionsRoughness && !mentionsMetalness && !mentionsOpacity) {
    return null;
  }

  const hasMaterialProp = (e: EditableEntityBinding) =>
    e.editableProps.some((p) => p.group === "material" || /^(?:color|tint|roughness|metalness|opacity|glazeFinish|emissive)$/i.test(p.key));
  const entity =
    findMentionedEntity(text, doc.entities, selectedEntityId) ??
    resolveDefaultNonCameraEntity(doc.entities, hasMaterialProp);
  if (!entity) return null;

  const patch: Record<string, EditPatchValue> = {};
  const labels: string[] = [];
  let applyPolicy: "live" | "next_restart" = "live";

  if (hexMatch || colorEntry) {
    const colorProp = entity.editableProps.find((p) => p.type === "color" && /^(?:color|tint)$/i.test(p.key)) ??
      entity.editableProps.find((p) => p.type === "color");
    if (colorProp) {
      const hex = (hexMatch ? hexMatch[0] : colorEntry![1]).toLowerCase();
      patch[colorProp.key] = hex;
      labels.push(`${colorProp.label ?? colorProp.key} → ${colorEntry ? `${colorEntry[2]}(${hex})` : hex}`);
      if (colorProp.applyPolicy === "next_restart") applyPolicy = "next_restart";
    }
  }

  if (wantsMatte || wantsGlossy) {
    const finishProp = entity.editableProps.find((p) => p.key === "glazeFinish" && p.type === "string");
    if (finishProp?.options) {
      const desired = wantsMatte
        ? finishProp.options.find((o) => /matte|satin/i.test(o))
        : finishProp.options.find((o) => /gloss/i.test(o));
      if (desired) {
        patch[finishProp.key] = desired;
        labels.push(`${finishProp.label ?? finishProp.key} → ${desired}`);
      }
    }
    const roughProp = entity.editableProps.find((p) => p.key === "roughness" && p.type === "number");
    if (roughProp) {
      const val = quantize(wantsMatte ? 0.85 : 0.15, roughProp.min, roughProp.max, roughProp.step);
      patch[roughProp.key] = val;
      labels.push(`${roughProp.label ?? roughProp.key} → ${val}`);
    }
  }

  const exactNumMatch = EXACT_NUMBER_RE.exec(text);
  const exactNum = exactNumMatch ? Number(exactNumMatch[1]) : undefined;
  const dir = Number(INCREASE_RE.test(text)) - Number(DECREASE_RE.test(text));

  for (const [mentioned, key] of [
    [mentionsRoughness, "roughness"],
    [mentionsMetalness, "metalness"],
    [mentionsOpacity, "opacity"],
  ] as const) {
    if (!mentioned || key in patch) continue;
    const spec = entity.editableProps.find((p) => p.key === key && p.type === "number");
    if (!spec) continue;
    const cur = Number(entity.props[key] ?? spec.defaultValue ?? 0.5);
    const val =
      exactNum !== undefined && Number.isFinite(exactNum)
        ? quantize(exactNum, spec.min, spec.max, spec.step)
        : dir !== 0
          ? quantize(cur + dir * buildStepDelta(spec.min, spec.max, spec.step, 0.2), spec.min, spec.max, spec.step)
          : undefined;
    if (val !== undefined) {
      patch[key] = val;
      labels.push(`${spec.label ?? key} → ${val}`);
    }
  }

  if (Object.keys(patch).length === 0) return null;

  const cmd = makeCommand({
    ...(operationId ? { operationId } : {}),
    projectSessionEpoch: epoch,
    expectedDocumentRevision: doc.documentRevision,
    target: { kind: "material", entityId: entity.entityId },
    patch,
    applyPolicy,
    label: `${entity.label}: ${labels.join(", ")}`,
  });
  return NaturalLanguageEditResolutionSchema.parse({
    kind: "edit_command",
    command: cmd,
    summary: `已更新 ${entity.label} 材质：${labels.join("，")}`,
    matchedField: `${entity.entityId}.${Object.keys(patch).join(",")}`,
    confidence: hexMatch || exactNum !== undefined ? "exact" : "alias",
    usedRemoteModel: false,
  });
}

function tryResolveTransformEdit(
  text: string,
  doc: EditableDocumentView,
  epoch: number,
  selectedEntityId?: string | null,
  operationId?: string,
): NaturalLanguageEditResolution | null {
  const isTransformMention =
    /放大|缩小|缩放|尺寸|大小|变大|调大|改大|变小|调小|改小|往左|向左|左移|往右|向右|右移|上移|下移|抬高|降低位置|前移|后移|旋转|朝向|隐藏|显示|\b(?:scale|resize|bigger|larger|smaller|shrink|enlarge|move\s+(?:left|right|up|down)|pos[xyz]|rotate|rot[yz]|rotdeg|hide|show|visible)\b/i.test(
      text,
    );
  if (!isTransformMention || /镜头|相机|\bcamera\b/i.test(text)) return null;

  const hasTransformProp = (e: EditableEntityBinding) =>
    e.editableProps.some((p) => p.group === "transform" || /^(?:scale|posX|posY|posZ|rotY|rotDeg|visible)$/i.test(p.key));
  const explicitOrSelectedEntity = findMentionedEntity(text, doc.entities, selectedEntityId);
  if (!explicitOrSelectedEntity && doc.specs.some((spec) => scoreParamSpec(text, spec) > 0)) {
    return null;
  }
  const entity =
    explicitOrSelectedEntity ??
    resolveDefaultNonCameraEntity(doc.entities, hasTransformProp);
  if (!entity) return null;

  const exactNumMatch = EXACT_NUMBER_RE.exec(text);
  const exactNum = exactNumMatch ? Number(exactNumMatch[1]) : undefined;

  let key: string | null = null;
  let direction = 0;
  let boolVal: boolean | undefined;

  const wantsHide = /隐藏|\bhide\b/i.test(text);
  const wantsShow = /显示|\bshow\b/i.test(text);
  if (wantsHide && wantsShow) return null;
  if (wantsHide) {
    key = "visible";
    boolVal = false;
  } else if (wantsShow) {
    key = "visible";
    boolVal = true;
  } else if (/放大|缩小|缩放|尺寸|大小|变大|调大|改大|变小|调小|改小|\b(?:scale|resize|bigger|smaller|larger|shrink|enlarge)\b/i.test(text)) {
    key = "scale";
    const bigger = /放大|变大|调大|改大|大[一一点些]?|\b(?:bigger|larger|enlarge|increase|up)\b/i.test(text);
    const smaller = /缩小|变小|调小|改小|小[一一点些]?|\b(?:smaller|shrink|decrease|down)\b/i.test(text);
    direction = Number(bigger) - Number(smaller);
  } else if (/往左|向左|左移|往右|向右|右移|\b(?:left|right|posX)\b/i.test(text)) {
    key = "posX";
    const right = /往右|向右|右移|\bright\b/i.test(text);
    const left = /往左|向左|左移|\bleft\b/i.test(text);
    direction = Number(right) - Number(left);
  } else if (/上移|下移|抬高|高一点|低一点|\b(?:posY)\b/i.test(text)) {
    key = "posY";
    const up = /上移|抬高|高|\bup\b/i.test(text);
    const down = /下移|低|\bdown\b/i.test(text);
    direction = Number(up) - Number(down);
  } else if (/前移|后移|\b(?:posZ)\b/i.test(text)) {
    key = "posZ";
    const back = /后移|\bback\b/i.test(text);
    const forward = /前移|\bforward\b/i.test(text);
    direction = Number(back) - Number(forward);
  } else if (/旋转|朝向|\b(?:rotate|rotY|rotDeg)\b/i.test(text)) {
    key = entity.editableProps.find((p) => p.key === "rotY" || p.key === "rotDeg")?.key ?? "rotY";
    const ccw = /逆时针|左转|\bccw\b/i.test(text);
    const cw = /顺时针|右转|\bcw\b/i.test(text);
    direction = ccw && cw ? 0 : ccw ? -1 : 1;
  }

  if (!key) return null;
  const spec = entity.editableProps.find((p) => p.key === key);
  if (!spec) return null;

  let nextValue: EditPatchValue | undefined;
  if (spec.type === "boolean" && boolVal !== undefined) {
    nextValue = boolVal;
  } else if (spec.type === "number") {
    const cur = Number(entity.props[spec.key] ?? spec.defaultValue ?? 0);
    if (exactNum !== undefined && Number.isFinite(exactNum)) {
      nextValue = quantize(exactNum, spec.min, spec.max, spec.step);
    } else if (direction !== 0) {
      const delta = spec.key === "scale"
        ? Math.max(spec.step ?? 0.1, 0.2)
        : spec.key === "rotDeg"
          ? Math.max(spec.step ?? 15, 15)
          : spec.key === "rotY"
            ? Math.max(spec.step ?? 0.25, 0.35)
            : buildStepDelta(spec.min, spec.max, spec.step, 0.05);
      nextValue = quantize(cur + direction * delta, spec.min, spec.max, spec.step);
    }
  }

  if (nextValue === undefined) return null;

  const cmd = makeCommand({
    ...(operationId ? { operationId } : {}),
    projectSessionEpoch: epoch,
    expectedDocumentRevision: doc.documentRevision,
    target: { kind: "transform", entityId: entity.entityId },
    patch: { [spec.key]: nextValue },
    applyPolicy: spec.applyPolicy,
    label: `${entity.label}.${spec.label ?? spec.key} → ${String(nextValue)}`,
  });
  return NaturalLanguageEditResolutionSchema.parse({
    kind: "edit_command",
    command: cmd,
    summary: `已调整 ${entity.label} 的 ${spec.label ?? spec.key} 为 ${String(nextValue)}${spec.unit ?? ""}`,
    matchedField: `${entity.entityId}.${spec.key}`,
    confidence: exactNum !== undefined || boolVal !== undefined ? "exact" : "alias",
    usedRemoteModel: false,
  });
}

function scoreParamSpec(text: string, spec: TuningParamSpec): number {
  const norm = compact(text);
  const keyComp = compact(spec.key);
  const labelComp = compact(spec.label);
  if (labelComp.length >= 2 && norm.includes(labelComp)) return 100 + labelComp.length;
  if (keyComp.length >= 3 && norm.includes(keyComp)) return 95 + keyComp.length;
  const alias = PARAM_SEMANTIC_ALIASES.find(([keyPattern]) => keyPattern.test(keyComp));
  if (alias?.[1].test(text)) return 60;
  return 0;
}

function scoreEditablePropSpec(text: string, norm: string, prop: EditablePropSpec): number {
  let score = 0;
  const pKey = compact(prop.key);
  const pLabel = prop.label ? compact(prop.label) : "";
  if (pLabel.length >= 2 && norm.includes(pLabel)) score = Math.max(score, 100 + pLabel.length);
  if (pKey.length >= 3 && norm.includes(pKey)) score = Math.max(score, 95 + pKey.length);
  for (const a of prop.aliases ?? []) {
    const ac = compact(a);
    if (ac.length >= 2 && norm.includes(ac)) score = Math.max(score, 80 + ac.length);
  }
  const semantic = PARAM_SEMANTIC_ALIASES.find(([keyPattern]) => keyPattern.test(pKey));
  if (semantic?.[1].test(text)) {
    score = Math.max(score, 60);
  }
  return score;
}

function countDistinctSpeedCandidates(doc: EditableDocumentView): number {
  const seen = new Set<string>();
  const entitySpeedKeys = new Map<string, Set<string>>();
  for (const entity of doc.entities) {
    if (entity.kind === "camera") continue;
    for (const prop of entity.editableProps) {
      if (prop.type === "number" && isSpeedKey(prop.key)) {
        const keyComp = compact(prop.key);
        let owners = entitySpeedKeys.get(keyComp);
        if (!owners) {
          owners = new Set<string>();
          entitySpeedKeys.set(keyComp, owners);
        }
        owners.add(entity.entityId);
        seen.add(`entity:${entity.entityId}:${keyComp}`);
      }
    }
  }
  for (const spec of doc.specs) {
    if (spec.type === "number" && isSpeedKey(spec.key)) {
      const keyComp = compact(spec.key);
      // If a single entity exposes the exact same key both on editableProps and specs,
      // treat that key as one speed declaration instead of double-counting it.
      const existingOwners = entitySpeedKeys.get(keyComp);
      if (!existingOwners || existingOwners.size !== 1) {
        seen.add(`param:${keyComp}`);
      }
    }
  }
  return seen.size;
}

function tryResolveDeclaredParamOrEntityProp(
  text: string,
  doc: EditableDocumentView,
  epoch: number,
  selectedEntityId?: string | null,
  operationId?: string,
): NaturalLanguageEditResolution | null {
  const exactNumMatch = EXACT_NUMBER_RE.exec(text);
  const exactNum = exactNumMatch ? Number(exactNumMatch[1]) : undefined;
  const direction = Number(INCREASE_RE.test(text)) - Number(DECREASE_RE.test(text));
  const wantsFalse = /关闭|关掉|禁用|取消|解锁|不锁定|\b(?:disable|off|false|unlock)\b/i.test(text);
  const wantsTrue = /开启|启用|打开|允许|锁定|\b(?:enable|on|true|lock)\b/i.test(text);
  const norm = compact(text);
  const distinctSpeedCount = countDistinctSpeedCandidates(doc);

  // 1. Check declared entity editableProps first when an entity is named, selected,
  //    or uniquely owns a matching declared editableProp (e.g., unique hero moveSpeed).
  const explicitlyMentionedEntity = findMentionedEntity(text, doc.entities, null);
  const targetEntity =
    explicitlyMentionedEntity ??
    (selectedEntityId ? doc.entities.find((e) => e.entityId === selectedEntityId) : undefined) ??
    resolveDefaultNonCameraEntity(doc.entities, (e) =>
      e.editableProps.some((prop) => scoreEditablePropSpec(text, norm, prop) > 0),
    );
  if (targetEntity) {
    const propCandidates = targetEntity.editableProps
      .map((prop) => ({ prop, score: scoreEditablePropSpec(text, norm, prop) }))
      .filter((c) => c.score > 0)
      .sort((a, b) => b.score - a.score);

    const bestProp = propCandidates[0];
    if (bestProp && bestProp.score !== propCandidates[1]?.score) {
      const { prop } = bestProp;
      const isGenericSpeedHit = isSpeedKey(prop.key) && bestProp.score < 80;
      const blockedByMultipleSpeeds =
        isGenericSpeedHit &&
        distinctSpeedCount > 1 &&
        !explicitlyMentionedEntity &&
        !selectedEntityId;
      const blockedByMultipleSpeedsOnSameEntity =
        isGenericSpeedHit &&
        targetEntity.editableProps.filter((p) => p.type === "number" && isSpeedKey(p.key)).length > 1;
      const blockedByEnemySpeedForPlayer =
        isSpeedKey(prop.key) && PLAYER_MENTION_RE.test(text) && /^enemy/i.test(compact(prop.key));
      if (!blockedByMultipleSpeeds && !blockedByMultipleSpeedsOnSameEntity && !blockedByEnemySpeedForPlayer) {
        let nextVal: EditPatchValue | undefined;
        if (prop.type === "boolean") {
          if (wantsFalse && !wantsTrue) nextVal = false;
          else if (wantsTrue && !wantsFalse) nextVal = true;
        } else if (prop.type === "number") {
          const cur = Number(targetEntity.props[prop.key] ?? prop.defaultValue ?? prop.min ?? 0);
          if (exactNum !== undefined && Number.isFinite(exactNum)) {
            nextVal = quantize(exactNum, prop.min, prop.max, prop.step);
          } else if (direction !== 0) {
            nextVal = quantize(cur + direction * buildStepDelta(prop.min, prop.max, prop.step), prop.min, prop.max, prop.step);
          }
        } else if (prop.type === "string" && prop.options) {
          const matchedOpt = prop.options.find((o) => norm.includes(compact(o)));
          if (matchedOpt) nextVal = matchedOpt;
        }

        if (nextVal !== undefined) {
          const targetKind =
            prop.group === "camera"
              ? ({ kind: "camera" as const, entityId: targetEntity.entityId })
              : prop.group === "material"
                ? ({ kind: "material" as const, entityId: targetEntity.entityId })
                : prop.group === "transform"
                  ? ({ kind: "transform" as const, entityId: targetEntity.entityId })
                  : ({ kind: "entity_prop" as const, entityId: targetEntity.entityId });
          const cmd = makeCommand({
            ...(operationId ? { operationId } : {}),
            projectSessionEpoch: epoch,
            expectedDocumentRevision: doc.documentRevision,
            target: targetKind,
            patch: { [prop.key]: nextVal },
            applyPolicy: prop.applyPolicy,
            label: `${targetEntity.label}.${prop.label ?? prop.key} → ${String(nextVal)}`,
          });
          return NaturalLanguageEditResolutionSchema.parse({
            kind: "edit_command",
            command: cmd,
            summary: `已将 ${targetEntity.label} 的 ${prop.label ?? prop.key} 调整为 ${String(nextVal)}${prop.unit ?? ""}`,
            matchedField: `${targetEntity.entityId}.${prop.key}`,
            confidence: bestProp.score >= 95 ? "exact" : "alias",
            usedRemoteModel: false,
          });
        }
      }
    }
  }

  // 2. Match declared config.specs parameters
  const candidates = doc.specs
    .map((spec) => ({ spec, score: scoreParamSpec(text, spec) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  const match = candidates[0];
  if (!match || match.score === candidates[1]?.score) return null;

  const { spec } = match;
  if (isSpeedKey(spec.key)) {
    // Reject generic speed edits when multiple distinct speed fields exist, or when
    // the prompt targets the player but only an enemy speed param exists.
    if (match.score < 95 && distinctSpeedCount > 1) return null;
    if (PLAYER_MENTION_RE.test(text) && /^enemy/i.test(compact(spec.key))) return null;
  }
  if (explicitlyMentionedEntity) {
    const ownsTuningKey = explicitlyMentionedEntity.tuningKeys.includes(spec.key);
    const isPlayerSpeedBinding =
      isSpeedKey(spec.key) &&
      PLAYER_ENTITY_KIND_RE.test(explicitlyMentionedEntity.kind) &&
      !/^enemy/i.test(compact(spec.key)) &&
      !doc.entities.some(
        (other) =>
          other.entityId !== explicitlyMentionedEntity.entityId &&
          other.tuningKeys.includes(spec.key),
      );
    if (!ownsTuningKey && !isPlayerSpeedBinding) return null;
  }
  let nextVal: number | boolean | undefined;
  if (spec.type === "boolean") {
    if (wantsFalse && !wantsTrue) nextVal = false;
    else if (wantsTrue && !wantsFalse) nextVal = true;
    else if (/reducedmotion/i.test(spec.key)) nextVal = true;
  } else if (spec.type === "number") {
    const cur = Number(doc.values[spec.key] ?? spec.defaultValue);
    if (exactNum !== undefined && Number.isFinite(exactNum)) {
      if (exactNum < spec.min || exactNum > spec.max) {
        nextVal = quantize(exactNum, spec.min, spec.max, spec.step);
      } else {
        nextVal = quantize(exactNum, spec.min, spec.max, spec.step);
      }
    } else if (direction !== 0) {
      nextVal = quantize(cur + direction * buildStepDelta(spec.min, spec.max, spec.step, 0.12), spec.min, spec.max, spec.step);
    }
  }

  if (nextVal === undefined) return null;

  const cmd = makeCommand({
    ...(operationId ? { operationId } : {}),
    projectSessionEpoch: epoch,
    expectedDocumentRevision: doc.documentRevision,
    target: { kind: "param", key: spec.key },
    patch: { [spec.key]: nextVal },
    label: `${spec.label} → ${String(nextVal)}`,
  });
  return NaturalLanguageEditResolutionSchema.parse({
    kind: "edit_command",
    command: cmd,
    summary: `已将 ${spec.label} 调整为 ${String(nextVal)}${spec.type === "number" && spec.unit ? spec.unit : ""}`,
    matchedField: `param.${spec.key}`,
    confidence: match.score >= 95 ? "exact" : "alias",
    usedRemoteModel: false,
  });
}

/**
 * Deterministic, document-grounded natural-language edit router (0 tokens, 0 coding-agent calls).
 * Strictly honest: any request touching undeclared properties, new rules, or behavior code
 * explicitly returns `kind: "not_declared"` so it falls through to the legacy coding-agent path.
 */
function resolveNaturalLanguageEditUnchecked(
  input: ResolveNaturalLanguageEditInput,
): NaturalLanguageEditResolution {
  const text = input.text.trim();
  if (!text) {
    return NaturalLanguageEditResolutionSchema.parse({
      kind: "not_declared",
      reason: "Empty edit request",
      impactScope: "unknown",
      suggestedPath: "coding_agent",
    });
  }

  if (UNDO_RE.test(text)) {
    return NaturalLanguageEditResolutionSchema.parse({
      kind: "undo",
      summary: "撤销上一次实时编辑操作",
      usedRemoteModel: false,
    });
  }
  if (REDO_RE.test(text)) {
    return NaturalLanguageEditResolutionSchema.parse({
      kind: "redo",
      summary: "重做已撤销的实时编辑操作",
      usedRemoteModel: false,
    });
  }

  // This local grammar handles one complete imperative only. Compound, conditional,
  // negative, exclusion, or interrogative requests require a planner; never execute a useful prefix.
  if (COMPOUND_OR_EXCLUSION_RE.test(text)) {
    return NaturalLanguageEditResolutionSchema.parse({ kind: "not_declared",
      reason: "Request is compound or ambiguous; the complete request requires the coding agent.",
      impactScope: "unknown", suggestedPath: "coding_agent" });
  }

  for (const pattern of BEHAVIOR_CODE_PATTERNS) {
    if (pattern.test(text)) {
      return NaturalLanguageEditResolutionSchema.parse({
        kind: "not_declared",
        reason: "Request involves new gameplay rules or behavior code changes; routing to coding agent.",
        impactScope: "behavior_code",
        suggestedPath: "coding_agent",
      });
    }
  }

  const numeric = EXACT_NUMBER_RE.exec(text);
  if (numeric && /[eE%％\d.]/.test(text.slice(numeric.index + numeric[0].length, numeric.index + numeric[0].length + 1))) {
    return NaturalLanguageEditResolutionSchema.parse({ kind: "not_declared", reason: "Unsupported numeric expression", impactScope: "unknown", suggestedPath: "coding_agent" });
  }

  const cameraHit = tryResolveCameraEdit(
    text,
    input.documentView,
    input.projectSessionEpoch,
    input.operationId,
  );
  if (cameraHit) return cameraHit;

  const materialHit = tryResolveMaterialEdit(
    text,
    input.documentView,
    input.projectSessionEpoch,
    input.selectedEntityId,
    input.operationId,
  );
  if (materialHit) return materialHit;

  const transformHit = tryResolveTransformEdit(
    text,
    input.documentView,
    input.projectSessionEpoch,
    input.selectedEntityId,
    input.operationId,
  );
  if (transformHit) return transformHit;

  const paramOrPropHit = tryResolveDeclaredParamOrEntityProp(
    text,
    input.documentView,
    input.projectSessionEpoch,
    input.selectedEntityId,
    input.operationId,
  );
  if (paramOrPropHit) return paramOrPropHit;

  return NaturalLanguageEditResolutionSchema.parse({
    kind: "not_declared",
    reason: "No declared parameter or entity property matched unambiguously in EditableDocumentView.",
    impactScope: "unknown",
    suggestedPath: "coding_agent",
  });
}

export function resolveDeclaredNaturalLanguageEdit(input: ResolveNaturalLanguageEditInput): NaturalLanguageEditResolution {
  const rejectAmbiguous = () => NaturalLanguageEditResolutionSchema.parse({ kind: "not_declared",
    reason: "Ambiguous entities, values or material instructions require the coding agent", impactScope: "unknown", suggestedPath: "coding_agent" });
  const norm = compact(input.text);
  const mentionedEntities = input.documentView.entities.filter(entity =>
    [entity.label, entity.entityId, ...(entity.aliases ?? [])].some(word => compact(word).length >= 2 && norm.includes(compact(word))));
  if (mentionedEntities.length > 1) return rejectAmbiguous();
  if (/磨砂|哑光|粗陶|\bmatte\b/i.test(input.text) && /亮面|抛光|釉面|光泽|\b(?:glossy|shiny|polished)\b/i.test(input.text)) return rejectAmbiguous();
  let colorText = input.text;
  let colorCount = (colorText.match(/#[a-f\d]{3,6}\b/gi) ?? []).length;
  for (const [color] of COLOR_LEXICON) {
    if (color.test(colorText)) { colorCount++; colorText = colorText.replace(color, ""); }
  }
  if (colorCount > 1) return rejectAmbiguous();
  const result = resolveNaturalLanguageEditUnchecked(input);
  if (result.kind !== "edit_command") return result;
  // Consume the entire sentence using ONLY the selected declaration and action words
  // valid for the resolved target & patch field(s). Unknown words or secondary actions
  // must never disappear after a keyword hit.
  const target = result.command.target;
  const patchKeys = Object.keys(result.command.patch);
  const entityId = "entityId" in target && target.kind !== "asset_slot" ? target.entityId : undefined;
  const entity = input.documentView.entities.find(e => e.entityId === entityId);
  const units: string[] = [];
  const declarations = patchKeys.flatMap(key => {
    const spec = target.kind === "param" ? input.documentView.specs.find(s => s.key === key)
      : entity?.editableProps.find(s => s.key === key);
    if (spec?.type === "number" && spec.unit) units.push(spec.unit);
    return [key, spec?.label ?? "", ...("aliases" in (spec ?? {}) ? (spec as EditablePropSpec).aliases ?? [] : [])];
  });
  const words: string[] = [
    ...declarations,
    entity?.label ?? "",
    entity?.entityId ?? "",
    ...(entity?.aliases ?? []),
    "请帮我", "帮我", "请", "把", "将", "让", "的", "再", "一下", "一点儿", "一丢丢", "一点", "一些", "稍微", "一小点", "一小些",
    "设置为", "设定为", "调整为", "调整到", "调整至", "调到", "调至", "调成", "改为", "改成", "设为", "设成", "变成", "变为",
  ];
  const enWords = new Set<string>([
    "please", "set", "make", "change", "adjust", "the", "a", "bit", "little", "slightly", "to", "at",
  ]);
  if (input.selectedEntityId) {
    words.push("这个", "它");
    enWords.add("this");
    enWords.add("that");
    enWords.add("it");
  }

  if (target.kind === "camera") {
    words.push("追尾镜头", "主镜头", "主相机", "镜头", "相机", "视角");
    for (const w of ["camera", "main", "lens"]) enWords.add(w);
    const camKey = patchKeys[0]?.toLowerCase() ?? "";
    if (/^(?:chasedistance|orbitdistance|posz|distance|zoom|camerazoom)$/.test(camKey)) {
      words.push("距离", "缩放", "拉近", "拉远", "调近", "调远", "更近", "更远", "近", "远", "往后", "退后", "后退", "凑近", "贴近");
      if (/zoom/.test(camKey)) words.push("放大", "缩小", "高", "低", "大", "小");
      for (const w of ["pull", "push", "move", "zoom", "in", "out", "closer", "nearer", "farther", "further", "back", "distance", "increase", "decrease", "raise", "lower", "more", "less", "higher"]) {
        enWords.add(w);
      }
    } else if (camKey === "fov") {
      words.push("视野", "广角", "焦距", "拉宽", "收窄", "更广", "更宽", "更窄", "更大", "更小", "调大", "调小", "提高", "降低");
      for (const w of ["fov", "wider", "narrower", "increase", "decrease", "higher", "lower", "more", "less"]) enWords.add(w);
    } else if (/^(?:cameraheight|posy|height)$/.test(camKey)) {
      words.push("高度", "抬高", "压低", "调高", "调低", "提高", "降低", "更高", "更低", "高", "低");
      for (const w of ["height", "higher", "lower", "raise", "up", "down", "move", "increase", "decrease"]) enWords.add(w);
    } else if (/^(?:cameratilt|camerapitch|tilt|pitch)$/.test(camKey)) {
      words.push("俯仰", "倾角", "倾斜", "角度", "提高", "调高", "降低", "调低", "增加", "减少");
      for (const w of ["tilt", "pitch", "increase", "decrease", "raise", "lower", "up", "down"]) enWords.add(w);
    } else if (/damping/.test(camKey)) {
      words.push("阻尼", "平滑", "跟随缓动", "提高", "调高", "降低", "调低", "增加", "减少");
      for (const w of ["damping", "increase", "decrease", "more", "less"]) enWords.add(w);
    }
  } else if (target.kind === "material") {
    words.push("材质");
    const hasColorKey = patchKeys.some((k) => /^(?:color|tint|emissive)$/i.test(k));
    if (hasColorKey) {
      words.push("色", "颜色", "涂装", "色调", "着色", "换成", "涂成", "染成");
      for (const w of ["color", "tint", "paint", "recolor", "turn"]) enWords.add(w);
    }
    if (patchKeys.includes("glazeFinish") || patchKeys.includes("roughness")) {
      words.push("粗糙度", "粗糙", "磨砂", "哑光", "粗陶", "亮面", "光泽", "釉面", "抛光", "提高", "提升", "调高", "增大", "增加", "降低", "调低", "减小", "减少");
      for (const w of ["matte", "glossy", "shiny", "polished", "roughness", "increase", "decrease", "raise", "lower", "more", "less"]) enWords.add(w);
    }
    if (patchKeys.includes("metalness")) {
      words.push("金属度", "金属感", "提高", "提升", "调高", "增大", "增加", "降低", "调低", "减小", "减少");
      for (const w of ["metalness", "metallic", "increase", "decrease", "raise", "lower", "more", "less"]) enWords.add(w);
    }
    if (patchKeys.includes("opacity")) {
      words.push("不透明度", "透明度", "提高", "提升", "调高", "增大", "增加", "降低", "调低", "减小", "减少");
      for (const w of ["opacity", "increase", "decrease", "raise", "lower", "more", "less"]) enWords.add(w);
    }
  } else if (target.kind === "transform") {
    const tKey = patchKeys[0] ?? "";
    if (tKey === "scale") {
      words.push("尺寸", "大小", "比例", "缩放", "倍", "放大到", "放大至", "缩小到", "缩小至", "缩放到", "缩放至", "放大", "缩小", "变大", "变小", "调大", "调小", "改大", "改小", "增大", "减小", "更大", "更小", "大", "小");
      units.push("x");
      for (const w of ["scale", "size", "resize", "bigger", "larger", "smaller", "shrink", "enlarge", "up", "down", "increase", "decrease"]) enWords.add(w);
    } else if (tKey === "posX") {
      words.push("往左移", "往右移", "往左", "往右", "向左", "向右", "左移", "右移");
      for (const w of ["move", "left", "right", "posx"]) enWords.add(w);
    } else if (tKey === "posY") {
      words.push("上移", "下移", "抬高", "压低", "高", "低");
      for (const w of ["move", "up", "down", "posy"]) enWords.add(w);
    } else if (tKey === "posZ") {
      words.push("前移", "后移");
      for (const w of ["move", "forward", "back", "posz"]) enWords.add(w);
    } else if (tKey === "rotY" || tKey === "rotDeg") {
      words.push("逆时针", "顺时针", "左转", "右转", "旋转", "朝向", "角度");
      for (const w of ["rotate", "ccw", "cw", "roty", "rotdeg"]) enWords.add(w);
    } else if (tKey === "visible") {
      words.push("隐藏", "显示");
      for (const w of ["hide", "show", "visible"]) enWords.add(w);
    }
  } else if (target.kind === "param" || target.kind === "entity_prop") {
    const key = patchKeys[0] ?? "";
    const spec = target.kind === "param"
      ? input.documentView.specs.find((s) => s.key === key)
      : entity?.editableProps.find((s) => s.key === key);
    if (spec?.type === "boolean") {
      words.push("关闭", "关掉", "禁用", "取消", "解锁", "不锁定", "开启", "启用", "打开", "允许", "锁定", "减弱", "降低");
      for (const w of ["enable", "disable", "on", "off", "true", "false", "lock", "unlock", "turn"]) enWords.add(w);
    } else {
      words.push(
        "提高", "提升", "调高", "调大", "变大", "改大", "增大", "增加",
        "降低", "调低", "调小", "变小", "改小", "减小", "减少",
        "更高", "更低", "更大", "更小", "更强", "更弱", "高", "低", "大", "小", "角度",
      );
      for (const w of ["increase", "decrease", "raise", "lower", "higher", "more", "less", "up", "down", "turn"]) enWords.add(w);
      if (/volume$/i.test(compact(key))) {
        words.push("开大", "开小", "更响", "更轻", "声音");
        for (const w of ["louder", "quieter", "softer"]) enWords.add(w);
      } else if (/difficulty$/i.test(compact(key))) {
        words.push("更难", "更简单");
        for (const w of ["harder", "easier"]) enWords.add(w);
      }
    }
    if (isSpeedKey(key)) {
      words.push(
        "移动速度", "速度", "移速", "跑速", "车速", "跑快", "跑慢", "走快", "走慢", "移动快", "移动慢",
        "加快", "减慢", "调快", "调慢", "变快", "变慢", "更快", "更慢", "快", "慢",
      );
      if (!/^enemy/i.test(compact(key))) {
        words.push("主角", "角色", "玩家");
        for (const w of ["player", "hero", "character"]) enWords.add(w);
        if (target.kind === "param") {
          for (const candidate of input.documentView.entities) {
            if (candidate.tuningKeys.includes(key) || PLAYER_ENTITY_KIND_RE.test(candidate.kind)) {
              words.push(candidate.label, candidate.entityId, ...(candidate.aliases ?? []));
            }
          }
        }
      }
      for (const w of ["speed", "move", "movement", "run", "walk", "faster", "slower", "slow"]) enWords.add(w);
    }
    for (const [keyPattern, alias] of PARAM_SEMANTIC_ALIASES) {
      if (keyPattern.test(compact(key))) {
        const matched = alias.exec(input.text)?.[0];
        if (matched) words.push(matched);
      }
    }
  }

  let remaining = input.text.toLowerCase();
  if (target.kind === "material" && patchKeys.some((k) => /^(?:color|tint|emissive)$/i.test(k))) {
    for (const [color] of COLOR_LEXICON) remaining = remaining.replace(color, "");
    remaining = remaining.replace(/#[a-f0-9]{3,6}\b/g, "");
  }
  for (const unit of units.filter(Boolean).sort((a, b) => b.length - a.length)) {
    const u = unit.toLowerCase();
    remaining = /^[a-z]+$/i.test(u)
      ? remaining.replace(new RegExp(`(?:(?<=\\d)|\\b)${escapeRegExp(u)}\\b`, "gi"), "")
      : remaining.split(u).join("");
  }
  for (const word of words.filter(Boolean).sort((a, b) => b.length - a.length)) {
    remaining = /^[a-z]+$/i.test(word)
      ? remaining.replace(new RegExp(`\\b${escapeRegExp(word)}\\b`, "gi"), "")
      : remaining.split(word.toLowerCase()).join("");
  }
  if ((remaining.match(/[+-]?(?:\d+(?:\.\d+)?|\.\d+)/g) ?? []).length > 1) return rejectAmbiguous();
  if (enWords.size > 0) {
    const enRe = new RegExp(`\\b(?:${[...enWords].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|")})\\b`, "gi");
    remaining = remaining.replace(enRe, "");
  }
  remaining = remaining.replace(/[\s。.!！=＝+-\d]/g, "");
  if (remaining) return NaturalLanguageEditResolutionSchema.parse({ kind: "not_declared",
    reason: "The complete request is not covered by a declared single-edit grammar", impactScope: "unknown", suggestedPath: "coding_agent" });
  if ((input.text.match(/拉近|拉远|调高|调低|放大|缩小|变大|变小|提高|降低|加快|减慢|跑快|跑慢|改成|改为|换成|涂成|设置为|调到/g)?.length ?? 0) > 1) {
    return NaturalLanguageEditResolutionSchema.parse({ kind: "not_declared", reason: "Multiple edit actions require the coding agent", impactScope: "unknown", suggestedPath: "coding_agent" });
  }
  const numeric = EXACT_NUMBER_RE.exec(input.text);
  if (numeric) {
    const requested = Number(numeric[1]);
    for (const key of Object.keys(result.command.patch)) {
      const spec = target.kind === "param" ? input.documentView.specs.find(s => s.key === key) : entity?.editableProps.find(s => s.key === key);
      if (spec?.type === "number" && ((spec.min !== undefined && requested < spec.min) || (spec.max !== undefined && requested > spec.max))) {
        return NaturalLanguageEditResolutionSchema.parse({ kind: "not_declared", reason: "Requested value is outside the declared range", impactScope: "unknown", suggestedPath: "coding_agent" });
      }
    }
  }
  return result;
}
