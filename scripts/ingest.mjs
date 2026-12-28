// Sends the export files to a running service. Usage:
//   BASE_URL=http://localhost:8080 ADMIN_TOKEN=... npm run ingest [-- data]
import { readFileSync } from "node:fs";
const base = process.env.BASE_URL ?? "http://localhost:8080";
const dir = process.argv[2] ?? "data";
const files = [["members", "members_page_1.json"], ["members", "members_page_2.json"], ["members", "members_page_3.json"], ["claims", "recent_claims.json"]];
for (const [source, file] of files) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${base}/v1/ingest/${source}`, {
      method: "POST", body: readFileSync(`${dir}/${file}`),
      headers: { authorization: `Bearer ${process.env.ADMIN_TOKEN}`, "content-type": "application/json" },
    }).catch((e) => ({ ok: false, status: 0, headers: new Headers(), text: async () => e.message }));
    if (res.ok) { console.log(file, JSON.stringify(await res.json())); break; }
    // Safe to retry anything: a replay changes nothing.
    if ((res.status === 0 || res.status === 429 || res.status >= 500) && attempt < 5) {
      await new Promise((r) => setTimeout(r, (Number(res.headers.get("retry-after")) || 2 ** attempt) * 1000));
      continue;
    }
    console.error(file, "failed:", res.status, await res.text());
    process.exit(1);
  }
}
