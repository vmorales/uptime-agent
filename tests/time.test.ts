/**
 * Tests for formatting times in the user's timezone (src/time.ts).
 * Run with `npm test`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { timeFormatter } from "../src/time.ts";

// Tuesday, December 22, 2026, 19:05 UTC
const MOMENT = Date.UTC(2026, 11, 22, 19, 5);

describe("timeFormatter", () => {
  it("formats times in the given timezone", () => {
    const { timeZone, format } = timeFormatter("America/New_York");
    assert.equal(timeZone, "America/New_York");
    assert.equal(format(MOMENT), "Tue, Dec 22, 14:05 EST");
  });

  it("uses a 24-hour clock, including midnight", () => {
    const { format } = timeFormatter("UTC");
    assert.equal(
      format(Date.UTC(2026, 11, 22, 0, 30)),
      "Tue, Dec 22, 00:30 UTC"
    );
  });

  it("shows the date as it is in that timezone", () => {
    // 19:05 UTC is already the next morning in Tokyo
    const { format } = timeFormatter("Asia/Tokyo");
    assert.equal(format(MOMENT), "Wed, Dec 23, 04:05 GMT+9");
  });

  for (const value of ["Not/AZone", "", 42, null, undefined, { zone: "UTC" }]) {
    it(`falls back to UTC for ${JSON.stringify(value) ?? "undefined"}`, () => {
      const { timeZone, format } = timeFormatter(value);
      assert.equal(timeZone, "UTC");
      assert.equal(format(MOMENT), "Tue, Dec 22, 19:05 UTC");
    });
  }
});
