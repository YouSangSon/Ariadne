import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What tests write to the temporary folder goes when the run ends. */
export default function setup() {
  const folder = mkdtempSync(join(tmpdir(), "akasha-tests-"));
  process.env.TMPDIR = folder;
  return () => rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
}
