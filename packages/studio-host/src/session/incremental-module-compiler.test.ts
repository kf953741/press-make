import { describe, expect, it } from "vitest";
import type { BehaviorModuleContractInput } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
  IncrementalModuleCompiler,
  LiveBehaviorModuleHost,
} from "./incremental-module-compiler.js";

const MODULE_ID = "game.circuit.drift-combo";
const SOURCE_PATH = "src/modules/drift-combo.ts";
const BASE_FINGERPRINT = sha256Hex("three-runtime@2.0.0-alpha|base-bundle-v1");

const V1_SOURCE = `
export interface ComboState {
  tick: number;
  combo: number;
  score: number;
}

export function createBehaviorModule() {
  return {
    init(): ComboState {
      return { tick: 0, combo: 0, score: 0 };
    },
    step(state: ComboState, actions: readonly { actionId?: string; value?: number }[]) {
      const boosted = actions.some((a) => a.actionId === "drift" && (a.value ?? 0) > 0);
      const nextCombo = boosted ? state.combo + 1 : state.combo;
      const nextScore = boosted ? state.score + 10 : state.score;
      return {
        state: { tick: state.tick + 1, combo: nextCombo, score: nextScore },
        events: boosted ? [{ kind: "combo_hit", combo: nextCombo }] : [],
      };
    },
    snapshot(state: ComboState) {
      return { moduleId: "${MODULE_ID}", schemaVersion: 1, tick: state.tick, data: { ...state } };
    },
    restore(snap: { data: ComboState }) {
      return { ...snap.data };
    },
    migrate(oldSnap: { data: ComboState }) {
      return { ...oldSnap.data };
    },
    present() {},
  };
}
`;

// V2 adds `multiplier` to stateSchemaVersion=2 and migrates cleanly from v1 without losing combo/score!
const V2_MIGRATABLE_SOURCE = `
export interface ComboStateV2 {
  tick: number;
  combo: number;
  score: number;
  multiplier: number;
}

export function createBehaviorModule() {
  return {
    init(): ComboStateV2 {
      return { tick: 0, combo: 0, score: 0, multiplier: 2 };
    },
    step(state: ComboStateV2, actions: readonly { actionId?: string; value?: number }[]) {
      const boosted = actions.some((a) => a.actionId === "drift" && (a.value ?? 0) > 0);
      const nextCombo = boosted ? state.combo + 1 : state.combo;
      const nextScore = boosted ? state.score + 10 * state.multiplier : state.score;
      return {
        state: { tick: state.tick + 1, combo: nextCombo, score: nextScore, multiplier: state.multiplier },
        events: boosted ? [{ kind: "combo_hit_v2", combo: nextCombo, multiplier: state.multiplier }] : [],
      };
    },
    snapshot(state: ComboStateV2) {
      return { moduleId: "${MODULE_ID}", schemaVersion: 2, tick: state.tick, data: { ...state } };
    },
    restore(snap: { data: ComboStateV2 }) {
      return { ...snap.data };
    },
    migrate(oldSnap: { data: { tick: number; combo: number; score: number; multiplier?: number } }, oldSchemaVersion: number) {
      if (oldSchemaVersion === 1) {
        return {
          tick: oldSnap.data.tick,
          combo: oldSnap.data.combo,
          score: oldSnap.data.score,
          multiplier: 2,
        };
      }
      return {
        tick: oldSnap.data.tick,
        combo: oldSnap.data.combo,
        score: oldSnap.data.score,
        multiplier: oldSnap.data.multiplier ?? 2,
      };
    },
    present() {},
  };
}
`;

// V3 requires structural restart (`kind: "restart_required"`)
const V3_RESTART_REQUIRED_SOURCE = `
export function createBehaviorModule() {
  return {
    init() { return { tick: 0, combo: 0, score: 0, gridMode: "hex" }; },
    step(state: any) { return { state: { ...state, tick: state.tick + 1 }, events: [] }; },
    snapshot(state: any) { return { moduleId: "${MODULE_ID}", schemaVersion: 3, tick: state.tick, data: state }; },
    restore(snap: any) { return snap.data; },
    migrate() {
      return { kind: "restart_required", reason: "Track topology changed to hex arena; apply on next run." };
    },
    present() {},
  };
}
`;

// Opaque escape-hatch module (allowed to touch DOM/wall-clock, MUST defer to next restart + require full validation!)
const OPAQUE_ESCAPE_SOURCE = `
export function createBehaviorModule() {
  return {
    init() { return { tick: 0, mode: "opaque-freeform" }; },
    step(state: any) {
      const stamp = Date.now();
      return { state: { ...state, tick: state.tick + 1, lastStamp: stamp }, events: [] };
    },
    snapshot(state: any) { return { moduleId: "${MODULE_ID}", schemaVersion: 4, tick: state.tick, data: state }; },
    restore(snap: any) { return snap.data; },
    migrate(oldSnap: any) { return oldSnap.data; },
    present() {},
  };
}
`;

function makeContract(overrides?: Partial<BehaviorModuleContractInput>): BehaviorModuleContractInput {
  return {
    id: MODULE_ID,
    version: "1.0.0",
    stateSchemaVersion: 1,
    capabilityMode: "controlled",
    declaredCapabilities: ["gameplay.drift_combo"],
    declaredEditableProps: [],
    declaredParameters: [],
    ...overrides,
  };
}

describe("IncrementalModuleCompiler — Phase 2B content-addressed incremental compile & hot-swap gate", () => {
  it("executes the isolated module from a bundle with an adjacent WASM resource and no repository module resolution", async () => {
    const temp = await mkdtemp(path.join(tmpdir(), "pm-isolated-bundle-"));
    try {
      const outfile = path.join(temp, "isolated.mjs");
      await build({ entryPoints: [fileURLToPath(new URL("./isolated-behavior-module.ts", import.meta.url))], outfile, bundle: true, platform: "node", format: "esm" });
      await copyFile(createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm"), path.join(temp, "behavior-module-quickjs.wasm"));
      const compiledCode = "var __pmExports = { behaviorModule: { init() { return { ready: true }; }, step(s) { return { state: s, events: [] }; }, snapshot(s) { return s; }, restore(s) { return s; }, migrate(s) { return s; }, present() {} } };";
      const script = `import { instantiateIsolatedBehaviorModule } from ${JSON.stringify(pathToFileURL(outfile).href)}; const instance = await instantiateIsolatedBehaviorModule(${JSON.stringify({ contract: { capabilityMode: "controlled" }, compiledCode })}); console.log(JSON.stringify(instance.init({}, {})));`;
      expect(execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: temp, encoding: "utf8" }).trim()).toBe('{"ready":true}');
    } finally { await rm(temp, { recursive: true, force: true }); }
  });
  const inputFor = (sourceCode = V1_SOURCE) => ({ moduleId: MODULE_ID, sourcePath: SOURCE_PATH, sourceCode, contract: makeContract() });

  async function playing() {
    const compiler = new IncrementalModuleCompiler();
    const host = new LiveBehaviorModuleHost();
    expect((await compiler.compileAndHotSwap(host, inputFor())).outcome).toBe("deferred_next_restart");
    host.restartNextRun();
    host.stepTick([{ actionId: "drift", value: 1 }]);
    return { compiler, host };
  }

  it("isolates top-level generated code, computed entropy calls, and native imports from the host", async () => {
    const { compiler, host } = await playing();
    const before = host.getRuntimeSnapshot();
    const opaque = await compiler.compileAndHotSwap(host, {
      ...inputFor(`globalThis.__phase2HostPolluted = true; ${V1_SOURCE}`),
      contract: makeContract({ capabilityMode: "opaque_unknown", conservativeReason: "Untrusted source" }),
    });
    expect(opaque.outcome).toBe("deferred_next_restart");
    expect((globalThis as Record<string, unknown>).__phase2HostPolluted).toBeUndefined();
    expect(host.getRuntimeSnapshot().moduleSnapshots).toEqual(before.moduleSnapshots);
    const afterOpaque = host.getRuntimeSnapshot();
    const native = await compiler.compileModule(inputFor(`import fs from "node:fs"; globalThis.fs = fs; ${V1_SOURCE}`));
    expect(native.ok).toBe(false);
    const aliasEntropy = V1_SOURCE.replace("return { ...oldSnap.data };", 'const key = "ran" + "dom"; Math[key](); return { ...oldSnap.data };');
    const rejected = await compiler.compileAndHotSwap(host, inputFor(aliasEntropy));
    expect(rejected.outcome).toBe("rejected_preserved_active");
    expect(host.getRuntimeSnapshot()).toEqual(afterOpaque);
    const forbiddenHost = await compiler.compileAndHotSwap(host, inputFor(`globalThis.process.exit(9); ${V1_SOURCE}`));
    expect(forbiddenHost.outcome).toBe("rejected_preserved_active");
    const runaway = await compiler.compileAndHotSwap(host, inputFor(`while (true) {} ${V1_SOURCE}`));
    expect(runaway.outcome).toBe("rejected_preserved_active");
    expect(runaway.diagnostics[0]?.message).toMatch(/interrupt/);
  });

  it("bundles only fingerprinted dependency bytes and supports Windows separators", async () => {
    const compiler = new IncrementalModuleCompiler();
    const host = new LiveBehaviorModuleHost();
    const source = `import { bonus } from "./math.js"; ${V1_SOURCE.replace("score: 0", "score: bonus")}`;
    const input = { ...inputFor(source), sourcePath: "src\\modules\\drift-combo.ts", dependencyFiles: { "src/modules/math.ts": "export const bonus = 7;" } };
    const result = await compiler.compileAndHotSwap(host, input);
    expect(result.outcome, JSON.stringify(result.diagnostics)).toBe("deferred_next_restart");
    host.restartNextRun();
    expect(host.getActiveState(MODULE_ID)).toMatchObject({ score: 7 });
    const changed = await compiler.compileModule({ ...input, dependencyFiles: { "src/modules/math.ts": "export const bonus = 8;" } });
    expect(changed.receipt?.compiledCodeDigest).not.toBe(result.receipt?.compiledCodeDigest);
    const missing = await compiler.compileModule(inputFor(source));
    expect(missing.ok).toBe(false);
    const brokenDependency = await compiler.compileAndHotSwap(host, { ...input, dependencyFiles: { "src/modules/math.ts": "export const bonus = !!!" } });
    expect(brokenDependency.outcome).toBe("rejected_preserved_active");
    expect(brokenDependency.recoverableCandidate?.dependencyFiles).toEqual({ "src/modules/math.ts": "export const bonus = !!!" });
  });

  it("keeps controlled callbacks dependent on explicit snapshot state instead of hidden closure counters", async () => {
    const compiler = new IncrementalModuleCompiler();
    const host = new LiveBehaviorModuleHost();
    const source = `let hidden = 0; ${V1_SOURCE.replace("state.score + 10", "state.score + (++hidden)")}`;
    expect((await compiler.compileAndHotSwap(host, inputFor(source))).outcome).toBe("deferred_next_restart");
    host.restartNextRun();
    const instance = host.getActiveModule(MODULE_ID)!.instance;
    const state = host.getActiveState(MODULE_ID)!;
    const action = [{ actionId: "drift", value: 1 }];
    expect(instance.step(state, action, 1 / 60)).toEqual(instance.step(state, action, 1 / 60));
  });

  it("rejects cancelled and superseded work across compiler instances without evicting the active version", async () => {
    const { compiler, host } = await playing();
    const before = host.getRuntimeSnapshot();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const old = compiler.compileAndHotSwap(host, { ...inputFor(), instantiateFromCompiled: async () => { entered(); await gate; return host.getActiveModule(MODULE_ID)!.instance; } });
    await started;
    const newer = await new IncrementalModuleCompiler().compileAndHotSwap(host, { ...inputFor(V2_MIGRATABLE_SOURCE), contract: makeContract({ version: "2", stateSchemaVersion: 2 }) });
    expect(newer.outcome).toBe("applied_live");
    const after = host.getRuntimeSnapshot();
    expect(after.documentRevision).toBeGreaterThan(before.documentRevision);
    release();
    expect((await old).outcome).toBe("rejected_preserved_active");
    expect(host.getRuntimeSnapshot()).toEqual(after);
    const abort = new AbortController(); abort.abort();
    expect((await compiler.compileAndHotSwap(host, { ...inputFor(), signal: abort.signal })).outcome).toBe("rejected_preserved_active");
    expect(host.getRuntimeSnapshot()).toEqual(after);
  });

  it("uses RuntimeSession reentry and snapshot gates, and preserves all state when deferred initialization fails", async () => {
    const { compiler, host } = await playing();
    const before = host.getRuntimeSnapshot();
    const current = host.getActiveModule(MODULE_ID)!.instance;
    const reentrant = { ...current, migrate() { host.stepTick(); return {}; } };
    expect((await compiler.compileAndHotSwap(host, { ...inputFor(), candidateInstance: reentrant })).outcome).toBe("rejected_preserved_active");
    expect(host.getRuntimeSnapshot()).toEqual(before);
    const mismatch = { ...current, contract: makeContract({ capabilityMode: "opaque_unknown", conservativeReason: "cannot claim controlled" }) };
    expect((await compiler.compileAndHotSwap(host, { ...inputFor(), candidateInstance: mismatch })).outcome).toBe("rejected_preserved_active");
    const brokenInit = V3_RESTART_REQUIRED_SOURCE.replace('return { tick: 0, combo: 0, score: 0, gridMode: "hex" };', 'throw new Error("broken initialization");');
    expect((await compiler.compileAndHotSwap(host, { ...inputFor(brokenInit), contract: makeContract({ stateSchemaVersion: 3 }) })).outcome).toBe("deferred_next_restart");
    const staged = host.getRuntimeSnapshot();
    expect(() => host.restartNextRun()).toThrow("broken initialization");
    expect(host.getRuntimeSnapshot()).toEqual(staged);
  });

  it("bounds and isolates cache entries while invalidating contract and base fingerprints", async () => {
    const compiler = new IncrementalModuleCompiler({ maxCachedReceipts: 1 });
    const first = await compiler.compileModule(inputFor());
    const second = await compiler.compileModule({ ...inputFor(), baseRuntimeFingerprint: "different-base" });
    expect(second.receipt?.receiptId).not.toBe(first.receipt?.receiptId);
    expect(compiler.getReceipt(first.receipt!.receiptId)).toBeNull();
    expect(compiler.getStats().cachedReceiptCount).toBe(1);
    const mutated = compiler.getReceipt(second.receipt!.receiptId)!;
    (mutated.contract as { version: string }).version = "poisoned";
    expect(compiler.getReceipt(second.receipt!.receiptId)!.contract.version).toBe("1.0.0");
    expect(() => new IncrementalModuleCompiler({ maxCachedReceipts: NaN })).toThrow();
  });

  it("hits content-addressed cache on identical module inputs and invalidates immediately on 1-byte source or dependency change", async () => {
    const compiler = new IncrementalModuleCompiler();
    const depFiles = { "src/modules/combo-math.ts": "export const BONUS = 10;\n" };

    const first = await compiler.compileModule({
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: V1_SOURCE,
      contract: makeContract(),
      dependencyFiles: depFiles,
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(first.ok).toBe(true);
    expect(first.cacheHit).toBe(false);
    expect(first.skippedFullBaseRebuild).toBe(true);
    expect(first.receipt).not.toBeNull();

    // Identical call -> instant cache hit, zero recompile!
    const second = await compiler.compileModule({
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: V1_SOURCE,
      contract: makeContract(),
      dependencyFiles: depFiles,
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(second.ok).toBe(true);
    expect(second.cacheHit).toBe(true);
    expect(second.receipt?.receiptId).toBe(first.receipt?.receiptId);

    // 1-byte change in module source -> MUST miss cache and produce distinct receiptId & sourceDigest!
    const oneByteSource = `${V1_SOURCE} `;
    const third = await compiler.compileModule({
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: oneByteSource,
      contract: makeContract(),
      dependencyFiles: depFiles,
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(third.ok).toBe(true);
    expect(third.cacheHit).toBe(false);
    expect(third.receipt?.sourceDigest).not.toBe(first.receipt?.sourceDigest);
    expect(third.receipt?.receiptId).not.toBe(first.receipt?.receiptId);

    // 1-byte change in dependency file -> MUST miss cache and produce distinct dependencyFingerprint!
    const fourth = await compiler.compileModule({
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: V1_SOURCE,
      contract: makeContract(),
      dependencyFiles: { "src/modules/combo-math.ts": "export const BONUS = 11;\n" },
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(fourth.ok).toBe(true);
    expect(fourth.cacheHit).toBe(false);
    expect(fourth.receipt?.dependencyFingerprint).not.toBe(first.receipt?.dependencyFingerprint);
    expect(fourth.receipt?.receiptId).not.toBe(first.receipt?.receiptId);

    expect(compiler.getStats()).toMatchObject({
      compileCalls: 4,
      cacheHits: 1,
      cacheMisses: 3,
      fullBaseBuildsSkipped: 4,
      failedCompileCount: 0,
    });
  });

  it("hot-swaps a valid controlled BehaviorModule live at tick boundary (applied_live) while preserving gameplay state", async () => {
    const compiler = new IncrementalModuleCompiler();
    const host = new LiveBehaviorModuleHost();

    // Compile & mount v1
    const v1Compiled = await compiler.compileModule({
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: V1_SOURCE,
      contract: makeContract({ version: "1.0.0", stateSchemaVersion: 1 }),
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(v1Compiled.ok).toBe(true);

    // Initial mount via hot-swap into empty host stages for initial start, then restart activates v1
    const initialStage = await compiler.compileAndHotSwap(host, {
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: V1_SOURCE,
      contract: makeContract({ version: "1.0.0", stateSchemaVersion: 1 }),
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(initialStage.outcome, JSON.stringify(initialStage.diagnostics)).toBe("deferred_next_restart");
    expect(initialStage.cacheHit).toBe(true);
    expect(host.restartNextRun().appliedDeferredModuleIds).toEqual([MODULE_ID]);

    // Play 3 ticks with drift actions -> score=30, combo=3
    host.stepTick([{ actionId: "drift", value: 1 }]);
    host.stepTick([{ actionId: "drift", value: 1 }]);
    host.stepTick([{ actionId: "drift", value: 1 }]);
    expect(host.getActiveState(MODULE_ID)).toEqual({ tick: 3, combo: 3, score: 30 });

    // Hot-swap v2 (schemaVersion 1 -> 2, adds multiplier: 2) live at tick boundary!
    const swapV2 = await compiler.compileAndHotSwap(host, {
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: V2_MIGRATABLE_SOURCE,
      contract: makeContract({ version: "2.0.0", stateSchemaVersion: 2 }),
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(swapV2.outcome).toBe("applied_live");
    expect(swapV2.skippedFullBaseRebuild).toBe(true);
    expect(swapV2.activeVersionPreserved).toBe(false);
    expect(swapV2.fromSchemaVersion).toBe(1);
    expect(swapV2.toSchemaVersion).toBe(2);
    expect(swapV2.requiresFullValidation).toBe(false);
    expect(swapV2.activeModuleDigestAfter).toBe(sha256Hex(V2_MIGRATABLE_SOURCE));

    // Migrated state preserved tick=3, combo=3, score=30 AND added multiplier=2 without restarting!
    expect(host.getActiveState(MODULE_ID)).toEqual({ tick: 3, combo: 3, score: 30, multiplier: 2 });

    // Next tick runs new v2 logic (+20 per drift hit!) seamlessly
    const nextStep = host.stepTick([{ actionId: "drift", value: 1 }]);
    expect(host.getActiveState(MODULE_ID)).toEqual({ tick: 4, combo: 4, score: 50, multiplier: 2 });
    expect(nextStep.events).toMatchObject([{ kind: "combo_hit_v2", combo: 4, multiplier: 2 }]);
  });

  it("protects the active running version 100% across restart_required, opaque_unknown, and compile/purity/migration failures with recoverable candidates", async () => {
    const compiler = new IncrementalModuleCompiler();
    const host = new LiveBehaviorModuleHost();

    // Mount active healthy v1
    await compiler.compileAndHotSwap(host, {
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: V1_SOURCE,
      contract: makeContract({ version: "1.0.0", stateSchemaVersion: 1 }),
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    host.restartNextRun();
    host.stepTick([{ actionId: "drift", value: 1 }]);
    const healthyDigest = host.getActiveModule(MODULE_ID)!.sourceDigest;
    expect(host.getActiveState(MODULE_ID)).toEqual({ tick: 1, combo: 1, score: 10 });

    // Protection Path 1: `migrate()` returns `restart_required` -> deferred_next_restart, active v1 untouched!
    const restartRes = await compiler.compileAndHotSwap(host, {
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: V3_RESTART_REQUIRED_SOURCE,
      contract: makeContract({ version: "3.0.0", stateSchemaVersion: 3 }),
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(restartRes.outcome).toBe("deferred_next_restart");
    expect(restartRes.activeVersionPreserved).toBe(true);
    expect(restartRes.activeModuleDigestBefore).toBe(healthyDigest);
    expect(restartRes.activeModuleDigestAfter).toBe(healthyDigest);
    expect(restartRes.deferredReason).toContain("hex arena");
    expect(host.getActiveModule(MODULE_ID)!.sourceDigest).toBe(healthyDigest);
    // Active v1 keeps playing normally!
    host.stepTick([{ actionId: "drift", value: 1 }]);
    expect(host.getActiveState(MODULE_ID)).toEqual({ tick: 2, combo: 2, score: 20 });

    // Protection Path 2: `opaque_unknown` escape hatch -> NEVER hot-swaps, deferred_next_restart + requiresFullValidation!
    const opaqueRes = await compiler.compileAndHotSwap(host, {
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: OPAQUE_ESCAPE_SOURCE,
      contract: makeContract({
        version: "4.0.0",
        stateSchemaVersion: 4,
        capabilityMode: "opaque_unknown",
        conservativeReason: "Uses Date.now() wall-clock telemetry.",
      }),
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(opaqueRes.outcome).toBe("deferred_next_restart");
    expect(opaqueRes.activeVersionPreserved).toBe(true);
    expect(opaqueRes.requiresFullValidation).toBe(true);
    expect(opaqueRes.verificationPolicy.capabilityMode).toBe("opaque_unknown");
    expect(opaqueRes.verificationPolicy.allowHotSwap).toBe(false);
    expect(host.getActiveModule(MODULE_ID)!.sourceDigest).toBe(healthyDigest);
    expect(host.getActiveState(MODULE_ID)).toEqual({ tick: 2, combo: 2, score: 20 });

    // Protection Path 3A: Syntax / esbuild compile failure -> rejected_preserved_active + recoverable candidate saved!
    const brokenSyntaxSource = `export function createBehaviorModule() { return { init( { broken syntax!!! }`;
    const syntaxFail = await compiler.compileAndHotSwap(host, {
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: brokenSyntaxSource,
      contract: makeContract({ version: "1.1.0", stateSchemaVersion: 1 }),
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(syntaxFail.outcome).toBe("rejected_preserved_active");
    expect(syntaxFail.activeVersionPreserved).toBe(true);
    expect(syntaxFail.activeModuleDigestAfter).toBe(healthyDigest);
    expect(syntaxFail.diagnostics.some((d) => d.stage === "esbuild_compile")).toBe(true);
    expect(syntaxFail.recoverableCandidate).toBeDefined();
    expect(syntaxFail.recoverableCandidate?.sourceCode).toBe(brokenSyntaxSource);
    expect(
      compiler.getRecoverableCandidate(syntaxFail.recoverableCandidate!.candidateId)?.sourceCode,
    ).toBe(brokenSyntaxSource);

    // Protection Path 3B: Controlled module sneaking Math.random() -> rejected_preserved_active (static purity guard)
    const impureControlled = V1_SOURCE.replace("state.score + 10", "state.score + Math.random()");
    const purityFail = await compiler.compileAndHotSwap(host, {
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: impureControlled,
      contract: makeContract({ version: "1.2.0", stateSchemaVersion: 1, capabilityMode: "controlled" }),
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(purityFail.outcome).toBe("rejected_preserved_active");
    expect(purityFail.activeVersionPreserved).toBe(true);
    expect(purityFail.diagnostics.some((d) => d.stage === "static_purity_check")).toBe(true);
    expect(purityFail.recoverableCandidate?.failureStage).toBe("static_purity_check");

    // Protection Path 3C: Migration throws AND tries to mutate input snapshot -> rejected_preserved_active + zero active pollution!
    const throwingMigrateSource = `
      export function createBehaviorModule() {
        return {
          init() { return { tick: 0, combo: 0, score: 0 }; },
          step(s: any) { return { state: s, events: [] }; },
          snapshot(s: any) { return { moduleId: "${MODULE_ID}", schemaVersion: 2, tick: 0, data: s }; },
          restore(snap: any) { return snap.data; },
          migrate(oldSnap: any) {
            oldSnap.data.score = -999999;
            throw new Error("corrupt migration table");
          },
          present() {},
        };
      }
    `;
    const migrateFail = await compiler.compileAndHotSwap(host, {
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: throwingMigrateSource,
      contract: makeContract({ version: "2.1.0", stateSchemaVersion: 2 }),
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(migrateFail.outcome).toBe("rejected_preserved_active");
    expect(migrateFail.activeVersionPreserved).toBe(true);
    expect(migrateFail.diagnostics.some((d) => d.stage === "migration_error")).toBe(true);
    expect(migrateFail.recoverableCandidate?.failureStage).toBe("migration_error");

    // Active v1 state is STILL 100% intact (score=20, NOT -999999!) and continues stepping normally!
    expect(host.getActiveModule(MODULE_ID)!.sourceDigest).toBe(healthyDigest);
    expect(host.getActiveState(MODULE_ID)).toEqual({ tick: 2, combo: 2, score: 20 });
    host.stepTick([{ actionId: "drift", value: 1 }]);
    expect(host.getActiveState(MODULE_ID)).toEqual({ tick: 3, combo: 3, score: 30 });

    // All 3 failed candidates are preserved and inspectable for follow-up repair
    expect(compiler.listRecoverableCandidates(MODULE_ID)).toHaveLength(3);

    // Next restart cleanly activates the deferred opaque module that was staged earlier!
    expect(() => host.restartNextRun()).toThrow("full validation");
    const restarted = host.restartNextRun({ fullValidationPassed: true });
    expect(restarted.appliedDeferredModuleIds).toEqual([MODULE_ID]);
    expect(host.getActiveModule(MODULE_ID)!.contract.capabilityMode).toBe("opaque_unknown");
    expect(host.getActiveState(MODULE_ID)).toEqual({ tick: 0, mode: "opaque-freeform" });
  });

  it("rejects invalid contracts and missing lifecycle exports, and links Stage 1 CompilationReceipt base fingerprints", async () => {
    const compiler = new IncrementalModuleCompiler();
    const host = new LiveBehaviorModuleHost();

    // 1. Missing required lifecycle method (`present`) -> rejected_preserved_active + recoverable candidate
    const missingPresentSource = `
      export function createBehaviorModule() {
        return {
          init() { return { tick: 0 }; },
          step(s: any) { return { state: s, events: [] }; },
          snapshot(s: any) { return { moduleId: "${MODULE_ID}", schemaVersion: 1, tick: 0, data: s }; },
          restore(snap: any) { return snap.data; },
          migrate(oldSnap: any) { return oldSnap.data; },
        };
      }
    `;
    const missingMethodRes = await compiler.compileAndHotSwap(host, {
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: missingPresentSource,
      contract: makeContract(),
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(missingMethodRes.outcome).toBe("rejected_preserved_active");
    expect(missingMethodRes.diagnostics.some((d) => d.message.includes('method "present()"'))).toBe(true);
    expect(missingMethodRes.recoverableCandidate?.failureStage).toBe("runtime_export_validation");

    // 2. Contract ID mismatch -> rejected_preserved_active at contract_validation stage
    const badContractRes = await compiler.compileAndHotSwap(host, {
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: V1_SOURCE,
      contract: makeContract({ id: "wrong.module.id" }),
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(badContractRes.outcome).toBe("rejected_preserved_active");
    expect(badContractRes.recoverableCandidate?.failureStage).toBe("contract_validation");

    // 3. Stage 1 CompilationReceipt linkage: changing baseCompilationReceipt invalidates incremental module receipt!
    const baseReceiptA = {
      schemaVersion: 1 as const,
      receiptId: "a".repeat(64),
      inputIdentity: {
        engineId: "three-3d" as const,
        documentHash: "1".repeat(64),
        codeHash: "2".repeat(64),
        runtimePackVersion: "three-3d@2.0.0",
        assetSetHash: "3".repeat(64),
        compilerVersion: "esbuild@0.25",
      },
      sourceRev: "4".repeat(64),
      validation: { ok: true, issues: [], durationMs: 12 },
      warnings: [],
      diagnostics: [],
      createdAt: new Date().toISOString(),
    };
    const baseReceiptB = { ...baseReceiptA, receiptId: "b".repeat(64) };
    const rA = await compiler.compileModule({
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: V1_SOURCE,
      contract: makeContract(),
      baseCompilationReceipt: baseReceiptA,
    });
    const rB = await compiler.compileModule({
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: V1_SOURCE,
      contract: makeContract(),
      baseCompilationReceipt: baseReceiptB,
    });
    expect(rA.ok && rB.ok).toBe(true);
    expect(rA.receipt?.baseRuntimeFingerprint).not.toBe(rB.receipt?.baseRuntimeFingerprint);
    expect(rA.receipt?.receiptId).not.toBe(rB.receipt?.receiptId);

    // 4. Session-wide fail-closed policy: if ANOTHER loaded module is opaque_unknown, a controlled swap MUST defer!
    host.mountModule({
      moduleId: "game.opaque.helper",
      sourceDigest: sha256Hex("opaque-helper"),
      contract: {
        id: "game.opaque.helper",
        version: "1.0.0",
        stateSchemaVersion: 1,
        capabilityMode: "opaque_unknown",
        declaredCapabilities: [],
        declaredEditableProps: [],
        declaredParameters: [],
      },
      instance: {
        init: () => ({ ok: true }),
        step: (s) => ({ state: s, events: [] }),
        snapshot: (s) => ({ moduleId: "game.opaque.helper", schemaVersion: 1, tick: 0, data: s }),
        restore: (snap) => snap.data,
        migrate: () => ({ kind: "restart_required", reason: "opaque" }),
        present: () => {},
      },
    });
    host.mountModule({
      moduleId: MODULE_ID,
      sourceDigest: sha256Hex(V1_SOURCE),
      contract: {
        id: MODULE_ID,
        version: "1.0.0",
        stateSchemaVersion: 1,
        capabilityMode: "controlled",
        declaredCapabilities: [],
        declaredEditableProps: [],
        declaredParameters: [],
      },
      instance: {
        init: () => ({ tick: 0, combo: 0, score: 0 }),
        step: (s) => ({ state: s, events: [] }),
        snapshot: (s) => ({ moduleId: MODULE_ID, schemaVersion: 1, tick: 0, data: s }),
        restore: (snap) => snap.data,
        migrate: (snap) => snap.data,
        present: () => {},
      },
    });
    const sessionPoisonedSwap = await compiler.compileAndHotSwap(host, {
      moduleId: MODULE_ID,
      sourcePath: SOURCE_PATH,
      sourceCode: V2_MIGRATABLE_SOURCE,
      contract: makeContract({ version: "2.0.0", stateSchemaVersion: 2, capabilityMode: "controlled" }),
      baseRuntimeFingerprint: BASE_FINGERPRINT,
    });
    expect(sessionPoisonedSwap.outcome).toBe("deferred_next_restart");
    expect(sessionPoisonedSwap.activeVersionPreserved).toBe(true);
    expect(sessionPoisonedSwap.requiresFullValidation).toBe(true);
    expect(sessionPoisonedSwap.verificationPolicy.opaqueModuleIds).toContain("game.opaque.helper");
  });
});
