import type { Db } from "./db.ts";
import type { Principal } from "./auth.ts";

/** What each role may see. Agents get what they need to plan outreach, not identity or phone. */
export function present(row: any, p: Principal) {
  const flags: string[] = JSON.parse(row.flags);
  const blocked = [
    row.enrollment_status === "deceased" && "deceased",
    row.do_not_contact && "opted_out",
    !["active", "pending", "deceased"].includes(row.enrollment_status) && "not_enrolled",
  ].filter(Boolean);
  const shared = {
    id: row.public_id,
    first_name: row.first_name,
    preferred_language: row.preferred_language,
    care_manager: row.care_manager,
    risk_tier: row.risk_tier,
    enrollment_status: row.enrollment_status,
    contact: { allowed: !!row.contact_allowed, blocked_by: blocked, phone_ok: !!row.contact_phone, sms_ok: !!row.contact_sms, reachable: !!row.reachable },
    gaps: JSON.parse(row.gaps),
    last_contact_at: row.last_contact_at,
    last_contact_outcome: row.last_contact_outcome,
    flags,
    as_of: row.source_event_time,
  };
  if (p.role === "agent") return shared;
  return {
    ...shared,
    member_key: row.member_key,
    last_name: row.last_name,
    sex: row.sex,
    birth_year: row.birth_year,
    // Never hand out a number for someone who must not be called.
    phone: row.contact_allowed ? row.phone : null,
  };
}

export async function status(db: Db, tenant: string) {
  const q = (sql: string) => db.prepare(sql).bind(tenant);
  const [totals, gaps, claims, outcomes, rejected, last, pages, dupes] = await db.batch([
    q(`SELECT count(*) members, coalesce(sum(enrollment_status='active'),0) active, coalesce(sum(enrollment_status='pending'),0) pending_enrollment,
        coalesce(sum(enrollment_status='deceased'),0) deceased, coalesce(sum(do_not_contact),0) opted_out,
        coalesce(sum(contact_allowed=1 AND open_gap_count>0),0) contactable_with_open_gap,
        coalesce(sum(flags LIKE '%invalid_phone%'),0) invalid_phone, coalesce(sum(flags LIKE '%review:%'),0) flagged_for_review
      FROM members WHERE tenant_id=?`),
    q(`SELECT json_extract(g.value,'$.measure') measure, json_extract(g.value,'$.status') status, count(*) n
      FROM members, json_each(members.gaps) g WHERE tenant_id=? GROUP BY 1,2 ORDER BY 1,2`),
    q(`SELECT count(*) claims, coalesce(sum(NOT EXISTS(SELECT 1 FROM members m WHERE m.tenant_id=c.tenant_id AND m.member_key=c.member_key)),0) waiting_for_member
      FROM claim_versions c WHERE tenant_id=?`),
    q("SELECT count(*) n FROM outcomes WHERE tenant_id=?"),
    q("SELECT source, reason, count(*) n, max(first_seen_at) latest FROM rejected_rows WHERE tenant_id=? GROUP BY source, reason ORDER BY n DESC"),
    q(`SELECT source, snapshot_date, page, total_pages, received, inserted, updated, unchanged, rejected, finished_at, duration_ms
      FROM ingest_runs WHERE tenant_id=? ORDER BY finished_at DESC LIMIT 10`),
    q(`SELECT snapshot_date, max(total_pages) expected, count(DISTINCT page) received FROM ingest_runs
      WHERE tenant_id=? AND source='members' GROUP BY snapshot_date ORDER BY snapshot_date DESC LIMIT 1`),
    q(`SELECT count(*) n FROM (SELECT 1 FROM members WHERE tenant_id=? AND birth_year IS NOT NULL
      GROUP BY last_name, first_name, birth_year HAVING count(*)>1)`),
  ]);
  const snapshot = pages.results[0];
  return {
    tenant,
    last_ingest: last.results[0] ?? null,
    snapshot: snapshot ? { ...snapshot, complete: snapshot.received >= snapshot.expected } : null,
    records: { ...totals.results[0], ...claims.results[0], outcomes: outcomes.results[0].n, possible_duplicate_groups: dupes.results[0].n },
    gaps: gaps.results as { measure: string; status: string; n: number }[],
    rejected_rows: { total: rejected.results.reduce((s: number, r: any) => s + r.n, 0), by_reason: rejected.results },
    recent_runs: last.results,
  };
}
export type Status = Awaited<ReturnType<typeof status>>;

const esc = (v: unknown) => String(v ?? "–").replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
const label = (s: string) => s.replaceAll("_", " ");
const table = (rows: any[], empty: string) => rows.length
  ? `<div class="scroll"><table><tr>${Object.keys(rows[0]).map((k) => `<th>${esc(label(k))}</th>`).join("")}</tr>${rows.map((r) => `<tr>${Object.values(r).map((v) => `<td>${esc(v)}</td>`).join("")}</tr>`).join("")}</table></div>`
  : `<p>${empty}</p>`;

export function statusPage(all: Status[]) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Golden record service status</title>
<style>body{font:16px/1.5 system-ui;max-width:1000px;margin:2rem auto;padding:0 1rem;color:#1c2430}h2{margin-top:2.5rem}
.scroll{overflow-x:auto}table{border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:.35rem .8rem .35rem 0;border-bottom:1px solid #d9dee5;white-space:nowrap}
dl{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:.8rem}dt{font-size:13px;color:#56616f}dd{margin:0;font-size:1.4rem;font-weight:600}</style>
<h1>Golden record service status</h1><p>Counts only. This page never shows member data and can be up to 10 seconds old.</p>
${all.map((s) => `<h2>${esc(s.tenant)}</h2>
<p>${s.last_ingest ? `Last ingest: ${esc(s.last_ingest.source)} at ${esc(s.last_ingest.finished_at)}.` : "Nothing ingested yet."}
${s.snapshot ? `Snapshot ${esc(s.snapshot.snapshot_date)}: ${esc(s.snapshot.received)} of ${esc(s.snapshot.expected)} pages${s.snapshot.complete ? "" : " (incomplete)"}.` : ""}</p>
<h3>Records</h3><dl>${Object.entries(s.records).map(([k, v]) => `<div><dt>${esc(label(k))}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
<h3>Care gaps</h3>${table(s.gaps, "No gaps recorded.")}
<h3>Rejected rows: ${s.rejected_rows.total}</h3>${table(s.rejected_rows.by_reason as any[], "Every row passed validation.")}
<h3>Recent ingest runs</h3>${table(s.recent_runs, "No runs yet.")}`).join("")}</html>`;
}

export function metrics(all: Status[]) {
  const lines = ["# TYPE golden_records gauge"];
  for (const s of all) for (const [k, v] of Object.entries(s.records)) lines.push(`golden_records{tenant="${s.tenant}",kind="${k}"} ${v}`);
  lines.push("# TYPE golden_gaps gauge");
  for (const s of all) for (const g of s.gaps) lines.push(`golden_gaps{tenant="${s.tenant}",measure="${g.measure.replace(/["\\\n]/g, "")}",status="${g.status}"} ${g.n}`);
  lines.push("# TYPE golden_rejected_rows gauge");
  for (const s of all) lines.push(`golden_rejected_rows{tenant="${s.tenant}"} ${s.rejected_rows.total}`);
  lines.push("# TYPE golden_last_ingest_timestamp_seconds gauge");
  for (const s of all) if (s.last_ingest) lines.push(`golden_last_ingest_timestamp_seconds{tenant="${s.tenant}"} ${Date.parse(s.last_ingest.finished_at as string) / 1000}`);
  return lines.join("\n") + "\n";
}
