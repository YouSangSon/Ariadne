import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, it } from "vitest";

const execFileAsync = promisify(execFile);

// runtime/go replays contracts/memory/*-node-v1; this keeps those goldens equal to what Node produces today.
describe("Node contract goldens", () => {
  for (const name of ["auth", "oauth", "http", "mcp"]) {
    it(`${name} goldens match contracts/memory/${name}-node-v1`, async () => {
      await execFileAsync("node_modules/.bin/tsx", [`scripts/${name}-contract-goldens.ts`, "--check"]);
    }, 120_000);
  }
});
