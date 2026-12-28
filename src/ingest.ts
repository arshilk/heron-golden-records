import type { Db } from "./db.ts";
import { canonical, hashOf } from "./hash.ts";
import { mergeMember } from "./merge.ts";
import type { ClaimVersion, MemberVersion, OutcomeRow } from "./merge.ts";
import { checkClaim, checkMember } from "./validate.ts";
import type { Checked } from "./validate.ts";

export interface IngestResult { run_id: string; source: string; received: number; inserted: number; updated: number; unchanged: number; rejected: number; duplicate_rows: number }
export interface PageInfo { snapshot_date: string | null; page: number | null; total_pages: number | null }

const COLUMNS = [
  "first_name", "last_name", "sex", "birth_year", "preferred_language", "phone", "care_manager", "risk_tier",
  "enrollment_status", "do_not_contact", "contact_phone", "contact_sms", "contact_allowed", "reachable",
  "last_contact_at", "last_contact_outcome", "gaps", "open_gap_count", "flags", "source_event_time",
] as const;
const ALL = ["member_key", "public_id", ...COLUMNS, "input_rev", "row_hash"];
const fromJson = (cols: readonly string[]) => cols.map((c) => `json_extract(value,'$.${c}')`).join(",");

const UPSERT_GOLDEN = `INSERT INTO members (tenant_id, updated_at, ${ALL.join(",")})
  SELECT ?1, ?2, ${fromJson(ALL)} FROM json_each(?3) WHERE true
  ON CONFLICT (tenant_id, member_key) DO UPDATE SET
    ${[...COLUMNS, "input_rev", "row_hash", "updated_at"].map((c) => `${c}=excluded.${c}`).join(",")}
  WHERE excluded.input_rev > members.input_rev
     OR (excluded.input_rev = members.input_rev AND excluded.row_hash <> members.row_hash)`;

/**
 * Rebuilds golden records from stored inputs. Inputs only ever grow, so input_rev orders them: a slow writer
 * holding an older view can never overwrite a newer result.
 */
export async function rebuild(db: Db, tenant: string, keys: string[], actor: string, action: string, now: string) {
  const ids = JSON.stringify([...new Set(keys)]);
  const where = "tenant_id=? AND member_key IN (SELECT value FROM json_each(?))";
  const [versions, claims, outcomes, current] = await db.batch([
    db.prepare(`SELECT member_key, content_hash, event_time, payload FROM member_versions WHERE ${where}`).bind(tenant, ids),
    db.prepare(`SELECT member_key, claim_key, payload FROM claim_versions WHERE ${where}`).bind(tenant, ids),
    db.prepare(`SELECT member_key, outcome, occurred_at FROM outcomes WHERE ${where}`).bind(tenant, ids),
    db.prepare(`SELECT * FROM members WHERE ${where}`).bind(tenant, ids),
  ]);
  const byKey = <T>(rows: any[], map: (r: any) => T) => {
    const m = new Map<string, T[]>();
    for (const r of rows) (m.get(r.member_key) ?? m.set(r.member_key, []).get(r.member_key)!).push(map(r));
    return m;
  };
  const v = byKey<MemberVersion>(versions.results, (r) => ({ event_time: r.event_time, content_hash: r.content_hash, record: JSON.parse(r.payload) }));
  const c = byKey<ClaimVersion>(claims.results, (r) => ({ claim_key: r.claim_key, claim: JSON.parse(r.payload) }));
  const o = byKey<OutcomeRow>(outcomes.results, (r) => r);
  const before = new Map(current.results.map((r: any) => [r.member_key as string, r]));

  const rows: any[] = [];
  const audit: any[] = [];
  const result = { inserted: 0, updated: 0, unchanged: 0 };
  for (const [member_key, list] of v) {
    const claimRows = c.get(member_key) ?? [];
    const outcomeRows = o.get(member_key) ?? [];
    const g = mergeMember(list, claimRows, outcomeRows);
    const columns: any = {
      ...g, gaps: JSON.stringify(g.gaps), flags: JSON.stringify(g.flags),
      ...Object.fromEntries((["do_not_contact", "contact_phone", "contact_sms", "contact_allowed", "reachable"] as const).map((k) => [k, Number(g[k])])),
    };
    // A nightly snapshot with nothing new only moves source_event_time, which is not a change to the member.
    const { source_event_time: _, ...content } = columns;
    const row_hash = await hashOf(content);
    const input_rev = list.reduce((sum, x) => sum + Date.parse(x.event_time) / 1000, 0) + claimRows.length + outcomeRows.length;
    const old = before.get(member_key);
    const public_id = old?.public_id ?? `mem_${crypto.randomUUID().replaceAll("-", "")}`;
    if (old && old.row_hash === row_hash && old.input_rev >= input_rev) { result.unchanged++; continue; }
    rows.push({ member_key, public_id, ...columns, input_rev, row_hash });
    if (old?.row_hash === row_hash) { result.unchanged++; continue; }
    old ? result.updated++ : result.inserted++;
    const changed = old ? COLUMNS.filter((k) => k !== "source_event_time" && old[k] !== columns[k]) : ["created"];
    audit.push({ public_id, input_rev, row_hash, changed: JSON.stringify(changed) });
  }
  if (rows.length)
    await db.batch([
      db.prepare(UPSERT_GOLDEN).bind(tenant, now, JSON.stringify(rows)),
      db.prepare(`INSERT OR IGNORE INTO audit_log (tenant_id, at, actor, action, public_id, input_rev, row_hash, changed_fields)
        SELECT ?1, ?2, ?3, ?4, ${fromJson(["public_id", "input_rev", "row_hash", "changed"])} FROM json_each(?5)`)
        .bind(tenant, now, actor, action, JSON.stringify(audit)),
    ]);
  return result;
}

async function split<T>(rows: unknown[], check: (r: unknown) => Checked<T>) {
  const good: T[] = [];
  const rejected: { row_hash: string; reason: string; payload: string }[] = [];
  for (const row of rows) {
    const res = check(row);
    if (res.ok) good.push(res.value);
    else rejected.push({ row_hash: await hashOf(row), reason: res.reason, payload: canonical(row) });
  }
  return { good, rejected };
}

export async function ingest(db: Db, tenant: string, source: "members" | "claims", data: unknown[], info: PageInfo, actor: string): Promise<IngestResult> {
  const started = Date.now();
  const now = new Date(started).toISOString();
  let keys: string[];
  let distinct: Set<string>;
  let accepted: number;
  let rejected;
  let insert;
  if (source === "members") {
    const res = await split(data, checkMember);
    rejected = res.rejected;
    // The export has no per-row timestamp, so the snapshot date is the event time of the whole row.
    const event_time = `${info.snapshot_date}T00:00:00.000Z`;
    const rows = await Promise.all(res.good.map(async (r) => ({ member_key: r.member_key, content_hash: await hashOf(r), event_time, payload: canonical(r) })));
    keys = rows.map((r) => r.member_key);
    distinct = new Set(rows.map((r) => r.member_key + r.content_hash));
    accepted = rows.length;
    insert = db.prepare(`INSERT INTO member_versions (tenant_id, first_seen_at, member_key, content_hash, event_time, payload)
      SELECT ?1, ?2, ${fromJson(["member_key", "content_hash", "event_time", "payload"])} FROM json_each(?3) WHERE true
      ON CONFLICT DO UPDATE SET event_time=excluded.event_time WHERE excluded.event_time > member_versions.event_time`)
      .bind(tenant, now, JSON.stringify(rows));
  } else {
    const res = await split(data, checkClaim);
    rejected = res.rejected;
    // Claims carry no ID. Member + code + service date is the natural key; a later status is a new version of it.
    const rows = await Promise.all(res.good.map(async (r) => ({ member_key: r.member_key, claim_key: `${r.code}|${r.service_date}`, content_hash: await hashOf(r), payload: canonical(r) })));
    keys = rows.map((r) => r.member_key);
    distinct = new Set(rows.map((r) => r.member_key + r.content_hash));
    accepted = rows.length;
    insert = db.prepare(`INSERT INTO claim_versions (tenant_id, first_seen_at, member_key, claim_key, content_hash, payload)
      SELECT ?1, ?2, ${fromJson(["member_key", "claim_key", "content_hash", "payload"])} FROM json_each(?3) WHERE true
      ON CONFLICT DO NOTHING`)
      .bind(tenant, now, JSON.stringify(rows));
  }
  await db.batch([
    insert,
    db.prepare(`INSERT INTO rejected_rows (tenant_id, source, first_seen_at, row_hash, reason, payload)
      SELECT ?1, ?2, ?3, ${fromJson(["row_hash", "reason", "payload"])} FROM json_each(?4) WHERE true ON CONFLICT DO NOTHING`)
      .bind(tenant, source, now, JSON.stringify(rejected)),
  ]);
  // Always rebuild every member in the file, even on a replay: if a crash hit between the two steps, a retry repairs it.
  const counts = await rebuild(db, tenant, keys, actor, `ingest:${source}`, now);
  const result: IngestResult = {
    run_id: crypto.randomUUID(), source, received: data.length, ...counts,
    rejected: rejected.length, duplicate_rows: accepted - distinct.size,
  };
  await db.prepare(`INSERT INTO ingest_runs (tenant_id, run_id, source, snapshot_date, page, total_pages, received, inserted, updated, unchanged, rejected, finished_at, duration_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(tenant, result.run_id, source, info.snapshot_date, info.page, info.total_pages, result.received, result.inserted, result.updated,
      result.unchanged, result.rejected, new Date().toISOString(), Date.now() - started).run();
  return result;
}
