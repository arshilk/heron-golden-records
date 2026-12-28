import type { Db } from "./db.ts";
import { isoDate } from "./validate.ts";

export interface DeadlineSettings {
  enabled: boolean;
  /** Extra points for a gap that closes soon. An ordinary open gap is worth 1. */
  weight: number;
  /** A gap gets the weight when its measure year ends in fewer than this many days. */
  window_days: number;
  /** Measure code to last day. Anything not listed ends on 31 December of the current year. */
  measure_year_end: Record<string, string>;
}
// At 2, one closing gap (1 + 2) outranks two gaps with time left (1 + 1).
export const DEFAULTS: DeadlineSettings = { enabled: true, weight: 2, window_days: 30, measure_year_end: {} };

export const yearEnd = (s: DeadlineSettings, measure: string, asOf: string) => s.measure_year_end[measure] ?? `${asOf.slice(0, 4)}-12-31`;
export const daysLeft = (s: DeadlineSettings, measure: string, asOf: string) =>
  Math.round((Date.parse(yearEnd(s, measure, asOf)) - Date.parse(asOf)) / 86_400_000);
/** Points for one open gap today. A measure year that has already ended gets no boost. */
export function gapPoints(s: DeadlineSettings, measure: string, asOf: string) {
  const days = daysLeft(s, measure, asOf);
  return 1 + (s.enabled && days >= 0 && days < s.window_days ? s.weight : 0);
}

/** Returns the merged settings, or a message saying what is wrong with the change. */
export function applyChange(current: DeadlineSettings, change: Record<string, unknown>): DeadlineSettings | string {
  const next: any = { ...current, ...change };
  const unknown = Object.keys(change).filter((k) => !Object.hasOwn(DEFAULTS, k));
  if (unknown.length) return "Only enabled, weight, window_days and measure_year_end can be set";
  if (typeof next.enabled !== "boolean") return "enabled must be true or false";
  if (typeof next.weight !== "number" || !(next.weight >= 0 && next.weight <= 100)) return "weight must be a number from 0 to 100";
  if (!Number.isInteger(next.window_days) || next.window_days < 1 || next.window_days > 366) return "window_days must be a whole number from 1 to 366";
  const ends = next.measure_year_end;
  if (!ends || typeof ends !== "object" || Array.isArray(ends) || !Object.entries(ends).every(([k, v]) => /^[A-Z0-9-]{1,20}$/.test(k) && isoDate(v)))
    return 'measure_year_end must map measure codes to dates, like {"GSD": "2026-12-31"}';
  return next;
}
export async function readSettings(db: Db, tenant: string): Promise<DeadlineSettings> {
  const row = await db.prepare("SELECT value FROM settings WHERE tenant_id=? AND name='deadline'").bind(tenant).first<{ value: string }>();
  return row ? { ...DEFAULTS, ...JSON.parse(row.value) } : DEFAULTS;
}
export async function writeSettings(db: Db, tenant: string, value: DeadlineSettings, by: string) {
  await db.prepare(`INSERT INTO settings (tenant_id, name, value, updated_by, updated_at) VALUES (?, 'deadline', ?, ?, ?)
    ON CONFLICT DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
    .bind(tenant, JSON.stringify(value), by, new Date().toISOString()).run();
}
