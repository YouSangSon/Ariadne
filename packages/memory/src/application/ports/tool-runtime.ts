import type { Logger } from "./logger.js";
export type UserScopeInput = { cwd: string; explicitUserScopeId?: string; defaultUserScopeId?: string };

/** Who sent the request that runs a tool. stdio and the CLI have no caller: their process belongs to one person. */
export type ToolCaller = {
  /** False on a server without tokens, which listens on loopback only. */
  authenticated: boolean;
  /** The user scope that the credential proves. A static token names no person and has none. */
  userScopeId?: string;
  /** True when the caller may use no user scope but its own. */
  ownUserScopeOnly: boolean;
};

export type ToolRuntime = {
  logger: Logger;
  caller(): ToolCaller | undefined;
  /** Undefined when nothing tells whose scope the request means. */
  resolveUserScopeId(input: UserScopeInput): string | undefined;
  allowLegacyAnonymous(): boolean;
};
