import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ToolCaller } from "../../../application/ports/tool-runtime.js";
import type { BearerToken } from "./bearer-auth.js";

export type RequestOrigin = Pick<ToolCaller, "requestId" | "via" | "address">;

/** Where a request came from. The ID is new for each request; one from the client could imitate another request. */
export function requestOrigin(req: IncomingMessage, res: ServerResponse, via: "http" | "mcp"): RequestOrigin {
  const requestId = randomUUID();
  res.setHeader("x-request-id", requestId);
  return { requestId, via, ...(req.socket?.remoteAddress ? { address: req.socket.remoteAddress } : {}) };
}

export function toolCallerFor(auth: BearerToken | null, origin: RequestOrigin): ToolCaller {
  if (auth?.authType !== "oauth") {
    return {
      ...origin,
      authenticated: auth !== null,
      ownUserScopeOnly: false,
      ...(auth ? { actor: `token:${createHash("sha256").update(auth.token).digest("hex").slice(0, 12)}` } : {}),
    };
  }
  return {
    ...origin,
    authenticated: true,
    ownUserScopeOnly: !auth.scopes?.includes("akasha:admin"),
    ...(auth.issuer && auth.subject
      ? { userScopeId: oauthUserScopeId(auth.issuer, auth.subject), actor: `oauth:${auth.subject}`, issuer: auth.issuer }
      : {}),
  };
}

/** The same person has the same scope in every client of one authorization server. */
function oauthUserScopeId(issuer: string, subject: string): string {
  // The verifier accepts the issuer with and without the final slash.
  const name = issuer.endsWith("/") ? issuer.slice(0, -1) : issuer;
  return `oauth-${createHash("sha256").update(`${name}\n${subject}`).digest("hex").slice(0, 32)}`;
}
