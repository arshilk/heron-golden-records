// Turns untrusted export rows into clean records, or a reason for rejecting them.
// Reasons never contain values from the row, because they are shown on the status page.
export interface MemberRecord {
  member_key: string;
  first_name: string | null;
  last_name: string | null;
  sex: string | null;
  birth_year: number | null;
  preferred_language: string | null;
  phone: string | null;
  care_manager: string | null;
  risk_tier: number | null;
  open_gaps: string[];
  last_contact_at: string | null;
  last_contact_outcome: string | null;
  contact_prefs: { phone: boolean; sms: boolean; do_not_contact: boolean };
  enrollment_status: string;
}
export interface ClaimRecord {
  member_key: string;
  code: string;
  service_date: string;
  received_date: string;
  note: string;
}
export type Checked<T> = { ok: true; value: T } | { ok: false; reason: string };

const MEMBER_KEY = /^SYN-M-\d{6}$/;
const bad = (reason: string) => ({ ok: false as const, reason });
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

export function isoTime(v: unknown): string | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}
export function isoDate(v: unknown): string | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v) ? v : null;
}

/** A dialable US number in one format, or null. */
export function cleanPhone(v: unknown): string | null {
  const digits = String(v ?? "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return null;
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

export function checkMember(row: unknown): Checked<MemberRecord> {
  if (!isObject(row)) return bad("row is not an object");
  if (typeof row.member_key !== "string" || !MEMBER_KEY.test(row.member_key)) return bad("member_key missing or malformed");
  const prefs = row.contact_prefs;
  // Opt-out must be explicit. If we cannot read it we do not guess that contact is fine.
  if (!isObject(prefs) || typeof prefs.do_not_contact !== "boolean") return bad("contact_prefs.do_not_contact missing or not a boolean");
  const status = text(row.enrollment_status)?.toLowerCase();
  if (!status) return bad("enrollment_status missing");
  if (!Array.isArray(row.open_gaps) || !row.open_gaps.every((g) => text(g))) return bad("open_gaps is not a list of codes");
  if (row.birth_year != null && !(Number.isInteger(row.birth_year) && row.birth_year >= 1900 && row.birth_year <= 2026)) return bad("birth_year out of range");
  if (row.risk_tier != null && !(Number.isInteger(row.risk_tier) && row.risk_tier >= 0)) return bad("risk_tier is not a whole number");
  const lastContact = row.last_contact_at == null ? null : isoTime(row.last_contact_at);
  if (row.last_contact_at != null && !lastContact) return bad("last_contact_at is not an ISO timestamp");
  return {
    ok: true,
    value: {
      member_key: row.member_key,
      first_name: text(row.first_name),
      last_name: text(row.last_name),
      sex: text(row.sex),
      birth_year: row.birth_year ?? null,
      preferred_language: text(row.preferred_language),
      phone: text(row.phone),
      care_manager: text(row.care_manager),
      risk_tier: row.risk_tier ?? null,
      open_gaps: [...new Set(row.open_gaps.map((g: string) => g.trim().toUpperCase()))].sort() as string[],
      last_contact_at: lastContact,
      last_contact_outcome: text(row.last_contact_outcome),
      contact_prefs: { phone: prefs.phone === true, sms: prefs.sms === true, do_not_contact: prefs.do_not_contact },
      enrollment_status: status,
    },
  };
}

export function checkClaim(row: unknown): Checked<ClaimRecord> {
  if (!isObject(row)) return bad("row is not an object");
  if (typeof row.member_key !== "string" || !MEMBER_KEY.test(row.member_key)) return bad("member_key missing or malformed");
  const code = text(row.code)?.toUpperCase();
  if (!code) return bad("code missing");
  const service = isoDate(row.service_date);
  const received = isoDate(row.received_date);
  if (!service) return bad("service_date is not a date");
  if (!received) return bad("received_date is not a date");
  if (service > received) return bad("service_date is after received_date");
  const note = text(row.note)?.toLowerCase();
  if (!note) return bad("note missing");
  return { ok: true, value: { member_key: row.member_key, code, service_date: service, received_date: received, note } };
}
