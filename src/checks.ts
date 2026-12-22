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
  // A scheme is letters then ":"; "example.com:81" is a host and port instead
  const withScheme = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(trimmed)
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
  // The fragment is never sent to the server, and keeping it would let
  // /page and /page#top become two different monitors
  url.hash = "";
  return url;
}

/**
 * The sites named in some text, e.g. a user's message. Used to make sure the
 * model only starts or stops monitoring a site the user actually mentioned.
 * Each word is read the way parseCheckUrl reads input, so "Example.com?",
 * "https://www.example.com/health" and "bücher.de" are all found.
 */
export function mentionedSites(text: string): Set<string> {
  const sites = new Set<string>();
  for (const word of text.split(/\s+/)) {
    // Drop punctuation around the word: "(example.com)," -> "example.com"
    const trimmed = word.replace(/^[("'<]+|[.,;:!?)"'>]+$/g, "");
    if (!trimmed.includes(".")) continue; // "hello" is not a site
    const url = parseCheckUrl(trimmed);
    if (typeof url !== "string") sites.add(siteOf(url));
  }
  return sites;
}

/** A URL's site, for comparing: lowercase host without "www.". */
export function siteOf(url: URL): string {
  return url.hostname.replace(/^www\./, "");
}

/**
 * Workers blocks private addresses itself, but answers with a bare 403.
 * Reject the obvious ones first so the user gets a clear reason.
 */
function isPrivateHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, ""); // "localhost." is the same host as "localhost"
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
    // ::ffff: is an IPv4 address written as IPv6, e.g. [::ffff:127.0.0.1]
    return (
      host === "::1" ||
      host === "::" ||
      host.startsWith("::ffff:") ||
      /^(f[cd]|fe[89ab])/.test(host)
    );
  }
  return false;
}

/**
 * Default rule: 2xx and 3xx are up, anything else is down. A 4xx is a client
 * error in HTTP terms, but the monitor sends the same request every time, so a
 * 4xx usually means a route was removed or something is misconfigured.
 *
 * A monitor can list the codes it expects instead, e.g. [401] for a
 * login-protected API. When the list is given, it alone decides.
 */
export function isUp(status: number, expectedStatuses?: number[]): boolean {
  if (expectedStatuses && expectedStatuses.length > 0) {
    return expectedStatuses.includes(status);
  }
  return status >= 200 && status < 400;
}

export async function runCheck(
  url: URL,
  expectedStatuses?: number[]
): Promise<CheckResult> {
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
      up: isUp(response.status, expectedStatuses),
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
