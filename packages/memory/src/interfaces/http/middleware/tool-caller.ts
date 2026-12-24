import { createHash } from "node:crypto";
import type { ToolCaller } from "../../../application/ports/tool-runtime.js";
import type { BearerToken } from "./bearer-auth.js";

export function toolCallerFor(auth: BearerToken | null): ToolCaller {
  if (auth?.authType !== "oauth") {
    return { authenticated: auth !== null, ownUserScopeOnly: false };
  }
  return {
    authenticated: true,
    ownUserScopeOnly: !auth.scopes?.includes("akasha:admin"),
    ...(auth.issuer && auth.subject
      ? { userScopeId: oauthUserScopeId(auth.issuer, auth.subject) }
      : {}),
  };
}

/** The same person has the same scope in every client of one authorization server. */
function oauthUserScopeId(issuer: string, subject: string): string {
  // The verifier accepts the issuer with and without the final slash.
  const name = issuer.endsWith("/") ? issuer.slice(0, -1) : issuer;
  return `oauth-${createHash("sha256").update(`${name}\n${subject}`).digest("hex").slice(0, 32)}`;
}
