import { createWorkersAI } from "workers-ai-provider";
import { routeAgentRequest, type Schedule } from "agents";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import {
  convertToModelMessages,
  stepCountIs,
  streamText,
  tool,
  type UIMessage
} from "ai";
import { z } from "zod";
import { withoutDuplicateChunks } from "./workers-ai";
import { parseCheckUrl, runCheck, type CheckResult } from "./checks";
import {
  HISTORY_MAX_HOURS,
  summarizeChecks,
  type HistorySummary
} from "./history";

// Guardrails, so the agent can't be used to flood a site
const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 24 * 60;
const MAX_MONITORS = 5;

type MonitorRow = {
  url: string;
  interval_minutes: number;
  expected_statuses: string | null; // JSON array, e.g. "[401]"
  schedule_id: string | null;
  created_at: number;
};

// Only the most recent messages go to the model. Long histories make Llama redo
// old requests, and they cost more tokens on every reply. Tool calls are
// kept: without them, past answers look like the model answered from memory,
// and it starts doing the same instead of calling tools.
const HISTORY_MESSAGES = 10;

function recentMessages(messages: UIMessage[]): UIMessage[] {
  const recent = messages.slice(-HISTORY_MESSAGES);
  // Start at a user message so the model never sees a reply without its question
  const firstUser = recent.findIndex((message) => message.role === "user");
  return firstUser === -1 ? recent : recent.slice(firstUser);
}

/** Dates as ISO strings, which the model reads more reliably than epoch ms. */
function forModel(result: CheckResult | { error: string }) {
  if ("checkedAt" in result) {
    return { ...result, checkedAt: new Date(result.checkedAt).toISOString() };
  }
  return result;
}

const HOUR_MS = 60 * 60 * 1000;

type CheckRow = {
  checked_at: number;
  up: number; // SQLite has no boolean: 1 or 0
  status: number | null;
  response_ms: number | null;
  error: string | null;
};

/** A history summary with ISO dates, for the model. */
function historyForModel(url: string, hours: number, summary: HistorySummary) {
  const iso = (ms: number) => new Date(ms).toISOString();
  if (summary.checks === 0) {
    return {
      url,
      hours,
      checks: 0,
      note: `No checks of this URL in the last ${hours} hours.`
    };
  }
  const shown = summary.incidents.length;
  return {
    url,
    hours,
    checks: summary.checks,
    // The data may cover less than the window, e.g. if monitoring started later
    dataFrom: iso(summary.firstCheckAt!),
    dataTo: iso(summary.lastCheckAt!),
    uptimePercent: summary.uptimePercent,
    avgResponseMs: summary.avgResponseMs,
    worstResponse: summary.worstResponse && {
      ms: summary.worstResponse.ms,
      at: iso(summary.worstResponse.at)
    },
    currentlyUp: summary.currentlyUp,
    incidentCount: summary.incidentCount,
    incidents: summary.incidents.map((incident) => ({
      start: iso(incident.start),
      end: incident.end === null ? "ongoing" : iso(incident.end),
      failedChecks: incident.failedChecks,
      reasons: incident.reasons
    })),
    ...(summary.incidentCount > shown && {
      note: `Showing the latest ${shown} of ${summary.incidentCount} incidents.`
    })
  };
}

function parseExpected(json: string | null): number[] | undefined {
  return json ? (JSON.parse(json) as number[]) : undefined;
}

export class ChatAgent extends AIChatAgent<Env> {
  maxPersistedMessages = 100;
  chatRecovery = true;

  // Runs each time the agent wakes up. IF NOT EXISTS makes it safe to repeat.
  async onStart() {
    this.sql`create table if not exists checks (
      id integer primary key autoincrement,
      url text not null,
      checked_at integer not null,
      up integer not null,
      status integer,
      response_ms integer,
      error text
    )`;
    this.sql`create index if not exists checks_by_url_time
      on checks (url, checked_at)`;
    this.sql`create table if not exists monitors (
      url text primary key,
      interval_minutes integer not null,
      expected_statuses text,
      schedule_id text,
      created_at integer not null
    )`;
  }

  /** Checks a URL once and stores the result. Used by chat and by schedules. */
  async checkUrl(
    input: string,
    expectedStatuses?: number[]
  ): Promise<CheckResult | { error: string }> {
    const url = parseCheckUrl(input);
    if (typeof url === "string") return { error: url };

    const result = await runCheck(url, expectedStatuses);
    this
      .sql`insert into checks (url, checked_at, up, status, response_ms, error)
      values (${result.url}, ${result.checkedAt}, ${result.up ? 1 : 0},
              ${result.status}, ${result.responseMs}, ${result.error})`;
    // Keep only as much history as getHistory can ask for
    this.sql`delete from checks where url = ${result.url}
      and checked_at < ${result.checkedAt - HISTORY_MAX_HOURS * HOUR_MS}`;
    return result;
  }

  async startMonitoring(
    input: string,
    intervalMinutes: number,
    expectedStatuses?: number[]
  ) {
    const url = parseCheckUrl(input);
    if (typeof url === "string") return { error: url };
    if (
      !Number.isInteger(intervalMinutes) ||
      intervalMinutes < MIN_INTERVAL_MINUTES ||
      intervalMinutes > MAX_INTERVAL_MINUTES
    ) {
      return {
        error: `The interval must be a whole number of minutes from ${MIN_INTERVAL_MINUTES} to ${MAX_INTERVAL_MINUTES}.`
      };
    }
    const expected = expectedStatuses?.length ? expectedStatuses : undefined;
    if (
      expected?.some(
        (code) => !Number.isInteger(code) || code < 100 || code > 599
      )
    ) {
      return { error: "Expected status codes must be from 100 to 599." };
    }

    // Count and reserve the slot with no `await` in between, so two requests
    // can't both pass the limit check.
    const key = url.toString();
    const [existing] = this.sql<MonitorRow>`
      select * from monitors where url = ${key}`;
    if (!existing) {
      const monitors = this.sql<MonitorRow>`select url from monitors`;
      if (monitors.length >= MAX_MONITORS) {
        return {
          error: `You can monitor at most ${MAX_MONITORS} URLs. Stop one first.`,
          monitoring: monitors.map((m) => m.url)
        };
      }
    }
    this.sql`insert into monitors
        (url, interval_minutes, expected_statuses, schedule_id, created_at)
      values (${key}, ${intervalMinutes}, ${expected ? JSON.stringify(expected) : null},
              null, ${Date.now()})
      on conflict (url) do update set
        interval_minutes = excluded.interval_minutes,
        expected_statuses = excluded.expected_statuses`;

    if (existing?.schedule_id) await this.cancelSchedule(existing.schedule_id);
    // The SDK counts in seconds; everything else here counts in minutes
    const schedule = await this.scheduleEvery(
      intervalMinutes * 60,
      "runScheduledCheck",
      key
    );
    this
      .sql`update monitors set schedule_id = ${schedule.id} where url = ${key}`;

    const firstCheck = await this.checkUrl(key, expected);
    return {
      url: key,
      intervalMinutes,
      expectedStatuses: expected ?? "default (2xx and 3xx are up)",
      updated: Boolean(existing),
      firstCheck: forModel(firstCheck)
    };
  }

  /** Called by the scheduler. Its name is passed to scheduleEvery as a string. */
  async runScheduledCheck(url: string, schedule: Schedule<string>) {
    const [monitor] = this.sql<MonitorRow>`
      select * from monitors where url = ${url}`;
    // Clean up a schedule whose monitor was stopped or replaced
    if (!monitor || monitor.schedule_id !== schedule.id) {
      await this.cancelSchedule(schedule.id);
      return;
    }
    await this.checkUrl(url, parseExpected(monitor.expected_statuses));
  }

  /** A monitored URL's expected codes, so a manual check uses the same rule. */
  expectedStatusesFor(input: string): number[] | undefined {
    const url = parseCheckUrl(input);
    if (typeof url === "string") return undefined;
    const [monitor] = this.sql<MonitorRow>`
      select expected_statuses from monitors where url = ${url.toString()}`;
    return parseExpected(monitor?.expected_statuses ?? null);
  }

  async stopMonitoring(input: string) {
    const url = parseCheckUrl(input);
    const key = typeof url === "string" ? input.trim() : url.toString();
    const [monitor] = this.sql<MonitorRow>`
      select * from monitors where url = ${key}`;
    if (!monitor) {
      // The model may write the URL differently (www., http), so show it the
      // exact URLs to retry with
      const monitors = this.sql<MonitorRow>`select url from monitors`;
      return {
        error: `${key} is not being monitored.`,
        monitoring: monitors.map((m) => m.url)
      };
    }
    this.sql`delete from monitors where url = ${key}`;
    if (monitor.schedule_id) await this.cancelSchedule(monitor.schedule_id);
    return { stopped: key, note: "Past check results are kept." };
  }

  listMonitors() {
    const rows = this.sql<
      MonitorRow & {
        last_checked_at: number | null;
        last_up: number | null;
        last_status: number | null;
        last_error: string | null;
      }
    >`
      select m.*, c.checked_at as last_checked_at, c.up as last_up,
             c.status as last_status, c.error as last_error
      from monitors m
      left join checks c on c.id = (
        select id from checks where url = m.url
        order by checked_at desc limit 1)
      order by m.created_at`;
    return rows.map((row) => ({
      url: row.url,
      intervalMinutes: row.interval_minutes,
      expectedStatuses: parseExpected(row.expected_statuses) ?? "default",
      lastCheck:
        row.last_checked_at === null
          ? null
          : {
              at: new Date(row.last_checked_at).toISOString(),
              up: row.last_up === 1,
              status: row.last_status,
              error: row.last_error
            }
    }));
  }

  /** Summarizes one URL's checks, or every monitored URL's when none is given. */
  getHistory(input: string | undefined, requestedHours: number) {
    if (!Number.isInteger(requestedHours) || requestedHours < 1) {
      return {
        error: "The window must be a whole number of hours, at least 1."
      };
    }
    // Asking for more than is kept gets everything that is kept, with a note,
    // so the model doesn't have to retry (Scout tends to write retries as text)
    const hours = Math.min(requestedHours, HISTORY_MAX_HOURS);
    const capped = requestedHours > hours;
    let urls: string[];
    if (input?.trim()) {
      const url = parseCheckUrl(input);
      if (typeof url === "string") return { error: url };
      urls = [url.toString()];
    } else {
      urls = this
        .sql<MonitorRow>`select url from monitors order by created_at`.map(
        (monitor) => monitor.url
      );
      if (urls.length === 0) return { error: "No URLs are being monitored." };
    }

    const since = Date.now() - hours * HOUR_MS;
    return urls.map((url) => {
      const rows = this.sql<CheckRow>`
        select checked_at, up, status, response_ms, error from checks
        where url = ${url} and checked_at >= ${since}
        order by checked_at`;
      const summary = summarizeChecks(
        rows.map((row) => ({
          checkedAt: row.checked_at,
          up: row.up === 1,
          status: row.status,
          responseMs: row.response_ms,
          error: row.error
        }))
      );
      const result = historyForModel(url, hours, summary);
      return capped
        ? {
            ...result,
            limit: `Check results are kept for ${HISTORY_MAX_HOURS / 24} days, so this covers the last ${hours} hours, not ${requestedHours}.`
          }
        : result;
    });
  }

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const workersai = createWorkersAI({
      binding: withoutDuplicateChunks(this.env.AI)
    });

    // Llama sometimes repeats the same tool call several times in one reply.
    // Run each distinct call once and hand back the first result for repeats.
    const callsThisReply = new Map<string, Promise<unknown>>();
    const once = <T>(name: string, input: unknown, run: () => Promise<T>) => {
      const key = `${name} ${JSON.stringify(input)}`;
      if (!callsThisReply.has(key)) callsThisReply.set(key, run());
      return callsThisReply.get(key) as Promise<T>;
    };

    const result = streamText({
      model: workersai("@cf/meta/llama-4-scout-17b-16e-instruct", {
        sessionAffinity: this.sessionAffinity
      }),
      // Workers AI stops at 256 output tokens by default, which truncates replies
      maxOutputTokens: 1024,
      system: `You are Uptime Agent, a concise assistant for engineers who want to know whether their services are up. You can check a URL right now, monitor up to ${MAX_MONITORS} URLs on a schedule (every ${MIN_INTERVAL_MINUTES} minutes at most often), stop monitoring, list monitors, and look up the user's timezone.

Act only on the user's latest message: earlier requests in the conversation have already been handled. Call each tool at most once per URL, then answer. If the user asks for an interval below ${MIN_INTERVAL_MINUTES} minutes, tell them the minimum and ask what they want instead of picking an interval yourself.

Never invent a status, response time or incident: only report what a tool returned. A URL is up when it answers with a 2xx or 3xx status, unless its monitor lists expected status codes. Always give the status code. If a tool returns an error, explain it plainly. Only use a tool when the request needs it.`,
      messages: await convertToModelMessages(recentMessages(this.messages)),
      tools: {
        checkUrl: tool({
          description:
            "Check right now whether a website or HTTP endpoint is up. Returns status code, response time and any error.",
          inputSchema: z.object({
            url: z
              .string()
              .describe("The URL to check, e.g. https://example.com")
          }),
          execute: async ({ url }) =>
            forModel(
              await once("checkUrl", url.trim(), () =>
                this.checkUrl(url, this.expectedStatusesFor(url))
              )
            )
        }),

        startMonitoring: tool({
          description: `Start checking a URL on a schedule, or change the interval of one already monitored. Checks it once immediately. Interval: ${MIN_INTERVAL_MINUTES} to ${MAX_INTERVAL_MINUTES} minutes.`,
          inputSchema: z.object({
            url: z.string().describe("The URL to monitor"),
            // coerce: Llama sometimes sends numbers as strings ("10")
            intervalMinutes: z.coerce
              .number()
              .describe("Minutes between checks"),
            // preprocess: Llama sometimes sends "[401]" or "401, 403" as text
            expectedStatuses: z
              .preprocess(
                (value) =>
                  typeof value === "string"
                    ? (value.match(/\d+/g) ?? [])
                    : value,
                z.array(z.coerce.number())
              )
              .nullish()
              .describe(
                "Only if the user says which status codes mean up, e.g. [401] for a login-protected API"
              )
          }),
          execute: (input) =>
            once("startMonitoring", input, () =>
              this.startMonitoring(
                input.url,
                input.intervalMinutes,
                input.expectedStatuses ?? undefined
              )
            )
        }),

        stopMonitoring: tool({
          description: "Stop monitoring a URL. Its past results are kept.",
          inputSchema: z.object({
            url: z.string().describe("The monitored URL to stop")
          }),
          execute: ({ url }) =>
            once("stopMonitoring", url.trim(), () => this.stopMonitoring(url))
        }),

        listMonitors: tool({
          description:
            "List the URLs being monitored, with their interval and latest result.",
          inputSchema: z.object({}),
          execute: async () => {
            const monitors = this.listMonitors();
            return monitors.length > 0
              ? monitors
              : "No URLs are being monitored.";
          }
        }),

        getHistory: tool({
          description: `Summarize past checks: uptime percentage, average and worst response time, and incidents (outages). Use it for any question about what happened before now. Covers up to the last ${HISTORY_MAX_HOURS} hours.`,
          inputSchema: z.object({
            url: z
              .string()
              .nullish()
              .describe(
                "The URL to summarize. Leave out for all monitored URLs"
              ),
            hours: z.coerce
              .number()
              .nullish()
              .describe("How many hours back to look. Default 24")
          }),
          execute: (input) =>
            once("getHistory", input, async () =>
              this.getHistory(input.url ?? undefined, input.hours ?? 24)
            )
        }),

        // Client-side tool: no execute function — the browser handles it
        getUserTimezone: tool({
          description:
            "Get the user's timezone from their browser. Use this when you need to know the user's local time.",
          inputSchema: z.object({})
        })
      },
      // If the last step only repeated earlier calls, forbid tools for the next
      // step so the model answers in text instead of looping. (An empty
      // activeTools list would be simpler, but Workers AI rejects it.)
      prepareStep: ({ steps }) => {
        const last = steps.at(-1);
        if (!last || last.toolCalls.length === 0) return {};
        const callKey = (call: { toolName: string; input: unknown }) =>
          `${call.toolName} ${JSON.stringify(call.input)}`;
        const earlier = new Set(
          steps.slice(0, -1).flatMap((step) => step.toolCalls.map(callKey))
        );
        const onlyRepeats = last.toolCalls.every((call) =>
          earlier.has(callKey(call))
        );
        return onlyRepeats ? { toolChoice: "none" } : {};
      },
      stopWhen: stepCountIs(8),
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse();
  }
}

export default {
  async fetch(request: Request, env: Env) {
    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
