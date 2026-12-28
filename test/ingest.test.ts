import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openSqlite } from "../src/sqlite.ts";
import { ingest } from "../src/ingest.ts";
import type { Db } from "../src/db.ts";

const load = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}`, import.meta.url), "utf8"));
const pages = [1, 2, 3].map((n) => load(`members_page_${n}.json`));
const claims = load("recent_claims.json");
const T = "heron-point";

export const sendPage = (db: Db, p: any) => ingest(db, T, "members", p.data, { snapshot_date: p.snapshot_date, page: p.page, total_pages: p.total_pages }, "test");
const sendClaims = (db: Db, data = claims.data) => ingest(db, T, "claims", data, { snapshot_date: null, page: null, total_pages: null }, "test");
const golden = async (db: Db) => (await db.prepare("SELECT * FROM members ORDER BY member_key").all<any>()).results
  .map(({ public_id, updated_at, ...rest }) => rest);
const one = async (db: Db, key: string) => (await db.prepare("SELECT * FROM members WHERE member_key=?").bind(key).first<any>())!;
const statuses = (row: any) => Object.fromEntries(JSON.parse(row.gaps).map((g: any) => [g.measure, g.status]));
const base = pages[0].data[1]; // active, one GSD gap, never contacted
const page = (snapshot_date: string, ...data: any[]) => ({ snapshot_date, page: 1, total_pages: 1, data });

test("replaying every file changes nothing", async () => {
  const db = openSqlite(":memory:");
  for (const p of pages) await sendPage(db, p);
  await sendClaims(db);
  const before = await golden(db);
  const audit = await db.prepare("SELECT count(*) n FROM audit_log").first<any>();
  for (const p of pages) assert.deepEqual([(await sendPage(db, p)).inserted, (await sendPage(db, p)).updated], [0, 0]);
  const again = await sendClaims(db);
  assert.equal(again.inserted + again.updated, 0);
  assert.equal(before.length, 112);
  assert.deepEqual(await golden(db), before);
  assert.deepEqual(await db.prepare("SELECT count(*) n FROM audit_log").first<any>(), audit);
});

test("any arrival order gives the same golden records, even claims before members", async () => {
  const a = openSqlite(":memory:");
  for (const p of pages) await sendPage(a, p);
  await sendClaims(a);
  const b = openSqlite(":memory:");
  await sendClaims(b);
  for (const p of [...pages].reverse()) await sendPage(b, { ...p, data: [...p.data].reverse() });
  assert.deepEqual(await golden(a), await golden(b));
});

test("only closes_gap claims move a gap, and only the gap they name", async () => {
  const db = openSqlite(":memory:");
  for (const p of pages) await sendPage(db, p);
  await sendClaims(db);
  assert.deepEqual(statuses(await one(db, "SYN-M-659538")), { GSD: "pending" });
  assert.deepEqual(statuses(await one(db, "SYN-M-708241")), { "COL-E": "open", GSD: "pending" });
  assert.deepEqual(statuses(await one(db, "SYN-M-797043")), { "COL-E": "open", GSD: "open" }); // informational A1C-LAB
});

test("newest event time wins, not the file that arrived last", async () => {
  const db = openSqlite(":memory:");
  await sendPage(db, page("2026-12-22", { ...base, care_manager: "New" }));
  await sendPage(db, page("2026-12-01", { ...base, care_manager: "Old" }));
  assert.equal((await one(db, base.member_key)).care_manager, "New");
});

test("a newer blank does not erase a known value", async () => {
  const db = openSqlite(":memory:");
  await sendPage(db, page("2026-12-01", base));
  await sendPage(db, page("2026-12-22", { ...base, phone: "N/A", preferred_language: "" }));
  const m = await one(db, base.member_key);
  assert.equal(m.phone, base.phone);
  assert.equal(m.preferred_language, "en");
});

test("opt-out and deceased survive a newer record that says otherwise, and are flagged", async () => {
  for (const unsafe of [{ contact_prefs: { ...base.contact_prefs, do_not_contact: true } }, { enrollment_status: "Deceased" }]) {
    const db = openSqlite(":memory:");
    await sendPage(db, page("2026-12-01", { ...base, ...unsafe }));
    await sendPage(db, page("2026-12-22", base));
    const m = await one(db, base.member_key);
    assert.equal(m.contact_allowed, 0);
    assert.match(m.flags, /review:safety_value/);
  }
});

test("a reversed claim reopens the gap; a later snapshot closes or reopens it", async () => {
  const claim = { member_key: base.member_key, code: "GSD", service_date: "2026-12-20", received_date: "2026-12-26", note: "closes_gap" };
  const db = openSqlite(":memory:");
  await sendPage(db, page("2026-12-22", base));
  await sendClaims(db, [claim]);
  assert.deepEqual(statuses(await one(db, base.member_key)), { GSD: "pending" }); // late claim, service before snapshot
  await sendClaims(db, [{ ...claim, note: "reversed" }]);
  assert.deepEqual(statuses(await one(db, base.member_key)), { GSD: "open" });
  await sendClaims(db, [claim]); // replay of the original must not undo the reversal
  assert.deepEqual(statuses(await one(db, base.member_key)), { GSD: "open" });
  await sendPage(db, page("2026-12-29", { ...base, open_gaps: [] }));
  assert.deepEqual(statuses(await one(db, base.member_key)), { GSD: "closed" });
});

test("bad rows go to the dead-letter table once; good rows in the same page still load", async () => {
  const db = openSqlite(":memory:");
  const p = page("2026-12-22", base, { ...base, member_key: "nope" }, { ...base, member_key: "SYN-M-000001", contact_prefs: {} }, null);
  const first = await sendPage(db, p);
  assert.deepEqual([first.inserted, first.rejected], [1, 3]);
  await sendPage(db, p);
  assert.equal((await db.prepare("SELECT count(*) n FROM rejected_rows").first<any>())!.n, 3);
});

test("the same gap listed twice, or the same row twice, is stored once", async () => {
  const db = openSqlite(":memory:");
  const row = { ...base, open_gaps: ["GSD", "gsd ", "GSD"] };
  const r = await sendPage(db, page("2026-12-22", row, row));
  assert.deepEqual([r.inserted, r.duplicate_rows], [1, 1]);
  assert.equal((await one(db, base.member_key)).open_gap_count, 1);
});
