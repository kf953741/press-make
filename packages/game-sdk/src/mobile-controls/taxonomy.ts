/**
 * AAA Mobile-Native Control Taxonomy (6 paradigms by Genre x Orientation)
 * and PressMake mobile ergonomics policy caps.
 */

export type MobileOrientation = "portrait" | "landscape";

export type MobileControlParadigm =
  | "direct-manipulation"
  | "one-thumb-gesture"
  | "split-gesture-fighter"
  | "one-thumb-drag-steer"
  | "floating-stick-minimal-arc"
  | "steer-zones";

export type MobileGameGenre =
  | "puzzle-cozy-builder"
  | "cards-tactics"
  | "fighter-duelist"
  | "racer-runner"
  | "shooter"
  | "action-rpg-survival"
  | "rts-strategy"
  | "platformer-rhythm";

export interface MobileControlParadigmSpec {
  readonly id: MobileControlParadigm;
  readonly label: string;
  readonly orientationAffinity: readonly MobileOrientation[];
  readonly usesAnalogStick: boolean;
  readonly ephemeralStickOnly: boolean;
  readonly maxPersistentButtonsPortrait: number;
  readonly maxPersistentButtonsLandscape: number;
  readonly allowDualPersistentPadsInPortrait: false;
  readonly defaultActions: readonly string[];
  readonly description: string;
}

export const MOBILE_ERGONOMICS_POLICY = Object.freeze({
  minHitAreaCssPx: 44,
  preferredHitAreaCssPx: 48,
  minAdjacentGapCssPx: 8,
  maxPersistentChromeAreaRatio: 0.15,
  portraitThumbReachYMin: 0.65,
  portraitThumbReachYMax: 0.9,
  portraitMaxConcurrentButtons: 2,
  portraitFightingMaxConcurrentButtons: 1,
  landscapeMaxConcurrentButtons: 3,
  landscapeSplitFighterMaxConcurrentButtons: 2,
  maxEphemeralAnalogSticks: 1,
  defaultSwipeThresholdPx: 22,
  defaultHoldDelayMs: 160,
});

export const MOBILE_CONTROL_PARADIGMS: Readonly<Record<MobileControlParadigm, MobileControlParadigmSpec>> = Object.freeze({
  "direct-manipulation": Object.freeze({
    id: "direct-manipulation",
    label: "Direct Manipulation",
    orientationAffinity: ["portrait", "landscape"] as const,
    usesAnalogStick: false,
    ephemeralStickOnly: false,
    maxPersistentButtonsPortrait: 0,
    maxPersistentButtonsLandscape: 0,
    allowDualPersistentPadsInPortrait: false as const,
    defaultActions: ["select", "drag-place", "cancel"] as const,
    description: "Direct touch/drag on board, cards, or world objects with zero stick and zero persistent combat buttons.",
  }),
  "one-thumb-gesture": Object.freeze({
    id: "one-thumb-gesture",
    label: "One-Thumb Gesture (Portrait Fighter)",
    orientationAffinity: ["portrait"] as const,
    usesAnalogStick: false,
    ephemeralStickOnly: false,
    maxPersistentButtonsPortrait: 1,
    maxPersistentButtonsLandscape: 1,
    allowDualPersistentPadsInPortrait: false as const,
    defaultActions: ["light-attack", "guard", "dash-heavy", "evade", "special"] as const,
    description: "Lower-middle thumb surface: tap = light combo, hold 140-180ms = guard, swipe toward = dash/heavy, swipe away = evade, max 1 contextual Special orb.",
  }),
  "split-gesture-fighter": Object.freeze({
    id: "split-gesture-fighter",
    label: "Split Gesture Fighter (Landscape)",
    orientationAffinity: ["landscape"] as const,
    usesAnalogStick: false,
    ephemeralStickOnly: false,
    maxPersistentButtonsPortrait: 1,
    maxPersistentButtonsLandscape: 2,
    allowDualPersistentPadsInPortrait: false as const,
    defaultActions: ["guard", "evade", "dash", "light-attack", "heavy-attack", "special"] as const,
    description: "Left half hold-guard / swipe-evade / swipe-dash; right half tap-combo / swipe-heavy; up to 2 contextual specials.",
  }),
  "one-thumb-drag-steer": Object.freeze({
    id: "one-thumb-drag-steer",
    label: "One-Thumb Drag Steer",
    orientationAffinity: ["portrait", "landscape"] as const,
    usesAnalogStick: false,
    ephemeralStickOnly: true,
    maxPersistentButtonsPortrait: 1,
    maxPersistentButtonsLandscape: 2,
    allowDualPersistentPadsInPortrait: false as const,
    defaultActions: ["steer-x", "steer-y", "boost"] as const,
    description: "Invisible continuous relative drag from contact origin for portrait racers, lane runners, and survivors.",
  }),
  "floating-stick-minimal-arc": Object.freeze({
    id: "floating-stick-minimal-arc",
    label: "Floating Stick + Minimal Thumb Arc",
    orientationAffinity: ["landscape"] as const,
    usesAnalogStick: true,
    ephemeralStickOnly: true,
    maxPersistentButtonsPortrait: 2,
    maxPersistentButtonsLandscape: 3,
    allowDualPersistentPadsInPortrait: false as const,
    defaultActions: ["move", "primary", "secondary", "special"] as const,
    description: "Ephemeral floating thumbstick appearing where left thumb lands + max 3 right-thumb arc buttons with drag-to-aim and drag-back-to-cancel.",
  }),
  "steer-zones": Object.freeze({
    id: "steer-zones",
    label: "Steer Zones",
    orientationAffinity: ["landscape", "portrait"] as const,
    usesAnalogStick: false,
    ephemeralStickOnly: false,
    maxPersistentButtonsPortrait: 2,
    maxPersistentButtonsLandscape: 3,
    allowDualPersistentPadsInPortrait: false as const,
    defaultActions: ["steer-left", "steer-right", "jump-or-boost"] as const,
    description: "Broad left/right hold zones + contextual boost/jump for landscape racing or precision platformers.",
  }),
});

const GENRE_MATRIX: Readonly<Record<MobileGameGenre, Readonly<Record<MobileOrientation, MobileControlParadigm>>>> = Object.freeze({
  "puzzle-cozy-builder": Object.freeze({ portrait: "direct-manipulation", landscape: "direct-manipulation" }),
  "cards-tactics": Object.freeze({ portrait: "direct-manipulation", landscape: "direct-manipulation" }),
  "fighter-duelist": Object.freeze({ portrait: "one-thumb-gesture", landscape: "split-gesture-fighter" }),
  "racer-runner": Object.freeze({ portrait: "one-thumb-drag-steer", landscape: "steer-zones" }),
  shooter: Object.freeze({ portrait: "direct-manipulation", landscape: "floating-stick-minimal-arc" }),
  "action-rpg-survival": Object.freeze({ portrait: "one-thumb-drag-steer", landscape: "floating-stick-minimal-arc" }),
  "rts-strategy": Object.freeze({ portrait: "direct-manipulation", landscape: "direct-manipulation" }),
  "platformer-rhythm": Object.freeze({ portrait: "one-thumb-gesture", landscape: "steer-zones" }),
});

export function selectMobileControlParadigm(
  genre: MobileGameGenre,
  orientation: MobileOrientation,
): MobileControlParadigmSpec {
  const id = GENRE_MATRIX[genre][orientation];
  return MOBILE_CONTROL_PARADIGMS[id];
}

export function getMaxConcurrentButtonsForParadigm(
  paradigm: MobileControlParadigm,
  orientation: MobileOrientation,
): number {
  const spec = MOBILE_CONTROL_PARADIGMS[paradigm];
  return orientation === "portrait"
    ? spec.maxPersistentButtonsPortrait
    : spec.maxPersistentButtonsLandscape;
}
