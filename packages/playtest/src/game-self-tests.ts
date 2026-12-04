import type { AssertionResult, ViewportPreset } from "@pressmake/protocol";

export const DEFAULT_SELF_TESTS_TIMEOUT_MS = 5000;

export function inPageRunSelfTestsScript(timeoutMs = DEFAULT_SELF_TESTS_TIMEOUT_MS): string {
  const safeTimeout = Math.max(100, Math.min(30_000, Math.round(timeoutMs)));
  return `(async () => {
    const hook = window.__PRESSMAKE__;
    if (!hook || typeof hook.runSelfTests !== "function") return { present: false };
    let timer;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => hook.runSelfTests()),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ __pmTimedOut: true }), ${safeTimeout});
        }),
      ]);
      if (result && typeof result === "object" && result.__pmTimedOut === true) {
        return { present: true, timedOut: true, timeoutMs: ${safeTimeout} };
      }
      return { present: true, value: result };
    } catch (err) {
      return {
        present: true,
        error: err && typeof err === "object" && "message" in err ? String(err.message) : String(err),
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  })()`;
}

export function parseGameSelfTestsResult(raw: unknown): { present: boolean; passed: boolean; message?: string } {
  if (!raw || typeof raw !== "object") return { present: false, passed: true };
  const rec = raw as Record<string, unknown>;
  if (rec.present !== true) return { present: false, passed: true };
  if (rec.timedOut === true) {
    const ms = typeof rec.timeoutMs === "number" ? rec.timeoutMs : DEFAULT_SELF_TESTS_TIMEOUT_MS;
    return { present: true, passed: false, message: `window.__PRESSMAKE__.runSelfTests() timed out after ${ms}ms` };
  }
  if (typeof rec.error === "string" && rec.error.trim()) {
    return { present: true, passed: false, message: `window.__PRESSMAKE__.runSelfTests() threw: ${rec.error.trim()}` };
  }
  const value = rec.value;
  if (typeof value === "boolean") {
    return { present: true, passed: value, message: value ? "runSelfTests() returned true" : "runSelfTests() returned false" };
  }
  const inspectList = (items: unknown[]) => {
    const failedNames: string[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== "object") {
        if (item !== true) failedNames.push(`#${i + 1}: missing a pass result`);
        continue;
      }
      const r = item as Record<string, unknown>;
      const ok = (r.passed === true || r.ok === true) && r.passed !== false && r.ok !== false && typeof r.error !== "string";
      if (!ok) {
        const label = typeof r.name === "string" && r.name.trim() ? r.name.trim() : typeof r.id === "string" ? r.id : `#${i + 1}`;
        const detail = typeof r.error === "string" ? r.error : typeof r.message === "string" ? r.message : "failed";
        failedNames.push(`${label}: ${detail}`);
      }
    }
    return failedNames;
  };
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return { present: true, passed: false, message: "runSelfTests() returned an empty test list" };
    }
    const failedNames = inspectList(value);
    return failedNames.length === 0
      ? { present: true, passed: true, message: `${value.length}/${value.length} self-tests passed` }
      : { present: true, passed: false, message: `${failedNames.length}/${value.length} self-tests failed (${failedNames.slice(0, 3).join("; ")})` };
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const explicitMsg = typeof obj.message === "string" && obj.message.trim()
      ? obj.message.trim()
      : typeof obj.details === "string" && obj.details.trim()
        ? obj.details.trim()
        : typeof obj.error === "string" && obj.error.trim()
          ? obj.error.trim()
          : undefined;
    const list = Array.isArray(obj.results) ? obj.results : Array.isArray(obj.tests) ? obj.tests : undefined;
    const listFailures = list ? inspectList(list) : [];
    const failuresArr = Array.isArray(obj.failures) ? obj.failures : undefined;
    const failedCount = typeof obj.failed === "number" && Number.isFinite(obj.failed) ? obj.failed : 0;
    const explicitFail = obj.ok === false || obj.passed === false || failedCount > 0 || (failuresArr !== undefined && failuresArr.length > 0) || listFailures.length > 0;
    if (explicitFail) {
      const reasons = [
        ...(explicitMsg ? [explicitMsg] : []),
        ...listFailures.slice(0, 3),
        ...(failuresArr ? failuresArr.slice(0, 3).map((f) => typeof f === "string" ? f : JSON.stringify(f)) : []),
      ];
      return {
        present: true,
        passed: false,
        message: reasons.join("; ") || "runSelfTests() reported failure",
      };
    }
    if (obj.ok === true || obj.passed === true || (list !== undefined && list.length > 0)) {
      const countText = list ? `${list.length}/${list.length} self-tests passed` : "runSelfTests() passed";
      return { present: true, passed: true, message: explicitMsg ?? countText };
    }
  }
  return { present: true, passed: false, message: "runSelfTests() returned an unrecognized result" };
}

export async function executeGameSelfTests(
  evaluate: (script: string) => Promise<unknown>,
  viewportId: ViewportPreset["id"],
  opts?: { timeoutMs?: number; required?: boolean },
): Promise<AssertionResult | undefined> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_SELF_TESTS_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let raw: unknown;
  try {
    raw = await Promise.race([
      evaluate(inPageRunSelfTestsScript(timeoutMs)),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ present: true, timedOut: true, timeoutMs }), timeoutMs + 500);
      }),
    ]);
  } catch (err) {
    raw = { present: true, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  const parsed = parseGameSelfTestsResult(raw);
  if (!parsed.present) {
    if (!opts?.required) return undefined;
    return {
      id: "game_self_tests",
      viewportId,
      name: "Execute window.__PRESSMAKE__.runSelfTests()",
      mandatory: true,
      passed: false,
      message: "Profile requires window.__PRESSMAKE__.runSelfTests(), which is not defined",
    };
  }
  return {
    id: "game_self_tests",
    viewportId,
    name: "Execute window.__PRESSMAKE__.runSelfTests()",
    mandatory: true,
    passed: parsed.passed,
    ...(parsed.message ? { message: parsed.message } : {}),
  };
}
