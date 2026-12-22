/**
 * Times for the model, already in the user's timezone. Llama is unreliable at
 * converting UTC itself, so the agent formats every time before the model sees
 * it, and the browser sends its timezone with each message.
 */

export type FormatTime = (ms: number) => string;

/**
 * A formatter for the given IANA timezone, e.g. "America/New_York". Anything
 * that isn't a known timezone falls back to UTC, since the value comes from
 * the browser.
 */
export function timeFormatter(timeZone: unknown): {
  timeZone: string;
  format: FormatTime;
} {
  const zone =
    typeof timeZone === "string" && isTimeZone(timeZone) ? timeZone : "UTC";
  // e.g. "Tue, Dec 22, 14:05 EST"
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short"
  });
  return { timeZone: zone, format: (ms) => formatter.format(ms) };
}

function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false; // Intl throws a RangeError for unknown timezones
  }
}
