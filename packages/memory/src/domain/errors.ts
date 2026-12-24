export type CallerErrorReason = "invalid" | "forbidden" | "not_found" | "conflict" | "rate_limited" | "busy";

/** The caller can correct or repeat the call. Clients see the message, so it must not hold stored text or driver detail. */
export class CallerError extends Error {
  constructor(message: string, readonly reason: CallerErrorReason = "invalid", options?: ErrorOptions) {
    super(message, options);
    this.name = "CallerError";
  }
}

/** Stands for an error whose own message only the server log may hold. */
export const INTERNAL_ERROR = "internal server error";

/** What an answer or a stored record that clients can read says about an error. The rest belongs in the server log. */
export function clientMessage(error: unknown): string {
  return error instanceof CallerError ? error.message : INTERNAL_ERROR;
}
