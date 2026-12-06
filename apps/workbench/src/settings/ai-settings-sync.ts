import type { AiSettings } from "@pressmake/protocol";

export const AI_SETTINGS_UPDATED_EVENT = "pressmake:ai-settings-updated";

const pendingWrites = new WeakMap<object, Promise<void>>();

export function enqueueAiSettingsWrite<T>(state: object, write: () => Promise<T>): Promise<T> {
  const result = (pendingWrites.get(state) ?? Promise.resolve()).then(write);
  const settled = result.then(() => {}, () => {});
  pendingWrites.set(state, settled);
  void settled.then(() => {
    if (pendingWrites.get(state) === settled) pendingWrites.delete(state);
  });
  return result;
}

export function getPendingAiSettingsWrite(state: object): Promise<void> | undefined {
  return pendingWrites.get(state);
}

export async function waitForAiSettingsWrites(state: object): Promise<void> {
  let pending: Promise<void> | undefined;
  while ((pending = pendingWrites.get(state))) await pending;
}

export function createAiSettingsState(initial: AiSettings) {
  let current = initial;
  let writeVersion = 0;
  let readSequence = 0;
  let appliedRead = 0;
  const reads = new WeakMap<AiSettings, { writeVersion: number; sequence: number }>();

  const state = {
    get aiSettings(): AiSettings {
      return current;
    },
    set aiSettings(next: AiSettings) {
      // Settings hydrates after its settings, preset and credential requests finish.
      const read = reads.get(next);
      if (read) {
        if (read.writeVersion !== writeVersion || read.sequence < appliedRead) return;
        appliedRead = read.sequence;
      } else {
        writeVersion++;
      }
      current = next;
    },
    async readAiSettings(read: () => Promise<AiSettings>): Promise<AiSettings> {
      await waitForAiSettingsWrites(state);
      const stamp = { writeVersion, sequence: ++readSequence };
      const loaded = { ...await read().catch(() => current) };
      await waitForAiSettingsWrites(state);
      reads.set(loaded, stamp);
      return loaded;
    },
  };
  return state;
}
