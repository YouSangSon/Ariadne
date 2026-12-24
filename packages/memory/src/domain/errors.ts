export type CallerErrorReason = "invalid" | "forbidden" | "not_found" | "conflict" | "rate_limited";

/** The caller can correct the call. Clients see the message, so it must not hold stored text or driver detail. */
export class CallerError extends Error {
  constructor(message: string, readonly reason: CallerErrorReason = "invalid") {
    super(message);
    this.name = "CallerError";
  }
}
