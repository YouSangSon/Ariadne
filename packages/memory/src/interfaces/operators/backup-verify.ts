import path from "node:path";
import { resolveBackupTargetDir } from "../../application/operations/backup-verify-policy.js";
import { verifyBackups } from "../../composition/runtime/backup-operations.js";
import { runRemote, shellQuote, type RemoteBackupReaders } from "../../infrastructure/operations/backup-verify.js";


export async function runOperator() {
  const backupDir = requireEnv("BACKUP_DIR");
  const targetHost = process.env.BACKUP_TARGET_HOST;
  if (targetHost && !targetHost.trim()) {
    throw new Error("BACKUP_TARGET_HOST must contain non-whitespace text");
  }

  await verifyBackups({
    now: new Date(),
    backupDir,
    ...(targetHost ? remoteReaders(targetHost.trim(), resolveBackupTargetDir(process.env, backupDir)) : {}),
  });

  console.log(
    targetHost
      ? "backup verification passed"
      : "backup verification passed for the local files; BACKUP_TARGET_HOST is not set, so there is no copy on another host",
  );
}

function remoteReaders(targetHost: string, targetDir: string): RemoteBackupReaders {
  const remotePath = (fileName: string) => path.posix.join(targetDir, fileName);

  return {
    remoteReadTextFile(fileName) {
      return runRemote(targetHost, `cat ${shellQuote(remotePath(fileName))}`);
    },
    async remoteFileExists(fileName) {
      try {
        await runRemote(
          targetHost,
          `test -f ${shellQuote(remotePath(fileName))} && printf ok`,
        );
        return true;
      } catch (_err: unknown) {
        return false;
      }
    },
    remoteSha256File(fileName) {
      return runRemote(
        targetHost,
        `if command -v sha256sum >/dev/null 2>&1; then sha256sum ${shellQuote(remotePath(fileName))} | awk '{print $1}'; else shasum -a 256 ${shellQuote(remotePath(fileName))} | awk '{print $1}'; fi`,
      );
    },
  };
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(`${name} is required`);
  }

  return value;
}
