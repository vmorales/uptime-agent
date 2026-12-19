import { createWorkersAI } from "workers-ai-provider";
import { routeAgentRequest, type Schedule } from "agents";
import { getSchedulePrompt, scheduleSchema } from "agents/schedule";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import {
  convertToModelMessages,
  pruneMessages,
  stepCountIs,
  streamText,
  tool
} from "ai";
import { z } from "zod";
import { withoutDuplicateChunks } from "./workers-ai";
import { parseCheckUrl, runCheck, type CheckResult } from "./checks";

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
  }

  /** Checks a URL once and stores the result. Scheduled checks will reuse this. */
  async checkUrl(input: string): Promise<CheckResult | { error: string }> {
    const url = parseCheckUrl(input);
    if (typeof url === "string") return { error: url };

    const result = await runCheck(url);
    this
      .sql`insert into checks (url, checked_at, up, status, response_ms, error)
      values (${result.url}, ${result.checkedAt}, ${result.up ? 1 : 0},
              ${result.status}, ${result.responseMs}, ${result.error})`;
    return result;
  }

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const workersai = createWorkersAI({
      binding: withoutDuplicateChunks(this.env.AI)
    });

    // Llama sometimes repeats a failed tool call. Within one reply, return the
    // first result for a URL instead of making the request again.
    const checkedThisReply = new Map<
      string,
      ReturnType<typeof this.checkUrl>
    >();

    const result = streamText({
      model: workersai("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
        sessionAffinity: this.sessionAffinity
      }),
      // Workers AI stops at 256 output tokens by default, which truncates replies
      maxOutputTokens: 1024,
      system: `You are Uptime Agent, a concise assistant for engineers who want to know whether their services are up. You can check whether a URL is up right now, schedule, list and cancel reminders, and look up the user's timezone. You cannot monitor URLs on a schedule yet: if asked, say so. Never invent a status, response time or incident: only report what a tool returned. A URL is up when it answers with a 2xx or 3xx status; anything else, including 4xx, counts as down. Always give the status code. Only use a tool when the request needs it.

${getSchedulePrompt({ date: new Date() })}

If the user asks to schedule a task, use the schedule tool to schedule the task.`,
      // Prune old tool calls and reasoning to save tokens on long conversations
      messages: pruneMessages({
        messages: await convertToModelMessages(this.messages),
        toolCalls: "before-last-2-messages",
        reasoning: "before-last-message"
      }),
      tools: {
        checkUrl: tool({
          description:
            "Check right now whether a website or HTTP endpoint is up. Returns status code, response time and any error.",
          inputSchema: z.object({
            url: z
              .string()
              .describe("The URL to check, e.g. https://example.com")
          }),
          execute: async ({ url }) => {
            const key = url.trim();
            if (!checkedThisReply.has(key)) {
              checkedThisReply.set(key, this.checkUrl(url));
            }
            const result = await checkedThisReply.get(key)!;
            if ("checkedAt" in result) {
              return {
                ...result,
                checkedAt: new Date(result.checkedAt).toISOString()
              };
            }
            return result;
          }
        }),

        // Client-side tool: no execute function — the browser handles it
        getUserTimezone: tool({
          description:
            "Get the user's timezone from their browser. Use this when you need to know the user's local time.",
          inputSchema: z.object({})
        }),

        scheduleTask: tool({
          description:
            "Schedule a task to be executed at a later time. Use this when the user asks to be reminded or wants something done later.",
          inputSchema: scheduleSchema,
          execute: async ({ when, description }) => {
            if (when.type === "no-schedule") {
              return "Not a valid schedule input";
            }
            const input =
              when.type === "scheduled"
                ? when.date
                : when.type === "delayed"
                  ? when.delayInSeconds
                  : when.type === "cron"
                    ? when.cron
                    : null;
            if (!input) return "Invalid schedule type";
            try {
              this.schedule(input, "executeTask", description, {
                idempotent: true
              });
              return `Task scheduled: "${description}" (${when.type}: ${input})`;
            } catch (error) {
              return `Error scheduling task: ${error}`;
            }
          }
        }),

        getScheduledTasks: tool({
          description: "List all tasks that have been scheduled",
          inputSchema: z.object({}),
          execute: async () => {
            const tasks = this.getSchedules();
            return tasks.length > 0 ? tasks : "No scheduled tasks found.";
          }
        }),

        cancelScheduledTask: tool({
          description: "Cancel a scheduled task by its ID",
          inputSchema: z.object({
            taskId: z.string().describe("The ID of the task to cancel")
          }),
          execute: async ({ taskId }) => {
            try {
              this.cancelSchedule(taskId);
              return `Task ${taskId} cancelled.`;
            } catch (error) {
              return `Error cancelling task: ${error}`;
            }
          }
        })
      },
      stopWhen: stepCountIs(8),
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse();
  }

  async executeTask(description: string, _task: Schedule<string>) {
    // Do the actual work here (send email, call API, etc.)
    console.log(`Executing scheduled task: ${description}`);

    // Notify connected clients via a broadcast event.
    // We use broadcast() instead of saveMessages() to avoid injecting
    // into chat history — that would cause the AI to see the notification
    // as new context and potentially loop.
    this.broadcast(
      JSON.stringify({
        type: "scheduled-task",
        description,
        timestamp: new Date().toISOString()
      })
    );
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
