import { ITEM_BOX_FRACTIONS, ITEM_META, type ItemSystem } from "./items";
import { BOOST_PAD_FRACTIONS, TOTAL_LAPS, fleet, track, type DriftTier, type RaceController } from "./race";

const BEST_TIME_STORAGE_KEY = "toy-warehouse-night-race:best-time-v1";
const BEST_LAP_STORAGE_KEY = "toy-warehouse-night-race:best-lap-v1";

function safeReadBest(key: string): number | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : null;
  } catch {
    return null;
  }
}

function safeWriteBest(key: string, val: number): void {
  try {
    window.localStorage.setItem(key, val.toFixed(3));
  } catch {
    // Ignore storage quota or sandbox restrictions
  }
}

export function formatRaceTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const mins = Math.floor(clamped / 60);
  const rem = clamped - mins * 60;
  const whole = Math.floor(rem);
  const hundredths = Math.floor((rem - whole) * 100);
  if (mins > 0) {
    return `${String(mins).padStart(2, "0")}:${String(whole).padStart(2, "0")}.${String(hundredths).padStart(2, "0")}`;
  }
  return `${String(whole).padStart(2, "0")}.${String(hundredths).padStart(2, "0")}`;
}

export function ordinalRank(rank: number): { num: string; suffix: string; label: string; badgeClass: string } {
  if (rank === 1) return { num: "1", suffix: "ST", label: "冠军", badgeClass: "medal-1" };
  if (rank === 2) return { num: "2", suffix: "ND", label: "亚军", badgeClass: "medal-2" };
  if (rank === 3) return { num: "3", suffix: "RD", label: "季军", badgeClass: "medal-3" };
  return { num: "4", suffix: "TH", label: "第 4 名", badgeClass: "medal-4" };
}

export type BannerTone = "gold" | "cyan" | "purple" | "coral" | "mint";

export type RaceHud = ReturnType<typeof createRaceHud>;

export function createRaceHud() {
  const el = <E extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as E;

  const rankNumEl = el("rank");
  const rankSuffixEl = el("rank-suffix");
  const lapEl = el("lap");
  const lapPillEl = el("lap-pill");
  const clockEl = el("clock");
  const lapClockEl = el("lap-clock");
  const progressFillEl = el("progress-fill");

  const countdownOverlayEl = el("countdown-overlay");
  const countdownNumEl = el("countdown-num");
  const countdownSubEl = el("countdown-sub");
  const countdownLights = [
    el("light-0"),
    el("light-1"),
    el("light-2"),
    el("light-3"),
  ];
  const revFillEl = el("rev-fill");

  const bannerEl = el("event-banner");
  const bannerTitleEl = el("banner-title");
  const bannerSubEl = el("banner-sub");

  const itemSlotEl = el("item-slot");
  const itemIconEl = el("item-icon");
  const itemLabelEl = el("item-label");
  const itemKeyEl = el("item-key");

  const speedEl = el("speed");
  const energyFillEl = el("energy-fill");
  const driftTagEl = el("drift-tag");
  const controlsHintEl = el("controls-hint");
  const statusEl = el("status");
  const hintEl = el("hint");
  const nitroTouchBtn = el("nitro");
  const itemTouchBtn = el("touch-item");

  const mapCanvas = el<HTMLCanvasElement>("map");
  const mapCtx = mapCanvas.getContext("2d")!;

  let bannerTimer = 0;
  let goFlashTimer = 0;
  let lastCountdownStage = 3;
  let toastText = "";
  let toastTimer = 0;

  function showBanner(title: string, subtitle = "", tone: BannerTone = "gold", durationSec = 1.6) {
    bannerTitleEl.textContent = title;
    bannerSubEl.textContent = subtitle;
    bannerSubEl.hidden = !subtitle;
    bannerEl.dataset.tone = tone;
    bannerEl.hidden = false;
    bannerEl.classList.remove("pop");
    void bannerEl.offsetWidth;
    bannerEl.classList.add("pop");
    bannerTimer = durationSec;
  }

  function showToast(text: string, durationSec = 1.3) {
    toastText = text;
    toastTimer = durationSec;
  }

  function drawMinimap(race: RaceController) {
    const sx = (x: number) => 14 + (x + 61) * 1.38;
    const sz = (z: number) => 12 + (z + 45) * 1.38;
    mapCtx.clearRect(0, 0, mapCanvas.width, mapCanvas.height);

    const frames = track.getFrames();
    mapCtx.beginPath();
    mapCtx.moveTo(sx(frames[0]!.x), sz(frames[0]!.z));
    for (const f of frames) mapCtx.lineTo(sx(f.x), sz(f.z));
    mapCtx.closePath();
    mapCtx.lineWidth = 11;
    mapCtx.lineJoin = "round";
    mapCtx.strokeStyle = "rgba(126, 152, 184, 0.36)";
    mapCtx.stroke();
    mapCtx.lineWidth = 5;
    mapCtx.strokeStyle = "rgba(21, 32, 48, 0.85)";
    mapCtx.stroke();

    // Boost pad highlights on minimap
    for (const frac of BOOST_PAD_FRACTIONS) {
      const f = track.sampleAtS(track.totalLength * frac);
      mapCtx.fillStyle = "rgba(82, 247, 216, 0.72)";
      mapCtx.beginPath();
      mapCtx.arc(sx(f.centerX), sz(f.centerZ), 2.3, 0, Math.PI * 2);
      mapCtx.fill();
    }

    // Item box zone hints
    for (const frac of ITEM_BOX_FRACTIONS) {
      const f = track.sampleAtS(track.totalLength * frac);
      mapCtx.fillStyle = "rgba(197, 107, 255, 0.75)";
      mapCtx.fillRect(sx(f.centerX) - 2, sz(f.centerZ) - 2, 4, 4);
    }

    // Start/Finish line marker
    const startLine = track.sampleAtS(0);
    const slx = sx(startLine.centerX);
    const slz = sz(startLine.centerZ);
    mapCtx.save();
    mapCtx.translate(slx, slz);
    mapCtx.rotate(-startLine.heading);
    mapCtx.fillStyle = "#fff5d6";
    mapCtx.fillRect(-5, -2, 10, 4);
    mapCtx.fillStyle = "#182334";
    mapCtx.fillRect(-5, -2, 3, 2);
    mapCtx.fillRect(1, -2, 3, 2);
    mapCtx.fillRect(-2, 0, 3, 2);
    mapCtx.restore();

    // Rival & Player dots (draw player last on top)
    for (let i = race.cars.length - 1; i >= 0; i--) {
      const s = race.cars[i]!.state;
      const px = sx(s.x);
      const pz = sz(s.z);
      if (i === 0) {
        // Player directional chevron dot
        mapCtx.save();
        mapCtx.translate(px, pz);
        mapCtx.rotate(-s.heading);
        mapCtx.beginPath();
        mapCtx.moveTo(0, -8);
        mapCtx.lineTo(5.8, 5.5);
        mapCtx.lineTo(0, 2.5);
        mapCtx.lineTo(-5.8, 5.5);
        mapCtx.closePath();
        mapCtx.fillStyle = fleet[0]!.color;
        mapCtx.fill();
        mapCtx.lineWidth = 1.6;
        mapCtx.strokeStyle = "#ffffff";
        mapCtx.stroke();
        mapCtx.restore();
      } else {
        mapCtx.beginPath();
        mapCtx.arc(px, pz, 4.4, 0, Math.PI * 2);
        mapCtx.fillStyle = fleet[i]!.color;
        mapCtx.fill();
        mapCtx.lineWidth = 1.2;
        mapCtx.strokeStyle = "rgba(10, 16, 26, 0.85)";
        mapCtx.stroke();
      }
    }
  }

  function update(params: {
    dt: number;
    race: RaceController;
    items: ItemSystem;
    touch: boolean;
    displayedTurn: string;
    finalRank: number;
  }) {
    const { dt, race, items, touch, displayedTurn, finalRank } = params;
    const player = race.cars[0]!.state;
    const extra = race.extras[0]!;

    // Timers
    if (bannerTimer > 0) {
      bannerTimer = Math.max(0, bannerTimer - dt);
      if (bannerTimer === 0) bannerEl.hidden = true;
    }
    if (toastTimer > 0) {
      toastTimer = Math.max(0, toastTimer - dt);
      if (toastTimer === 0) toastText = "";
    }

    // 1. Countdown Traffic Lights
    if (!race.countdownDone) {
      countdownOverlayEl.hidden = false;
      const stage = race.countdownStage;
      countdownNumEl.textContent = String(stage);
      countdownOverlayEl.dataset.stage = String(stage);
      countdownSubEl.textContent = stage === 1
        ? "立刻踩油门 · 冲刺起步！"
        : "准备发车 · 1→GO 踩油门触发完美起步";
      countdownLights[0]!.dataset.lit = stage <= 3 ? "red" : "off";
      countdownLights[1]!.dataset.lit = stage <= 2 ? "red" : "off";
      countdownLights[2]!.dataset.lit = stage <= 1 ? "amber" : "off";
      countdownLights[3]!.dataset.lit = "off";
      revFillEl.style.width = `${Math.round(race.revLevel * 100)}%`;
      lastCountdownStage = stage;
      goFlashTimer = 0.65;
    } else if (goFlashTimer > 0) {
      goFlashTimer = Math.max(0, goFlashTimer - dt);
      countdownOverlayEl.hidden = goFlashTimer === 0;
      countdownOverlayEl.dataset.stage = "go";
      countdownNumEl.textContent = "GO!";
      countdownSubEl.textContent = race.launchResult === "perfect" ? "PERFECT START!" : "";
      countdownLights[0]!.dataset.lit = "green";
      countdownLights[1]!.dataset.lit = "green";
      countdownLights[2]!.dataset.lit = "green";
      countdownLights[3]!.dataset.lit = "green";
      revFillEl.style.width = "100%";
      if (lastCountdownStage !== 0) lastCountdownStage = 0;
    } else {
      countdownOverlayEl.hidden = true;
    }

    // 2. Top Race Readout (Rank, Lap 1/3, Clock & Lap Split)
    const rank = finalRank || (race.standings().indexOf(0) + 1);
    const ord = ordinalRank(rank);
    rankNumEl.textContent = ord.num;
    rankSuffixEl.textContent = ord.suffix;
    rankNumEl.dataset.rank = String(rank);

    const displayLap = Math.min(TOTAL_LAPS, player.lap);
    lapEl.textContent = String(displayLap);
    lapPillEl.classList.toggle("final-lap", displayLap === TOTAL_LAPS);

    clockEl.textContent = formatRaceTime(race.raceClock);
    const curLapTime = Math.max(0, race.raceClock - extra.lapStartTime);
    lapClockEl.textContent = `圈速 ${formatRaceTime(curLapTime)}`;

    const totalFrac = Math.min(1, ((displayLap - 1) + player.lapProgress) / TOTAL_LAPS);
    progressFillEl.style.width = `${(totalFrac * 100).toFixed(1)}%`;

    // 3. Item Slot (Center Bottom — also shows active Nitro / Shield effect state!)
    const activeItem = items.displayItem;
    const isRolling = items.isRolling;
    const activeNitro = !activeItem && extra.itemNitroTime > 0;
    const activeShield = !activeItem && !activeNitro && extra.shieldTimer > 0;
    itemSlotEl.classList.toggle("empty", !activeItem && !activeNitro && !activeShield);
    itemSlotEl.classList.toggle("rolling", isRolling);
    itemSlotEl.classList.toggle("ready", Boolean((activeItem && !isRolling) || activeNitro || activeShield));
    if (activeItem) {
      const meta = ITEM_META[activeItem];
      itemSlotEl.style.setProperty("--item-accent", meta.color);
      itemIconEl.textContent = meta.icon;
      itemLabelEl.textContent = isRolling ? "抽取中" : meta.label;
      itemKeyEl.textContent = isRolling ? "" : touch ? "点击" : "SPACE";
    } else if (activeNitro) {
      itemSlotEl.style.setProperty("--item-accent", ITEM_META.nitro.color);
      itemIconEl.textContent = ITEM_META.nitro.icon;
      itemLabelEl.textContent = `氮气加速 ${extra.itemNitroTime.toFixed(1)}s`;
      itemKeyEl.textContent = "ACTIVE";
    } else if (activeShield) {
      itemSlotEl.style.setProperty("--item-accent", ITEM_META.shield.color);
      itemIconEl.textContent = ITEM_META.shield.icon;
      itemLabelEl.textContent = `能量护盾 ${extra.shieldTimer.toFixed(1)}s`;
      itemKeyEl.textContent = "ACTIVE";
    } else {
      itemSlotEl.style.removeProperty("--item-accent");
      itemIconEl.textContent = "◇";
      itemLabelEl.textContent = "道具槽";
      itemKeyEl.textContent = "";
    }

    // 4. Speedometer & Drift Charge / Boost Bar
    speedEl.textContent = String(player.speedKmh).padStart(3, "0");
    const tier: DriftTier = extra.driftTier;
    let barPct = 0;
    let barMode = "idle";
    if (extra.itemNitroTime > 0) {
      barPct = (extra.itemNitroTime / 2.4) * 100;
      barMode = "tier3";
      driftTagEl.textContent = "NITRO!";
    } else if (extra.perfectStartTime > 0) {
      barPct = (extra.perfectStartTime / 1.25) * 100;
      barMode = "tier1";
      driftTagEl.textContent = "ROCKET";
    } else if (extra.tierBoostTime > 0) {
      barPct = Math.min(100, (extra.tierBoostTime / 1.85) * 100);
      barMode = `tier${extra.tierBoostLevel}`;
      driftTagEl.textContent = extra.tierBoostLevel === 3 ? "ULTRA!" : extra.tierBoostLevel === 2 ? "SUPER!" : "TURBO";
    } else if (player.drifting) {
      barPct = Math.min(100, (extra.driftChargeSec / 2.15) * 100);
      barMode = tier > 0 ? `tier${tier}` : "charging";
      driftTagEl.textContent = tier === 3 ? "LV3 紫金" : tier === 2 ? "LV2 橙金" : tier === 1 ? "LV1 蓝火" : "蓄力中";
    } else if (extra.shieldTimer > 0) {
      barPct = (extra.shieldTimer / 6.0) * 100;
      barMode = "shield";
      driftTagEl.textContent = "护盾";
    } else {
      barPct = Math.min(100, ((player.nitroSlots + player.nitroGauge) / 2) * 100);
      barMode = player.nitroSlots > 0 ? "tier2" : "idle";
      driftTagEl.textContent = player.nitroSlots > 0 ? `氮气 ×${player.nitroSlots}` : "";
    }
    energyFillEl.style.width = `${Math.max(0, Math.min(100, barPct)).toFixed(1)}%`;
    energyFillEl.dataset.mode = barMode;
    driftTagEl.dataset.mode = barMode;

    // 5. Touch buttons visibility
    nitroTouchBtn.hidden = player.nitroSlots === 0;
    itemTouchBtn.hidden = !items.heldItem;
    if (items.heldItem) {
      itemTouchBtn.textContent = ITEM_META[items.heldItem].shortLabel;
    }

    // 6. Auto-fading bottom controls hint (shown during countdown & first 5.5s of Lap 1)
    const showControlsHint = !touch && (!race.countdownDone || (player.lap === 1 && race.raceClock < 5.5));
    controlsHintEl.classList.toggle("faded", !showControlsHint);

    // 7. Compact status/toast
    const msg = toastTimer > 0 ? toastText : (player.drifting && tier > 0 ? `松开 Shift 释放 LV${tier} 小喷` : "");
    if (statusEl.textContent !== msg) statusEl.textContent = msg;
    const turnHint = !race.countdownDone
      ? ""
      : displayedTurn === "方向反了 · 掉头"
        ? "方向反了 · 请掉头"
        : "";
    if (hintEl.textContent !== turnHint) hintEl.textContent = turnHint;

    // 8. Minimap
    drawMinimap(race);
  }

  function renderResult(race: RaceController, finalRank: number) {
    const ord = ordinalRank(finalRank);
    const totalTime = race.times[0] || race.raceClock;
    const playerLaps = race.extras[0]!.lapTimes;
    const bestLap = race.bestLapTime || (playerLaps.length > 0 ? Math.min(...playerLaps) : totalTime);

    const prevBestTotal = safeReadBest(BEST_TIME_STORAGE_KEY);
    const prevBestLap = safeReadBest(BEST_LAP_STORAGE_KEY);
    const isNewRecord = prevBestTotal === null || totalTime < prevBestTotal;
    if (isNewRecord && totalTime > 1) safeWriteBest(BEST_TIME_STORAGE_KEY, totalTime);
    if ((prevBestLap === null || bestLap < prevBestLap) && bestLap > 1) {
      safeWriteBest(BEST_LAP_STORAGE_KEY, bestLap);
    }

    const badgeEl = el("result-badge");
    badgeEl.textContent = `${ord.num}${ord.suffix} · ${ord.label}`;
    badgeEl.className = `result-badge ${ord.badgeClass}`;

    el("result-title").textContent = finalRank === 1 ? "制霸夜赛！" : finalRank <= 3 ? `登上领奖台 · 第 ${finalRank} 名` : "完赛冲线";

    const recordBadge = el("result-record");
    if (isNewRecord) {
      recordBadge.textContent = prevBestTotal === null ? "★ 首次完赛纪录" : `★ 刷新个人最佳 (-${(prevBestTotal - totalTime).toFixed(2)}s)`;
      recordBadge.hidden = false;
    } else {
      recordBadge.textContent = `历史最佳 ${formatRaceTime(prevBestTotal)}`;
      recordBadge.hidden = false;
    }

    el("stat-total-time").textContent = formatRaceTime(totalTime);
    el("stat-best-lap").textContent = formatRaceTime(bestLap);
    el("stat-lap-splits").textContent = playerLaps.length > 0
      ? playerLaps.map((t, idx) => `L${idx + 1} ${formatRaceTime(t)}`).join(" · ")
      : `L1 ${formatRaceTime(totalTime)}`;

    const fullTimes = race.estimateRemainingFinishTimes();
    const standings = race.standings();
    const winnerTime = fullTimes[standings[0]!] ?? totalTime;

    el("result-order").replaceChildren(
      ...standings.map((idx, pos) => {
        const li = document.createElement("li");
        if (idx === 0) li.classList.add("is-player");
        const rankB = document.createElement("b");
        rankB.textContent = String(pos + 1);
        const dot = document.createElement("i");
        dot.className = "racer-dot";
        dot.style.background = fleet[idx]!.color;
        const name = document.createElement("span");
        name.className = "racer-name";
        name.textContent = idx === 0 ? `${fleet[idx]!.name} · #0${fleet[idx]!.number}` : `${fleet[idx]!.name} · #${fleet[idx]!.number}`;
        const timeSpan = document.createElement("span");
        timeSpan.className = "racer-time";
        const t = fullTimes[idx] ?? 0;
        const gap = pos === 0 ? "" : ` (+${Math.max(0.01, t - winnerTime).toFixed(2)}s)`;
        timeSpan.textContent = `${formatRaceTime(t)}${gap}`;
        li.append(rankB, dot, name, timeSpan);
        return li;
      }),
    );

    return { totalTime, bestLap, isNewRecord };
  }

  function reset() {
    bannerTimer = 0;
    goFlashTimer = 0;
    lastCountdownStage = 3;
    toastText = "";
    toastTimer = 0;
    bannerEl.hidden = true;
    countdownOverlayEl.hidden = true;
    statusEl.textContent = "";
    hintEl.textContent = "";
    controlsHintEl.classList.remove("faded");
  }

  return {
    showBanner,
    showToast,
    update,
    renderResult,
    reset,
  };
}
