import { isEntryPoint } from "../src/infrastructure/files/entry-point.js";
import { runOperator } from "../src/interfaces/operators/restore-smoke.js";
export { buildRestoreSmokeToolInput, parseRestoreBackupManifest, readRestoreSmokeToolResult, resolveOptionalRestoreSmokeTextEnv, resolveRestoreSmokeTextEnv, runRestoreSmoke, type BackupManifest, type RestoreSmokeToolInput, type RunRestoreSmokeInput } from "../src/application/operations/restore-smoke-policy.js";
export { buildRestoreSmokeCommandEnv, type BuildRestoreSmokeCommandEnvInput } from "../src/infrastructure/operations/restore-smoke.js";
export { resolveRestoreAppPort } from "../src/interfaces/operators/restore-smoke.js";
if (isEntryPoint(import.meta.url)) {
  runOperator().catch((error: unknown) => { console.error(error); process.exit(1); });
}
