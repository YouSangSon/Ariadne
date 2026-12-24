import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolCaller } from "../../application/ports/tool-runtime.js";

const callers = new AsyncLocalStorage<ToolCaller>();

export function runAsCaller<T>(caller: ToolCaller, run: () => T): T {
  return callers.run(caller, run);
}

export function currentCaller(): ToolCaller | undefined {
  return callers.getStore();
}
