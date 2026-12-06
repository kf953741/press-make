import path from "node:path";
import { app, safeStorage } from "electron";
import {
  EncryptedFileSecretStore,
  type SecretCipherBackend,
  type SecretStore,
} from "@pressmake/studio-host/main";

/**
 * Main-process-only OS credential store powered by Electron `safeStorage`
 * (macOS Keychain / Windows DPAPI). Ciphertext is stored inside `userData`
 * strictly outside any Press Make project workspace, and raw keys are NEVER
 * returned to Renderer or leaked into child processes.
 */
export function createElectronSecretStore(filePath?: string, requireSystemBackend = false): SecretStore {
  const targetPath = filePath ?? path.join(app.getPath("userData"), "credentials.enc.json");
  const backend: SecretCipherBackend = {
    isAvailable: async () => {
      if (requireSystemBackend && process.platform === "linux") {
        const selected = safeStorage.getSelectedStorageBackend();
        if (selected === "basic_text" || selected === "unknown") return false;
      }
      return safeStorage.isAsyncEncryptionAvailable();
    },
    encryptString: (plaintext: string) => safeStorage.encryptStringAsync(plaintext),
    decryptString: async (ciphertext: Buffer) => {
      const { result } = await safeStorage.decryptStringAsync(ciphertext);
      return result;
    },
  };
  return new EncryptedFileSecretStore(targetPath, backend);
}
