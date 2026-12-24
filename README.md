# claude-garmin-mcp

Connect your Garmin to Claude for free, through official APIs only: analyze your training and recovery, and get workouts straight on your watch.

It runs on your own Cloudflare account, with no subscription and no Garmin password shared with anyone.

**Nederlandstalige handleiding:** [README.nl.md](README.nl.md)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/hdeschipper/claude-garmin-mcp)
[![claude-garmin-mcp MCP server](https://glama.ai/mcp/servers/hdeschipper/claude-garmin-mcp/badges/score.svg)](https://glama.ai/mcp/servers/hdeschipper/claude-garmin-mcp)

With it, Claude can:

- read your runs in detail: pace, heart rate, zones, splits, cadence and aerobic decoupling
- build pace and heart-rate curves, and estimate your threshold
- read recovery data: sleep, HRV, resting HR, and (optionally) stress and Body Battery straight from Garmin
- plan, change and delete workouts, which sync to your watch
- check and adjust your heart-rate zones (it asks you first)

![Claude using claude-garmin-mcp to review a long run, check recovery and plan a workout (sample data)](docs/demo.png)

This is an extended fork of [kbaudour/garmin-claude-mcp](https://github.com/kbaudour/garmin-claude-mcp). See [What this fork adds](#what-this-fork-adds).

## How it works

```
Garmin watch ──> Garmin Connect ──> intervals.icu ──> this server ──> Claude
                       │                                   ▲
                       └──── Garmin Personal API ──────────┘  (optional, read-only)
```

- **intervals.icu** has an official Garmin partnership. It syncs your activities and wellness data, and pushes planned workouts back to your watch. Claude reaches it with a personal API key.
- **The Garmin Connect Personal API** is Garmin's official, read-only API for your own data. It adds what intervals.icu doesn't receive: stress and Body Battery. It is optional.
- **This server** runs on your own Cloudflare account. Your keys are stored there as secrets, never in the code. A password you choose protects the connection.

Everyone deploys their own copy. Nobody, including the author of this repo, can see your data.

## What you need

- A Garmin watch that syncs to Garmin Connect
- A free [intervals.icu](https://intervals.icu) account, connected to Garmin in its **Settings** page, with **Upload planned workouts** turned on
- Your intervals.icu **API key** and **athlete id**, under **Settings > Developer Settings** (the athlete id looks like `i123456`)
- A free [Cloudflare](https://dash.cloudflare.com/sign-up) account and a free GitHub account
- A Claude plan that supports custom connectors
- Optional: a Garmin **Personal API key**, created at [connect.garmin.com/app/settings/personalApiToken](https://connect.garmin.com/app/settings/personalApiToken)

If **Upload planned workouts** is off, everything works except that workouts never reach your watch. Check it first.

After connecting Garmin, intervals.icu imports your history. That can take a while the first time.

## Setup

### 1. Deploy

**Option A: Deploy button (easiest)**

1. Click **Deploy to Cloudflare** above and sign in to Cloudflare and GitHub. Cloudflare copies this repo to your GitHub account and creates the storage it needs.
2. Fill in the four secrets:

   | Secret | What to enter |
   | --- | --- |
   | `INTERVALS_API_KEY` | Your intervals.icu API key |
   | `INTERVALS_ATHLETE_ID` | Your athlete id, e.g. `i123456` |
   | `MCP_PASSWORD` | A long password you make up. You type it once when connecting Claude. A password manager can generate one. |
   | `GARMIN_PERSONAL_API_KEY` | Your Garmin Personal API key, or a single dash `-` to skip it |

3. Click **Deploy**. You get a URL like `https://garmin-claude-mcp.<your-subdomain>.workers.dev`.

**Option B: Manual**

```bash
git clone https://github.com/hdeschipper/claude-garmin-mcp
cd claude-garmin-mcp
npm install

npx wrangler kv namespace create OAUTH_KV
# paste the printed id into wrangler.jsonc

npx wrangler secret put INTERVALS_API_KEY
npx wrangler secret put INTERVALS_ATHLETE_ID
npx wrangler secret put MCP_PASSWORD
npx wrangler secret put GARMIN_PERSONAL_API_KEY   # optional

npm run deploy
```

To add or replace a secret later: Cloudflare dashboard > **Workers & Pages** > your worker > **Settings > Variables and Secrets**.

### 2. Connect Claude

In Claude, go to **Settings > Connectors > Add custom connector**:

- **Name:** anything, e.g. `Garmin`
- **URL:** your worker URL **with `/mcp` at the end**, e.g. `https://garmin-claude-mcp.<your-subdomain>.workers.dev/mcp`
- Leave the OAuth fields empty.

A password page appears. Enter your `MCP_PASSWORD`. Once connected in the browser, the connector also works in the Claude mobile app.

**`/mcp` matters.** Without it, the login succeeds but the connection fails afterwards with "Couldn't connect to the server". If that happens, delete the connector and add it again with the right URL; editing the URL in place keeps the broken registration.

### 3. Try it

```
Pull my wellness for the last 7 days and my activities for the last 14 days.
Based on recovery, training load and how my recent runs went, design one run
for tomorrow. Explain your reasoning before you create it.
```

## What you can build with it in Claude

The connector gives Claude your data, and Claude does the rest. Two examples, both made in a normal Claude chat:

![Training dashboard built in Claude with this connector (sample data)](docs/dashboard.png)

**A training dashboard**

```
Build me a dashboard for my 10K plan: weekly distance including planned weeks,
time in zones over the last 4 weeks, my threshold HR and today's Body Battery.
Keep it updating from my Garmin data.
```

<img src="docs/widget.png" alt="Home Screen widget built in Claude with this connector (sample data)" width="320">

**A Home Screen widget**

```
Make a phone widget that shows my Body Battery, this week's distance against
plan, and my next workout.
```

Dashboards and widgets are Claude features; what's available depends on your Claude plan and app.

## Tools

**Activities and analysis (intervals.icu)**

| Tool | What it does |
| --- | --- |
| `getRecentActivities` | Completed activities with pace, HR, zones, load, cadence and fitness |
| `getActivityDetail` | One activity in depth: aerobic decoupling, per-km splits, intervals and laps |
| `getActivityStreams` | Second-by-second data averaged into buckets: HR, pace, cadence, altitude, running dynamics |
| `getPaceCurve` | Best efforts from 400 m to half marathon, plus critical speed when available |
| `getHrCurve` | Highest HR held for 1 to 60 minutes; the 20 to 30 minute values hint at threshold HR |
| `getWellness` | Resting HR, HRV, sleep, sleep score, VO2max, steps, fitness and fatigue |
| `getGear` | Shoes and other gear with distance and retirement status |

**Plan and settings (intervals.icu)**

| Tool | What it does |
| --- | --- |
| `listUpcomingEvents` | Planned workouts from today on |
| `getEvents` | Planned workouts for any period, matched with what you actually did |
| `createWorkout` | Creates a structured workout that syncs to your watch |
| `updateWorkout` | Changes a planned workout |
| `deleteEvent` | Deletes a planned workout or note |
| `getSportSettings` | Current LTHR, max HR, threshold pace and zones |
| `updateSportSettings` | Changes thresholds and recalculates zones (Claude confirms with you first) |

**Garmin directly (optional, needs `GARMIN_PERSONAL_API_KEY`)**

| Tool | What it does |
| --- | --- |
| `garminStressBodyBattery` | Daily stress and Body Battery |
| `garminDailySummary` | Full daily summaries: steps, intensity minutes, resting HR, calories, SpO2 |
| `garminSleep` | One night in detail: stages, sleep score, overnight HRV and Body Battery |
| `garminHrv` | Nightly HRV with Garmin's baseline and HRV status |

Tip: in the connector settings in Claude, keep the write tools (`createWorkout`, `updateWorkout`, `deleteEvent`, `updateSportSettings`) on **Ask before use**.

## Good to know

- **Sync delay.** Watch to Garmin Connect is usually a minute. Garmin Connect to intervals.icu is usually a few minutes. Claude always reads live, so once intervals.icu has it, Claude has it.
- **Workouts use your zones.** Workouts use HR targets like `Z2 HR`. Set your zones in intervals.icu (or let Claude help after a threshold test) so the targets match you.
- **The Garmin Personal API is read-only.** Workouts still go through intervals.icu.
- **Garmin tokens** are fetched automatically from your key and renewed daily. There is nothing to refresh by hand.
- **Your data stays yours.** Requests go from your Cloudflare worker to intervals.icu and Garmin, and the results go to your Claude conversation. Nothing is stored on the server except the login session.

## Cost

$0 a month for personal use. The Cloudflare Workers free tier covers 100,000 requests a day, Durable Objects are included in the free tier, and intervals.icu's free tier includes Garmin sync. The Garmin Personal API is free.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "Couldn't connect to the server" after login | The URL is missing `/mcp`. Delete the connector and add it again. |
| `intervals.icu 401` | Wrong API key or athlete id. Check them under Settings > Developer Settings and update the secrets in Cloudflare. |
| Workouts don't appear on the watch | Turn on **Upload planned workouts** in intervals.icu, then sync the watch. |
| `GARMIN_PERSONAL_API_KEY is not set` | You skipped the Garmin key. Create one and add it as a secret in Cloudflare. |
| `Garmin 400` | The date range was too long for that endpoint. Ask for a shorter period. |
| Wrong password page keeps returning | Check `MCP_PASSWORD` in Cloudflare; it is case sensitive. |

## What this fork adds

Compared with the original six-tool version:

- analysis tools: activity detail with aerobic decoupling, streams, pace curve, HR curve, gear, and plan-versus-done via `getEvents`
- reading and changing zones (`getSportSettings`, `updateSportSettings`)
- the official Garmin Connect Personal API for stress, Body Battery, sleep and HRV, with automatic token handling and long ranges split into blocks
- leaner responses, so long conversations stay fast
- a safer login page (constant-time password check, escaped output)

## Support

This is a personal project, shared as is. Issues and pull requests are welcome, but there is no guaranteed support. Not affiliated with Garmin, intervals.icu, Cloudflare or Anthropic.

## License

MIT. Original work by [Kyle Baudour](https://github.com/kbaudour/garmin-claude-mcp); extensions by Hugo de Schipper. See [LICENSE](LICENSE).
