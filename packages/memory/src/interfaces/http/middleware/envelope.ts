import type { ServerResponse } from "node:http";

// Consistent API response envelope. All routes go through sendOk / sendError
// so clients can rely on the same shape: { success: true, data } or
// { success: false, error: { code, message } }.

export type ApiSuccess<T> = {
  success: true;
  data: T;
};

export type ApiFailure = {
  success: false;
  /** A program can rely on the code; the message is for people and may change. */
  error: { code: string; message: string };
};

const CODE_BY_STATUS: Record<number, string> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "payload_too_large",
  429: "rate_limited",
  500: "internal_error",
  503: "unavailable",
};

export type ApiResponse<T> = ApiSuccess<T> | ApiFailure;

export function sendOk<T>(
  res: ServerResponse,
  status: number,
  data: T,
): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ success: true, data } satisfies ApiSuccess<T>));
}

export function sendError(
  res: ServerResponse,
  status: number,
  message: string,
  code = CODE_BY_STATUS[status] ?? "internal_error",
): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      success: false,
      error: { code, message },
    } satisfies ApiFailure),
  );
}
