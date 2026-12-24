# Uptime Agent

An AI uptime-monitoring and on-call assistant you talk to. Ask it whether a site is up, have it check URLs on a schedule, and ask what happened while you were away. Built on Cloudflare's [Agents SDK](https://developers.cloudflare.com/agents/) with Llama on Workers AI.

**Live:** https://uptime-agent.vicky-morales.workers.dev

![The deployed agent summarizing a day of checks on reddit.com: 288 checks, 100% uptime, 46 ms average, 1045 ms worst, no incidents](docs/history-example.png)

_After a day of checks every 5 minutes, the agent answers from stored results: 288 checks (24 hours × 12 an hour, so none were missed)._

## Why I built this

My current role as an SRE requires monitoring many applications via several different platforms (Grafana, Dynatrace). One of the standard monitoring tools is a simple "up" check. Though not as robust as a health check, it felt like a good first AI agent project to dip my toe into.

## What it does

Try these in the chat:

- **"Is example.com up?"** checks it now and reports the status code and response time.
- **"Watch https://example.com every 10 minutes"** checks it once immediately, then on a schedule.
- **"Monitor my API every 15 minutes, 401 means up"** monitors a URL whose healthy answer isn't 2xx.
- **"What am I monitoring?"** lists monitors with their latest result.
- **"What happened overnight?"** or **"How reliable has example.com been this week?"** gives uptime %, average and worst response time, and incidents (back-to-back failures grouped into one outage).
- **"Stop monitoring example.com"**

All times are shown in your browser's timezone.

## How it meets the requirements

| Requirement | How | Where |
|---|---|---|
| LLM | Llama 4 Scout on Workers AI (`@cf/meta/llama-4-scout-17b-16e-instruct`), calling tools. [Why not Llama 3.3](#model-choice) | `src/server.ts` (`onChatMessage`) |
| Workflow / coordination | Each chat is a Durable Object (`ChatAgent`). Monitors use the Agents SDK scheduler (`scheduleEvery`), which runs `runScheduledCheck` on Durable Object alarms, even with no browser open | `src/server.ts` (`startMonitoring`, `runScheduledCheck`) |
| User input via chat | Chat UI from the agents-starter template, over a WebSocket | `src/app.tsx` |
| Memory / state | The agent's built-in SQLite: chat history, a `monitors` table, and a `checks` table with every result (kept for 7 days). The history tool summarizes it | `src/server.ts` (`onStart`, `getHistory`), `src/history.ts` |

## How it works

```
Browser chat ──WebSocket──> ChatAgent (Durable Object)
                              │
                              ├─ Llama 4 Scout picks a tool:
                              │    checkUrl · startMonitoring · stopMonitoring
                              │    listMonitors · getHistory
                              │
                              ├─ SQLite: monitors, checks, chat history
                              │
                              └─ Scheduler (alarms) ── every N minutes ──> runScheduledCheck
                                                                             └─ same check as checkUrl
```

- `src/checks.ts`: one HTTP check, the URL guardrails, and the up/down rule. No storage, so the chat and the scheduler share it.
- `src/history.ts`: turns stored checks into a summary (uptime, response times, incidents).
- `src/time.ts`: formats times in the user's timezone, which the browser sends with each message.
- `src/server.ts`: the agent: tables, tools, schedules and the system prompt.
- `src/workers-ai.ts`: a workaround for a streaming bug (see [Known issues](#known-issues-and-limitations)).

**Up or down:** by default 2xx and 3xx are up, anything else is down, including 4xx. The monitor sends the same request every time, so a 4xx usually means a route was removed or something is misconfigured. A monitor can list the codes it expects instead (e.g. 401 for a login-protected API).

## Guardrails

- Only `http` and `https` URLs. Private and local addresses (`localhost`, `10.x`, `192.168.x`, cloud metadata `169.254.169.254`, IPv6 loopback, and others) are refused with a clear reason.
- 10-second timeout per check. A down or hanging site gives a clear error, never a crash.
- At most 5 monitored URLs, checked at most every 5 minutes (at least once a day), so the agent can't be used to flood a site.
- The model can only start or stop monitoring a site the user actually named. Starting may refer back to the recent conversation ("is example.com up?" then "monitor it"); stopping needs the site in the latest message. This is enforced in code, because the model sometimes tried to stop `example.com` unprompted.

## Run it locally

Requires Node.js 22.18 or later and a Cloudflare account. Workers AI has no local simulator, so local development also calls Cloudflare.

```bash
npm install
npx wrangler login   # once
npm run dev
```

Open http://localhost:5173.

Use `npm run dev`, not `npx wrangler dev`: the latter can serve an old build from `dist/` instead of the current code.

## Tests

```bash
npm test
```

71 tests with Node's built-in test runner (no extra dependencies), covering the URL guardrails, the up/down rule, the check timeout against a local test server, the history summary, timezone formatting, and the "user named this site" check. They take about 10 seconds, because one test waits out the real 10-second timeout.

Not covered by automated tests: the Durable Object code in `src/server.ts` (it needs the Workers runtime) and the model's behavior. Those were tested with scripted chat conversations against the dev server and the deployed app.

## Deploy

```bash
npm run deploy
```

This builds with Vite and then runs `wrangler deploy`.

## Model choice

The assignment recommends Llama 3.3 (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`), and I started with it. I switched to Llama 4 Scout after running the same 10-message conversation through both:

| | Llama 3.3 70B | Llama 4 Scout 17B |
|---|---|---|
| Clean replies | 8/10 (2 printed raw tool-call JSON) | 10/10 |
| Tool calls | Correct, but often an extra one | One per request |
| "Monitor every 2 minutes" (below the minimum) | Started a 5-minute monitor on its own, then asked | Refused and asked what interval to use |
| Context window | 24k tokens | 131k tokens |
| Price per million tokens (input / output) | $0.29 / $2.25 | $0.27 / $0.85 |

Scout needed some help too: temperature 0 (at the default it sometimes returned an empty reply), a code-level check on start and stop, and a monitor-list tool that takes an optional input. See [PROMPTS.md](PROMPTS.md) for how each problem was found.

## Known issues and limitations

- **One shared agent.** There is no login. Everyone who opens the site talks to the same agent instance ("default"), so they share the chat history and the 5 monitor slots. A real product would give each user their own instance after signing in.
- **No alerts.** The agent records outages and reports them when asked, but doesn't notify anyone when a site goes down.
- **Uptime is per check, not per minute.** With a fixed interval the two are nearly the same. Results are kept for 7 days, so history can't go further back.
- **Streaming workaround.** `workers-ai-provider` (3.3.1, and 4.0.1 has the same code) emits each Workers AI chunk twice, which doubled text and corrupted tool arguments. `src/workers-ai.ts` drops the duplicate copy. Remove it once the provider is fixed.
- **Model quirks.** Scout rewrites `google.com` to `www.google.com` (harmless), and "stop monitoring everything" makes it ask you to name the sites, because of the stop guardrail.
- **Formatting check.** `oxfmt --check` (part of `npm run check`) fails on files from the starter template and on PLAN.md and PROMPTS.md. The starter's GitHub workflow runs that check only on a `main` branch, and this repo uses `master`.

## Built with

- [cloudflare/agents-starter](https://github.com/cloudflare/agents-starter), with its demo tools, image upload and MCP panel removed
- [Agents SDK](https://developers.cloudflare.com/agents/), [AI SDK](https://ai-sdk.dev/), [Workers AI](https://developers.cloudflare.com/workers-ai/)
- Built with Claude Code. The full prompt history is in [PROMPTS.md](PROMPTS.md), and the plan in [PLAN.md](PLAN.md).

## License

MIT
