/**
 * Tests for the history summary in src/history.ts. Run with `npm test`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_INCIDENTS,
  summarizeChecks,
  type StoredCheck
} from "../src/history.ts";

const MINUTE = 60_000;

/** Builds checks five minutes apart from a compact description. */
function checks(...specs: Array<number | string>): StoredCheck[] {
  // A number is a status code; a string is an error with no response
  return specs.map((spec, i) => {
    const checkedAt = i * 5 * MINUTE;
    if (typeof spec === "string") {
      return {
        checkedAt,
        up: false,
        status: null,
        responseMs: null,
        error: spec
      };
    }
    const up = spec >= 200 && spec < 400;
    return { checkedAt, up, status: spec, responseMs: 100 + i, error: null };
  });
}

describe("summarizeChecks", () => {
  it("returns empty values when there are no checks", () => {
    const summary = summarizeChecks([]);
    assert.equal(summary.checks, 0);
    assert.equal(summary.firstCheckAt, null);
    assert.equal(summary.lastCheckAt, null);
    assert.equal(summary.uptimePercent, null);
    assert.equal(summary.avgResponseMs, null);
    assert.equal(summary.worstResponse, null);
    assert.equal(summary.currentlyUp, null);
    assert.equal(summary.incidentCount, 0);
    assert.deepEqual(summary.incidents, []);
  });

  it("reports 100% uptime and no incidents when every check is up", () => {
    const summary = summarizeChecks(checks(200, 200, 301));
    assert.equal(summary.checks, 3);
    assert.equal(summary.uptimePercent, 100);
    assert.equal(summary.currentlyUp, true);
    assert.equal(summary.incidentCount, 0);
  });

  it("reports the time range the data covers", () => {
    const summary = summarizeChecks(checks(200, 200, 200));
    assert.equal(summary.firstCheckAt, 0);
    assert.equal(summary.lastCheckAt, 10 * MINUTE);
  });

  it("rounds uptime to two decimals", () => {
    // 2 of 3 up = 66.666...%
    assert.equal(summarizeChecks(checks(200, 503, 200)).uptimePercent, 66.67);
  });

  it("averages response times and finds the worst", () => {
    // checks() gives response times 100, 101, 102
    const summary = summarizeChecks(checks(200, 200, 200));
    assert.equal(summary.avgResponseMs, 101);
    assert.deepEqual(summary.worstResponse, { ms: 102, at: 10 * MINUTE });
  });

  it("leaves checks with no response out of response times", () => {
    const summary = summarizeChecks(checks(200, "timeout", 200));
    assert.equal(summary.avgResponseMs, 101); // (100 + 102) / 2
    assert.equal(summary.worstResponse?.ms, 102);
  });

  it("has no response time when no check got a response", () => {
    const summary = summarizeChecks(checks("timeout", "timeout"));
    assert.equal(summary.avgResponseMs, null);
    assert.equal(summary.worstResponse, null);
    assert.equal(summary.uptimePercent, 0);
  });

  it("groups back-to-back failures into one incident that ends at recovery", () => {
    const summary = summarizeChecks(checks(200, 503, 503, 503, 200));
    assert.equal(summary.incidentCount, 1);
    assert.deepEqual(summary.incidents[0], {
      start: 5 * MINUTE,
      end: 20 * MINUTE, // the first successful check afterwards
      failedChecks: 3,
      reasons: ["HTTP 503"]
    });
  });

  it("marks an incident still in progress as ongoing", () => {
    const summary = summarizeChecks(checks(200, 200, 500, 500));
    assert.equal(summary.currentlyUp, false);
    assert.equal(summary.incidents[0].end, null);
    assert.equal(summary.incidents[0].failedChecks, 2);
  });

  it("starts an incident at the first check when the window begins down", () => {
    const summary = summarizeChecks(checks(503, 200));
    assert.equal(summary.incidents[0].start, 0);
    assert.equal(summary.incidents[0].end, 5 * MINUTE);
  });

  it("separates failures with a successful check between them", () => {
    const summary = summarizeChecks(checks(503, 200, 404, 200));
    assert.equal(summary.incidentCount, 2);
    assert.deepEqual(
      summary.incidents.map((incident) => incident.reasons),
      [["HTTP 503"], ["HTTP 404"]]
    );
  });

  it("lists each reason once, in the order it first appeared", () => {
    const summary = summarizeChecks(
      checks(503, "No response within 10 seconds.", 503, 502)
    );
    assert.equal(summary.incidentCount, 1);
    assert.deepEqual(summary.incidents[0].reasons, [
      "HTTP 503",
      "No response within 10 seconds.",
      "HTTP 502"
    ]);
  });

  it(`lists only the latest ${MAX_INCIDENTS} incidents but counts them all`, () => {
    // 15 incidents: down, up, down, up, ...
    const specs = Array.from({ length: 15 }, () => [500, 200]).flat();
    const summary = summarizeChecks(checks(...specs));
    assert.equal(summary.incidentCount, 15);
    assert.equal(summary.incidents.length, MAX_INCIDENTS);
    // The oldest five are dropped: incident 6 started at check 10
    assert.equal(summary.incidents[0].start, 10 * 5 * MINUTE);
    assert.equal(summary.incidents.at(-1)?.start, 28 * 5 * MINUTE);
  });

  it("uses the stored up flag, so expected codes like 401 count as up", () => {
    const summary = summarizeChecks([
      { checkedAt: 0, up: true, status: 401, responseMs: 50, error: null }
    ]);
    assert.equal(summary.uptimePercent, 100);
    assert.equal(summary.incidentCount, 0);
  });
});
