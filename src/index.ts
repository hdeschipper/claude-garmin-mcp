import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import OAuthProvider from "@cloudflare/workers-oauth-provider";

const BASE = "https://intervals.icu/api/v1";
const GARMIN_BASE = "https://personal.connectapi.garmin.com";

/**
 * Shrink Garmin responses without knowing their exact schema: long arrays
 * (per-minute timelines) become a short summary so the conversation stays small.
 */
function compact(v: any, depth = 0): any {
  if (Array.isArray(v)) {
    if (v.length <= 40 || depth > 6) return v.map((x) => compact(x, depth + 1));
    const nums = v.flat(2).filter((x: any) => typeof x === "number" && isFinite(x) && x >= 0 && x < 1e9); // skip timestamps
    return {
      _summarized_array: true,
      count: v.length,
      first: compact(v[0], depth + 1),
      last: compact(v[v.length - 1], depth + 1),
      ...(nums.length ? { min: Math.min(...nums), max: Math.max(...nums) } : {}),
    };
  }
  if (v && typeof v === "object") {
    const out: Record<string, any> = {};
    for (const [k, x] of Object.entries(v)) {
      if (x === null || x === undefined) continue; // drop empty fields
      out[k] = compact(x, depth + 1);
    }
    return out;
  }
  return v;
}

// ---------- helpers ----------

const DAY = 86400000;
const isoDate = (d: Date) => d.toISOString().slice(0, 10);
const daysAgo = (n: number) => isoDate(new Date(Date.now() - n * DAY));
const daysAhead = (n: number) => isoDate(new Date(Date.now() + n * DAY));

/** seconds -> "m:ss" */
function mmss(totalSecs: number | null | undefined): string | null {
  if (totalSecs == null || !isFinite(totalSecs)) return null;
  const s = Math.round(totalSecs);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** m/s -> "m:ss /km" */
function paceFromSpeed(mps: number | null | undefined): string | null {
  if (!mps || mps <= 0) return null;
  return `${mmss(1000 / mps)} /km`;
}

const round = (v: number | null | undefined, digits = 0) =>
  v == null ? null : Math.round(v * 10 ** digits) / 10 ** digits;

function text(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

/** Keep only the fields that matter for running/walking analysis. */
function slimActivity(a: any) {
  return {
    id: a.id,
    date: a.start_date_local,
    type: a.type,
    name: a.name,
    distance_km: round((a.distance ?? 0) / 1000, 2),
    moving_time: mmss(a.moving_time),
    elapsed_time: mmss(a.elapsed_time),
    avg_pace: paceFromSpeed(a.average_speed),
    avg_hr: a.average_heartrate ?? null,
    max_hr: a.max_heartrate ?? null,
    // Garmin reports cadence per leg; x2 gives steps per minute
    cadence_spm: a.average_cadence ? Math.round(a.average_cadence * 2) : null,
    elevation_gain_m: round(a.total_elevation_gain),
    training_load: a.icu_training_load ?? null,
    trimp: round(a.trimp),
    ctl_after: round(a.icu_ctl, 1),
    atl_after: round(a.icu_atl, 1),
    hr_zone_bounds: a.icu_hr_zones ?? null,
    hr_zone_secs: a.icu_hr_zone_times ?? null,
    lthr: a.lthr ?? null,
    interval_summary: a.interval_summary ?? null,
    hr_recovery_60s: a.icu_hrr?.hrr ?? null,
    rpe: a.icu_rpe ?? null,
    feel: a.feel ?? null,
    paired_planned_workout: a.paired_event_id ?? null,
    device: a.device_name ?? null,
  };
}

function slimEvent(e: any) {
  return {
    id: e.id,
    date: e.start_date_local,
    category: e.category,
    type: e.type,
    name: e.name,
    description: e.description ?? null,
    planned_load: e.icu_training_load ?? null,
    planned_time: mmss(e.moving_time),
    completed_activity: e.paired_activity_id ?? null,
  };
}

function slimInterval(i: any) {
  return {
    type: i.type,
    label: i.label ?? null,
    distance_m: round(i.distance),
    moving_time: mmss(i.moving_time ?? i.elapsed_time),
    pace: paceFromSpeed(i.average_speed),
    avg_hr: round(i.average_heartrate),
    max_hr: round(i.max_heartrate),
    cadence_spm: i.average_cadence ? Math.round(i.average_cadence * 2) : null,
    zone: i.zone ?? null,
  };
}

/** Build per-km splits from time/distance/heartrate streams. */
function kmSplits(time: number[], dist: number[], hr: number[] | undefined) {
  const splits: any[] = [];
  if (!time?.length || !dist?.length) return splits;
  let startIdx = 0;
  let nextKm = 1000;
  const push = (endIdx: number, partial: boolean) => {
    const d = dist[endIdx] - dist[startIdx];
    const t = time[endIdx] - time[startIdx];
    if (d < 50 || t <= 0) return;
    let hrAvg: number | null = null;
    if (hr?.length) {
      const slice = hr.slice(startIdx, endIdx + 1).filter((v) => v > 0);
      if (slice.length) hrAvg = Math.round(slice.reduce((s, v) => s + v, 0) / slice.length);
    }
    splits.push({
      km: partial ? round(dist[endIdx] / 1000, 2) : splits.length + 1,
      distance_m: Math.round(d),
      time: mmss(t),
      pace: `${mmss((t / d) * 1000)} /km`,
      avg_hr: hrAvg,
    });
  };
  for (let i = 0; i < dist.length; i++) {
    if (dist[i] >= nextKm) {
      push(i, false);
      startIdx = i;
      nextKm += 1000;
    }
  }
  push(dist.length - 1, true);
  return splits;
}

/** "m:ss" -> seconds */
function parseMmss(v: string): number | null {
  const m = /^(\d+):(\d{1,2})$/.exec(v.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Linear interpolation of y at x on sorted arrays; null outside the range. */
function interp(xs: number[], ys: number[], x: number): number | null {
  if (!xs?.length || x < xs[0] || x > xs[xs.length - 1]) return null;
  for (let i = 1; i < xs.length; i++) {
    if (xs[i] >= x) {
      const f = (x - xs[i - 1]) / (xs[i] - xs[i - 1] || 1);
      return ys[i - 1] + f * (ys[i] - ys[i - 1]);
    }
  }
  return ys[ys.length - 1];
}

const CURVE_DISTANCES = [400, 1000, 1609, 3000, 5000, 6000, 8000, 10000, 15000, 21097];
const CURVE_SECS = [60, 300, 600, 1200, 1800, 3600];
const MIN_RUNS_FOR_MODEL = 3;
const DECOUPLING_SKIP_SECS = 600; // ignore the warm-up

/**
 * Aerobic decoupling (Pa:HR): efficiency (speed / HR) in the first half vs the
 * second half of the moving time, after skipping the warm-up. Positive = HR drifted
 * up relative to pace. Under ~5% is usually read as good aerobic endurance.
 */
function decoupling(time: number[], speed: number[] | undefined, hr: number[] | undefined) {
  if (!time?.length || !speed?.length || !hr?.length) return { value_pct: null, note: "no speed or HR stream" };
  const idx: number[] = [];
  for (let i = 0; i < time.length; i++) {
    if (time[i] >= DECOUPLING_SKIP_SECS && speed[i] > 0.5 && hr[i] > 0) idx.push(i);
  }
  if (idx.length < 600) return { value_pct: null, note: "too short: needs at least 10 moving minutes after the warm-up" };
  const half = Math.floor(idx.length / 2);
  const stats = (ids: number[]) => {
    const s = ids.reduce((a, i) => a + speed[i], 0) / ids.length;
    const h = ids.reduce((a, i) => a + hr[i], 0) / ids.length;
    return { speed: s, hr: h, ef: s / h };
  };
  const a = stats(idx.slice(0, half));
  const b = stats(idx.slice(half));
  return {
    value_pct: round(((a.ef - b.ef) / a.ef) * 100, 1),
    first_half: { pace: paceFromSpeed(a.speed), avg_hr: round(a.hr) },
    second_half: { pace: paceFromSpeed(b.speed), avg_hr: round(b.hr) },
    note: `first ${DECOUPLING_SKIP_SECS / 60} min skipped as warm-up; strides or a fast finish inflate the second half`,
  };
}

/** Average values into fixed time buckets so long streams stay readable. */
function bucketStreams(streams: any[], bucketSecs: number) {
  const get = (t: string) => streams.find((s: any) => s.type === t)?.data as number[] | undefined;
  const time = get("time");
  if (!time?.length) return [];
  const series: Record<string, number[] | undefined> = {
    hr: get("heartrate"),
    speed: get("velocity_smooth"),
    cadence: get("cadence"),
    altitude: get("altitude") ?? get("fixed_altitude"),
    distance: get("distance"),
    step_length: get("step_length"),
    vertical_osc: get("vertical_oscillation"),
    ground_contact: get("stance_time"),
    temp: get("temp"),
  };
  const rows: any[] = [];
  let start = 0;
  while (start < time.length) {
    let end = start;
    while (end + 1 < time.length && time[end + 1] - time[start] < bucketSecs) end++;
    const avg = (arr?: number[]) => {
      if (!arr) return null;
      const v = arr.slice(start, end + 1).filter((x) => x != null && isFinite(x) && x > 0);
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    };
    const speed = avg(series.speed);
    const cad = avg(series.cadence);
    rows.push({
      t: mmss(time[start]),
      km: series.distance ? round(series.distance[end] / 1000, 2) : null,
      hr: round(avg(series.hr)),
      pace: paceFromSpeed(speed),
      cadence_spm: cad ? Math.round(cad * 2) : null,
      altitude_m: round(avg(series.altitude), 1),
      step_length_cm: round(avg(series.step_length) != null ? avg(series.step_length)! / 10 : null),
      vertical_osc_cm: round(avg(series.vertical_osc) != null ? avg(series.vertical_osc)! / 10 : null, 1),
      ground_contact_ms: round(avg(series.ground_contact)),
      temp_c: round(avg(series.temp)),
    });
    start = end + 1;
  }
  // drop columns that are empty for the whole activity
  const keys = Object.keys(rows[0] ?? {}).filter((k) => rows.some((r) => r[k] != null));
  return rows.map((r) => Object.fromEntries(keys.map((k) => [k, r[k]])));
}

// ---------- configuration (setup page or Cloudflare secrets) ----------

/** Keys entered on the setup page live in KV under this prefix; Cloudflare secrets are the fallback. */
const CFG_PREFIX = "setup:";
const CFG_INTERVALS = `${CFG_PREFIX}intervals_api_key`;
const CFG_GARMIN = `${CFG_PREFIX}garmin_api_key`;

type Source = "setup page" | "Cloudflare secret" | "not set";
interface Config {
  intervalsKey?: string;
  garminKey?: string;
  intervalsSource: Source;
  garminSource: Source;
}

/** A Garmin value of "-" or anything this short means "not using it" (the Deploy button asks for every secret). */
const usable = (v?: string | null) => {
  const t = v?.trim();
  return t && t.length >= 16 ? t : undefined;
};

async function loadConfig(env: Env): Promise<Config> {
  const [kvIntervals, kvGarmin] = await Promise.all([env.OAUTH_KV.get(CFG_INTERVALS), env.OAUTH_KV.get(CFG_GARMIN)]);
  const envIntervals = env.INTERVALS_API_KEY?.trim() || undefined;
  const envGarmin = usable(env.GARMIN_PERSONAL_API_KEY);
  return {
    intervalsKey: kvIntervals || envIntervals,
    garminKey: kvGarmin || envGarmin,
    intervalsSource: kvIntervals ? "setup page" : envIntervals ? "Cloudflare secret" : "not set",
    garminSource: kvGarmin ? "setup page" : envGarmin ? "Cloudflare secret" : "not set",
  };
}

const icuAuth = (key: string) => `Basic ${btoa(`API_KEY:${key}`)}`;

/** Check an intervals.icu key. Athlete id 0 means "the athlete this key belongs to". */
async function testIntervals(key: string): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  try {
    const res = await fetch(`${BASE}/athlete/0`, { headers: { Authorization: icuAuth(key) } });
    if (res.status === 401 || res.status === 403) return { ok: false, error: "intervals.icu rejected this API key." };
    if (!res.ok) return { ok: false, error: `intervals.icu answered ${res.status}.` };
    const a: any = await res.json();
    return { ok: true, name: a.name || a.id || "your account" };
  } catch (e) {
    return { ok: false, error: `Could not reach intervals.icu (${String(e)}).` };
  }
}

async function fetchGarminToken(key: string): Promise<string> {
  const res = await fetch(`${GARMIN_BASE}/personalapitoken-service/personal-api/personal-api-key/token`, {
    method: "POST",
    headers: { Accept: "*/*", Authorization: `ApiKey ${key}` },
  });
  if (!res.ok) throw new Error(`Garmin token ${res.status}: ${await res.text()}`);
  return (await res.text()).trim();
}

async function testGarmin(key: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await fetchGarminToken(key);
    return { ok: true };
  } catch (e) {
    const msg = String(e);
    return { ok: false, error: /\b(401|403)\b/.test(msg) ? "Garmin rejected this key." : `Garmin check failed (${msg}).` };
  }
}

const NOT_SET_UP =
  "intervals.icu is not connected yet. Open your server's address (without /mcp) in a browser, sign in with your password and add your intervals.icu API key.";

// ---------- MCP server ----------

export class MyMCP extends McpAgent {
  server = new McpServer({ name: "claude-garmin-mcp", version: "1.5.0" });

  // Config is re-read at most once a minute, so keys saved on the setup page are picked up without a redeploy.
  private cfg: { value: Config; at: number } | null = null;

  private async config(): Promise<Config> {
    if (!this.cfg || Date.now() - this.cfg.at > 60_000) this.cfg = { value: await loadConfig(this.env), at: Date.now() };
    return this.cfg.value;
  }

  private async icu(path: string, init: RequestInit = {}) {
    const key = (await this.config()).intervalsKey;
    if (!key) throw new Error(NOT_SET_UP);
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: icuAuth(key), "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${await res.text()}`);
    const body = await res.text();
    if (!body) return { ok: true };
    try {
      return JSON.parse(body);
    } catch {
      return { ok: true, raw: body };
    }
  }

  // ----- Garmin Connect Personal API (read-only, official) -----
  private garminToken: { token: string; exp: number; key: string } | null = null;

  private async garminBearer(): Promise<string> {
    const key = (await this.config()).garminKey;
    if (!key) {
      throw new Error(
        "The Garmin Personal API key is not set. Create one at connect.garmin.com/app/settings/personalApiToken, then add it on your server's setup page (its address without /mcp).",
      );
    }
    // Reuse the token while it has more than an hour left and the key hasn't changed.
    if (this.garminToken && this.garminToken.key === key && this.garminToken.exp - Date.now() > 3600_000)
      return this.garminToken.token;
    const token = await fetchGarminToken(key);
    let exp = Date.now() + 23 * 3600_000;
    try {
      const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      if (payload.exp) exp = payload.exp * 1000;
    } catch {
      /* keep the default */
    }
    this.garminToken = { token, exp, key };
    return token;
  }

  private async garmin(path: string, params?: Record<string, string>) {
    const qs = params ? `?${new URLSearchParams(params)}` : "";
    const call = async () =>
      fetch(`${GARMIN_BASE}${path}${qs}`, {
        headers: { Accept: "application/json", Authorization: `Bearer ${await this.garminBearer()}` },
      });
    let res = await call();
    if (res.status === 401) {
      this.garminToken = null; // token revoked or expired early: get a new one once
      res = await call();
    }
    if (!res.ok) throw new Error(`Garmin ${res.status}: ${await res.text()}`);
    const body = await res.text();
    return body ? JSON.parse(body) : null;
  }

  /**
   * Garmin rejects long ranges on some endpoints (stress: 28 days fails, 21 works).
   * Fetch in blocks of `maxDays` and join the results.
   */
  private async garminChunked(
    from: string,
    to: string,
    maxDays: number,
    fetchBlock: (start: string, end: string) => Promise<any>,
  ) {
    const blocks: [string, string][] = [];
    let start = new Date(`${from}T00:00:00Z`);
    const end = new Date(`${to}T00:00:00Z`);
    while (start <= end) {
      const blockEnd = new Date(Math.min(start.getTime() + (maxDays - 1) * DAY, end.getTime()));
      blocks.push([isoDate(start), isoDate(blockEnd)]);
      start = new Date(blockEnd.getTime() + DAY);
    }
    const results: any[] = [];
    for (const [s, e] of blocks) results.push(await fetchBlock(s, e)); // sequential: be gentle with the API
    if (results.length === 1) return results[0];
    if (results.every(Array.isArray)) return results.flat();
    return { blocks: blocks.map(([s, e], i) => ({ from: s, to: e, data: results[i] })) };
  }

  async init() {
    const athlete = "0"; // intervals.icu: 0 = the athlete the API key belongs to

    this.server.tool(
      "getRecentActivities",
      "List completed activities with the key running metrics (pace, HR, zones, load, fitness). Use oldest/newest for a specific period, or days for the last N days.",
      {
        days: z.number().optional().describe("Days back, default 14. Ignored when oldest is set."),
        oldest: z.string().optional().describe("Start date YYYY-MM-DD"),
        newest: z.string().optional().describe("End date YYYY-MM-DD, default today"),
      },
      async ({ days = 14, oldest, newest }) => {
        const from = oldest ?? daysAgo(days);
        const to = newest ? `&newest=${newest}` : "";
        const data = await this.icu(`/athlete/${athlete}/activities?oldest=${from}${to}`);
        return text(Array.isArray(data) ? data.map(slimActivity) : data);
      },
    );

    this.server.tool(
      "getActivityDetail",
      "Detailed breakdown of one activity: aerobic decoupling (HR drift vs pace, first vs second half), per-km splits (pace and HR) and the detected intervals/laps. Use the id from getRecentActivities.",
      { activityId: z.string().describe("Activity id, e.g. i218551507") },
      async ({ activityId }) => {
        const [activity, streams] = await Promise.all([
          this.icu(`/activity/${activityId}?intervals=true`),
          this.icu(`/activity/${activityId}/streams.json?types=time,distance,heartrate,velocity_smooth`).catch(() => null),
        ]);
        let splits: any[] = [];
        let drift: any = { value_pct: null, note: "no streams" };
        if (Array.isArray(streams)) {
          const get = (t: string) => streams.find((s: any) => s.type === t)?.data as number[] | undefined;
          splits = kmSplits(get("time") ?? [], get("distance") ?? [], get("heartrate"));
          drift = decoupling(get("time") ?? [], get("velocity_smooth"), get("heartrate"));
        }
        return text({
          summary: slimActivity(activity),
          decoupling: drift,
          km_splits: splits,
          intervals: Array.isArray(activity.icu_intervals) ? activity.icu_intervals.map(slimInterval) : [],
        });
      },
    );

    this.server.tool(
      "getWellness",
      "Daily wellness: resting HR, HRV (rMSSD), sleep, sleep score, VO2max, steps, plus fitness (ctl), fatigue (atl). Form = ctl - atl.",
      {
        days: z.number().optional().describe("Days back, default 7. Ignored when oldest is set."),
        oldest: z.string().optional().describe("Start date YYYY-MM-DD"),
        newest: z.string().optional().describe("End date YYYY-MM-DD"),
      },
      async ({ days = 7, oldest, newest }) => {
        const from = oldest ?? daysAgo(days);
        const to = newest ? `&newest=${newest}` : "";
        const data = await this.icu(`/athlete/${athlete}/wellness?oldest=${from}${to}`);
        const slim = Array.isArray(data)
          ? data.map((w: any) => ({
              date: w.id,
              resting_hr: w.restingHR ?? null,
              hrv: w.hrv ?? null,
              sleep: w.sleepSecs ? mmss(w.sleepSecs / 60)?.replace(":", "h") + "m" : null,
              sleep_score: w.sleepScore ?? null,
              vo2max: w.vo2max ?? null,
              steps: w.steps ?? null,
              weight: w.weight ?? null,
              fitness_ctl: round(w.ctl, 1),
              fatigue_atl: round(w.atl, 1),
              form_tsb: w.ctl != null && w.atl != null ? round(w.ctl - w.atl, 1) : null,
            }))
          : data;
        return text(slim);
      },
    );

    this.server.tool(
      "listUpcomingEvents",
      "Planned workouts and notes from today onwards.",
      { days: z.number().optional().describe("Days ahead, default 14") },
      async ({ days = 14 }) => {
        const data = await this.icu(`/athlete/${athlete}/events?oldest=${daysAgo(0)}&newest=${daysAhead(days)}`);
        return text(Array.isArray(data) ? data.map(slimEvent) : data);
      },
    );

    this.server.tool(
      "getEvents",
      "Planned workouts for any period, including the past. Use it to compare plan vs done: completed_activity shows the activity a planned workout was matched with.",
      {
        oldest: z.string().describe("Start date YYYY-MM-DD"),
        newest: z.string().describe("End date YYYY-MM-DD"),
      },
      async ({ oldest, newest }) => {
        const data = await this.icu(`/athlete/${athlete}/events?oldest=${oldest}&newest=${newest}`);
        return text(Array.isArray(data) ? data.map(slimEvent) : data);
      },
    );

    this.server.tool(
      "createWorkout",
      "Create a planned workout; intervals.icu syncs it to Garmin Connect and the watch. Call getSportSettings first: use HR targets ('- 10m Z2 HR') when the athlete has HR zones, and pace targets ('- 10m Z2 Pace') only when pace zones are set.",
      {
        date: z.string().describe("YYYY-MM-DD"),
        name: z.string(),
        type: z.string().describe("Run, Walk, Ride, Swim, etc."),
        description: z
          .string()
          .describe("intervals.icu workout steps, one per line, e.g. '- 10m Z2 HR\\n\\n4x\\n- 2m Z4 HR\\n- 2m Z1 HR\\n\\n- 5m Z1 HR'"),
      },
      async ({ date, name, type, description }) => {
        const data = await this.icu(`/athlete/${athlete}/events`, {
          method: "POST",
          body: JSON.stringify({ start_date_local: `${date}T00:00:00`, category: "WORKOUT", type, name, description }),
        });
        return text(slimEvent(data));
      },
    );

    this.server.tool(
      "getPaceCurve",
      "Best efforts per distance (400 m to half marathon) over a period, with the activity each came from, plus the critical speed model if intervals.icu fitted one. Good for race predictions and progress.",
      {
        curves: z
          .string()
          .optional()
          .describe("Comma separated periods, e.g. '90d', '1y', '90d,1y' or 'all'. Default '90d,1y'."),
        type: z.string().optional().describe("Sport, default Run"),
        gap: z.boolean().optional().describe("Use gradient adjusted pace, default false"),
      },
      async ({ curves = "90d,1y", type = "Run", gap = false }) => {
        const data = await this.icu(
          `/athlete/${athlete}/pace-curves.json?type=${encodeURIComponent(type)}&curves=${encodeURIComponent(curves)}&gap=${gap}`,
        );
        const list = Array.isArray(data?.list) ? data.list : [];
        return text(
          list.map((c: any) => {
            const dist: number[] = c.distance ?? [];
            const vals: number[] = c.values ?? [];
            const best = CURVE_DISTANCES.map((d) => {
              const i = dist.findIndex((x) => x >= d);
              const secs = interp(dist, vals, d);
              return secs == null
                ? { distance_m: d, time: null, note: "no data: no activity this long in the period" }
                : { distance_m: d, time: mmss(secs), pace: `${mmss((secs / d) * 1000)} /km`, activity: c.activity_id?.[i] ?? null };
            });
            const acts = [...new Set((c.activity_id ?? []).filter(Boolean))] as string[];
            const last = dist.length - 1;
            const longest =
              last >= 0 && vals[last]
                ? {
                    distance_m: Math.round(dist[last]),
                    time: mmss(vals[last]),
                    pace: `${mmss((vals[last] / dist[last]) * 1000)} /km`,
                    activity: c.activity_id?.[last] ?? null,
                  }
                : null;
            return {
              period: c.label ?? c.id,
              from: c.start_date_local,
              to: c.end_date_local,
              best,
              longest_effort: longest,
              activities_in_curve: acts,
              critical_speed:
                acts.length < MIN_RUNS_FOR_MODEL
                  ? `not shown: only ${acts.length} run(s) in the curve, need at least ${MIN_RUNS_FOR_MODEL} for a meaningful model`
                  : (c.paceModels ?? []).map((m: any) => ({
                      model: m.type,
                      pace: paceFromSpeed(m.criticalSpeed),
                      d_prime_m: round(m.dPrime),
                      r2: round(m.r2, 3),
                    })),
            };
          }),
        );
      },
    );

    this.server.tool(
      "getHrCurve",
      "Highest heart rate sustained for 1, 5, 10, 20, 30 and 60 minutes over a period. Helps estimate threshold HR (about the 20-30 min value) and track cardiovascular changes.",
      {
        curves: z.string().optional().describe("Comma separated periods, e.g. '90d', '1y'. Default '90d,1y'."),
        type: z.string().optional().describe("Sport, default Run"),
      },
      async ({ curves = "90d,1y", type = "Run" }) => {
        const data = await this.icu(
          `/athlete/${athlete}/hr-curves.json?type=${encodeURIComponent(type)}&curves=${encodeURIComponent(curves)}`,
        );
        const list = Array.isArray(data?.list) ? data.list : [];
        return text(
          list.map((c: any) => {
            const secs: number[] = c.secs ?? [];
            const vals: number[] = c.values ?? [];
            return {
              period: c.label ?? c.id,
              from: c.start_date_local,
              to: c.end_date_local,
              best: CURVE_SECS.map((s) => {
                const i = secs.findIndex((x) => x >= s);
                return i < 0
                  ? { duration: mmss(s), hr: null, note: "no data: no activity this long in the period" }
                  : { duration: mmss(s), hr: vals[i], activity: c.activity_id?.[i] ?? null };
              }),
            };
          }),
        );
      },
    );

    this.server.tool(
      "getActivityStreams",
      "Second-by-second recordings of one activity, averaged into time buckets: HR, pace, cadence, altitude, step length, vertical oscillation, ground contact time, temperature. Use for drift, cadence drop-off, warm-up behaviour, etc.",
      {
        activityId: z.string().describe("Activity id, e.g. i218551507"),
        bucketSecs: z.number().optional().describe("Seconds per row, default 60. Use 10-30 for short intervals."),
      },
      async ({ activityId, bucketSecs = 60 }) => {
        const types =
          "time,distance,heartrate,velocity_smooth,cadence,altitude,fixed_altitude,step_length,vertical_oscillation,stance_time,temp";
        const streams = await this.icu(`/activity/${activityId}/streams.json?types=${types}`);
        return text(Array.isArray(streams) ? bucketStreams(streams, Math.max(5, bucketSecs)) : streams);
      },
    );

    this.server.tool(
      "getSportSettings",
      "Current zones and thresholds for a sport: LTHR, max HR, HR zones, threshold pace and pace zones.",
      { type: z.string().optional().describe("Sport, default Run") },
      async ({ type = "Run" }) => {
        const s = await this.icu(`/athlete/${athlete}/sport-settings/${encodeURIComponent(type)}`);
        return text({
          id: s.id,
          types: s.types,
          lthr: s.lthr,
          max_hr: s.max_hr,
          hr_zones: s.hr_zones,
          hr_zone_names: s.hr_zone_names,
          hr_load_type: s.hr_load_type,
          threshold_pace: paceFromSpeed(s.threshold_pace),
          threshold_pace_raw: s.threshold_pace,
          pace_zones_pct: s.pace_zones,
          pace_zone_names: s.pace_zone_names,
          pace_units: s.pace_units,
          gap_model: s.gap_model,
          warmup_secs: s.warmup_time,
          cooldown_secs: s.cooldown_time,
        });
      },
    );

    this.server.tool(
      "updateSportSettings",
      "Change thresholds for a sport. Only pass what changes. Confirm with the user before calling. Changing lthr or max_hr recalculates the HR zones.",
      {
        type: z.string().optional().describe("Sport, default Run"),
        lthr: z.number().optional().describe("Lactate threshold heart rate, bpm"),
        max_hr: z.number().optional().describe("Max heart rate, bpm"),
        threshold_pace: z.string().optional().describe("Threshold pace as m:ss per km, e.g. '5:45'"),
        pace_zones_pct: z
          .array(z.number())
          .optional()
          .describe("Pace zone upper bounds as % of threshold pace, e.g. [77.5,87.7,94.3,100,103.4,111.5,999]"),
      },
      async ({ type = "Run", lthr, max_hr, threshold_pace, pace_zones_pct }) => {
        const body: Record<string, unknown> = {};
        if (lthr) body.lthr = lthr;
        if (max_hr) body.max_hr = max_hr;
        if (threshold_pace) {
          const secs = parseMmss(threshold_pace);
          if (!secs) throw new Error("threshold_pace must look like 5:45");
          body.threshold_pace = 1000 / secs; // stored as m/s
        }
        if (pace_zones_pct) body.pace_zones = pace_zones_pct;
        const recalc = lthr || max_hr ? "?recalcHrZones=true" : "";
        const s = await this.icu(`/athlete/${athlete}/sport-settings/${encodeURIComponent(type)}${recalc}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
        return text({
          lthr: s.lthr,
          max_hr: s.max_hr,
          hr_zones: s.hr_zones,
          threshold_pace: paceFromSpeed(s.threshold_pace),
          pace_zones_pct: s.pace_zones,
        });
      },
    );

    this.server.tool(
      "getGear",
      "Shoes and other gear with distance, time, number of activities and retirement status.",
      {},
      async () => {
        const data = await this.icu(`/athlete/${athlete}/gear.json`);
        return text(
          Array.isArray(data)
            ? data.map((g: any) => ({
                id: g.id,
                type: g.type,
                name: g.name,
                distance_km: round((g.distance ?? 0) / 1000, 1),
                hours: round((g.time ?? 0) / 3600, 1),
                activities: g.activities,
                purchased: g.purchased ?? null,
                retired: g.retired ?? null,
                reminders: (g.reminders ?? []).length,
                notes: g.notes ?? null,
              }))
            : data,
        );
      },
    );

    // ----- Garmin Personal API tools -----
    const range = (oldest?: string, newest?: string, days = 7) => ({
      from: oldest ?? daysAgo(days),
      to: newest ?? daysAgo(0),
    });

    this.server.tool(
      "garminStressBodyBattery",
      "From Garmin directly: daily stress (average/max, rest vs stress time) and Body Battery (charged, drained, highest, lowest). Not available via intervals.icu. Long ranges are fetched in 21-day blocks.",
      {
        days: z.number().optional().describe("Days back, default 7. Ignored when oldest is set."),
        oldest: z.string().optional().describe("Start date YYYY-MM-DD"),
        newest: z.string().optional().describe("End date YYYY-MM-DD, default today"),
      },
      async ({ days = 7, oldest, newest }) => {
        const { from, to } = range(oldest, newest, days);
        const [stress, battery] = await Promise.all([
          this.garminChunked(from, to, 21, (s, e) => this.garmin(`/usersummary-service/stats/stress/daily/${s}/${e}`)).catch(
            (e) => ({ error: String(e) }),
          ),
          this.garminChunked(from, to, 21, (s, e) =>
            this.garmin(`/wellness-service/wellness/bodyBattery/reports/daily`, { startDate: s, endDate: e }),
          ).catch((e) => ({ error: String(e) })),
        ]);
        return text({ stress: compact(stress), body_battery: compact(battery) });
      },
    );

    this.server.tool(
      "garminDailySummary",
      "From Garmin directly: full daily summaries (steps, intensity minutes, resting HR, stress, Body Battery, calories, floors, SpO2/respiration where measured).",
      {
        days: z.number().optional().describe("Days back, default 3. Ignored when oldest is set."),
        oldest: z.string().optional().describe("Start date YYYY-MM-DD"),
        newest: z.string().optional().describe("End date YYYY-MM-DD, default today"),
      },
      async ({ days = 3, oldest, newest }) => {
        const { from, to } = range(oldest, newest, days);
        const data = await this.garmin(`/usersummary-service/v2/dailysummaries`, { startDate: from, endDate: to });
        return text(compact(data));
      },
    );

    this.server.tool(
      "garminSleep",
      "From Garmin directly: one night of sleep in detail (stages deep/light/REM/awake, sleep score and its factors, sleep stress, respiration, HRV and Body Battery change overnight).",
      { date: z.string().optional().describe("Date of the morning you woke up, YYYY-MM-DD, default today") },
      async ({ date }) => {
        const data = await this.garmin(`/sleep-service/sleep/dailySleep`, { date: date ?? daysAgo(0) });
        return text(compact(data));
      },
    );

    this.server.tool(
      "garminHrv",
      "From Garmin directly: nightly HRV with Garmin's weekly average, baseline range and HRV status (balanced/unbalanced/low).",
      {
        days: z.number().optional().describe("Days back, default 14. Ignored when oldest is set."),
        oldest: z.string().optional().describe("Start date YYYY-MM-DD"),
        newest: z.string().optional().describe("End date YYYY-MM-DD, default today"),
      },
      async ({ days = 14, oldest, newest }) => {
        const { from, to } = range(oldest, newest, days);
        const data = await this.garmin(`/hrv-service/hrv/daily/${from}/${to}`);
        return text(compact(data));
      },
    );

    this.server.tool(
      "updateWorkout",
      "Change a planned workout (date, name, type or steps).",
      {
        eventId: z.number().describe("Event id from listUpcomingEvents or getEvents"),
        date: z.string().optional().describe("YYYY-MM-DD"),
        name: z.string().optional(),
        type: z.string().optional(),
        description: z.string().optional(),
      },
      async ({ eventId, date, name, type, description }) => {
        const body: Record<string, unknown> = {};
        if (date) body.start_date_local = `${date}T00:00:00`;
        if (name) body.name = name;
        if (type) body.type = type;
        if (description) body.description = description;
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
        return text(slimEvent(data));
      },
    );

    this.server.tool(
      "deleteEvent",
      "Delete a planned workout or note.",
      { eventId: z.number().describe("Event id from listUpcomingEvents or getEvents") },
      async ({ eventId }) => {
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, { method: "DELETE" });
        return text(data);
      },
    );
  }
}

// ---------- password-protected OAuth ----------

const escapeHtml = (v: string) =>
  v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Compare without leaking the password length or matching prefix through timing. */
async function samePassword(given: string, expected: string) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// ---------- shared page chrome ----------

const PAGE_CSS = `
  *{box-sizing:border-box}
  body{margin:0;background:#f4f2ee;color:#1f1e1c;font:15px/1.5 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
  main{max-width:34rem;margin:0 auto;padding:2.5rem 1.25rem 3rem}
  h1{font-size:1.45rem;margin:0 0 .25rem;letter-spacing:-.01em}
  h2{font-size:1.05rem;margin:0 0 .75rem}
  .sub{color:#6b6860;margin:0 0 1.5rem}
  .card{background:#fff;border:1px solid #e3ded4;border-radius:14px;padding:1.1rem 1.2rem;margin-bottom:1rem}
  .row{display:flex;gap:.6rem;align-items:flex-start;padding:.35rem 0}
  .ic{width:1.3rem;flex:none;text-align:center;font-weight:700}
  .ok{color:#2f7a57}.bad{color:#b3412f}.warn{color:#b26a12}.muted{color:#6b6860}
  label{display:block;font-weight:600;margin:.9rem 0 .25rem}
  .hint{font-size:.85rem;color:#6b6860;margin:.2rem 0 0}
  input[type=password],input[type=text]{width:100%;padding:.6rem .7rem;border:1px solid #d6d0c4;border-radius:9px;font:inherit;background:#fffdf9}
  button,.btn{display:inline-block;border:0;border-radius:10px;padding:.65rem 1.1rem;font:inherit;font-weight:600;cursor:pointer;text-decoration:none}
  .primary{background:#2f7a57;color:#fff}.primary:hover{background:#286a4b}
  .ghost{background:transparent;color:#6b6860;padding:.4rem 0}
  .msg{border-radius:10px;padding:.7rem .9rem;margin-bottom:1rem}
  .msg.ok{background:#e7f3ec}.msg.bad{background:#f8e6e2}
  code{background:#f0ece4;border-radius:6px;padding:.1rem .35rem;font-size:.9em;word-break:break-all}
  a{color:#2f7a57}
`;

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${PAGE_CSS}</style><main>${body}</main></html>`;
}

const HTML = { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" };

function loginPage(state: string, error: string) {
  return page(
    "Connect Claude",
    `<h1>Connect Claude</h1><p class="sub">Enter the password you chose when you deployed this server.</p>
     ${error ? `<div class="msg bad">${escapeHtml(error)}</div>` : ""}
     <form method="post" class="card">
       <input type="hidden" name="state" value="${escapeHtml(state)}">
       <input type="password" name="password" placeholder="Password" autofocus required>
       <p style="margin:.8rem 0 0"><button class="primary">Authorize</button></p>
     </form>`,
  );
}

// ---------- setup page session (signed cookie, no storage) ----------

const COOKIE = "gcm_setup";
const SESSION_HOURS = 12;

async function hmac(secret: string, msg: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function makeSession(env: Env) {
  const exp = Date.now() + SESSION_HOURS * 3600_000;
  return `${exp}.${await hmac(env.MCP_PASSWORD, `setup:${exp}`)}`;
}

async function hasSession(request: Request, env: Env) {
  const raw = (request.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  if (!raw || !env.MCP_PASSWORD) return false;
  const [exp, sig] = raw.slice(COOKIE.length + 1).split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return samePassword(sig, await hmac(env.MCP_PASSWORD, `setup:${exp}`));
}

const sessionCookie = (value: string, maxAge: number) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

/** Reject form posts that come from another site (on top of the SameSite cookie). */
function sameOrigin(request: Request, url: URL) {
  const origin = request.headers.get("origin");
  return !origin || origin === url.origin;
}

// ---------- setup page ----------

function setupLoginPage(error = "") {
  return page(
    "Garmin for Claude: setup",
    `<h1>Garmin for Claude</h1><p class="sub">Sign in with the password you chose when you deployed this server.</p>
     ${error ? `<div class="msg bad">${escapeHtml(error)}</div>` : ""}
     <form method="post" action="/setup/login" class="card">
       <input type="password" name="password" placeholder="Password" autofocus required>
       <p style="margin:.8rem 0 0"><button class="primary">Sign in</button></p>
     </form>`,
  );
}

const mask = (v?: string) => (v ? `saved, ends in ${escapeHtml(v.slice(-4))}` : "");

async function setupPage(env: Env, url: URL, messages: { ok?: string[]; bad?: string[] } = {}, override?: Partial<Config>) {
  const cfg = { ...(await loadConfig(env)), ...override };
  const [icu, garmin] = await Promise.all([
    cfg.intervalsKey ? testIntervals(cfg.intervalsKey) : Promise.resolve(null),
    cfg.garminKey ? testGarmin(cfg.garminKey) : Promise.resolve(null),
  ]);

  const row = (cls: string, icon: string, html: string) => `<div class="row"><span class="ic ${cls}">${icon}</span><div>${html}</div></div>`;
  const icuRow = !icu
    ? row("bad", "✕", "<b>intervals.icu</b>: not connected yet. Add your API key below.")
    : icu.ok
      ? row("ok", "✓", `<b>intervals.icu</b>: connected as ${escapeHtml(String(icu.name))}`)
      : row("bad", "✕", `<b>intervals.icu</b>: ${escapeHtml(icu.error)}`);
  const garminRow = !garmin
    ? row("muted", "–", "<b>Garmin Personal API</b>: optional, not set. Adds stress and Body Battery.")
    : garmin.ok
      ? row("ok", "✓", "<b>Garmin Personal API</b>: working")
      : row("bad", "✕", `<b>Garmin Personal API</b>: ${escapeHtml(garmin.error)}`);
  const uploadRow = row(
    "warn",
    "!",
    `<b>Workouts to your watch</b>: check that <i>Upload planned workouts</i> is on in <a href="https://intervals.icu/settings" target="_blank" rel="noopener">intervals.icu settings</a>, under Garmin. This can't be checked from here.`,
  );

  const mcpUrl = `${url.origin}/mcp`;
  const installLink = `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${encodeURIComponent(
    "Garmin",
  )}&connectorUrl=${encodeURIComponent(mcpUrl)}`;
  const ready = !!icu && icu.ok;

  const notes = [
    ...(messages.ok ?? []).map((m) => `<div class="msg ok">${escapeHtml(m)}</div>`),
    ...(messages.bad ?? []).map((m) => `<div class="msg bad">${escapeHtml(m)}</div>`),
  ].join("");

  return page(
    "Garmin for Claude: setup",
    `<h1>Garmin for Claude</h1><p class="sub">Your own server. Keys are stored in your Cloudflare account only.</p>
     ${notes}
     <section class="card"><h2>Status</h2>${icuRow}${garminRow}${uploadRow}</section>

     <form method="post" action="/setup/save" class="card">
       <h2>Keys</h2>
       <label for="ik">intervals.icu API key</label>
       <input id="ik" type="password" name="intervals_key" autocomplete="off" placeholder="${cfg.intervalsKey ? mask(cfg.intervalsKey) : "Paste your key"}">
       <p class="hint">In intervals.icu: Settings &rsaquo; Developer Settings &rsaquo; API Key.${
         cfg.intervalsSource === "Cloudflare secret" ? " Currently taken from a Cloudflare secret; a key saved here replaces it." : ""
       }</p>
       <label for="gk">Garmin Personal API key <span class="muted" style="font-weight:400">(optional)</span></label>
       <input id="gk" type="password" name="garmin_key" autocomplete="off" placeholder="${cfg.garminKey ? mask(cfg.garminKey) : "Paste your key"}">
       <p class="hint">Create one at <a href="https://connect.garmin.com/app/settings/personalApiToken" target="_blank" rel="noopener">Garmin Connect &rsaquo; Personal API</a>.${
         cfg.garminSource === "setup page"
           ? ` <label style="display:inline;font-weight:400"><input type="checkbox" name="garmin_remove" value="1"> remove saved key</label>`
           : ""
       }</p>
       <p style="margin:1rem 0 0"><button class="primary">Save and test</button></p>
       <p class="hint">Leave a field empty to keep the current key.</p>
     </form>

     <section class="card"><h2>Connect to Claude</h2>
       ${
         ready
           ? `<p style="margin:0 0 .9rem">Opens Claude with this server filled in. Confirm, then sign in with your password.</p>
              <a class="btn primary" href="${escapeHtml(installLink)}" target="_blank" rel="noopener">Add to Claude</a>`
           : `<p class="muted" style="margin:0 0 .5rem">Connect intervals.icu first, then the button appears here.</p>`
       }
       <p class="hint" style="margin-top:.9rem">Adding it by hand? Use <code>${escapeHtml(mcpUrl)}</code> in Claude &rsaquo; Settings &rsaquo; Connectors &rsaquo; Add custom connector.</p>
     </section>

     <form method="post" action="/setup/logout"><button class="ghost">Sign out</button></form>`,
  );
}

async function handleSetup(request: Request, env: Env, url: URL): Promise<Response> {
  if (!env.MCP_PASSWORD) {
    return new Response(page("Setup", `<h1>Almost there</h1><div class="msg bad">MCP_PASSWORD is not set on this server. Add it as a secret in Cloudflare and redeploy.</div>`), {
      status: 500,
      headers: HTML,
    });
  }
  const post = request.method === "POST";
  if (post && !sameOrigin(request, url)) return new Response("Forbidden", { status: 403 });

  if (url.pathname === "/setup/login" && post) {
    const form = await request.formData();
    if (!(await samePassword(String(form.get("password") ?? ""), env.MCP_PASSWORD))) {
      await new Promise((r) => setTimeout(r, 1000)); // slow down guessing
      return new Response(setupLoginPage("Wrong password."), { status: 401, headers: HTML });
    }
    return new Response(null, {
      status: 303,
      headers: { location: "/", "set-cookie": sessionCookie(await makeSession(env), SESSION_HOURS * 3600) },
    });
  }

  if (url.pathname === "/setup/logout" && post) {
    return new Response(null, { status: 303, headers: { location: "/", "set-cookie": sessionCookie("", 0) } });
  }

  if (!(await hasSession(request, env))) {
    if (post) return new Response(null, { status: 303, headers: { location: "/" } });
    return new Response(setupLoginPage(), { headers: HTML });
  }

  if (url.pathname === "/setup/save" && post) {
    const form = await request.formData();
    const ok: string[] = [];
    const bad: string[] = [];
    const override: Partial<Config> = {};

    const ik = String(form.get("intervals_key") ?? "").trim();
    if (ik) {
      const t = await testIntervals(ik);
      if (t.ok) {
        await env.OAUTH_KV.put(CFG_INTERVALS, ik);
        Object.assign(override, { intervalsKey: ik, intervalsSource: "setup page" });
        ok.push(`intervals.icu key saved. Connected as ${t.name}.`);
      } else bad.push(`intervals.icu key not saved: ${t.error}`);
    }

    const gk = String(form.get("garmin_key") ?? "").trim();
    if (form.get("garmin_remove") && !gk) {
      await env.OAUTH_KV.delete(CFG_GARMIN);
      const fallback = usable(env.GARMIN_PERSONAL_API_KEY);
      Object.assign(override, { garminKey: fallback, garminSource: fallback ? "Cloudflare secret" : "not set" });
      ok.push("Garmin key removed.");
    } else if (gk) {
      const t = await testGarmin(gk);
      if (t.ok) {
        await env.OAUTH_KV.put(CFG_GARMIN, gk);
        Object.assign(override, { garminKey: gk, garminSource: "setup page" });
        ok.push("Garmin key saved and working.");
      } else bad.push(`Garmin key not saved: ${t.error}`);
    }

    if (!ik && !gk && !form.get("garmin_remove")) bad.push("Nothing to save: paste a key first.");
    if (ok.length) ok.push("Claude picks up new keys within a minute.");
    return new Response(await setupPage(env, url, { ok, bad }, override), { headers: HTML });
  }

  return new Response(await setupPage(env, url), { headers: HTML });
}

// ---------- routing for everything that isn't /mcp or the OAuth endpoints ----------

const defaultHandler = {
  async fetch(request: Request, env: Env & { OAUTH_PROVIDER: any }) {
    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname.startsWith("/setup/")) return handleSetup(request, env, url);
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });

    if (request.method === "GET") {
      const info = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      return new Response(loginPage(btoa(JSON.stringify(info)), ""), { headers: HTML });
    }

    const body = await request.formData();
    const state = String(body.get("state") ?? "");
    if (!env.MCP_PASSWORD) {
      return new Response(loginPage(state, "MCP_PASSWORD is not set on the server."), { status: 500, headers: HTML });
    }
    if (!(await samePassword(String(body.get("password") ?? ""), env.MCP_PASSWORD))) {
      await new Promise((r) => setTimeout(r, 1000)); // slow down guessing
      return new Response(loginPage(state, "Wrong password."), { status: 401, headers: HTML });
    }

    let info: any;
    try {
      info = JSON.parse(atob(state));
    } catch {
      return new Response(loginPage("", "Login expired. Start again from Claude."), { status: 400, headers: HTML });
    }
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: info,
      userId: "owner",
      metadata: {},
      scope: info.scope ?? [],
      props: {},
    });
    return Response.redirect(redirectTo, 302);
  },
};

export default new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: MyMCP.serve("/mcp") as any,
  defaultHandler: defaultHandler as any,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});
