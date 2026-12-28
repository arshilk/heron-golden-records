import { createApp } from "./app.ts";
import type { Config } from "./app.ts";
import type { Db } from "./db.ts";

// Adding a tenant: create a D1 database, bind it in wrangler.jsonc, list it in TENANTS.
let config: Config | undefined;
export default createApp((env) => (config ??= {
  databases: Object.fromEntries(Object.entries(env.TENANTS as Record<string, string>).map(([tenant, binding]) => [tenant, env[binding] as Db])),
  keys: JSON.parse(env.API_KEYS),
  sessionSecret: env.SESSION_SECRET,
  asOf: env.AS_OF_DATE,
  allow: async (key) => (await env.LIMITER.limit({ key })).success,
}));
