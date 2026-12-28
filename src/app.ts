import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { bearer, createSession, keyPrincipal, sessionPrincipal } from "./auth.ts";
import type { ApiKey, Principal, Role } from "./auth.ts";
import type { Db } from "./db.ts";
import { applyChange, daysLeft, gapPoints, readSettings, writeSettings } from "./deadline.ts";
import { hashOf, sha256 } from "./hash.ts";
import { ingest, rebuild } from "./ingest.ts";
import { isoDate, isoTime } from "./validate.ts";
import { metrics, present, status, statusPage } from "./views.ts";
import type { Status } from "./views.ts";

export interface Config {
  /** One database per tenant. A principal can only ever reach its own. */
  databases: Record<string, Db>;
  keys: ApiKey[];
  sessionSecret: string;
  /** "Today" for worklists. The sample data is a snapshot, so the demo pins it. */
  asOf?: string;
  /** Returns false when the caller is over its limit. */
  allow: (caller: string) => Promise<boolean>;
  log?: (entry: Record<string, unknown>) => void;
}
type Env = { Variables: { principal: Principal; config: Config; db: Db; requestId: string; route?: string } };

const OUTCOMES = ["reached", "voicemail", "no_answer", "wrong_number", "opted_out", "deceased"];
export const DAILY_CAPACITY = 20;
export const COOLDOWN_DAYS = 7;
const MAX_ROWS = 500;
const fail = (code: 400 | 401 | 403 | 404 | 409 | 422, message: string) => new HTTPException(code, { message });

function limitParam(c: Context, fallback: number, max: number) {
  const raw = c.req.query("limit");
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw fail(400, `limit must be a whole number from 1 to ${max}`);
  return n;
}
async function jsonBody(c: Context): Promise<Record<string, any>> {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw fail(400, "Body must be a JSON object");
  return body;
}
/** Care managers work their own panel; agents and admins may ask for any panel in their tenant. */
function panel(c: Context<Env>, required: boolean): string | null {
  const p = c.get("principal");
  const asked = c.req.query("care_manager")?.trim() || null;
  if (p.role === "care_manager") {
    if (asked && asked !== p.name) throw fail(403, "Care managers can only read their own panel");
    return p.name;
  }
  if (!asked && required) throw fail(400, "care_manager is required, for example ?care_manager=Brooks%20T.");
  return asked;
}

/** Today where the members are. In UTC the date would flip during their afternoon. */
const planToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver" }).format(new Date());
const daysSince = (at: string, asOf: string) => Math.floor((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(at)) / 86_400_000);

export function createApp(getConfig: (env: any) => Config) {
  const app = new Hono<Env>();

  app.use(async (c, next) => {
    const started = Date.now();
    const config = getConfig(c.env);
    c.set("config", config);
    c.set("requestId", crypto.randomUUID());
    await next();
    c.header("server-timing", `app;dur=${Date.now() - started}`);
    c.header("x-request-id", c.get("requestId"));
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
    c.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
    // Shared workstations: nothing about a member may stay in a browser cache.
    if (!c.res.headers.has("cache-control")) c.header("cache-control", "no-store");
    const p = c.get("principal") as Principal | undefined;
    // The route pattern, never the URL: no IDs, query strings, bodies or names are logged.
    (config.log ?? ((e) => console.log(JSON.stringify(e))))({
      level: c.res.status >= 500 ? "error" : "info", event: "request", request_id: c.get("requestId"), method: c.req.method,
      route: c.get("route") ?? "unmatched", status: c.res.status, ms: Date.now() - started, tenant: p?.tenant, role: p?.role,
    });
  });
  app.onError((err, c) => {
    const id = c.get("requestId");
    if (err instanceof HTTPException) return c.json({ error: err.message || "Request failed", request_id: id }, err.status);
    // The message could quote data, so only the error type is logged.
    (c.get("config").log ?? ((e) => console.log(JSON.stringify(e))))({ level: "error", event: "unhandled", request_id: id, error: err.name });
    return c.json({ error: "Something went wrong on our side", request_id: id }, 500);
  });
  app.notFound((c) => c.json({ error: "No such endpoint. See / for the list." }, 404));

  const route = (pattern: string) => async (c: Context<Env>, next: () => Promise<void>) => {
    c.set("route", pattern);
    await next();
  };
  const need = (...roles: Role[]) => async (c: Context<Env>, next: () => Promise<void>) => {
    const { config } = c.var;
    const token = bearer(c);
    const caller = token ? `t:${(await sha256(token)).slice(0, 16)}` : `ip:${c.req.header("cf-connecting-ip") ?? "local"}`;
    if (!(await config.allow(caller))) {
      c.header("retry-after", "10");
      return c.json({ error: "Too many requests. Wait and try again." }, 429);
    }
    if (!token) throw fail(401, "Send an Authorization: Bearer token");
    const session = await sessionPrincipal(token, config.sessionSecret);
    const p = session ?? (await keyPrincipal(token, config.keys));
    if (!p) throw fail(401, "Token is not valid or has expired");
    if (p.role === "care_manager" && !session) throw fail(401, "Care manager keys must be exchanged at POST /v1/sessions first");
    const db = Object.hasOwn(config.databases, p.tenant) ? config.databases[p.tenant] : undefined;
    if (!db) throw fail(403, "Tenant is not configured");
    c.set("principal", p);
    c.set("db", db);
    if (!roles.includes(p.role)) throw fail(403, `This endpoint needs one of these roles: ${roles.join(", ")}`);
    await next();
  };
  const member = async (c: Context<Env>) => {
    const p = c.get("principal");
    const row = await c.get("db").prepare("SELECT * FROM members WHERE tenant_id=? AND public_id=?").bind(p.tenant, c.req.param("id")).first<any>();
    // Same answer for "not in your panel" and "does not exist", so IDs cannot be probed.
    if (!row || (p.role === "care_manager" && row.care_manager !== p.name)) throw fail(404, "Member not found");
    return row;
  };
  // Status counts scan the table and need no token, so each instance runs them at most once every 10 seconds.
  let cached: { at: number; value: Status[] } | undefined;
  const everyStatus = async (c: Context<Env>) => {
    if (!cached || Date.now() - cached.at > 10_000) {
      const value = await Promise.all(Object.entries(c.get("config").databases).map(([tenant, db]) => status(db, tenant)));
      cached = { at: Date.now(), value };
    }
    return cached.value;
  };

  app.get("/", route("/"), (c) => c.json({
    service: "heron-golden-records",
    open: ["GET /healthz", "GET /readyz", "GET /status", "GET /status.json", "GET /metrics"],
    with_token: [
      "POST /v1/sessions", "GET /v1/members?care_manager=&gap=&limit=&cursor=", "GET /v1/members/{id}", "POST /v1/members/lookup {member_key}",
      "GET /v1/today?care_manager=", "GET /v1/worklist?care_manager=&limit=", "POST /v1/members/{id}/outcomes {outcome, occurred_at}", "GET /v1/members/{id}/audit",
      "POST /v1/ingest/members", "POST /v1/ingest/claims", "GET /v1/admin/rejected", "GET /v1/admin/review", "GET, PATCH /v1/admin/deadline",
    ],
  }));
  app.get("/healthz", route("/healthz"), (c) => c.json({ status: "ok" }));
  app.get("/readyz", route("/readyz"), async (c) => {
    const checks = await Promise.all(Object.entries(c.get("config").databases).map(async ([tenant, db]) => {
      try {
        await db.prepare("SELECT 1 FROM members LIMIT 1").first();
        return [tenant, "ok"];
      } catch {
        return [tenant, "unavailable"];
      }
    }));
    const ready = checks.length > 0 && checks.every(([, s]) => s === "ok");
    return c.json({ status: ready ? "ready" : "not_ready", databases: Object.fromEntries(checks) }, ready ? 200 : 503);
  });
  // Aggregates only, so these are open to monitoring and need no token.
  app.get("/status", route("/status"), async (c) => c.html(statusPage(await everyStatus(c))));
  app.get("/status.json", route("/status.json"), async (c) => c.json({ tenants: await everyStatus(c) }));
  app.get("/metrics", route("/metrics"), async (c) => c.text(metrics(await everyStatus(c))));

  // Shared workstations: a browser app holds a 15-minute session, never the long-lived key.
  app.post("/v1/sessions", route("/v1/sessions"), async (c) => {
    const { config } = c.var;
    if (!(await config.allow(`session:${c.req.header("cf-connecting-ip") ?? "local"}`))) {
      c.header("retry-after", "10");
      return c.json({ error: "Too many requests. Wait and try again." }, 429);
    }
    const token = bearer(c);
    const p = token && (await keyPrincipal(token, config.keys));
    if (!p) throw fail(401, "Send a valid API key as the bearer token");
    return c.json(await createSession(p, config.sessionSecret), 201);
  });

  app.get("/v1/members", route("/v1/members"), need("admin", "care_manager", "agent"), async (c) => {
    const p = c.get("principal");
    const limit = limitParam(c, 50, 200);
    const where = ["tenant_id=?"];
    const params: unknown[] = [p.tenant];
    const cm = panel(c, false);
    if (cm) { where.push("care_manager=?"); params.push(cm); }
    const gap = c.req.query("gap");
    if (gap) {
      where.push("EXISTS (SELECT 1 FROM json_each(gaps) g WHERE json_extract(g.value,'$.measure')=? AND json_extract(g.value,'$.status')='open')");
      params.push(gap.toUpperCase());
    }
    const cursor = c.req.query("cursor");
    if (cursor) { where.push("public_id>?"); params.push(cursor); }
    const { results } = await c.get("db").prepare(`SELECT * FROM members WHERE ${where.join(" AND ")} ORDER BY public_id LIMIT ?`).bind(...params, limit + 1).all<any>();
    const rows = results.slice(0, limit);
    return c.json({ data: rows.map((r) => present(r, p)), next_cursor: results.length > limit ? rows.at(-1).public_id : null });
  });

  // member_key goes in the body: a member identifier does not belong in a URL.
  app.post("/v1/members/lookup", route("/v1/members/lookup"), need("admin", "care_manager", "agent"), async (c) => {
    const p = c.get("principal");
    const { member_key } = await jsonBody(c);
    if (typeof member_key !== "string") throw fail(400, "member_key is required");
    const row = await c.get("db").prepare("SELECT * FROM members WHERE tenant_id=? AND member_key=?").bind(p.tenant, member_key).first<any>();
    if (!row || (p.role === "care_manager" && row.care_manager !== p.name)) throw fail(404, "Member not found");
    return c.json(present(row, p));
  });

  app.get("/v1/members/:id", route("/v1/members/:id"), need("admin", "care_manager", "agent"), async (c) => {
    if (c.req.param("id")!.startsWith("SYN-")) throw fail(400, "Use the opaque id here. To find it from a member_key, POST it to /v1/members/lookup.");
    return c.json(present(await member(c), c.get("principal")));
  });

  // The call list for today. Same eligibility as the worklist, plus a phone we may and can call.
  // The deadline weight is worked out here, at read time: it changes with the date, not with the member.
  app.get("/v1/today", route("/v1/today"), need("admin", "care_manager", "agent"), async (c) => {
    const p = c.get("principal");
    const cm = panel(c, true);
    const asOf = c.get("config").asOf ?? planToday();
    const cutoff = new Date(Date.parse(`${asOf}T00:00:00Z`) - COOLDOWN_DAYS * 86_400_000).toISOString();
    const db = c.get("db");
    const settings = await readSettings(db, p.tenant);
    const eligible = `tenant_id=?1 AND care_manager=?2 AND contact_allowed=1 AND open_gap_count>0
      AND reachable=1 AND contact_phone=1 AND (last_contact_at IS NULL OR last_contact_at<?3)`;
    // Ranked inside the database, so a panel of 10,000 still sends back only 20 rows.
    const special = Object.fromEntries(Object.keys(settings.measure_year_end).map((m) => [m, gapPoints(settings, m, asOf)]));
    const [list, count] = await db.batch([
      db.prepare(`SELECT *, (SELECT sum(coalesce((SELECT w.value FROM json_each(?4) w WHERE w.key=json_extract(g.value,'$.measure')), ?5))
            FROM json_each(members.gaps) g WHERE json_extract(g.value,'$.status')='open') AS points
          FROM members WHERE ${eligible}
          ORDER BY points DESC, open_gap_count DESC, risk_tier DESC, last_contact_at, member_key LIMIT ?6`)
        .bind(p.tenant, cm, cutoff, JSON.stringify(special), gapPoints(settings, "", asOf), DAILY_CAPACITY),
      db.prepare(`SELECT count(*) n FROM members WHERE ${eligible}`).bind(p.tenant, cm, cutoff),
    ]);
    const ranked = list.results.map((row) => ({
      row, points: row.points as number,
      open: (JSON.parse(row.gaps) as { measure: string; status: string }[]).filter((g) => g.status === "open")
        .map((g) => ({ measure: g.measure, days_left: daysLeft(settings, g.measure, asOf), points: gapPoints(settings, g.measure, asOf) })),
    }));
    return c.json({
      care_manager: cm, as_of: asOf, callable: count.results[0].n, returned: ranked.length,
      deadline_weight: settings,
      ranking: "gap points (1 per open gap, plus the weight if its measure year ends inside the window), then higher risk tier, then longest since contact",
      data: ranked.map(({ row, open, points }, i) => ({
        rank: i + 1, points,
        reasons: [
          ...open.map((g) => `${g.measure} open${g.points > 1 ? `, measure year ends in ${g.days_left} days` : ""}`),
          `risk tier ${row.risk_tier ?? "unknown"}`,
          row.last_contact_at ? `last contacted ${daysSince(row.last_contact_at, asOf)} days ago` : "never contacted",
          ...(row.enrollment_status === "pending" ? ["confirm enrollment, it is pending"] : []),
        ],
        member: present(row, p),
      })),
    });
  });

  app.get("/v1/worklist", route("/v1/worklist"), need("admin", "care_manager", "agent"), async (c) => {
    const p = c.get("principal");
    const cm = panel(c, true);
    const limit = limitParam(c, DAILY_CAPACITY, 100);
    const asOf = c.get("config").asOf ?? planToday();
    const cutoff = new Date(Date.parse(`${asOf}T00:00:00Z`) - COOLDOWN_DAYS * 86_400_000).toISOString();
    const db = c.get("db");
    const [list, counts] = await db.batch([
      // Matches the partial index members_worklist, so this reads the top of an ordered list and stops.
      db.prepare(`SELECT * FROM members WHERE tenant_id=? AND care_manager=? AND contact_allowed=1 AND open_gap_count>0
          AND (last_contact_at IS NULL OR last_contact_at<?)
        ORDER BY reachable DESC, open_gap_count DESC, risk_tier DESC, last_contact_at, member_key LIMIT ?`).bind(p.tenant, cm, cutoff, limit),
      db.prepare(`SELECT count(*) panel, coalesce(sum(enrollment_status='deceased'),0) deceased,
          coalesce(sum(do_not_contact=1 AND enrollment_status<>'deceased'),0) opted_out,
          coalesce(sum(contact_allowed=0 AND do_not_contact=0 AND enrollment_status<>'deceased'),0) not_enrolled,
          coalesce(sum(contact_allowed=1 AND open_gap_count=0),0) no_open_gap,
          coalesce(sum(contact_allowed=1 AND open_gap_count>0 AND last_contact_at>=?),0) contacted_recently
        FROM members WHERE tenant_id=? AND care_manager=?`).bind(cutoff, p.tenant, cm),
    ]);
    const { panel: size, ...excluded } = counts.results[0];
    const eligible = size - Object.values<number>(excluded).reduce((a, b) => a + b, 0);
    return c.json({
      care_manager: cm, as_of: asOf, eligible, returned: list.results.length, panel_size: size, excluded,
      ranking: "reachable first, then more open gaps, then higher risk tier, then longest since contact",
      data: list.results.map((r: any, i: number) => {
        const days = r.last_contact_at && Math.floor((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(r.last_contact_at)) / 86_400_000);
        return {
          rank: i + 1,
          reasons: [
            `${r.open_gap_count} open gap${r.open_gap_count === 1 ? "" : "s"}`,
            `risk tier ${r.risk_tier ?? "unknown"}`,
            days === null ? "never contacted" : `last contacted ${days} days ago`,
            ...(r.reachable ? [] : ["needs a working phone number first"]),
            ...(r.enrollment_status === "pending" ? ["confirm enrollment, it is pending"] : []),
          ],
          member: present(r, p),
        };
      }),
    });
  });

  app.post("/v1/members/:id/outcomes", route("/v1/members/:id/outcomes"), need("admin", "care_manager", "agent"), async (c) => {
    const p = c.get("principal");
    const body = await jsonBody(c);
    const extra = Object.keys(body).filter((k) => k !== "outcome" && k !== "occurred_at");
    // No free text: notes are where health details leak in.
    if (extra.length) throw fail(422, "Only outcome and occurred_at are accepted");
    if (!OUTCOMES.includes(body.outcome)) throw fail(422, `outcome must be one of: ${OUTCOMES.join(", ")}`);
    const occurred = body.occurred_at === undefined ? new Date().toISOString() : isoTime(body.occurred_at);
    if (!occurred) throw fail(422, "occurred_at must be an ISO timestamp with a time zone");
    if (Date.parse(occurred) > Date.now() + 5 * 60_000) throw fail(422, "occurred_at is in the future");
    const row = await member(c);
    const request_hash = await hashOf({ outcome: body.outcome, occurred_at: body.occurred_at === undefined ? null : occurred });
    // Without a key, the same outcome at the same moment is treated as the same event.
    const key = c.req.header("idempotency-key")?.slice(0, 200) ?? `auto:${await hashOf([body.outcome, occurred])}`;
    const db = c.get("db");
    const now = new Date().toISOString();
    const [inserted, stored] = await db.batch([
      db.prepare(`INSERT INTO outcomes (tenant_id, member_key, idempotency_key, request_hash, outcome, occurred_at, recorded_by, recorded_at)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING 1 AS created`).bind(p.tenant, row.member_key, key, request_hash, body.outcome, occurred, p.name, now),
      db.prepare("SELECT request_hash, outcome, occurred_at, recorded_at FROM outcomes WHERE tenant_id=? AND member_key=? AND idempotency_key=?").bind(p.tenant, row.member_key, key),
    ]);
    const { request_hash: storedHash, ...saved } = stored.results[0];
    if (storedHash !== request_hash) throw fail(409, "This Idempotency-Key was already used with a different outcome");
    await rebuild(db, p.tenant, [row.member_key], p.name, `outcome:${body.outcome}`, now);
    const created = inserted.results.length > 0;
    return c.json({ created, outcome: saved, member: present(await member(c), p) }, created ? 201 : 200);
  });

  app.get("/v1/members/:id/audit", route("/v1/members/:id/audit"), need("admin"), async (c) => {
    const row = await member(c);
    const { results } = await c.get("db").prepare("SELECT at, actor, action, changed_fields FROM audit_log WHERE tenant_id=? AND public_id=? ORDER BY input_rev DESC LIMIT 100")
      .bind(c.get("principal").tenant, row.public_id).all<any>();
    return c.json({ data: results.map((r) => ({ ...r, changed_fields: JSON.parse(r.changed_fields) })) });
  });

  const tooBig = bodyLimit({ maxSize: 1_000_000, onError: (c) => c.json({ error: "Body is over 1 MB. Send one page at a time." }, 413) });
  app.post("/v1/ingest/:source{members|claims}", route("/v1/ingest/:source"), need("admin"), tooBig, async (c) => {
    const source = c.req.param("source") as "members" | "claims";
    const body = await jsonBody(c);
    if (!Array.isArray(body.data)) throw fail(400, "Body must be an export page with a data list");
    if (body.data.length > MAX_ROWS) throw fail(422, `Send at most ${MAX_ROWS} rows per request`);
    const snapshot = isoDate(body.snapshot_date);
    if (source === "members" && !snapshot) throw fail(422, "snapshot_date is required: it is the event time of every row");
    const whole = (v: unknown) => (Number.isInteger(v) ? (v as number) : null);
    const p = c.get("principal");
    return c.json(await ingest(c.get("db"), p.tenant, source, body.data, { snapshot_date: snapshot, page: whole(body.page), total_pages: whole(body.total_pages) }, p.name));
  });

  app.get("/v1/admin/rejected", route("/v1/admin/rejected"), need("admin"), async (c) => {
    const { results } = await c.get("db").prepare("SELECT source, reason, row_hash, first_seen_at, payload FROM rejected_rows WHERE tenant_id=? ORDER BY first_seen_at DESC, row_hash LIMIT ?")
      .bind(c.get("principal").tenant, limitParam(c, 50, 200)).all<any>();
    return c.json({ data: results.map((r) => ({ ...r, payload: JSON.parse(r.payload) })) });
  });
  app.get("/v1/admin/review", route("/v1/admin/review"), need("admin"), async (c) => {
    const { tenant } = c.get("principal");
    const db = c.get("db");
    const [flagged, dupes] = await db.batch([
      db.prepare("SELECT public_id id, flags FROM members WHERE tenant_id=? AND flags LIKE '%review:%' ORDER BY public_id LIMIT 200").bind(tenant),
      db.prepare(`SELECT json_group_array(public_id) ids FROM members WHERE tenant_id=? AND birth_year IS NOT NULL
        GROUP BY last_name, first_name, birth_year HAVING count(*)>1 LIMIT 200`).bind(tenant),
    ]);
    return c.json({
      flagged: flagged.results.map((r) => ({ id: r.id, flags: JSON.parse(r.flags).filter((f: string) => f.startsWith("review:")) })),
      possible_duplicates: dupes.results.map((r) => ({ ids: JSON.parse(r.ids), reason: "same name and birth year, different member_key" })),
    });
  });
  // Tune or switch off the deadline weight without a redeploy. Takes effect on the next read.
  app.get("/v1/admin/deadline", route("/v1/admin/deadline"), need("admin"), async (c) => c.json(await readSettings(c.get("db"), c.get("principal").tenant)));
  app.patch("/v1/admin/deadline", route("/v1/admin/deadline"), need("admin"), async (c) => {
    const p = c.get("principal");
    const next = applyChange(await readSettings(c.get("db"), p.tenant), await jsonBody(c));
    if (typeof next === "string") throw fail(422, next);
    await writeSettings(c.get("db"), p.tenant, next, p.name);
    return c.json(next);
  });
  return app;
}
