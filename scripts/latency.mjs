// Measures read latency against a running service, as seen from this machine.
//   BASE_URL=... AGENT_TOKEN=... node scripts/latency.mjs
const base = process.env.BASE_URL ?? "http://localhost:8080";
const headers = { authorization: `Bearer ${process.env.AGENT_TOKEN}` };
const get = (path) => fetch(base + path, { headers });
const ids = (await (await get("/v1/members?limit=100")).json()).data.map((m) => m.id);
async function measure(name, path, total = 300, workers = 5) {
  const times = [], server = [];
  let failed = 0, next = 0;
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < total) {
      const i = next++;
      const t = performance.now();
      const res = await get(path(i));
      await res.arrayBuffer();
      if (!res.ok) { failed++; continue; }
      times.push(performance.now() - t);
      server.push(Number(/dur=([\d.]+)/.exec(res.headers.get("server-timing"))?.[1]));
    }
  }));
  const at = (list, q) => list.sort((a, b) => a - b)[Math.floor(list.length * q)]?.toFixed(0);
  console.log(`${name}: n=${times.length} failed=${failed} | from here p50=${at(times, 0.5)} p95=${at(times, 0.95)} | inside the service p50=${at(server, 0.5)} p95=${at(server, 0.95)} ms`);
}
await measure("healthz (network only)", () => "/healthz");
await measure("member lookup", (i) => `/v1/members/${ids[i % ids.length]}`);
await measure("worklist", () => "/v1/worklist?care_manager=Brooks%20T.");
