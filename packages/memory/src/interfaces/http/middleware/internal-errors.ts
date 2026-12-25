import type { ToolRegistry } from "../../../application/contracts/tools.js";
import { CallerError, clientMessage } from "../../../domain/errors.js";
import type { Logger } from "../../../infrastructure/observability/logger.js";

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
          throw new Error(clientMessage(error));
        }
      },
    ]),
  ) as unknown as ToolRegistry;
}
