import { describe, expect, it } from "vitest";
import {
  auditProjectFixedStepInterpolation,
  hasFixedStepInterpolationEvidence,
  inspectFixedStepInterpolationSource,
} from "./fixed-step-guard.js";

const UNINTERPOLATED_LOOP = [
  "const FIXED_DT = 1 / 60;",
  "let accumulator = 0;",
  "let posX = 0;",
  "function animate() {",
  "  requestAnimationFrame(animate);",
  "  accumulator += 1 / 120;",
  "  while (accumulator >= FIXED_DT) {",
  "    posX += 1;",
  "    accumulator -= FIXED_DT;",
  "  }",
  "  render(posX);",
  "}",
  "requestAnimationFrame(animate);",
].join("\n");

describe("fixed-step interpolation guard", () => {
  it("does not allow unrelated alpha/interp divisions such as opacity/255 to mask uninterpolated loops", () => {
    const unrelatedCases = [
      "const alpha = opacity / 255;",
      "const alpha = 1 - age / maxAge;",
      "const alpha = Math.min(1, fade / duration);",
      "const interp = (x - minX) / (maxX - minX);",
      "const interpolation = distance / maxDist;",
      "const alpha = (opacity / 255) * (accumulator > 0 ? 1 : 0);",
    ];

    for (const snippet of unrelatedCases) {
      expect(hasFixedStepInterpolationEvidence(snippet), snippet).toBe(false);
      const single = inspectFixedStepInterpolationSource(`${snippet}\n${UNINTERPOLATED_LOOP}`, "src/main.ts");
      expect(single, snippet).toMatchObject({
        severity: "warning",
        code: "UNINTERPOLATED_FIXED_STEP_LOOP",
        file: "src/main.ts",
      });
    }

    // Also verify unrelated alpha division in a separate helper file cannot silence split-file project audit.
    const splitIssues = auditProjectFixedStepInterpolation({
      "src/main.ts": "function loop() { requestAnimationFrame(loop); render(); }\nrequestAnimationFrame(loop);",
      "src/simLoop.ts":
        "const STEP = 1 / 60;\nexport function tick(accumulator: number) { while (accumulator >= STEP) { accumulator -= STEP; } }",
      "src/ui.ts": "export function toCssAlpha(opacity: number) { const alpha = opacity / 255; return alpha; }",
    });
    expect(splitIssues).toHaveLength(1);
    expect(splitIssues[0]).toMatchObject({
      severity: "warning",
      code: "UNINTERPOLATED_FIXED_STEP_LOOP",
      file: "src/simLoop.ts",
    });
  });

  it("recognizes genuine step/accumulator interpolation ratios and SDK presentation helpers", () => {
    const validCases = [
      "const alpha = accumulator / FIXED_DT;",
      "const alpha = this.accumSec / (1 / 60);",
      "const alpha = clamp(remainder / FIXED_STEP, 0, 1);",
      "const alpha = Math.min(1, acc / STEP);",
      "const interp = leftover / HARBOR_FIXED_DT;",
      "const interpolation = (fixedAccum) / this.fixedStep;",
      "const alpha = rem / dt0;",
      "const p = createFixedStepPresentation(init, clone, blend);",
      "const x = lerpPresentationValue(a, b, t);",
      "const yaw = lerpPresentationAngle(a, b, t);",
      "session.present(1);",
    ];

    for (const snippet of validCases) {
      expect(hasFixedStepInterpolationEvidence(snippet), snippet).toBe(true);
      expect(inspectFixedStepInterpolationSource(`${snippet}\n${UNINTERPOLATED_LOOP}`, "src/main.ts"), snippet).toBeNull();
    }
  });
});
