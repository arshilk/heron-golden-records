// Loads a folder of export files into a running service. Usage:
//   BASE_URL=http://localhost:8080 ADMIN_TOKEN=... npm run ingest [-- folder]
// Safe to stop and run again at any point: a replay changes nothing.
import { existsSync, readFileSync, readdirSync } from "node:fs";
const base = process.env.BASE_URL ?? "http://localhost:8080";
const dir = process.argv[2] ?? "data";
const PAGES_PER_REQUEST = 10; // 500 rows, the service's limit per request
const WORKERS = 4;

async function send(source, label, body) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${base}/v1/ingest/${source}`, {
      method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(60_000),
      headers: { authorization: `Bearer ${process.env.ADMIN_TOKEN}`, "content-type": "application/json" },
    }).catch((e) => ({ ok: false, status: 0, headers: new Headers(), text: async () => e.message }));
    if (res.ok) return res.json();
    if ((res.status === 0 || res.status === 429 || res.status >= 500) && attempt < 6) {
      await new Promise((r) => setTimeout(r, (Number(res.headers.get("retry-after")) || 2 ** attempt) * 1000));
      continue;
    }
    throw new Error(`${label} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  }
}

const pages = readdirSync(dir).filter((f) => /^members_page_\d+\.json$/.test(f)).map((f) => JSON.parse(readFileSync(`${dir}/${f}`, "utf8"))).sort((a, b) => a.page - b.page);
const expected = Math.max(0, ...pages.map((p) => p.total_pages));
const missing = Array.from({ length: expected }, (_, i) => i + 1).filter((n) => !pages.some((p) => p.page === n));
const snapshots = new Set(pages.map((p) => p.snapshot_date));
if (!pages.length || missing.length || snapshots.size > 1) {
  console.error(!pages.length ? `No member pages in ${dir}` : missing.length ? `Export is incomplete. Missing pages: ${missing.slice(0, 20).join(", ")}` : "Pages come from different snapshots");
  process.exit(1);
}
const batches = [];
for (let i = 0; i < pages.length; i += PAGES_PER_REQUEST) batches.push(pages.slice(i, i + PAGES_PER_REQUEST).flatMap((p) => p.data));

const started = Date.now();
const total = { received: 0, inserted: 0, updated: 0, unchanged: 0, rejected: 0 };
const add = (r) => { for (const k of Object.keys(total)) total[k] += r[k]; };
let next = 0;
try {
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (next < batches.length) {
      const i = next++;
      add(await send("members", `Batch ${i + 1} of ${batches.length}`, { snapshot_date: pages[0].snapshot_date, page: i + 1, total_pages: batches.length, data: batches[i] }));
    }
  }));
  console.log("members", JSON.stringify(total));
  if (existsSync(`${dir}/recent_claims.json`)) console.log("claims", JSON.stringify(await send("claims", "Claims", JSON.parse(readFileSync(`${dir}/recent_claims.json`, "utf8")))));
  console.log(`Done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
} catch (e) {
  console.error(`${e.message}\nNot finished. Run the same command again to continue.`);
  process.exit(1);
}
