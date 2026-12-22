/**
 * Tests for the URL guardrails and the up/down rule in src/checks.ts.
 * Run with `npm test` (Node's built-in test runner; needs Node 22.18 or newer
 * to run TypeScript directly).
 *
 * src/server.ts is not covered here: it needs the Durable Object runtime.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import {
  CHECK_TIMEOUT_MS,
  isUp,
  mentionedSites,
  parseCheckUrl,
  runCheck,
  siteOf
} from "../src/checks.ts";

/** Asserts the input is accepted and returns the normalized URL string. */
function accepted(input: string): string {
  const result = parseCheckUrl(input);
  assert.ok(result instanceof URL, `expected "${input}" to be accepted`);
  return result.toString();
}

/** Asserts the input is rejected and returns the error message. */
function rejected(input: string): string {
  const result = parseCheckUrl(input);
  assert.equal(typeof result, "string", `expected "${input}" to be rejected`);
  return result as string;
}

describe("parseCheckUrl", () => {
  it("adds https to a bare hostname", () => {
    assert.equal(accepted("example.com"), "https://example.com/");
    assert.equal(accepted("  example.com  "), "https://example.com/");
  });

  it("treats host:port as a host, not a scheme", () => {
    assert.equal(accepted("example.com:81"), "https://example.com:81/");
  });

  it("keeps the path and query but drops the fragment", () => {
    assert.equal(
      accepted("https://example.com/path?q=1#top"),
      "https://example.com/path?q=1"
    );
  });

  it("converts international domains to punycode", () => {
    assert.equal(accepted("https://bücher.de"), "https://xn--bcher-kva.de/");
  });

  it("accepts public IP addresses", () => {
    assert.equal(accepted("http://8.8.8.8"), "http://8.8.8.8/");
  });

  it("rejects schemes other than http and https", () => {
    assert.match(rejected("ftp://example.com"), /Only http and https/);
    assert.match(rejected("javascript:alert(1)"), /Only http and https/);
  });

  it("rejects credentials in the URL", () => {
    assert.match(rejected("https://user:pw@example.com"), /username/);
  });

  it("rejects text that is not a URL", () => {
    assert.match(rejected("not a url"), /not a valid URL/);
  });

  for (const input of [
    "http://localhost:8080",
    "http://LOCALHOST/",
    "http://localhost./",
    "http://app.localhost",
    "http://printer.local",
    "http://db.internal",
    "http://127.0.0.1",
    "http://10.1.2.3",
    "http://172.16.0.1",
    "http://192.168.1.1",
    "http://100.64.0.1",
    "http://0.0.0.0",
    "http://169.254.169.254/latest/meta-data", // cloud metadata address
    // Other ways to write 127.0.0.1; the URL parser normalizes them
    "http://2130706433/",
    "http://0177.0.0.1/",
    "http://0x7f.1/",
    "http://127.1/",
    // IPv6: loopback, unique-local, link-local, IPv4 written as IPv6
    "http://[::1]/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:10.0.0.1]/"
  ]) {
    it(`rejects private address ${input}`, () => {
      assert.match(rejected(input), /private or local address/);
    });
  }

  it("does not treat public addresses that look similar as private", () => {
    accepted("http://172.32.0.1"); // just outside 172.16.0.0/12
    accepted("http://100.128.0.1"); // just outside 100.64.0.0/10
    accepted("https://local.example.com"); // .local only as a suffix
  });
});

describe("mentionedSites", () => {
  const sites = (text: string) => [...mentionedSites(text)].sort();

  it("finds bare hosts and full URLs", () => {
    assert.deepEqual(
      sites(
        "Watch example.com and https://api.test.dev/health every 10 minutes"
      ),
      ["api.test.dev", "example.com"]
    );
  });

  it("ignores case, surrounding punctuation and www.", () => {
    assert.deepEqual(sites("Is (WWW.Example.com)?"), ["example.com"]);
    assert.deepEqual(sites('stop "example.com",'), ["example.com"]);
  });

  it("finds hosts with a port", () => {
    assert.deepEqual(sites("check example.com:8080 please"), ["example.com"]);
  });

  it("matches international domains however they are written", () => {
    assert.deepEqual(sites("monitor bücher.de"), ["xn--bcher-kva.de"]);
  });

  it("finds nothing in text without a site", () => {
    assert.deepEqual(sites("are you monitoring any sites?"), []);
    assert.deepEqual(sites("stop it. now!"), []);
  });

  it("skips private addresses, which can't be monitored anyway", () => {
    assert.deepEqual(sites("check localhost:3000 and 192.168.1.1"), []);
  });

  it("compares with siteOf, which also drops www.", () => {
    const url = parseCheckUrl("https://www.example.com/") as URL;
    assert.equal(siteOf(url), "example.com");
    assert.ok(mentionedSites("example.com").has(siteOf(url)));
  });
});

describe("isUp", () => {
  it("counts 2xx and 3xx as up by default", () => {
    for (const status of [200, 204, 301, 302, 304, 399]) {
      assert.equal(isUp(status), true, `${status}`);
    }
  });

  it("counts 1xx, 4xx and 5xx as down by default", () => {
    for (const status of [100, 199, 400, 401, 404, 429, 500, 503]) {
      assert.equal(isUp(status), false, `${status}`);
    }
  });

  it("uses only the expected codes when a monitor lists them", () => {
    assert.equal(isUp(401, [401]), true);
    assert.equal(isUp(200, [401]), false);
    assert.equal(isUp(403, [401, 403]), true);
  });

  it("falls back to the default when the list is empty", () => {
    assert.equal(isUp(200, []), true);
    assert.equal(isUp(401, []), false);
  });
});

describe("runCheck", () => {
  // A local server: /<code> answers with that status, /hang never answers
  let server: Server;
  let base: string;

  before(async () => {
    server = createServer((request, response) => {
      if (request.url === "/hang") return;
      if (request.url === "/redirect") {
        response.writeHead(302, { location: "/200" });
        response.end();
        return;
      }
      response.writeHead(Number(request.url?.slice(1)) || 200);
      response.end("body");
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections(); // ends the request left open by /hang
    server.close();
  });

  it("reports a 200 as up with a response time", async () => {
    const result = await runCheck(new URL(`${base}/200`));
    assert.equal(result.up, true);
    assert.equal(result.status, 200);
    assert.equal(result.error, null);
    assert.equal(typeof result.responseMs, "number");
  });

  it("follows redirects and reports the final status", async () => {
    const result = await runCheck(new URL(`${base}/redirect`));
    assert.equal(result.status, 200);
    assert.equal(result.up, true);
  });

  it("reports a 503 as down", async () => {
    const result = await runCheck(new URL(`${base}/503`));
    assert.equal(result.up, false);
    assert.equal(result.status, 503);
    assert.equal(result.error, null);
  });

  it("uses the expected codes", async () => {
    const result = await runCheck(new URL(`${base}/401`), [401]);
    assert.equal(result.up, true);
    assert.equal(result.status, 401);
  });

  it("reports a failed request as down with an error, without throwing", async () => {
    // .invalid is a reserved domain that never resolves
    const result = await runCheck(new URL("https://no-such-host.invalid/"));
    assert.equal(result.up, false);
    assert.equal(result.status, null);
    assert.match(result.error ?? "", /^Request failed/);
  });

  it(
    `gives up after ${CHECK_TIMEOUT_MS / 1000} seconds`,
    { timeout: CHECK_TIMEOUT_MS + 5_000 },
    async () => {
      const result = await runCheck(new URL(`${base}/hang`));
      assert.equal(result.up, false);
      assert.equal(result.status, null);
      assert.equal(
        result.error,
        `No response within ${CHECK_TIMEOUT_MS / 1000} seconds.`
      );
    }
  );
});
