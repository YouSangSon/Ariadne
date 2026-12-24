import { currentFile } from "./impact-sources.js";

export function changedFileContentHash(repoRoot: string, filePath: string): string {
  const { hash, unreadable } = currentFile(repoRoot, filePath);
  return hash ?? unreadable ?? 'missing';
}