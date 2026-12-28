import type { Context } from "hono";
import { hmac, sha256 } from "./hash.ts";

export type Role = "admin" | "care_manager" | "agent";
export interface Principal { tenant: string; role: Role; name: string }
/** Only hashes of keys are configured, so the config itself does not grant access. */
export interface ApiKey extends Principal { sha256: string }

export const SESSION_MINUTES = 15;
const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const unb64 = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)));

export function bearer(c: Context): string | null {
  return /^Bearer (\S+)$/.exec(c.req.header("authorization") ?? "")?.[1] ?? null;
}
export async function keyPrincipal(token: string, keys: ApiKey[]): Promise<Principal | null> {
  const hash = await sha256(token);
  const key = keys.find((k) => k.sha256 === hash);
  return key ? { tenant: key.tenant, role: key.role, name: key.name } : null;
}
export async function createSession(p: Principal, secret: string, now = Date.now()) {
  const exp = now + SESSION_MINUTES * 60_000;
  const body = b64(JSON.stringify({ ...p, exp }));
  return { token: `s.${body}.${await hmac(secret, body)}`, expires_at: new Date(exp).toISOString() };
}
export async function sessionPrincipal(token: string, secret: string, now = Date.now()): Promise<Principal | null> {
  const [prefix, body, sig] = token.split(".");
  if (prefix !== "s" || !body || !sig) return null;
  // Compare hashes of the signatures so timing reveals nothing useful.
  if ((await sha256(sig)) !== (await sha256(await hmac(secret, body)))) return null;
  const { exp, tenant, role, name } = JSON.parse(unb64(body));
  return exp > now ? { tenant, role, name } : null;
}
