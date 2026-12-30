import { realpathSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Whether Node started this module, or the file at `facade` (relative, without extension) that only re-exports it.
 * Node resolves symbolic links in import.meta.url but not in argv, so a plain comparison would start nothing, and
 * report success, in a deployment such as `current -> release-2`.
 */
export function isEntryPoint(moduleUrl: string, facade?: string): boolean {
  const started = process.argv[1];
  if (!started) return false;
  const files = [fileURLToPath(moduleUrl)];
  const extension = extname(files[0]!);
  if (facade) files.push(fileURLToPath(new URL(facade + extension, moduleUrl)));
  // Node also starts `backup-verify.js` for `node backup-verify`. `node --eval` puts its first argument here.
  return [started, started + extension].some((file) => {
    try {
      return files.includes(realpathSync(file));
    } catch {
      return false;
    }
  });
}
