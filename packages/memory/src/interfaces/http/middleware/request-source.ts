import type { IncomingHttpHeaders } from "node:http";

// A browser sets Host and Origin itself, so a page the user visits cannot pretend to be a local client.
export const LOOPBACK_HOSTNAMES: readonly string[] = [
  "localhost",
  "127.0.0.1",
  "[::1]",
];

export function validateHostHeader(
  hostHeader: string | undefined,
  allowedHostnames: readonly string[],
): string | null {
  if (!hostHeader) {
    return "Missing Host header";
  }

  let hostname: string;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname;
  } catch (_err: unknown) {
    return `Invalid Host header: ${hostHeader}`;
  }

  if (!allowedHostnames.includes(hostname)) {
    return `Invalid Host: ${hostname}`;
  }

  return null;
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    return LOOPBACK_HOSTNAMES.includes(new URL(origin).hostname);
  } catch (_err: unknown) {
    return false;
  }
}

// Where a token protects the route, a page fails without one, and the admin page behind a proxy keeps its public Origin.
export function rejectForeignSource(
  headers: IncomingHttpHeaders,
  options: { allowedHostnames?: readonly string[]; tokenRequired: boolean },
): string | null {
  const hostError =
    options.allowedHostnames &&
    validateHostHeader(headers.host, options.allowedHostnames);
  if (hostError) return hostError;
  return options.tokenRequired || isAllowedOrigin(headers.origin)
    ? null
    : "Forbidden origin";
}
