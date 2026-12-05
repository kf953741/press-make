import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { QuickJS, type JSValueHandle } from "quickjs-wasi";
import type { IncrementalBehaviorModuleInstance, IncrementalModuleCompilationReceipt } from "./incremental-module-compiler.js";

// No host callbacks, module loader, filesystem, network or native extensions cross this boundary.
let wasm: Promise<Uint8Array> | undefined;
const finalizers = new FinalizationRegistry<QuickJS>((vm) => vm.dispose());

export async function instantiateIsolatedBehaviorModule(
  receipt: IncrementalModuleCompilationReceipt,
): Promise<IncrementalBehaviorModuleInstance> {
  if (!wasm) {
    let location: string | URL;
    try { location = createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm"); }
    catch { location = new URL("./behavior-module-quickjs.wasm", import.meta.url); }
    wasm = readFile(location).then((bytes) => new Uint8Array(bytes));
  }
  let deadline = performance.now() + 100;
  const vm = await QuickJS.create({
    wasm: await wasm,
    memoryLimit: 8 * 1024 * 1024,
    interruptHandler: () => performance.now() > deadline,
    timezoneOffset: 0,
  });
  const bounded = <T>(operation: () => T): T => {
    deadline = performance.now() + 100;
    try { return operation(); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error && typeof error === "object" && "dispose" in error) (error as { dispose(): void }).dispose();
      throw new Error(message);
    }
  };
  try {
    const controlled = receipt.contract.capabilityMode === "controlled";
    if (controlled) bounded(() => vm.evalCode(`
      (() => {
        globalThis.Date = undefined;
        Object.defineProperty(Math, "random", { value() { throw new Error("Unseeded randomness is forbidden"); }, writable: false, configurable: false });
        const seen = new Set();
        const freeze = (value) => {
          if (!value || (typeof value !== "object" && typeof value !== "function") || seen.has(value)) return;
          seen.add(value);
          for (const key of Reflect.ownKeys(value)) {
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (descriptor && "value" in descriptor) freeze(descriptor.value);
          }
          Object.freeze(value);
        };
        freeze(globalThis);
      })();
    `).dispose());

    // Guest factories close only over the frozen guest global. Helper handles stay
    // in the host, so generated code cannot reach a helper's mutable lexical state.
    const factory = bounded(() => vm.evalCode(`
      (function() { "use strict";
        ${receipt.compiledCode}
        return typeof __pmExports.createBehaviorModule === "function" ? __pmExports.createBehaviorModule()
          : __pmExports.behaviorModule ?? (typeof __pmExports.default === "function" ? __pmExports.default() : __pmExports.default);
      })
    `));
    const target = controlled ? factory : bounded(() => vm.callFunction(factory, vm.undefined));
    const executor = bounded(() => vm.evalCode(`
      (function(target, regenerate, method, json) { "use strict";
        const module = regenerate ? target() : target;
        if (!module || typeof module !== "object") throw new Error("Missing BehaviorModule export");
        for (const name of ["init", "step", "snapshot", "restore", "migrate", "present"]) {
          if (typeof module[name] !== "function") throw new Error('Missing required method "' + name + '()"');
        }
        if (method === "_contract") return JSON.stringify({ value: module.contract ?? null });
        const value = module[method](...JSON.parse(json));
        if (value && typeof value.then === "function") throw new Error("Async lifecycle methods are forbidden");
        return JSON.stringify({ value }, (_key, v) => {
          if (typeof v === "number" && !Number.isFinite(v)) throw new Error("Non-finite module state");
          if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") throw new Error("Non-JSON module state");
          return v;
        });
      })
    `));
    const invoke = (method: string, args: readonly unknown[]): unknown => bounded(() => vm.withScope(() => {
      const methodHandle = vm.newString(method);
      const json = vm.newString(JSON.stringify(args));
      const output: JSValueHandle = vm.callFunction(executor, vm.undefined, target, controlled ? vm.true : vm.false, methodHandle, json);
      if (!output.isString) throw new Error("Behavior module returned a non-JSON result");
      return (JSON.parse(output.toString()) as { value?: unknown }).value;
    }));
    const contract = invoke("_contract", []);
    const instance: IncrementalBehaviorModuleInstance = {
      ...(contract ? { contract: contract as NonNullable<IncrementalBehaviorModuleInstance["contract"]> } : {}),
      init: (...args) => invoke("init", args),
      step: (...args) => invoke("step", args) as ReturnType<IncrementalBehaviorModuleInstance["step"]>,
      snapshot: (...args) => invoke("snapshot", args) as ReturnType<IncrementalBehaviorModuleInstance["snapshot"]>,
      restore: (...args) => invoke("restore", args),
      migrate: (...args) => invoke("migrate", args),
      present: (...args) => { invoke("present", args); },
    };
    finalizers.register(instance, vm);
    return instance;
  } catch (error) {
    vm.dispose();
    throw error;
  }
}
