import { isEntryPoint } from "../src/infrastructure/files/entry-point.js";
import { runOperator } from "../src/interfaces/operators/backup-encryption.js";
export { decryptFile, encryptFile, loadBackupEncryptionKeepPlaintextFromEnv, loadBackupEncryptionKeyFromEnv, parseEncryptionKey, type EncryptManifestArtifactsInput } from "../src/infrastructure/operations/backup-encryption.js";
if (isEntryPoint(import.meta.url)) {
  runOperator().catch((error: unknown) => { console.error(error); process.exit(1); });
}

export { encryptManifestArtifacts } from "../src/composition/runtime/backup-operations.js";
