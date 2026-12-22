/**
 * Turns stored check results into what an on-call engineer wants to know:
 * uptime, response times, and incidents. No storage here, so it can be tested
 * on its own; the agent loads the rows and passes them in.
 */

/** The longest history window, and how long check results are kept. */
export const HISTORY_MAX_HOURS = 7 * 24;
/** Only the latest incidents are listed, to keep the model's input small. */
export const MAX_INCIDENTS = 10;

export type StoredCheck = {
  checkedAt: number; // epoch milliseconds
  up: boolean;
  status: number | null;
  responseMs: number | null;
  error: string | null;
};

/** Back-to-back failed checks, grouped into one outage. */
export type Incident = {
  start: number; // first failed check
  end: number | null; // first successful check afterwards; null while ongoing
  failedChecks: number;
  reasons: string[]; // distinct, e.g. ["HTTP 503", "No response within 10 seconds."]
};

export type HistorySummary = {
  checks: number;
  firstCheckAt: number | null;
  lastCheckAt: number | null;
  uptimePercent: number | null; // up checks / all checks, two decimals
  // Response times only count checks that got an answer; timeouts and
  // connection errors have no time and show up as incidents instead
  avgResponseMs: number | null;
  worstResponse: { ms: number; at: number } | null;
  currentlyUp: boolean | null; // result of the latest check
  incidentCount: number;
  incidents: Incident[]; // the latest MAX_INCIDENTS, oldest first
};

/** Summarizes checks of one URL. `checks` must be sorted oldest first. */
export function summarizeChecks(checks: StoredCheck[]): HistorySummary {
  let upChecks = 0;
  let totalMs = 0;
  let timedChecks = 0;
  let worstResponse: HistorySummary["worstResponse"] = null;
  const incidents: Incident[] = [];
  let open: Incident | null = null; // the incident in progress, if any

  for (const check of checks) {
    if (check.responseMs !== null) {
      totalMs += check.responseMs;
      timedChecks++;
      if (!worstResponse || check.responseMs > worstResponse.ms) {
        worstResponse = { ms: check.responseMs, at: check.checkedAt };
      }
    }

    if (check.up) {
      upChecks++;
      if (open) {
        open.end = check.checkedAt;
        open = null;
      }
      continue;
    }

    if (!open) {
      open = {
        start: check.checkedAt,
        end: null,
        failedChecks: 0,
        reasons: []
      };
      incidents.push(open); // the array holds a reference, as in Java
    }
    open.failedChecks++;
    const reason =
      check.status !== null
        ? `HTTP ${check.status}`
        : (check.error ?? "Unknown error");
    if (!open.reasons.includes(reason)) open.reasons.push(reason);
  }

  const first = checks.at(0);
  const last = checks.at(-1);
  return {
    checks: checks.length,
    firstCheckAt: first?.checkedAt ?? null,
    lastCheckAt: last?.checkedAt ?? null,
    uptimePercent:
      checks.length > 0
        ? Math.round((upChecks / checks.length) * 10_000) / 100
        : null,
    avgResponseMs: timedChecks > 0 ? Math.round(totalMs / timedChecks) : null,
    worstResponse,
    currentlyUp: last?.up ?? null,
    incidentCount: incidents.length,
    incidents: incidents.slice(-MAX_INCIDENTS)
  };
}
