import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveInsideRoot } from "./security.js";

export function changedFileContentHash(repoRoot: string, filePath: string): string {
  if (!existsSync(path.resolve(repoRoot, filePath))) return 'missing';
  const absolutePath = resolveInsideRoot(repoRoot, filePath);
  const hash = createHash('sha256');
  hash.update(readFileSync(absolutePath));
  return hash.digest('hex');
}