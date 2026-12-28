import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.ts";
import { createSession, sessionPrincipal } from "../src/auth.ts";
import type { Role } from "../src/auth.ts";
import type { Db } from "../src/db.ts";
import { sha256 } from "../src/hash.ts";
import { openSqlite } from "../src/sqlite.ts";

const load = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}`, import.meta.url), "utf8"));
const pages = [1, 2, 3].map((n) => load(`members_page_${n}.json`));
const all: any[] = pages.flatMap((p) => p.data);

async function setup(databases: Record<string, Db> = { a: openSqlite(":memory:"), b: openSqlite(":memory:") }, allow = async (_: string) => true) {
  const key = async (token: string, tenant: string, role: Role, name: string) => ({ sha256: await sha256(token), tenant, role, name });
  const logs: any[] = [];
  const app = createApp(() => config);
  const config = {
    databases, sessionSecret: "test-secret", asOf: "2026-12-28", allow, log: (e: any) => logs.push(e),
    keys: [
      await key("admin-a", "a", "admin", "ops"), await key("admin-b", "b", "admin", "ops"),
      await key("agent-a", "a", "agent", "bot"), await key("cm-a", "a", "care_manager", "Brooks T."),
    ],
  };
  const call = async (token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: text.startsWith("{") ? JSON.parse(text) : null };
  };
  const seed = async () => {
    for (const p of pages) assert.equal((await call("admin-a", "POST", "/v1/ingest/members", p)).status, 200);
    assert.equal((await call("admin-a", "POST", "/v1/ingest/claims", load("recent_claims.json"))).status, 200);
  };
  const idOf = async (member_key: string) => (await call("admin-a", "POST", "/v1/members/lookup", { member_key })).json.id;
  return { call, seed, idOf, logs };
}

test("no worklist ever contains an opted-out or deceased member", async () => {
  const { call, seed } = await setup();
  await seed();
  const blocked = new Set(all.filter((m) => m.contact_prefs.do_not_contact || m.enrollment_status === "deceased").map((m) => m.member_key));
  assert.equal(blocked.size, 8);
  let total = 0;
  for (const cm of new Set(all.map((m) => m.care_manager))) {
    const { json } = await call("admin-a", "GET", `/v1/worklist?limit=100&care_manager=${encodeURIComponent(cm)}`);
    total += json.data.length;
    assert.equal(json.eligible, json.data.length);
    for (const row of json.data) {
      assert.ok(!blocked.has(row.member.member_key));
      assert.ok(row.member.gaps.some((g: any) => g.status === "open"));
    }
  }
  // 112 members - 8 blocked - 2 whose only gap has a closing claim - 1 contacted in the last 7 days
  assert.equal(total, 101);
});

test("worklist order: reachable, gaps, risk tier, longest since contact", async () => {
  const { call, seed } = await setup();
  await seed();
  const { json } = await call("admin-a", "GET", "/v1/worklist?care_manager=Brooks%20T.&limit=100");
  const sortKey = (r: any) => [r.member.contact.reachable ? 0 : 1, -r.member.gaps.filter((g: any) => g.status === "open").length, -r.member.risk_tier, r.member.last_contact_at ?? ""];
  const keys = json.data.map(sortKey);
  const sorted = [...keys].sort((a, b) => { for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1; return 0; });
  assert.deepEqual(keys, sorted);
});

test("posting an outcome removes the member from the worklist, once per idempotency key", async () => {
  const { call, seed } = await setup();
  await seed();
  const list = () => call("admin-a", "GET", "/v1/worklist?care_manager=Brooks%20T.&limit=100");
  const { id } = (await list()).json.data[0].member;
  const body = { outcome: "reached", occurred_at: "2026-12-28T10:00:00Z" };
  const post = (b: any) => call("agent-a", "POST", `/v1/members/${id}/outcomes`, b, { "idempotency-key": "k1" });
  assert.equal((await post(body)).status, 201);
  assert.equal((await post(body)).status, 200);
  assert.equal((await post({ ...body, outcome: "voicemail" })).status, 409);
  assert.ok(!(await list()).json.data.some((r: any) => r.member.id === id));
  // Replaying the export must not bring back the older contact date.
  for (const p of pages) await call("admin-a", "POST", "/v1/ingest/members", p);
  assert.equal((await call("admin-a", "GET", `/v1/members/${id}`)).json.last_contact_outcome, "reached");
  assert.equal((await call("admin-a", "POST", `/v1/members/${id}/outcomes`, { outcome: "reached", note: "has diabetes" })).status, 422);
});

test("an opt-out posted here blocks contact at once and hides the phone number", async () => {
  const { call, seed, idOf } = await setup();
  await seed();
  const id = await idOf("SYN-M-777385");
  const { json } = await call("admin-a", "POST", `/v1/members/${id}/outcomes`, { outcome: "opted_out" });
  assert.equal(json.member.contact.allowed, false);
  assert.equal(json.member.phone, null);
});

test("outcomes and opaque IDs survive a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "golden-"));
  try {
    const first = await setup({ a: openSqlite(join(dir, "a.db")) });
    await first.seed();
    const id = await first.idOf("SYN-M-777385");
    await first.call("admin-a", "POST", `/v1/members/${id}/outcomes`, { outcome: "no_answer", occurred_at: "2026-12-27T10:00:00Z" });
    const second = await setup({ a: openSqlite(join(dir, "a.db")) });
    assert.equal((await second.call("admin-a", "GET", `/v1/members/${id}`)).json.last_contact_outcome, "no_answer");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("tenants cannot see each other", async () => {
  const { call, seed, idOf } = await setup();
  await seed();
  assert.equal((await call("admin-b", "GET", `/v1/members/${await idOf("SYN-M-777385")}`)).status, 404);
  assert.equal((await call("admin-b", "GET", "/v1/members")).json.data.length, 0);
});

test("roles: agents get fewer fields, care managers only their panel, only admins ingest", async () => {
  const { call, seed, idOf } = await setup();
  await seed();
  const id = await idOf("SYN-M-777385"); // Jackson D.
  const seen = (await call("agent-a", "GET", `/v1/members/${id}`)).json;
  for (const field of ["last_name", "phone", "member_key", "birth_year"]) assert.ok(!(field in seen), field);
  assert.equal((await call("cm-a", "GET", "/v1/members")).status, 401);
  const session = (await call("cm-a", "POST", "/v1/sessions")).json.token;
  assert.ok((await call(session, "GET", "/v1/members")).json.data.every((m: any) => m.care_manager === "Brooks T."));
  assert.equal((await call(session, "GET", `/v1/members/${id}`)).status, 404);
  assert.equal((await call(session, "GET", "/v1/worklist?care_manager=Jackson%20D.")).status, 403);
  assert.equal((await call("agent-a", "POST", "/v1/ingest/members", pages[0])).status, 403);
  assert.equal((await call(null, "GET", "/v1/members")).status, 401);
});

test("sessions expire and cannot be edited", async () => {
  const p = { tenant: "a", role: "care_manager" as const, name: "Brooks T." };
  const { token } = await createSession(p, "secret", 0);
  assert.deepEqual(await sessionPrincipal(token, "secret", 14 * 60_000), p);
  assert.equal(await sessionPrincipal(token, "secret", 16 * 60_000), null);
  const forged = `s.${btoa(JSON.stringify({ ...p, role: "admin", exp: 9e15 }))}.${token.split(".")[2]}`;
  assert.equal(await sessionPrincipal(forged, "secret", 0), null);
});

test("logs and open pages carry no member data", async () => {
  const { call, seed, idOf, logs } = await setup();
  await seed();
  const id = await idOf("SYN-M-777385");
  await call("admin-a", "GET", `/v1/members/${id}`);
  await call("admin-a", "GET", "/v1/members/SYN-M-777385");
  await call("admin-a", "GET", "/v1/nothing/SYN-M-777385");
  const open = await Promise.all(["/", "/status", "/status.json", "/metrics", "/readyz"].map((p) => call(null, "GET", p)));
  const text = JSON.stringify(logs) + open.map((o) => o.text).join("");
  assert.ok(!text.includes("SYN-M-") && !text.includes(id));
  for (const m of all) assert.ok(!text.includes(m.last_name), m.last_name);
  assert.ok(open.every((o) => o.status === 200));
});

test("list pages cover a panel exactly once", async () => {
  const { call, seed } = await setup();
  await seed();
  const ids: string[] = [];
  let cursor: string | null = "";
  while (cursor !== null) {
    const { json }: any = await call("admin-a", "GET", `/v1/members?care_manager=Brooks%20T.&limit=7${cursor && `&cursor=${cursor}`}`);
    ids.push(...json.data.map((m: any) => m.id));
    cursor = json.next_cursor;
  }
  assert.equal(ids.length, all.filter((m) => m.care_manager === "Brooks T.").length);
  assert.equal(new Set(ids).size, ids.length);
});

test("possible duplicates are listed for review, not merged", async () => {
  const { call } = await setup();
  const m = pages[0].data[1];
  await call("admin-a", "POST", "/v1/ingest/members", { snapshot_date: "2026-12-22", data: [m, { ...m, member_key: "SYN-M-000001" }] });
  assert.equal((await call("admin-a", "GET", "/v1/members")).json.data.length, 2);
  assert.equal((await call("admin-a", "GET", "/v1/admin/review")).json.possible_duplicates.length, 1);
});

test("over the limit returns 429 with Retry-After", async () => {
  const { call } = await setup(undefined, async () => false);
  const res = await call("agent-a", "GET", "/v1/members");
  assert.equal(res.status, 429);
  assert.ok(res.headers.get("retry-after"));
});
