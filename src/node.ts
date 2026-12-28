import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { memoryLimiter } from "./limiter.ts";
import { openSqlite } from "./sqlite.ts";

const need = (name: string) => process.env[name] ?? (console.error(`Set ${name}. See the README.`), process.exit(1));
const dir = process.env.DATA_DIR ?? "./.data";
mkdirSync(dir, { recursive: true });
const tenants = (process.env.TENANTS ?? "heron-point").split(",");
if (!tenants.every((t) => /^[a-z0-9-]+$/.test(t))) { console.error("TENANTS must be lowercase names"); process.exit(1); }
const config = {
  databases: Object.fromEntries(tenants.map((t) => [t, openSqlite(join(dir, `${t}.db`))])),
  keys: JSON.parse(need("API_KEYS")),
  sessionSecret: need("SESSION_SECRET"),
  asOf: process.env.AS_OF_DATE,
  allow: memoryLimiter(200, 10_000),
};
const app = createApp(() => config);
const port = Number(process.env.PORT ?? 8080);

const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_100_000) { res.writeHead(413).end(); return req.destroy(); }
    chunks.push(chunk);
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, String(v));
  // Behind no trusted proxy here, so the caller's address comes from the socket.
  headers.set("cf-connecting-ip", req.socket.remoteAddress ?? "local");
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const out = await app.fetch(new Request(`http://localhost${req.url}`, { method: req.method, headers, body }));
  res.writeHead(out.status, Object.fromEntries(out.headers));
  res.end(Buffer.from(await out.arrayBuffer()));
});
server.listen(port, () => console.log(JSON.stringify({ level: "info", event: "listening", port })));
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => server.close(() => process.exit(0)));
