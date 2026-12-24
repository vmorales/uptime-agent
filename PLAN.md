# Uptime Agent: Project Plan

An AI-powered uptime monitoring and on-call assistant, built on Cloudflare's Agents SDK for Cloudflare's AI application assignment.

## The assignment

Build an AI-powered application on Cloudflare that includes:

- **LLM:** Llama 3.3 on Workers AI recommended, or an external LLM
- **Workflow / coordination:** Workflows, Workers or Durable Objects recommended
- **User input via chat or voice:** Pages or Realtime recommended
- **Memory or state**

AI-assisted coding is encouraged, but the full prompt history must be submitted.

## The idea

My day job includes synthetic monitoring: scheduled checks that tell engineers whether their services are up and how fast they respond. This project rebuilds that as an AI agent you talk to.

- "Watch https://example.com every 10 minutes."
- "Was anything slow overnight?"
- "Summarize today's incidents."

## How it meets the requirements

| Requirement | How this project meets it |
|---|---|
| LLM | Llama 3.3 70B on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) |
| Workflow / coordination | The agent runs on a Durable Object and uses the Agents SDK's built-in scheduling for recurring checks |
| User input | Chat UI from the agents-starter template |
| Memory / state | Chat history plus check results stored in the agent's SQLite storage |

## Model notes (verified against Cloudflare's docs)

> **Update:** during Step 3 the model was switched to Llama 4 Scout (`@cf/meta/llama-4-scout-17b-16e-instruct`), after testing both on the same conversation. The notes below describe the original plan. See [Model choice](README.md#model-choice) in the README for the comparison and the reasons.

- Model ID: `@cf/meta/llama-3.3-70b-instruct-fp8-fast`
- Supports function calling (tool use), which the agent's tools depend on.
- Context window is 24,000 tokens, which is small. Tools must return compact summaries, never raw lists of every check result.
- Docs: https://developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/

## Guardrails

- Only `http` and `https` URLs.
- 10-second timeout per check. A down site returns a clear error, never a crash.
- Minimum check interval of 5 minutes, and at most 5 monitored URLs, so the agent can't be used to flood a site.

## How I work with Claude Code on this project

- I come from Java and Spring Boot and I'm new to TypeScript. Explain changes and point out where TypeScript differs from what a Java engineer would expect.
- Describe the approach and any trade-offs before writing significant code.
- Ask before adding new dependencies.
- Keep changes small. I commit after each step.
- When something is unverified (a model name, a library, a config setting), say so and check the docs.

## Steps

### Step 0: Setup
- [x] Cloudflare account created, Node.js 22.19 or later installed
- [x] Project created: `npx create-cloudflare@latest uptime-agent --template cloudflare/agents-starter`
- [x] `npm run dev` works and the starter chat responds
- [x] GitHub repo created, PROMPTS.md started

### Step 1: Understand the starter
- [x] Walkthrough of the codebase: main files, where the agent class lives, how a chat message flows to the LLM and back, how tools are defined, and where state is stored

### Step 2: Switch the model and add the first tool
- [x] Model switched to `@cf/meta/llama-3.3-70b-instruct-fp8-fast`
- [x] `checkUrl(url)` tool: makes an HTTP request and records status code, response time in ms and timestamp in the agent's SQL storage, with the guardrails above

### Step 3: Scheduled checks
- [x] `startMonitoring(url, intervalMinutes)`, `stopMonitoring(url)` and `listMonitors()` tools using the agent's built-in scheduling
- [x] Scheduled runs reuse the same logic as `checkUrl` and store results
- [x] Interval and URL-count limits enforced
- [x] Optional per-monitor list of expected status codes (e.g. 401 for a login-protected API). Default: 2xx and 3xx are up, anything else is down

### Step 4: Memory that's useful
- [x] `getHistory(url, timeWindow)` tool returning uptime percentage, average and worst response time, and failures, as a summary
- [x] System prompt updated so the agent acts as a concise on-call (SRE) assistant that uses its tools to answer questions about recent checks

### Step 5: Deploy
- [x] `npx wrangler deploy` succeeds and the live URL works
- [x] Monitored a real site for an hour, then asked the agent what happened

### Step 6: Submission
- [x] README: what it does, how to run it, a table mapping each requirement to the code, and a "Why I built this" section in my own words
- [ ] PROMPTS.md complete (see below)
- [ ] Repo link submitted

## PROMPTS.md

- Every prompt sent to Claude Code, in order, including follow-ups, errors and fix requests. Mistakes stay in.
- A note at the top: I planned this project and drafted the initial prompts with help from Claude in a separate chat, then built it with Claude Code. This file is the full prompt history from the build.
- If anything is missing, recover it from Claude Code's saved session history.
