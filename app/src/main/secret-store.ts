/** Encrypts small secrets with Electron `safeStorage` (macOS Keychain / Windows DPAPI). Use after `app.whenReady()`. */
export interface SecretStore {
  isAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(encoded: string): string;
}

export const ENCRYPTION_UNAVAILABLE =
  "This computer's protected storage is not available right now, so Lumex did not save it. Unlock or sign in to your computer's keychain and try again.";

export function defaultSecretStore(): SecretStore {
  const loadSafeStorage = () => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const electron = require("electron") as {
        safeStorage?: {
          isEncryptionAvailable?: () => boolean;
          encryptString?: (s: string) => Buffer;
          decryptString?: (b: Buffer) => string;
        };
      };
      return electron?.safeStorage ?? null;
    } catch {
      return null;
    }
  };
  return {
    isAvailable() {
      const ss = loadSafeStorage();
      return Boolean(ss?.isEncryptionAvailable?.());
    },
    encrypt(plain: string) {
      const ss = loadSafeStorage();
      if (!ss?.isEncryptionAvailable?.() || !ss.encryptString) {
        throw new Error("OS credential encryption is unavailable");
      }
      return ss.encryptString(plain).toString("base64");
    },
    decrypt(encoded: string) {
      const ss = loadSafeStorage();
      if (!ss?.isEncryptionAvailable?.() || !ss.decryptString) {
        throw new Error("OS credential encryption is unavailable");
      }
      return ss.decryptString(Buffer.from(encoded, "base64"));
    },
  };
}
