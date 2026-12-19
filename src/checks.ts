/**
 * One HTTP check: request a URL and report whether it is up.
 * No storage here, so the chat tool and scheduled checks (Step 3) can share it.
 */

export const CHECK_TIMEOUT_MS = 10_000;

export type CheckResult = {
  url: string;
  checkedAt: number; // epoch milliseconds
  up: boolean;
  status: number | null; // null when no response arrived
  responseMs: number | null; // time until response headers arrived
  error: string | null;
};

/**
 * Parses user input into a URL we are willing to check, or returns an error
 * message. A bare hostname like "example.com" is treated as https.
 */
export function parseCheckUrl(input: string): URL | string {
  const trimmed = input.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return `"${input}" is not a valid URL.`;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return `Only http and https URLs can be checked, not ${url.protocol}`;
  }
  if (url.username || url.password) {
    return "URLs with a username or password are not allowed.";
  }
  if (isPrivateHost(url.hostname)) {
    return `${url.hostname} is a private or local address and cannot be checked.`;
  }
  return url;
}

/**
 * Workers blocks private addresses itself, but answers with a bare 403.
 * Reject the obvious ones first so the user gets a clear reason.
 */
function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal")) return true;

  const ipv4 = host.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (host.includes(":")) {
    // IPv6: loopback, unspecified, unique-local (fc00::/7), link-local (fe80::/10)
    return host === "::1" || host === "::" || /^(f[cd]|fe[89ab])/.test(host);
  }
  return false;
}

/**
 * Default rule: 2xx and 3xx are up, anything else is down. A 4xx is a client
 * error in HTTP terms, but the monitor sends the same request every time, so a
 * 4xx usually means a route was removed or something is misconfigured.
 * Monitors that expect e.g. a 401 will be able to say so (Step 3).
 */
export function isUp(status: number): boolean {
  return status >= 200 && status < 400;
}

export async function runCheck(url: URL): Promise<CheckResult> {
  const checkedAt = Date.now();
  const start = performance.now();
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      headers: { "user-agent": "UptimeAgent/1.0 (uptime check)" },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
    });
    const responseMs = Math.round(performance.now() - start);
    // We only need the status; release the connection without reading the body
    await response.body?.cancel();
    return {
      url: url.toString(),
      checkedAt,
      up: isUp(response.status),
      status: response.status,
      responseMs,
      error: null
    };
  } catch (error) {
    return {
      url: url.toString(),
      checkedAt,
      up: false,
      status: null,
      responseMs: null,
      error: describeFetchError(error)
    };
  }
}

function describeFetchError(error: unknown): string {
  if (error instanceof Error && error.name === "TimeoutError") {
    return `No response within ${CHECK_TIMEOUT_MS / 1000} seconds.`;
  }
  const message = error instanceof Error ? error.message : String(error);
  return `Request failed: ${message}`;
}
