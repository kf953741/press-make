import type {
  ResolvedVerificationTrack,
  TurnEffortMode,
  TurnVerificationTrack,
} from "@pressmake/protocol";

export interface TurnTrackClassificationInput {
  requestedTrack?: TurnVerificationTrack;
  effortMode?: TurnEffortMode;
  hasPlayableParent: boolean;
  parentPassedFullGate: boolean;
  prompt: string;
  changedSourceFiles?: readonly string[];
  changedGameplayMode?: boolean;
  changedProbes?: boolean;
  consecutiveFastTweaks?: number;
  cumulativeChangedFiles?: readonly string[];
  maxConsecutiveFastTweaks?: number;
  maxCumulativeFastFiles?: number;
}

export interface TurnTrackClassificationResult {
  track: ResolvedVerificationTrack;
  reason: string;
}

export const MAX_FAST_TWEAK_CHANGED_FILES = 3;
export const DEFAULT_MAX_CONSECUTIVE_FAST_TWEAKS = 5;
export const DEFAULT_MAX_CUMULATIVE_FAST_FILES = 6;

/** Files whose changes can be verified as tuning, presentation, or metadata without replaying gameplay. */
export function isFastTrackSourceFile(file: string): boolean {
  return file === "src/config.json" || file === "src/editable-document.json" || file === "src/assets.manifest.json" ||
    file === "design-constraints.json" || /\.css$/i.test(file) ||
    (file.startsWith("assets/") && /\.(?:avif|bmp|exr|gif|glb|gltf|hdr|ico|jpe?g|ktx2?|mp3|mp4|ogg|opus|png|svg|wav|webm|webp|woff2?)$/i.test(file));
}

const STRUCTURAL_CHANGE_PATTERNS: readonly RegExp[] = [
  /\b(rewrite|rebuild|redesign|overhaul|refactor|start\s+over|from\s+scratch|completely\s+(?:change|replace|redo|remake))\b/i,
  /\b(new\s+game|different\s+game|change\s+(?:the\s+)?genre|switch\s+(?:the\s+)?genre|turn\s+(?:this|it)\s+into\s+(?:a|an)\b|convert\s+(?:this|it)\s+into\s+(?:a|an)\b)/i,
  /\b(?:add|create|build|implement|make|introduce|design)\s+(?:a\s+|an\s+|the\s+|some\s+)?(?:new\s+|second\s+|another\s+)?(?:level|stage|world|map|biome|chapter|boss(?:\s+fight)?|mechanic|gameplay\s+loop|game\s+mode|mode|enemy\s+type|enemy|monster|weapon|ability|skill|power-?up|playable\s+character|character|inventory|shop|store|upgrade\s+system|skill\s+tree|save\s+system|multiplayer|co-?op|leaderboard|quest|dialogue|story|minigame|crafting|physics\s+engine)\b/i,
  /\b(new\s+(?:level|stage|map|world|boss|mechanic|enemy|weapon|ability|character|mode|system|gameplay)|second\s+level|multiplayer|co-?op|boss\s+fight|inventory\s+system|save\s+system|skill\s+tree|upgrade\s+system|crafting\s+system|quest\s+system|physics\s+(?:rewrite|overhaul|engine)|collision\s+(?:rewrite|overhaul|system|logic)|core\s+(?:gameplay|logic|mechanics?|rules?|loop)|scoring\s+(?:system|rules?|logic)|win\s*\/?\s*lose\s+(?:condition|rule|logic)|control\s+scheme|ai\s+(?:behavior|behaviour|logic|pathfinding)|spawn\s+(?:system|logic|waves?))\b/i,
  /(重写|重做|重新做|推倒重来|彻底重做|彻底改|大改|重构|做一款新游戏|换个游戏|换成.{0,6}游戏|改成.{0,6}类型)/,
  /(新关卡|新增关卡|加一关|加个关卡|第二关|新地图|新场景|新世界|新模式|新增模式|新机制|新增机制|新玩法|新增玩法|新敌人|新增敌人|新武器|新增武器|新角色|新增角色|新增技能|加个\s*boss|boss\s*战|联机|多人模式|背包系统|商店系统|道具系统|技能树|存档系统|任务系统|对话系统|升级系统|合成系统|重写物理|重做碰撞|重做操作|核心(?:玩法|逻辑|机制|规则|循环)|计分(?:系统|规则|逻辑)|胜负(?:条件|规则|逻辑)|操作(?:方式|方案|机制)|敌人\s*AI|刷怪(?:系统|逻辑|波次)|关卡(?:设计|结构|流程)|碰撞(?:检测|逻辑|规则))/i,
];

const LOCALIZED_TWEAK_PATTERNS: readonly RegExp[] = [
  // Tuning / balance / speed / feel / camera / difficulty
  /\b(tun(?:e|ing)|tweak|adjust|balance|difficulty|easier|harder|speed|faster|slower|velocity|acceleration|friction|gravity|jump\s+height|cooldown|spawn\s+rate|timer|countdown|duration|sensitivity|feel|snappier|smoother|juicier|camera|fov|zoom|shake|recoil|hitstop|knockback)\b/i,
  /(调参|微调|调整|调快|调慢|加快|减慢|速度|手感|难度|简单一点|难一点|平衡|镜头|相机|视角|缩放|抖动|冷却|重力|跳跃高度|摩擦力|灵敏度|倒计时|时间限制)/,
  // Color / lighting / sky / palette / material / shader / atmosphere
  /\b(colou?r|palette|hue|saturation|contrast|brightness|exposure|light(?:ing|s)?|sun(?:set|rise|light)?|shadow(?:s)?|sky(?:box)?|fog|atmosphere|ambient|material|shader|roughness|metalness|emissive|glow|bloom|tint|theme|night|daytime|dusk|dawn|warm(?:er)?|cool(?:er)?|neon|pastel)\b/i,
  /(颜色|配色|色调|色彩|光照|灯光|光线|阴影|天空|雾效|氛围|材质|着色器|shader|亮度|对比度|曝光|泛光|发光|暖色|冷色|夜晚|黄昏|日落|清晨|霓虹|滤镜)/i,
  // HUD / UI / text / copy / font
  /\b(hud|ui|text|copy|wording|typo|label|title|subtitle|font|typography|button|badge|banner|tooltip|icon|margin|padding|alignment|opacity|overlay|menu\s+(?:text|colou?r|title|style|font)|score\s+(?:text|font|colou?r|position))\b/i,
  /(界面|文案|文字|字号|字体|标题|按钮|提示语|错别字|排版|间距|透明度|遮罩|图标|血条|计分板|hud|ui)/i,
  // Sound / music / sfx / audio
  /\b(sound(?:s)?|music|bgm|sfx|audio|volume|louder|quieter|softer|mute|pitch|chime|jingle|soundtrack)\b/i,
  /(音效|音乐|背景音乐|音量|声音|静音|配乐|bgm|sfx)/i,
  // Asset swap / model / skin / texture / sprite / particles
  /\b(swap|replace\s+(?:the\s+)?(?:model|mesh|skin|texture|sprite|background|skybox|music|sound|icon)|skin|texture|sprite|livery|decal|trail|particle(?:s)?|vfx|adopt\s+asset)\b/i,
  /(换皮肤|换贴图|换模型|替换模型|替换贴图|替换素材|皮肤|贴图|纹理|材质球|涂装|粒子|拖尾|特效)/,
];

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((re) => re.test(text));
}

/**
 * Classifies a turn into PressMake's Dual-Track verification engine:
 * - `full_gate`: full dual-viewport differential replay + probes + visual craft gate
 * - `fast_tweak`: fast single-viewport sandboxed Chromium boot/render smoke gate
 *
 * Security & quality invariants:
 * - First build (`!hasPlayableParent`) or unverified lineage (`!parentPassedFullGate`) ALWAYS uses `full_gate`.
 * - Gameplay mode changes, explicit `full_gate`, or `deep` effort ALWAYS use `full_gate`.
 * - Structural rewrites / new levels / new mechanics / broad multi-file edits (>3 files) escalate to `full_gate`.
 */
export function classifyTurnTrack(
  input: TurnTrackClassificationInput,
): TurnTrackClassificationResult {
  if (input.requestedTrack === "full_gate") {
    return {
      track: "full_gate",
      reason: "Explicit full_gate verification track requested",
    };
  }
  if (input.effortMode === "deep") {
    return {
      track: "full_gate",
      reason: "Deep effort mode requires full_gate verification",
    };
  }
  if (!input.hasPlayableParent) {
    return {
      track: "full_gate",
      reason: "Initial build without a playable parent always requires full_gate verification",
    };
  }
  if (!input.parentPassedFullGate) {
    return {
      track: "full_gate",
      reason: "Parent lineage has not passed full_gate verification",
    };
  }
  if (input.changedGameplayMode === true) {
    return {
      track: "full_gate",
      reason: "Gameplay mode changed; full_gate verification required",
    };
  }
  if (input.changedProbes === true) {
    return {
      track: "full_gate",
      reason: "Playtest experienceProbe or regressionProbes changed; full_gate verification required",
    };
  }
  if (input.changedSourceFiles && input.changedSourceFiles.length > MAX_FAST_TWEAK_CHANGED_FILES) {
    return {
      track: "full_gate",
      reason: `Changed ${input.changedSourceFiles.length} source files (>${MAX_FAST_TWEAK_CHANGED_FILES}); escalating to full_gate`,
    };
  }
  if (input.changedSourceFiles?.some((file) => !isFastTrackSourceFile(file))) {
    return {
      track: "full_gate",
      reason: "Sealed changes include executable or otherwise unclassified runtime files; full_gate is required",
    };
  }
  const maxConsecutiveFastTweaks =
    input.maxConsecutiveFastTweaks ?? DEFAULT_MAX_CONSECUTIVE_FAST_TWEAKS;
  const consecutiveFastTweaks = input.consecutiveFastTweaks ?? 0;
  if (consecutiveFastTweaks >= maxConsecutiveFastTweaks) {
    return {
      track: "full_gate",
      reason: `Reached consecutive fast_tweak budget (${consecutiveFastTweaks}/${maxConsecutiveFastTweaks}); escalating to full_gate`,
    };
  }
  const maxCumulativeFastFiles =
    input.maxCumulativeFastFiles ?? DEFAULT_MAX_CUMULATIVE_FAST_FILES;
  if (
    input.cumulativeChangedFiles &&
    input.cumulativeChangedFiles.length > maxCumulativeFastFiles
  ) {
    return {
      track: "full_gate",
      reason: `Cumulative drift reached ${input.cumulativeChangedFiles.length} changed files since last full_gate (>${maxCumulativeFastFiles}); escalating to full_gate`,
    };
  }
  if (input.cumulativeChangedFiles?.some((file) => !isFastTrackSourceFile(file))) {
    return { track: "full_gate", reason: "Unverified runtime file changes since the last full_gate require a replay" };
  }
  const prompt = input.prompt.trim();
  if (prompt && matchesAny(prompt, STRUCTURAL_CHANGE_PATTERNS)) {
    return {
      track: "full_gate",
      reason: "Prompt requests structural, level, or core mechanic changes; using full_gate",
    };
  }
  if (input.requestedTrack === "fast_tweak") {
    return {
      track: "fast_tweak",
      reason: "Explicit fast_tweak track requested within safety and drift budgets on a verified playable parent",
    };
  }

  // "auto" or omitted
  if (input.effortMode === "fast") {
    return {
      track: "fast_tweak",
      reason: "Fast effort mode on a verified playable parent with localized scope",
    };
  }
  if (prompt && matchesAny(prompt, LOCALIZED_TWEAK_PATTERNS)) {
    return {
      track: "fast_tweak",
      reason: "Prompt describes a localized visual, audio, UI, tuning, or asset tweak on a verified parent",
    };
  }
  return {
    track: "full_gate",
    reason: "Defaulting to full_gate for general or unspecified edit scope",
  };
}
