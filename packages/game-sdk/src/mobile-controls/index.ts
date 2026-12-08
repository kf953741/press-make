export {
  MOBILE_CONTROL_PARADIGMS,
  MOBILE_ERGONOMICS_POLICY,
  getMaxConcurrentButtonsForParadigm,
  selectMobileControlParadigm,
  type MobileControlParadigm,
  type MobileControlParadigmSpec,
  type MobileGameGenre,
  type MobileOrientation,
} from "./taxonomy.js";

export {
  createMobileGestureRecognizer,
  type AimableButtonOptions,
  type MobileActionPhase,
  type MobileControlActionEvent,
  type MobileGestureRecognizer,
  type MobileGestureRecognizerOptions,
  type MobileGestureRegionRect,
  type SyntheticPointerInput,
} from "./gesture-recognizer.js";

export {
  createFloatingThumbstick,
  type FloatingThumbstickController,
  type FloatingThumbstickOptions,
  type FloatingThumbstickState,
} from "./floating-stick.js";

export {
  mountMobileControls,
  type MinimalArcButtonSpec,
  type MountMobileControlsOptions,
  type MountedMobileControlsHandle,
} from "./controller.js";
