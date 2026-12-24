import type { ToolRuntime } from "../../application/ports/tool-runtime.js";
import { currentCaller } from "../../infrastructure/identity/tool-caller.js";
import { resolveUserScopeId } from "../../infrastructure/identity/user-scope.js";
import { rootLogger } from "../../infrastructure/observability/logger.js";
export const toolRuntime: ToolRuntime = {
  logger: rootLogger,
  caller: currentCaller,
  resolveUserScopeId: (input) => resolveUserScopeId({ ...input, caller: currentCaller() }),
  allowLegacyAnonymous: () => process.env.LEGACY_ANONYMOUS_SEARCH === "true",
};
