// The merge itself: a pure function from everything we know about a member to one golden record.
// Nothing here reads arrival order, so files can come late, twice or shuffled with the same result.
import { cleanPhone } from "./validate.ts";
import type { ClaimRecord, MemberRecord } from "./validate.ts";

export interface MemberVersion { event_time: string; content_hash: string; record: MemberRecord }
export interface ClaimVersion { claim_key: string; claim: ClaimRecord }
export interface OutcomeRow { outcome: string; occurred_at: string }
export interface Gap {
  measure: string;
  /** open: outreach needed. pending: a claim says done, next snapshot must confirm. closed: source dropped it. */
  status: "open" | "pending" | "closed";
  evidence_service_date?: string;
}
export interface Golden {
  first_name: string | null; last_name: string | null; sex: string | null; birth_year: number | null;
  preferred_language: string | null; phone: string | null; care_manager: string | null; risk_tier: number | null;
  enrollment_status: string; do_not_contact: boolean; contact_phone: boolean; contact_sms: boolean;
  contact_allowed: boolean; reachable: boolean;
  last_contact_at: string | null; last_contact_outcome: string | null;
  gaps: Gap[]; open_gap_count: number; flags: string[]; source_event_time: string;
}

const CONTACTABLE_STATUS = new Set(["active", "pending"]);
const REVERSED = new Set(["denied", "reversed", "void", "voided"]);
const AGE_RANGE: Record<string, [number, number]> = { "COL-E": [45, 75], GSD: [18, 75] };
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** For each claim, the latest word on it: newest received_date, and a reversal wins a tie. */
function currentClaims(versions: ClaimVersion[]): ClaimRecord[] {
  const latest = new Map<string, ClaimRecord>();
  for (const { claim_key, claim } of versions) {
    const seen = latest.get(claim_key);
    const newer = !seen || claim.received_date > seen.received_date ||
      (claim.received_date === seen.received_date && (REVERSED.has(claim.note) || (!REVERSED.has(seen.note) && claim.note < seen.note)));
    if (newer) latest.set(claim_key, claim);
  }
  return [...latest.values()];
}

export function mergeMember(versions: MemberVersion[], claims: ClaimVersion[], outcomes: OutcomeRow[]): Golden {
  if (!versions.length) throw new Error("mergeMember needs at least one version");
  // Newest event time first; content hash breaks ties so the result is the same every time.
  const sorted = [...versions].sort((a, b) => compare(b.event_time, a.event_time) || compare(b.content_hash, a.content_hash));
  const newest = sorted[0].record;
  const flags = new Set<string>();
  if (sorted[1]?.event_time === sorted[0].event_time) flags.add("review:conflicting_versions_same_time");

  // Newest value per field. A blank in a newer record does not erase a known value.
  const pick = <K extends keyof MemberRecord>(field: K): MemberRecord[K] =>
    sorted.find((v) => v.record[field] !== null)?.record[field] ?? newest[field];

  // Safety fields stick: once anyone has said opt-out or deceased, "newest wins" cannot undo it.
  const optedOut = sorted.some((v) => v.record.contact_prefs.do_not_contact) || outcomes.some((o) => o.outcome === "opted_out");
  const deceased = sorted.some((v) => v.record.enrollment_status === "deceased") || outcomes.some((o) => o.outcome === "deceased");
  if ((optedOut && !newest.contact_prefs.do_not_contact) || (deceased && newest.enrollment_status !== "deceased"))
    flags.add("review:safety_value_differs_from_newest_source");
  const status = deceased ? "deceased" : newest.enrollment_status;
  if (status === "pending") flags.add("enrollment_pending");
  if (!["active", "pending", "deceased", "disenrolled"].includes(status)) flags.add("review:unknown_enrollment_status");

  // Last contact is its own event: newest of every export and every outcome posted here.
  const contacts = [
    ...sorted.filter((v) => v.record.last_contact_at).map((v) => ({ at: v.record.last_contact_at!, outcome: v.record.last_contact_outcome })),
    ...outcomes.map((o) => ({ at: o.occurred_at, outcome: o.outcome })),
  ].sort((a, b) => compare(b.at, a.at) || compare(b.outcome ?? "", a.outcome ?? ""));
  const contact = contacts[0] ?? { at: null, outcome: null };

  // Gaps: the newest snapshot says what is open. A closing claim the snapshot could not have known about
  // makes the gap pending. If a later snapshot still lists it, that claim did not hold and the gap is open again.
  const snapshotDay = sorted[0].event_time.slice(0, 10);
  const closing = currentClaims(claims).filter((c) => c.note === "closes_gap" && c.received_date > snapshotDay);
  const measures = [...new Set(sorted.flatMap((v) => v.record.open_gaps))].sort();
  const gaps: Gap[] = measures.map((measure) => {
    if (!newest.open_gaps.includes(measure)) return { measure, status: "closed" };
    const claim = closing.filter((c) => c.code === measure).sort((a, b) => compare(b.service_date, a.service_date))[0];
    return claim ? { measure, status: "pending", evidence_service_date: claim.service_date } : { measure, status: "open" };
  });
  const open = gaps.filter((g) => g.status === "open");

  const birthYear = pick("birth_year");
  if (birthYear !== null) {
    const age = Number(snapshotDay.slice(0, 4)) - birthYear;
    for (const { measure } of open) {
      const range = AGE_RANGE[measure];
      if (range && (age < range[0] || age > range[1])) flags.add(`review:age_outside_${measure}`);
    }
  }

  const phone = sorted.map((v) => cleanPhone(v.record.phone)).find((p) => p) ?? null;
  if (!phone) flags.add("invalid_phone");
  if (contact.outcome === "wrong_number") flags.add("wrong_number");
  const allowed = !optedOut && CONTACTABLE_STATUS.has(status);
  const prefs = newest.contact_prefs;

  return {
    first_name: pick("first_name"), last_name: pick("last_name"), sex: pick("sex"), birth_year: birthYear,
    preferred_language: pick("preferred_language"), phone, care_manager: pick("care_manager"), risk_tier: pick("risk_tier"),
    enrollment_status: status, do_not_contact: optedOut,
    contact_phone: allowed && prefs.phone, contact_sms: allowed && prefs.sms,
    contact_allowed: allowed,
    reachable: allowed && (prefs.phone || prefs.sms) && phone !== null && contact.outcome !== "wrong_number",
    last_contact_at: contact.at, last_contact_outcome: contact.outcome,
    gaps, open_gap_count: open.length, flags: [...flags].sort(), source_event_time: sorted[0].event_time,
  };
}
