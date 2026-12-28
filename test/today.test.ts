import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createApp } from "../src/app.ts";
import { DEFAULTS, gapPoints } from "../src/deadline.ts";
import { sha256 } from "../src/hash.ts";
import { openSqlite } from "../src/sqlite.ts";

const load = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}`, import.meta.url), "utf8"));
const pages = [1, 2, 3].map((n) => load(`members_page_${n}.json`));

async function setup(asOf = "2026-12-28") {
  const config = {
    databases: { a: openSqlite(":memory:") }, sessionSecret: "x", asOf, allow: async () => true, log: () => {},
    keys: [
      { sha256: await sha256("admin"), tenant: "a", role: "admin" as const, name: "ops" },
      { sha256: await sha256("agent"), tenant: "a", role: "agent" as const, name: "bot" },
    ],
  };
  const app = createApp(() => config);
  return async (method: string, path: string, body?: unknown, token = "admin") => {
    const res = await app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, json: (await res.json()) as any };
  };
}
const person = (n: number, open_gaps: string[], more = {}) => ({
  member_key: `SYN-M-00000${n}`, first_name: `P${n}`, last_name: "Test", sex: "F", birth_year: 1970, preferred_language: "en",
  phone: `(816) 555-010${n}`, care_manager: "CM", risk_tier: 1, open_gaps, last_contact_at: null, last_contact_outcome: null,
  contact_prefs: { phone: true, sms: false, do_not_contact: false }, enrollment_status: "active", ...more,
});
const fixture = {
  snapshot_date: "2026-12-22",
  data: [
    person(1, ["COL-E"], { risk_tier: 4 }), person(2, ["COL-E", "GSD"]), person(3, ["GSD"]), person(4, ["GSD"], { risk_tier: 2 }),
    person(5, ["GSD"], { phone: "N/A" }), person(6, ["GSD"], { contact_prefs: { phone: true, sms: true, do_not_contact: true } }),
    person(7, ["GSD"], { enrollment_status: "deceased" }), person(8, ["GSD"], { contact_prefs: { phone: false, sms: true, do_not_contact: false } }),
  ],
};
const order = async (call: any) => (await call("GET", "/v1/today?care_manager=CM")).json.data.map((r: any) => Number(r.member.member_key.at(-1)));

test("ranking pinned: a gap closing within 30 days beats one with time left", async () => {
  const call = await setup();
  await call("POST", "/v1/ingest/members", fixture);
  // COL-E has until March, GSD closes in 3 days.
  await call("PATCH", "/v1/admin/deadline", { measure_year_end: { "COL-E": "2027-03-31", GSD: "2026-12-31" } });
  assert.deepEqual(await order(call), [2, 4, 3, 1]);
  // Switched off: back to gaps, then risk tier.
  await call("PATCH", "/v1/admin/deadline", { enabled: false });
  assert.deepEqual(await order(call), [2, 1, 4, 3]);
});

test("the window is strictly under 30 days and ends with the measure year", () => {
  const points = (asOf: string) => gapPoints({ ...DEFAULTS, measure_year_end: { GSD: "2026-12-31" } }, "GSD", asOf);
  assert.deepEqual(["2026-12-01", "2026-12-02", "2026-12-31", "2027-01-01"].map(points), [1, 3, 3, 1]);
});

test("on the real export: never opted-out, deceased or uncallable; at most 20; agents see fewer fields", async () => {
  const call = await setup();
  for (const p of pages) await call("POST", "/v1/ingest/members", p);
  const source = new Map<string, any>(pages.flatMap((p) => p.data).map((m: any) => [m.member_key, m]));
  for (const cm of new Set([...source.values()].map((m) => m.care_manager))) {
    const { json } = await call("GET", `/v1/today?care_manager=${encodeURIComponent(cm)}`);
    assert.ok(json.data.length <= 20);
    for (const { member } of json.data) {
      const m = source.get(member.member_key);
      assert.ok(!m.contact_prefs.do_not_contact && m.contact_prefs.phone && m.enrollment_status !== "deceased" && m.last_contact_outcome !== "wrong_number" && member.phone);
    }
  }
  const agent = (await call("GET", "/v1/today?care_manager=Brooks%20T.", undefined, "agent")).json.data[0].member;
  assert.ok(!("phone" in agent) && !("last_name" in agent));
});

test("changing the weight never changes the worklist or golden records", async () => {
  const call = await setup();
  for (const p of pages) await call("POST", "/v1/ingest/members", p);
  const read = async () => [(await call("GET", "/v1/worklist?care_manager=Brooks%20T.")).json, (await call("GET", "/v1/members?limit=200")).json];
  const before = await read();
  await call("PATCH", "/v1/admin/deadline", { weight: 50, measure_year_end: { "COL-E": "2027-06-30" } });
  assert.deepEqual(await read(), before);
});

test("settings are admin only and validated", async () => {
  const call = await setup();
  assert.equal((await call("PATCH", "/v1/admin/deadline", { weight: 1 }, "agent")).status, 403);
  for (const bad of [{ weight: -1 }, { weight: "2" }, { window_days: 0 }, { measure_year_end: { GSD: "soon" } }, { colour: 1 }])
    assert.equal((await call("PATCH", "/v1/admin/deadline", bad)).status, 422);
});
