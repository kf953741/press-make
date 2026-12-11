import Phaser from "phaser";
import { createVitalityBarController } from "@pressmake/game-sdk/ui-surface";
import { getSkillChargeRatio, listOwnedUpgrades } from "@pressmake/engine-phaser-2d/campaign-kit";
import assetsManifest from "./assets.manifest.json";
import configFile from "./config.json";
import { GateAudio } from "./game/audio.js";
import { detectGameLocale, getGameCopy } from "./game/i18n.js";
import { GateRushScene, type GateRushAssetUrls } from "./game/phaserScene.js";
import { initDormantPreviewBridge, type TuningSpecLike } from "./game/previewBridge.js";
import {
  CAMPAIGN_STAGES,
  FIELD_UPGRADE_POOL,
  GateRushSim,
  PLAYER_CLAMP_X,
  WEAPON_TIER_NAMES,
  WEAPON_TIER_NAMES_EN,
  type GateRushTuningValues,
  type SimEvent,
  type SimInput,
} from "./game/sim.js";

const STORAGE_UNLOCK_KEY = "pressmake:gatefront-legion:unlocked-stages";
const initialValues = configFile.values as GateRushTuningValues;
const params = new URLSearchParams(window.location.search);
const rawSeed = params.get("seed");
const parsedSeed = rawSeed !== null && /^-?\d+$/.test(rawSeed.trim()) ? Number.parseInt(rawSeed.trim(), 10) : 42;
const initialSeed = Number.isSafeInteger(parsedSeed) ? parsedSeed : 42;

const requestedScene = params.get("scene");
if (requestedScene !== null && requestedScene !== "gate-highway") {
  throw new Error(`Unknown Gatefront Legion scene "${requestedScene}" (expected "gate-highway")`);
}

const locale = detectGameLocale();
const copy = getGameCopy(locale);
document.documentElement.lang = locale;
document.title = copy.docTitle;

const findAssetUrl = (slotId: string): string | undefined => {
  const slot = assetsManifest.slots.find((s) => s.slotId === slotId);
  return slot ? `./${slot.adoptedPath}` : undefined;
};

const assetUrls: GateRushAssetUrls = {
  skybridgeBg: findAssetUrl("skybridge-bg"),
  heroTrooper: findAssetUrl("hero-trooper"),
  enemyTrooper: findAssetUrl("enemy-trooper"),
  titanBoss: findAssetUrl("titan-boss"),
  tacticalBarrel: findAssetUrl("tactical-barrel"),
};

type RelicRarity = "emerald" | "cyan" | "gold";
type RelicTextRun = string | { readonly num: string };
interface RelicCardVisual {
  readonly rarity: RelicRarity;
  readonly frameSlot: "card-frame-emerald" | "card-frame-cyan" | "card-frame-gold";
  readonly artSlot:
    | "relic-overclock"
    | "relic-drones"
    | "relic-cryo"
    | "relic-arc"
    | "relic-piercing"
    | "relic-cluster";
  readonly titleZh: string;
  readonly titleEn: string;
  readonly linesZh: readonly [readonly RelicTextRun[], readonly RelicTextRun[]];
  readonly linesEn: readonly [readonly RelicTextRun[], readonly RelicTextRun[]];
}

const RELIC_CARD_CATALOG: Readonly<Record<string, RelicCardVisual>> = {
  "tactical-overclock": {
    rarity: "emerald",
    frameSlot: "card-frame-emerald",
    artSlot: "relic-overclock",
    titleZh: "战术超频",
    titleEn: "Overclock",
    linesZh: [["冷却 ", { num: "-28%" }], ["威力 ", { num: "+30%" }]],
    linesEn: [[{ num: "-28%" }, " CD"], [{ num: "+30%" }, " Power"]],
  },
  "escort-drones": {
    rarity: "emerald",
    frameSlot: "card-frame-emerald",
    artSlot: "relic-drones",
    titleZh: "护卫无人机",
    titleEn: "Escort Drones",
    linesZh: [["召唤 ", { num: "+2" }, " 僚机"], ["自动环绕齐射"]],
    linesEn: [[{ num: "+2" }, " Orbiting"], ["Auto-Drones"]],
  },
  "cryo-rounds": {
    rarity: "cyan",
    frameSlot: "card-frame-cyan",
    artSlot: "relic-cryo",
    titleZh: "霜冻弹头",
    titleEn: "Cryo Rounds",
    linesZh: [["敌潮与巨神"], ["减速 ", { num: "30%" }]],
    linesEn: [["Slows Foes"], ["& Boss ", { num: "30%" }]],
  },
  "arc-lightning": {
    rarity: "cyan",
    frameSlot: "card-frame-cyan",
    artSlot: "relic-arc",
    titleZh: "连锁电弧",
    titleEn: "Arc Chain",
    linesZh: [["命中触发跳电"], ["连锁重创敌群"]],
    linesEn: [["Hits Arc Bolt"], ["Chain Damage"]],
  },
  "piercing-bolts": {
    rarity: "gold",
    frameSlot: "card-frame-gold",
    artSlot: "relic-piercing",
    titleZh: "穿透光束",
    titleEn: "Piercing",
    linesZh: [["弹道穿透"], [{ num: "+1" }, " 目标"]],
    linesEn: [["Bolts Pierce"], [{ num: "+1" }, " Target"]],
  },
  "cluster-salvo": {
    rarity: "gold",
    frameSlot: "card-frame-gold",
    artSlot: "relic-cluster",
    titleZh: "爆裂弹幕",
    titleEn: "Cluster Salvo",
    linesZh: [["每轮齐射追加"], [{ num: "+2" }, " 侧翼散弹"]],
    linesEn: [[{ num: "+2" }, " Angled"], ["Flank Bolts"]],
  },
};

const tarotUiSlotIds = [
  "upgrade-crest",
  "card-frame-emerald",
  "card-frame-cyan",
  "card-frame-gold",
  "relic-overclock",
  "relic-drones",
  "relic-cryo",
  "relic-arc",
  "relic-piercing",
  "relic-cluster",
] as const;
const preloadedTarotImages: HTMLImageElement[] = [];
for (const slotId of tarotUiSlotIds) {
  const url = findAssetUrl(slotId);
  if (url) {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    preloadedTarotImages.push(img);
  }
}
void preloadedTarotImages;

const sim = new GateRushSim(initialValues, initialSeed);
try {
  const storedUnlocked = Number.parseInt(window.localStorage.getItem(STORAGE_UNLOCK_KEY) ?? "1", 10);
  if (Number.isFinite(storedUnlocked) && storedUnlocked > 1) {
    sim.setUnlockedStageCount(storedUnlocked);
  }
} catch {
  // sandboxed iframe without localStorage
}

const audio = new GateAudio();
const input: SimInput = {
  left: false,
  right: false,
  boost: false,
  skill1: false,
  skill2: false,
  skill3: false,
  dragTargetX: null,
};

const shellEl = document.getElementById("game-shell")!;
const menuEl = document.getElementById("overlay-menu")!;
const hudEl = document.getElementById("hud")!;
const endEl = document.getElementById("overlay-end")!;
const upgradeEl = document.getElementById("overlay-upgrade")!;
const upgradeCardsEl = document.getElementById("upgrade-cards")!;
const stageSelectorEl = document.getElementById("stage-selector")!;
const skillDockEl = document.getElementById("skill-dock")!;
const touchEl = document.getElementById("touch-controls")!;
const scrimTopEl = document.getElementById("scrim-top")!;
const scrimBottomEl = document.getElementById("scrim-bottom")!;
const gestureHintEl = document.getElementById("gesture-hint")!;

const squadEl = document.getElementById("hud-squad")!;
const scoreEl = document.getElementById("hud-score")!;
const weaponEl = document.getElementById("hud-weapon")!;
const upgradesStripEl = document.getElementById("hud-upgrades")!;
const stageLabelEl = document.getElementById("hud-stage")!;
const progressFillEl = document.getElementById("hud-progress-fill")!;
const bossLabelEl = document.getElementById("hud-boss-label")!;
const bossTrackEl = document.getElementById("hud-boss-track")!;
const bossTrailEl = document.getElementById("hud-boss-trail")!;
const bossFillEl = document.getElementById("hud-boss-fill")!;
const muteBtnEl = document.getElementById("btn-hud-mute")!;
const restartHudBtnEl = document.getElementById("btn-hud-restart")!;
const toastEl = document.getElementById("hud-toast")!;
const endEyebrowEl = document.getElementById("end-eyebrow")!;
const endTitleEl = document.getElementById("end-title")!;
const endStatScoreEl = document.getElementById("end-stat-score")!;
const endStatSquadEl = document.getElementById("end-stat-squad")!;
const endStatPeakEl = document.getElementById("end-stat-peak")!;
const endStatStageEl = document.getElementById("end-stat-stage")!;
const endStatsEl = document.getElementById("end-stats")!;
const retryStageBtnEl = document.getElementById("btn-retry-stage")!;
const restartEndBtnEl = document.getElementById("btn-restart")!;

const skillEls = {
  volley: {
    btn: document.getElementById("skill-volley")!,
    ring: document.getElementById("ring-volley") as unknown as SVGCircleElement,
    cd: document.getElementById("cd-volley")!,
  },
  orbital: {
    btn: document.getElementById("skill-orbital")!,
    ring: document.getElementById("ring-orbital") as unknown as SVGCircleElement,
    cd: document.getElementById("cd-orbital")!,
  },
  aegis: {
    btn: document.getElementById("skill-aegis")!,
    ring: document.getElementById("ring-aegis") as unknown as SVGCircleElement,
    cd: document.getElementById("cd-aegis")!,
  },
} as const;

const RING_CIRCUMFERENCE = 2 * Math.PI * 23;
const BOSS_REVEAL_DIST = 980;

// Apply initial localized static text
shellEl.setAttribute("data-locale", locale);
document.getElementById("menu-eyebrow")!.textContent = copy.eyebrow;
document.getElementById("menu-title")!.textContent = copy.gameTitle;
document.getElementById("menu-lead")!.textContent = copy.gameLead;
document.getElementById("btn-start")!.textContent = copy.deployCta;
document.getElementById("upgrade-title")!.textContent = copy.upgradeTitle;
document.getElementById("upgrade-subtitle")!.textContent = copy.upgradeSubtitle;
document.getElementById("upgrade-hint")!.textContent = copy.upgradeHint;
const crestUrl = findAssetUrl("upgrade-crest");
if (crestUrl) {
  const upgradeCrestEl = document.getElementById("upgrade-crest") as HTMLImageElement | null;
  if (upgradeCrestEl) upgradeCrestEl.src = crestUrl;
  const endCrestEl = document.getElementById("end-crest") as HTMLImageElement | null;
  if (endCrestEl) endCrestEl.src = crestUrl;
}
document.getElementById("end-lbl-score")!.textContent = copy.statScore;
document.getElementById("end-lbl-squad")!.textContent = copy.statSquad;
document.getElementById("end-lbl-peak")!.textContent = copy.statPeak;
document.getElementById("end-lbl-stage")!.textContent = copy.statStage;
retryStageBtnEl.textContent = copy.retryStageCta;
restartEndBtnEl.textContent = copy.restartCampaignCta;
muteBtnEl.title = copy.muteTitle;
restartHudBtnEl.title = copy.restartTitle;
skillEls.volley.btn.title = `${copy.skillVolley} [1]`;
skillEls.volley.btn.setAttribute("aria-label", copy.skillVolley);
skillEls.orbital.btn.title = `${copy.skillOrbital} [2]`;
skillEls.orbital.btn.setAttribute("aria-label", copy.skillOrbital);
skillEls.aegis.btn.title = `${copy.skillAegis} [3]`;
skillEls.aegis.btn.setAttribute("aria-label", copy.skillAegis);

// Official 120ms-hold + 300ms-ease delayed damage trail controller for Boss vitality bar
let bossBarMaxHp = Math.max(1, initialValues.bossHp);
let bossBarCtrl = createVitalityBarController({ maxHp: bossBarMaxHp, initialHp: bossBarMaxHp, holdMs: 120, easeMs: 300 });
let lastHudRafMs = performance.now();

let hintDismissed = false;
let hintAutoTimer: number | undefined;
let hintHideTimer: number | undefined;
let cleanCoverActive = false;
let lastRenderedUpgradeKey = "";
let lastRenderedStageSelectorKey = "";
let lastRenderedPerkKey = "";

function persistUnlockedStages(): void {
  try {
    window.localStorage.setItem(STORAGE_UNLOCK_KEY, String(sim.state.campaign.unlockedStageCount));
  } catch {
    // ignore
  }
}

function isTouchDeviceViewport(): boolean {
  return window.innerWidth <= 768 || navigator.maxTouchPoints > 0;
}

function armGestureHint(): void {
  hintDismissed = false;
  if (hintAutoTimer) window.clearTimeout(hintAutoTimer);
  if (hintHideTimer) window.clearTimeout(hintHideTimer);
  gestureHintEl.removeAttribute("data-fading");
  const label = gestureHintEl.querySelector<HTMLElement>(".gr-drag-text");
  if (label) {
    label.textContent = isTouchDeviceViewport() ? copy.dragHintMobile : copy.dragHintDesktop;
  }
  gestureHintEl.hidden = cleanCoverActive || sim.state.phase !== "playing";
  hintAutoTimer = window.setTimeout(() => dismissGestureHint(), 2100);
}

function dismissGestureHint(): void {
  if (hintDismissed) return;
  hintDismissed = true;
  if (hintAutoTimer) {
    window.clearTimeout(hintAutoTimer);
    hintAutoTimer = undefined;
  }
  gestureHintEl.setAttribute("data-fading", "true");
  if (hintHideTimer) window.clearTimeout(hintHideTimer);
  hintHideTimer = window.setTimeout(() => {
    gestureHintEl.hidden = true;
  }, 380);
}

function resetBossVitalityBar(): void {
  const boss = sim.state.barricades.find((b) => b.isBoss);
  bossBarMaxHp = Math.max(1, boss?.maxHp ?? sim.tuning.bossHp);
  bossBarCtrl = createVitalityBarController({
    maxHp: bossBarMaxHp,
    initialHp: boss?.hp ?? bossBarMaxHp,
    holdMs: 120,
    easeMs: 300,
  });
}

let toastTimer: number | undefined;
function showToast(msg: string): void {
  if (cleanCoverActive) return;
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toastEl.hidden = true; }, 1450);
}

function syncMuteButton(): void {
  const muted = audio.isMuted();
  const onIcon = muteBtnEl.querySelector<SVGElement>(".icon-sound-on");
  const offIcon = muteBtnEl.querySelector<SVGElement>(".icon-sound-off");
  if (onIcon) onIcon.toggleAttribute("hidden", muted);
  if (offIcon) offIcon.toggleAttribute("hidden", !muted);
  muteBtnEl.setAttribute("aria-pressed", muted ? "true" : "false");
}

function buildPlaqueLine(runs: readonly RelicTextRun[]): HTMLSpanElement {
  const lineEl = document.createElement("span");
  lineEl.className = "gr-relic-line";
  for (const run of runs) {
    if (typeof run === "string") {
      lineEl.appendChild(document.createTextNode(run));
    } else {
      const strong = document.createElement("strong");
      strong.className = "gr-relic-num";
      strong.textContent = run.num;
      lineEl.appendChild(strong);
    }
  }
  return lineEl;
}

function renderStageSelector(): void {
  const key = `${sim.state.campaign.currentStageIndex}:${sim.state.campaign.unlockedStageCount}:${locale}`;
  if (key === lastRenderedStageSelectorKey) return;
  lastRenderedStageSelectorKey = key;
  stageSelectorEl.replaceChildren();

  for (const stage of CAMPAIGN_STAGES) {
    const unlocked = stage.index < sim.state.campaign.unlockedStageCount;
    const selected = stage.index === sim.state.campaign.currentStageIndex;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "gr-stage-pill";
    btn.dataset.stage = String(stage.index);
    btn.dataset.selected = selected ? "true" : "false";
    btn.dataset.locked = unlocked ? "false" : "true";
    btn.disabled = !unlocked;

    const num = document.createElement("span");
    num.className = "gr-stage-num";
    num.textContent = unlocked ? `0${stage.index + 1}` : `🔒 0${stage.index + 1}`;
    const name = document.createElement("span");
    name.className = "gr-stage-name";
    name.textContent = locale === "en-US" ? stage.name : stage.nameZh;

    btn.append(num, name);
    btn.addEventListener("click", (e) => {
      (e.currentTarget as HTMLElement | null)?.blur();
      if (!unlocked) {
        showToast(copy.stageLockedToast);
        return;
      }
      if (sim.selectStage(stage.index)) {
        phaserScene.resetPresentation();
        resetBossVitalityBar();
        syncUI(0);
      }
    });
    stageSelectorEl.appendChild(btn);
  }
}

function renderUpgradeCards(): void {
  const offered = sim.getOfferedUpgrades();
  const key = `${sim.state.phase}:${locale}:${offered.map((u) => `${u.id}:${sim.getUpgradeStacks(u.id)}`).join(",")}`;
  if (key === lastRenderedUpgradeKey) return;
  lastRenderedUpgradeKey = key;
  upgradeCardsEl.replaceChildren();
  if (sim.state.phase !== "upgrade") return;

  offered.forEach((spec, idx) => {
    const currentStack = sim.getUpgradeStacks(spec.id);
    const visual = RELIC_CARD_CATALOG[spec.id] ?? RELIC_CARD_CATALOG["tactical-overclock"]!;
    const title = locale === "en-US" ? visual.titleEn : visual.titleZh;
    const descFull = locale === "en-US" ? spec.description : spec.descriptionZh;
    const lines = locale === "en-US" ? visual.linesEn : visual.linesZh;

    const card = document.createElement("button");
    card.type = "button";
    card.className = "gr-relic-card";
    card.dataset.upgradeId = spec.id;
    card.dataset.rarity = visual.rarity;
    card.dataset.featured = idx === 1 ? "true" : "false";
    card.dataset.hotkey = String(idx + 1);
    card.setAttribute("aria-label", `${title}: ${descFull}`);

    // Layer 1: Full-color 3:4 relic illustration tucked tightly inside the arch window
    const artWindow = document.createElement("span");
    artWindow.className = "gr-relic-art-window";
    artWindow.setAttribute("aria-hidden", "true");
    const artUrl = findAssetUrl(visual.artSlot);
    if (artUrl) {
      const artImg = document.createElement("img");
      artImg.className = "gr-relic-art";
      artImg.src = artUrl;
      artImg.alt = "";
      artImg.decoding = "async";
      artWindow.appendChild(artImg);
    }

    // Layer 2: Transparent sculpted tarot relic frame with hollow arch & obsidian inscription plaque
    const frameImg = document.createElement("img");
    frameImg.className = "gr-relic-frame";
    const frameUrl = findAssetUrl(visual.frameSlot);
    if (frameUrl) frameImg.src = frameUrl;
    frameImg.alt = "";
    frameImg.decoding = "async";
    frameImg.setAttribute("aria-hidden", "true");

    // Layer 3: Precision-aligned title ribbon + two-line inscription plaque
    const titleBand = document.createElement("span");
    titleBand.className = "gr-relic-title-band";
    const titleEl = document.createElement("span");
    titleEl.className = "gr-relic-title";
    titleEl.textContent = title;
    titleBand.appendChild(titleEl);

    const plaque = document.createElement("span");
    plaque.className = "gr-relic-plaque";
    plaque.append(buildPlaqueLine(lines[0]), buildPlaqueLine(lines[1]));

    card.append(artWindow, frameImg, titleBand, plaque);

    if (currentStack > 0) {
      const stackBadge = document.createElement("span");
      stackBadge.className = "gr-relic-stack";
      stackBadge.textContent = copy.stackLabel(currentStack + 1);
      card.appendChild(stackBadge);
    }

    card.addEventListener("click", () => {
      pickFieldUpgrade(spec.id);
    });
    upgradeCardsEl.appendChild(card);
  });
}

function renderOwnedPerksStrip(): void {
  const owned = listOwnedUpgrades(sim.state.upgrades, FIELD_UPGRADE_POOL);
  const key = owned.map((entry) => `${entry.spec.id}:${entry.stacks}`).join(",");
  if (key === lastRenderedPerkKey) return;
  lastRenderedPerkKey = key;
  upgradesStripEl.replaceChildren();
  for (const { spec, stacks } of owned) {
    const chip = document.createElement("span");
    chip.className = "gr-perk-chip";
    chip.title = locale === "en-US" ? spec.name : spec.nameZh;
    const dot = document.createElement("span");
    dot.className = "gr-perk-dot";
    dot.style.background = spec.accentColor;
    const txt = document.createElement("span");
    const shortName = locale === "en-US" ? spec.name.slice(0, 3).toUpperCase() : spec.nameZh.slice(0, 2);
    txt.textContent = stacks > 1 ? `${shortName}×${stacks}` : shortName;
    chip.append(dot, txt);
    upgradesStripEl.appendChild(chip);
  }
}

function pickFieldUpgrade(upgradeId: string): void {
  void audio.unlock();
  const evs = sim.selectUpgrade(upgradeId);
  if (evs.length > 0) {
    resetBossVitalityBar();
    phaserScene.resetPresentation();
    phaserScene.handleJuiceEvents(evs);
    handleEvents(evs);
  }
}

function syncUI(dtMs = 16): void {
  const s = sim.state;
  const playing = s.phase === "playing";
  const showHud = !cleanCoverActive && s.phase !== "menu";
  shellEl.setAttribute("data-phase", s.phase);
  menuEl.hidden = cleanCoverActive || s.phase !== "menu";
  hudEl.hidden = !showHud;
  scrimTopEl.hidden = !showHud;
  scrimBottomEl.hidden = !showHud;
  upgradeEl.hidden = cleanCoverActive || s.phase !== "upgrade";
  endEl.hidden = cleanCoverActive || (s.phase !== "cleared" && s.phase !== "failed");
  skillDockEl.hidden = cleanCoverActive || !playing;
  touchEl.hidden = cleanCoverActive || !(playing && isTouchDeviceViewport());
  if (!playing || cleanCoverActive) {
    gestureHintEl.hidden = true;
  }

  const controlsHint = document.getElementById("controls-hint");
  if (controlsHint) {
    controlsHint.textContent = isTouchDeviceViewport() ? copy.controlsHintMobile : copy.controlsHintDesktop;
  }

  renderStageSelector();
  renderUpgradeCards();
  renderOwnedPerksStrip();

  // Frameless left metrics
  squadEl.textContent = String(s.squad);
  scoreEl.textContent = `${s.score.toLocaleString("en-US")} PTS`;
  const weaponNames = locale === "en-US" ? WEAPON_TIER_NAMES_EN : WEAPON_TIER_NAMES;
  weaponEl.textContent = `T${s.weaponTier + 1} · ${weaponNames[s.weaponTier] ?? weaponNames[0]}`;

  // Stage banner & hairline progress
  const stageDef = sim.getCurrentStageDef();
  stageLabelEl.textContent = copy.stageBanner(
    stageDef.index + 1,
    CAMPAIGN_STAGES.length,
    locale === "en-US" ? stageDef.name : stageDef.nameZh,
  );
  const pct = Math.min(100, Math.max(0, (s.player.y / s.finishY) * 100));
  progressFillEl.style.width = `${pct.toFixed(1)}%`;

  // Boss 5px vitality bar with 120ms delayed white trail
  const boss = s.barricades.find((b) => b.isBoss);
  const bossInSight = Boolean(
    boss &&
      !boss.defeated &&
      s.phase === "playing" &&
      boss.y - s.player.y <= BOSS_REVEAL_DIST,
  );
  if (boss && boss.maxHp !== bossBarMaxHp) {
    bossBarMaxHp = Math.max(1, boss.maxHp);
    bossBarCtrl = createVitalityBarController({
      maxHp: bossBarMaxHp,
      initialHp: boss.hp,
      holdMs: 120,
      easeMs: 300,
    });
  }
  if (boss) {
    bossBarCtrl.setHp(boss.defeated ? 0 : boss.hp);
  }
  const barSnap = bossBarCtrl.step(dtMs);
  bossLabelEl.hidden = !bossInSight;
  bossTrackEl.hidden = !bossInSight;
  if (bossInSight && boss) {
    const bossTitle = locale === "en-US" ? stageDef.bossName.toUpperCase() : stageDef.bossNameZh;
    const statusTag = boss.vulnerableTicksLeft > 0
      ? ` · ${copy.bossVulnerable}`
      : boss.enraged || boss.bossPhase >= 3
        ? ` · ${copy.bossEnraged}`
        : boss.bossMaxPhases > 1
          ? ` · ${copy.bossPhase(boss.bossPhase, boss.bossMaxPhases)}`
          : "";
    bossLabelEl.textContent = `${bossTitle}${statusTag}`;
    bossTrackEl.setAttribute("data-enraged", boss.enraged || boss.bossPhase >= 3 ? "true" : "false");
    bossTrackEl.setAttribute("data-vulnerable", boss.vulnerableTicksLeft > 0 ? "true" : "false");
    bossFillEl.style.width = `${(barSnap.currentRatio * 100).toFixed(2)}%`;
    bossTrailEl.style.width = `${(barSnap.trailRatio * 100).toFixed(2)}%`;
  }

  // 3-Slot Tactical Skill Orbs cooldown ring & ready/active styling
  for (const id of ["volley", "orbital", "aegis"] as const) {
    const slot = s.skills.find((sl) => sl.id === id);
    const ui = skillEls[id];
    if (!slot) continue;
    const active = slot.activeTicksLeft > 0;
    const ready = slot.cooldownRemaining <= 0 && !active;
    const ratio = getSkillChargeRatio(slot);
    ui.btn.setAttribute("data-ready", ready ? "true" : "false");
    ui.btn.setAttribute("data-active", active ? "true" : "false");
    ui.ring.style.strokeDashoffset = (RING_CIRCUMFERENCE * (1 - ratio)).toFixed(2);
    if (!ready && !active) {
      ui.cd.hidden = false;
      ui.cd.textContent = String(Math.max(1, Math.ceil(slot.cooldownRemaining / 60)));
    } else {
      ui.cd.hidden = true;
    }
  }

  if (s.phase === "cleared") {
    const tierName = weaponNames[s.weaponTier] ?? weaponNames[weaponNames.length - 1]!;
    endEyebrowEl.textContent = copy.victoryEyebrow;
    endTitleEl.textContent = copy.victoryTitle;
    endStatScoreEl.textContent = s.score.toLocaleString("en-US");
    endStatSquadEl.textContent = copy.unitTroopers(s.squad);
    endStatPeakEl.textContent = copy.unitTroopers(s.maxSquadSeen);
    endStatStageEl.textContent = `${CAMPAIGN_STAGES.length}/${CAMPAIGN_STAGES.length}`;
    endStatsEl.textContent = copy.victorySummary(tierName, s.barrelsDestroyed, s.gatesCharged, s.skillsUsed);
    retryStageBtnEl.hidden = true;
    restartEndBtnEl.className = "btn-primary";
  } else if (s.phase === "failed") {
    endEyebrowEl.textContent = copy.defeatEyebrow;
    endTitleEl.textContent = copy.defeatTitle;
    endStatScoreEl.textContent = s.score.toLocaleString("en-US");
    endStatSquadEl.textContent = copy.unitTroopers(0);
    endStatPeakEl.textContent = copy.unitTroopers(s.maxSquadSeen);
    endStatStageEl.textContent = `${stageDef.index + 1}/${CAMPAIGN_STAGES.length}`;
    endStatsEl.textContent = copy.defeatSummary;
    retryStageBtnEl.hidden = false;
    restartEndBtnEl.className = "btn-secondary";
  }
}

function handleEvents(events: SimEvent[]): void {
  for (const ev of events) {
    audio.playEvent(ev);
    if (ev.detail === "stage_clear" || ev.event === "run_clear") {
      persistUnlockedStages();
    }
    if (ev.event === "game_start" || ev.event === "game_restart") {
      resetBossVitalityBar();
      if (sim.state.phase === "playing") armGestureHint();
    } else if (ev.message) {
      const msg = copy.eventToast(ev.detail, ev.event, ev.message);
      if (msg) showToast(msg);
    }
  }
  syncUI(0);
}

const phaserScene = new GateRushScene(sim, () => input, handleEvents, assetUrls, locale);

const minRenderSize = 2;
const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: "phaser-root",
  width: Math.max(minRenderSize, window.innerWidth),
  height: Math.max(minRenderSize, window.innerHeight),
  backgroundColor: "#141926",
  scale: {
    mode: Phaser.Scale.RESIZE,
    autoCenter: Phaser.Scale.CENTER_BOTH,
    min: { width: minRenderSize, height: minRenderSize },
  },
  scene: [phaserScene],
});

function hudRaf(now: number): void {
  const dtMs = Math.min(64, Math.max(0, now - lastHudRafMs));
  lastHudRafMs = now;
  if (sim.state.phase === "playing") syncUI(dtMs);
  window.requestAnimationFrame(hudRaf);
}
window.requestAnimationFrame(hudRaf);

document.getElementById("btn-start")!.addEventListener("click", (e) => {
  (e.currentTarget as HTMLElement | null)?.blur();
  void audio.unlock();
  const evs = sim.start();
  phaserScene.handleJuiceEvents(evs);
  handleEvents(evs);
});

const doRestart = () => {
  (document.activeElement as HTMLElement | null)?.blur?.();
  void audio.unlock();
  clearInputs();
  const evs = sim.restart(sim.state.seed, true);
  phaserScene.handleJuiceEvents(evs);
  handleEvents(evs);
};

const doRetryStage = () => {
  (document.activeElement as HTMLElement | null)?.blur?.();
  void audio.unlock();
  clearInputs();
  const evs = sim.retryStage();
  phaserScene.handleJuiceEvents(evs);
  handleEvents(evs);
};

restartEndBtnEl.addEventListener("click", doRestart);
restartHudBtnEl.addEventListener("click", doRestart);
retryStageBtnEl.addEventListener("click", doRetryStage);
muteBtnEl.addEventListener("click", (e) => {
  (e.currentTarget as HTMLElement | null)?.blur();
  void audio.unlock();
  audio.toggleMute();
  syncMuteButton();
});

// Seamless full-canvas one-thumb relative drag steering (zero snap on touch-down!)
const phaserRoot = document.getElementById("phaser-root")!;
const steerZoneEl = document.getElementById("touch-right")!;
let activePointerId: number | null = null;
let dragAnchorClientX = 0;
let dragAnchorPlayerX = 0;
let steerZoneTouchActive = false;

function clearDrag(): void {
  activePointerId = null;
  input.dragTargetX = null;
  if (steerZoneTouchActive) {
    steerZoneTouchActive = false;
    input.right = false;
  }
}

function clearInputs(): void {
  input.left = false;
  input.right = false;
  input.boost = false;
  input.skill1 = false;
  input.skill2 = false;
  input.skill3 = false;
  clearDrag();
}

const updateRelativeDrag = (clientX: number) => {
  const rect = phaserRoot.getBoundingClientRect();
  if (rect.width <= 0) return;
  const deltaPx = clientX - dragAnchorClientX;
  if (Math.abs(deltaPx) >= 5) {
    dismissGestureHint();
    if (steerZoneTouchActive) {
      steerZoneTouchActive = false;
      input.right = false;
    }
  }
  const effectiveLanePx = Math.max(115, Math.min(rect.width * 0.42, 185));
  const deltaWorldX = (deltaPx / effectiveLanePx) * PLAYER_CLAMP_X * 1.15;
  input.dragTargetX = Math.max(-PLAYER_CLAMP_X, Math.min(PLAYER_CLAMP_X, dragAnchorPlayerX + deltaWorldX));
};

phaserRoot.addEventListener("pointerdown", (e) => {
  if (sim.state.phase !== "playing" || activePointerId !== null || e.button !== 0) return;
  activePointerId = e.pointerId;
  dragAnchorClientX = e.clientX;
  dragAnchorPlayerX = sim.state.player.x;
  void audio.unlock();
  input.dragTargetX = dragAnchorPlayerX;
});

const startSteerZone = (clientX: number, pointerId: number | null) => {
  if (sim.state.phase !== "playing") return;
  void audio.unlock();
  dismissGestureHint();
  dragAnchorClientX = clientX;
  dragAnchorPlayerX = sim.state.player.x;
  if (pointerId !== null) activePointerId = pointerId;
  steerZoneTouchActive = true;
  input.right = true;
  input.dragTargetX = null;
};

const endSteerZone = () => {
  steerZoneTouchActive = false;
  input.right = false;
  input.dragTargetX = null;
  activePointerId = null;
};

steerZoneEl.addEventListener("pointerdown", (e) => {
  if (e.cancelable) e.preventDefault();
  startSteerZone(e.clientX, e.pointerId);
});
steerZoneEl.addEventListener("touchstart", (e) => {
  if (e.cancelable) e.preventDefault();
  const t = e.changedTouches[0];
  startSteerZone(t ? t.clientX : dragAnchorClientX, null);
}, { passive: false });
steerZoneEl.addEventListener("touchmove", (e) => {
  const t = e.changedTouches[0];
  if (t && Math.abs(t.clientX - dragAnchorClientX) >= 5) {
    if (e.cancelable) e.preventDefault();
    updateRelativeDrag(t.clientX);
  }
}, { passive: false });
steerZoneEl.addEventListener("touchend", (e) => {
  if (e.cancelable) e.preventDefault();
  endSteerZone();
}, { passive: false });
steerZoneEl.addEventListener("touchcancel", (e) => {
  if (e.cancelable) e.preventDefault();
  endSteerZone();
}, { passive: false });

window.addEventListener("pointermove", (e) => {
  if (e.pointerId === activePointerId) {
    if (!steerZoneTouchActive || Math.abs(e.clientX - dragAnchorClientX) >= 5) {
      updateRelativeDrag(e.clientX);
    }
  }
});

function finishDrag(e: PointerEvent): void {
  if (e.pointerId === activePointerId) clearDrag();
}
window.addEventListener("pointerup", finishDrag);
window.addEventListener("pointercancel", finishDrag);

function triggerSkillImmediate(skillId: "volley" | "orbital" | "aegis"): void {
  void audio.unlock();
  const evs = sim.activateSkill(skillId);
  if (evs.length > 0) {
    phaserScene.handleJuiceEvents(evs);
    handleEvents(evs);
  }
}

window.addEventListener("keydown", (e) => {
  void audio.unlock();
  if (sim.state.phase === "upgrade") {
    const offered = sim.getOfferedUpgrades();
    if (e.code === "Digit1" && offered[0]) { e.preventDefault(); pickFieldUpgrade(offered[0].id); return; }
    if (e.code === "Digit2" && offered[1]) { e.preventDefault(); pickFieldUpgrade(offered[1].id); return; }
    if (e.code === "Digit3" && offered[2]) { e.preventDefault(); pickFieldUpgrade(offered[2].id); return; }
  }
  if (e.code === "ArrowLeft" || e.code === "KeyA") {
    e.preventDefault();
    input.left = true;
    dismissGestureHint();
  }
  if (e.code === "ArrowRight" || e.code === "KeyD") {
    e.preventDefault();
    input.right = true;
    dismissGestureHint();
  }
  if (e.code === "Digit1" || e.code === "Space" || e.code === "ShiftLeft" || e.code === "ShiftRight") {
    e.preventDefault();
    if (sim.state.phase === "menu" && e.code === "Space") {
      const evs = sim.start();
      phaserScene.handleJuiceEvents(evs);
      handleEvents(evs);
    } else if (sim.state.phase === "playing") {
      input.boost = true;
      input.skill1 = true;
      triggerSkillImmediate("volley");
    }
  }
  if (e.code === "Digit2" && sim.state.phase === "playing") {
    e.preventDefault();
    input.skill2 = true;
    triggerSkillImmediate("orbital");
  }
  if (e.code === "Digit3" && sim.state.phase === "playing") {
    e.preventDefault();
    input.skill3 = true;
    triggerSkillImmediate("aegis");
  }
  if (e.code === "KeyR" && sim.state.phase !== "menu") doRestart();
  if (e.code === "KeyM") {
    audio.toggleMute();
    syncMuteButton();
  }
});
window.addEventListener("keyup", (e) => {
  if (e.code === "ArrowLeft" || e.code === "KeyA") input.left = false;
  if (e.code === "ArrowRight" || e.code === "KeyD") input.right = false;
  if (e.code === "Digit1" || e.code === "Space" || e.code === "ShiftLeft" || e.code === "ShiftRight") {
    input.boost = false;
    input.skill1 = false;
  }
  if (e.code === "Digit2") input.skill2 = false;
  if (e.code === "Digit3") input.skill3 = false;
});

function bindSkillOrb(el: HTMLElement, skillId: "volley" | "orbital" | "aegis"): void {
  const trigger = (e: Event) => {
    if (e.cancelable) e.preventDefault();
    (e.currentTarget as HTMLElement | null)?.blur();
    triggerSkillImmediate(skillId);
  };
  el.addEventListener("pointerdown", trigger);
  el.addEventListener("touchstart", trigger, { passive: false });
}
bindSkillOrb(skillEls.volley.btn, "volley");
bindSkillOrb(skillEls.orbital.btn, "orbital");
bindSkillOrb(skillEls.aegis.btn, "aegis");

window.addEventListener("pressmake:capture-clean-cover", (ev: Event) => {
  const detail = (ev as CustomEvent<{ active?: boolean }>).detail;
  cleanCoverActive = detail?.active !== false;
  syncUI(0);
});

window.addEventListener("blur", clearInputs);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clearInputs();
});
window.addEventListener("resize", () => syncUI(0));
syncMuteButton();
syncUI(0);

initDormantPreviewBridge({
  sim,
  specs: configFile.specs as readonly TuningSpecLike[],
  isReady: () => phaserScene.isSceneReady(),
  projectObjects: () => phaserScene.projectObjects(),
  setSelectedObjectId: (objectId) => phaserScene.setSelectedObjectId(objectId),
  clearInputs,
  suspendAudio: () => audio.suspendAll(),
  restartRun: (seed, autoPlay = true) => {
    const evs = sim.restart(seed ?? sim.state.seed, autoPlay);
    phaserScene.handleJuiceEvents(evs);
    handleEvents(evs);
  },
});

declare global {
  interface Window {
    __PRESSMAKE__?: {
      schemaVersion: 1;
      isReady(): boolean;
      getSnapshot(): unknown;
      getUiLayout?(): unknown[];
      reset(seed?: number): void;
      step(ticks: number, simInput?: Partial<SimInput>): void;
      applyConfigPatch(patch: Partial<GateRushTuningValues>): void;
      activateSkill?(skillId: "volley" | "orbital" | "aegis"): void;
      selectUpgrade?(upgradeId: string): void;
      selectStage?(stageIndex: number): boolean;
      previewUpgradeDraft?(upgradeIds?: readonly string[]): void;
    };
  }
}

window.__PRESSMAKE__ = {
  schemaVersion: 1,
  isReady() {
    return phaserScene.isSceneReady();
  },
  getSnapshot() {
    const s = sim.state;
    const boss = s.barricades.find((b) => b.isBoss);
    return {
      schemaVersion: 1,
      phase: s.phase,
      sceneId: s.sceneId,
      tick: s.tick,
      seed: s.seed,
      metrics: {
        score: s.score,
        squad: s.squad,
        ringsPassed: s.gates.filter((g) => g.triggered).length,
        hull: s.squad,
        maxHull: s.maxSquadSeen,
        playerX: Math.round(s.player.x * 10) / 10,
        playerY: Math.round(s.player.y * 10) / 10,
        upgradeCount: Object.values(s.upgrades.owned).reduce((a, b) => a + b, 0) + s.weaponTier,
        weaponTier: s.weaponTier,
        stageIndex: s.campaign.currentStageIndex,
        unlockedStages: s.campaign.unlockedStageCount,
        barrelsDestroyed: s.barrelsDestroyed,
        gatesCharged: s.gatesCharged,
        skillsUsed: s.skillsUsed,
        boostCharge: Math.round(s.boostCharge * 100) / 100,
        bossHp: boss ? boss.hp : 0,
        bossPhase: boss ? boss.bossPhase : 0,
        activeBeams: s.bossBeams.length,
        heroTextureLoaded: phaserScene.isHeroTextureLoaded(),
        rendererType: game.renderer?.type === Phaser.WEBGL ? "webgl" : "canvas",
      },
      recentEvents: s.recentEvents.map((e) => e.event),
      objects: phaserScene.projectObjects()
        .filter((object) => object.kind === "player" || object.screenBounds)
        .map(({ sceneId, objectId, label, kind, screenBounds }) => ({
          sceneId, objectId, label, kind, ...(screenBounds ? { screenBounds } : {}),
        })),
    };
  },
  getUiLayout() {
    if (sim.state.phase !== "playing" || !isTouchDeviceViewport()) return [];
    const rect = phaserRoot.getBoundingClientRect();
    return [
      {
        id: "skybridge-drag-steer",
        kind: "gesture-zone",
        paradigm: "one-thumb-drag-steer",
        actionIds: ["steer-left", "steer-right"],
        rectCss: [Math.round(rect.left), Math.round(rect.top + rect.height * 0.45), Math.round(rect.width), Math.round(rect.height * 0.45)],
        visible: true,
      },
    ];
  },
  reset(seed?: number) {
    clearInputs();
    const evs = sim.restart(seed ?? initialSeed, false);
    phaserScene.handleJuiceEvents(evs);
    handleEvents(evs);
  },
  step(ticks: number, simInput?: Partial<SimInput>) {
    const merged: SimInput = {
      left: simInput?.left ?? input.left,
      right: simInput?.right ?? input.right,
      boost: simInput?.boost ?? input.boost,
      skill1: simInput?.skill1 ?? input.skill1,
      skill2: simInput?.skill2 ?? input.skill2,
      skill3: simInput?.skill3 ?? input.skill3,
      dragTargetX: simInput?.dragTargetX ?? input.dragTargetX,
    };
    const count = Math.max(0, Math.min(600, Math.floor(ticks)));
    for (let i = 0; i < count; i++) {
      const evs = sim.step(merged);
      if (evs.length) {
        phaserScene.handleJuiceEvents(evs);
        handleEvents(evs);
      }
    }
    phaserScene.syncPresentationToSim();
    syncUI(16);
  },
  applyConfigPatch(patch: Partial<GateRushTuningValues>) {
    sim.applyTuningPatch(patch);
  },
  activateSkill(skillId: "volley" | "orbital" | "aegis") {
    triggerSkillImmediate(skillId);
  },
  selectUpgrade(upgradeId: string) {
    pickFieldUpgrade(upgradeId);
  },
  selectStage(stageIndex: number) {
    const ok = sim.selectStage(stageIndex);
    if (ok) {
      phaserScene.resetPresentation();
      resetBossVitalityBar();
      syncUI(0);
    }
    return ok;
  },
  previewUpgradeDraft(upgradeIds?: readonly string[]) {
    if (sim.state.phase === "menu") {
      sim.start();
      sim.step({ left: false, right: false, boost: false });
    }
    const validIds = (upgradeIds ?? ["tactical-overclock", "cryo-rounds", "piercing-bolts"]).filter((id) =>
      FIELD_UPGRADE_POOL.some((spec) => spec.id === id),
    );
    sim.state.upgrades.offeredIds = validIds.length > 0 ? validIds.slice(0, 3) : ["tactical-overclock", "cryo-rounds", "piercing-bolts"];
    sim.state.phase = "upgrade";
    lastRenderedUpgradeKey = "";
    phaserScene.syncPresentationToSim();
    syncUI(0);
  },
};

void game;
