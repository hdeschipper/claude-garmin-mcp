// Secrets set in Cloudflare (Settings > Variables and Secrets) or .dev.vars locally.
// `wrangler types` does not know about secrets, so they are declared here.
// GARMIN_PERSONAL_API_KEY is optional: it enables the garmin* tools.
interface __BaseEnv_Env { INTERVALS_API_KEY: string; INTERVALS_ATHLETE_ID: string; MCP_PASSWORD: string; GARMIN_PERSONAL_API_KEY?: string }
