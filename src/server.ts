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
import {
  mentionedSites,
  parseCheckUrl,
  runCheck,
  siteOf,
  type CheckResult
} from "./checks";
import {
  HISTORY_MAX_HOURS,
  summarizeChecks,
  type HistorySummary
} from "./history";
import { timeFormatter, type FormatTime } from "./time";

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

/** The text the user typed in these messages. */
function userText(messages: UIMessage[]): string {
  return messages
    .filter((message) => message.role === "user")
    .flatMap((message) => message.parts)
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

/**
 * An error for the model when the user never named this URL's site in `text`,
 * so a guess (Scout sometimes stops or starts example.com on its own) changes
 * nothing. Invalid URLs pass, so the tool itself can explain what is wrong.
 */
function notMentioned(input: string, text: string): { error: string } | null {
  const url = parseCheckUrl(input);
  if (typeof url === "string" || mentionedSites(text).has(siteOf(url))) {
    return null;
  }
  return {
    error: `The user did not mention ${url.hostname} in their latest messages, so nothing was changed. Ask them which URL they mean.`
  };
}

function recentMessages(messages: UIMessage[]): UIMessage[] {
  const recent = messages.slice(-HISTORY_MESSAGES);
  // Start at a user message so the model never sees a reply without its question
  const firstUser = recent.findIndex((message) => message.role === "user");
  return firstUser === -1 ? recent : recent.slice(firstUser);
}

/** A check result with its time in the user's timezone, for the model. */
function forModel(result: CheckResult | { error: string }, format: FormatTime) {
  if ("checkedAt" in result) {
    return { ...result, checkedAt: format(result.checkedAt) };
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

/** A history summary with times in the user's timezone, for the model. */
function historyForModel(
  url: string,
  hours: number,
  summary: HistorySummary,
  format: FormatTime
) {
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
    dataFrom: format(summary.firstCheckAt!),
    dataTo: format(summary.lastCheckAt!),
    uptimePercent: summary.uptimePercent,
    avgResponseMs: summary.avgResponseMs,
    worstResponse: summary.worstResponse && {
      ms: summary.worstResponse.ms,
      at: format(summary.worstResponse.at)
    },
    currentlyUp: summary.currentlyUp,
    incidentCount: summary.incidentCount,
    incidents: summary.incidents.map((incident) => ({
      start: format(incident.start),
      end: incident.end === null ? "ongoing" : format(incident.end),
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
    expectedStatuses: number[] | undefined,
    format: FormatTime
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
      firstCheck: forModel(firstCheck, format)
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

  listMonitors(format: FormatTime) {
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
              at: format(row.last_checked_at),
              up: row.last_up === 1,
              status: row.last_status,
              error: row.last_error
            }
    }));
  }

  /** Summarizes one URL's checks, or every monitored URL's when none is given. */
  getHistory(
    input: string | undefined,
    requestedHours: number,
    format: FormatTime
  ) {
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
      const result = historyForModel(url, hours, summary, format);
      return capped
        ? {
            ...result,
            limit: `Check results are kept for ${HISTORY_MAX_HOURS / 24} days, so this covers the last ${hours} hours, not ${requestedHours}.`
          }
        : result;
    });
  }

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    // The browser sends its timezone with every message (see app.tsx)
    const { timeZone, format } = timeFormatter(options?.body?.timezone);

    // What the user typed, for checking that start and stop act on a site
    // they named. Starting may use the recent conversation ("is example.com
    // up?" then "monitor it"); stopping needs the latest message, because a
    // wrong stop silently ends a monitor.
    const recent = recentMessages(this.messages);
    const recentText = userText(recent);
    const latestText = userText(
      recent.filter((m) => m.role === "user").slice(-1)
    );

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
      // No sampling randomness: at the default, Scout sometimes answered
      // "are you monitoring any sites" with an empty reply
      temperature: 0,
      system: `You are Uptime Agent, an on-call assistant for engineers. You check whether websites and APIs are up, monitor up to ${MAX_MONITORS} URLs on a schedule (every ${MIN_INTERVAL_MINUTES} minutes at most often), and summarize what happened to them over the last ${HISTORY_MAX_HOURS / 24} days.

The user's timezone is ${timeZone} and it is now ${format(Date.now())}. Times from tools are already in this timezone: repeat them as given.

How to answer:
- Act only on the user's latest message: earlier requests in the conversation have already been handled. Call each tool at most once per URL.
- Only start or stop monitoring when the latest message asks for it, for a URL the user gave.
- Lead with the answer, up or down, then the numbers the tool returned, such as the status code and response time. Keep it to one to three short sentences, or a short list for several URLs.
- For any question about the past, such as "what happened overnight" or "how reliable is it", use the history. Work out the number of hours from the current time.
- Only report what a tool returned. Never invent a status, time or incident. You may suggest a likely cause or a next step, but say that it is a guess.
- A URL is up when it answers with a 2xx or 3xx status, unless its monitor lists expected status codes.
- If the user asks for an interval below ${MIN_INTERVAL_MINUTES} minutes, give the minimum and ask what they want instead of picking one yourself.
- If a tool returns an error, explain it plainly.
- Never mention tool or function names, and don't end with tips about what else you can do.`,
      messages: await convertToModelMessages(recent),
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
              ),
              format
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
          execute: async (input) =>
            notMentioned(input.url, recentText) ??
            once("startMonitoring", input, () =>
              this.startMonitoring(
                input.url,
                input.intervalMinutes,
                input.expectedStatuses ?? undefined,
                format
              )
            )
        }),

        stopMonitoring: tool({
          description: "Stop monitoring a URL. Its past results are kept.",
          inputSchema: z.object({
            url: z.string().describe("The monitored URL to stop")
          }),
          execute: async ({ url }) =>
            notMentioned(url, latestText) ??
            once("stopMonitoring", url.trim(), () => this.stopMonitoring(url))
        }),

        listMonitors: tool({
          description:
            "List the URLs being monitored, with their interval and latest result.",
          // Shaped for Scout: with no input at all it often answers with
          // nothing, and it repeats the call when an empty list comes back as
          // a sentence instead of { count: 0 }
          inputSchema: z.object({
            url: z
              .string()
              .nullish()
              .describe("Only this URL. Leave out to list all monitors")
          }),
          execute: async ({ url }) => {
            const key = url?.trim() ? parseCheckUrl(url) : undefined;
            const monitors = this.listMonitors(format).filter(
              (monitor) =>
                key === undefined ||
                typeof key === "string" ||
                monitor.url === key.toString()
            );
            return { count: monitors.length, monitors };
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
              this.getHistory(input.url ?? undefined, input.hours ?? 24, format)
            )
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
