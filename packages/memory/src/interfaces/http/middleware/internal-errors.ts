import type { ToolRegistry } from "../../../application/contracts/tools.js";
import { CallerError, clientMessage } from "../../../domain/errors.js";
import type { Logger } from "../../../infrastructure/observability/logger.js";

/** All connections stayed in use for as long as a call may wait. pg-pool gives this error no code. */
export function asBusyError(error: unknown): unknown {
  return error instanceof Error && error.message === "timeout exceeded when trying to connect"
    ? new CallerError("the server is busy; try again", "busy", { cause: error })
    : error;
}

/** The MCP SDK sends any error message to the client, so only messages written for the caller may pass. */
export function hideInternalErrors(registry: ToolRegistry, logger: Logger): ToolRegistry {
  return Object.fromEntries(
    Object.entries(registry).map(([tool, handler]) => [
      tool,
      async (input: unknown): Promise<unknown> => {
        try {
          return await (handler as (input: unknown) => Promise<unknown>)(input);
        } catch (error: unknown) {
          if (error instanceof CallerError) throw error;
          logger.error({ event: "mcp_http.tool_error", tool, err: error }, "MCP tool failed");
          throw new Error(clientMessage(asBusyError(error)));
        }
      },
    ]),
  ) as unknown as ToolRegistry;
}
