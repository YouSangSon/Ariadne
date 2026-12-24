import type { ToolCaller } from "../ports/tool-runtime.js";

export class UserScopeRequiredError extends Error {
  constructor() {
    super("userScopeId is required: pass it, or set DEVELOPER_MEMORY_USER_ID on a server that only one person uses");
    this.name = "UserScopeRequiredError";
  }
}

export class UserScopeForbiddenError extends Error {
  constructor() {
    super("userScopeId belongs to another user");
    this.name = "UserScopeForbiddenError";
  }
}

export function mayUseScope(
  caller: ToolCaller | undefined,
  scope: { scopeType: string; scopeId: string },
): boolean {
  return scope.scopeType !== "user" || !caller?.ownUserScopeOnly || scope.scopeId === caller.userScopeId;
}

/** For queries: the only user scope whose rows the caller may see, or undefined when it may see all. */
export function onlyUserScopeId(caller: ToolCaller | undefined): string | undefined {
  // No stored scope id is blank, so a caller without a scope of its own matches no user row.
  return caller?.ownUserScopeOnly ? caller.userScopeId ?? "" : undefined;
}
