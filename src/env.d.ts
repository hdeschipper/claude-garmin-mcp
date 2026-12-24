// Bindings and secrets. `wrangler types` does not know about secrets, so they are declared here.
interface __BaseEnv_Env {
  OAUTH_KV: KVNamespace;
  /** Required: the password for the setup page and for connecting Claude. */
  MCP_PASSWORD: string;
  /** Optional fallback; normally entered on the setup page. */
  INTERVALS_API_KEY?: string;
  /** Optional fallback; normally entered on the setup page. */
  GARMIN_PERSONAL_API_KEY?: string;
}
