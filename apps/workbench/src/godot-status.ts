/** A slow probe or save must never update the UI after a newer request starts. */
export function createGodotStatusRequestGate() {
  let requestSequence = 0;
  let appliedGeneration = 0;
  return async function request<T extends { generation: number }>(
    load: () => Promise<T>,
    apply: (status: T) => void,
  ): Promise<T | null> {
    const sequence = ++requestSequence;
    let status: T;
    try {
      status = await load();
    } catch (err) {
      if (sequence !== requestSequence) return null;
      throw err;
    }
    if (sequence !== requestSequence || status.generation <= appliedGeneration) return null;
    appliedGeneration = status.generation;
    apply(status);
    return status;
  };
}
