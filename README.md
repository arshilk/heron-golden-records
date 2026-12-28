# Golden record service

Takes messy, overlapping member and claims exports, merges them into one trusted record per member, and serves those records and a ranked outreach worklist to care managers and AI agents. All data is synthetic.

- **Live:** https://heron-golden-records.dailyjobs.workers.dev ([status page](https://heron-golden-records.dailyjobs.workers.dev/status), [readiness](https://heron-golden-records.dailyjobs.workers.dev/readyz), [metrics](https://heron-golden-records.dailyjobs.workers.dev/metrics))
- **Tokens** for the `/v1` endpoints are in the test submission, not in this repo.

## How it works

```
export page -> validate -> store every distinct version -> merge() -> golden record -> API
                  |
                  +-> rejected_rows (dead letters)
```

A golden record is a **pure function of the stored inputs** ([src/merge.ts](src/merge.ts)). Ingest saves the inputs, then recalculates the members in that file. Order, repeats and late files therefore cannot change the result.

| Rule | Behaviour |
|---|---|
| Replay | Same content is the same version. Nothing is added. |
| Conflicts | Newest event time wins per field, never arrival order. A newer blank does not erase a known value. |
| Safety | Opt-out and deceased stick, even if a newer record disagrees. The conflict is flagged for review. |
| Gaps | The newest snapshot says what is open. A `closes_gap` claim received after it makes the gap `pending` and takes it off the worklist. A reversal, or a later snapshot that still lists the gap, opens it again. |
| Possible duplicates | Same name and birth year under two keys is listed for review, never merged. |
| Two writers at once | Each record carries a revision of the inputs it was built from. An older view cannot overwrite a newer one. |

The same code runs in two places: Cloudflare Workers with D1 (live) and Node with SQLite (Docker and tests).

## Run it

```sh
node scripts/keys.mjs > keys.json              # needs Node 24+; prints tokens and the API_KEYS value
export API_KEYS="$(jq -r .API_KEYS keys.json)" SESSION_SECRET="$(openssl rand -hex 32)"
docker build -t golden . && docker run -d -p 8080:8080 -v golden:/data -e API_KEYS -e SESSION_SECRET golden
ADMIN_TOKEN="$(jq -r .tokens.admin keys.json)" npm run ingest   # run it twice: the second run changes nothing
open http://localhost:8080/status
```

Without Docker: `npm ci`, the same two exports, then `AS_OF_DATE=2026-12-28 npm start`. Tests: `npm test`.

## API

Send `Authorization: Bearer <token>`.

| Endpoint | Who | Purpose |
|---|---|---|
| `GET /v1/worklist?care_manager=Brooks%20T.&limit=20` | all | Ranked members with reasons, and counts of who was left out and why |
| `GET /v1/today?care_manager=Brooks%20T.` | all | Today's 20 calls for one care manager |
| `GET /v1/members?care_manager=&gap=GSD&limit=&cursor=` | all | List and filter |
| `GET /v1/members/{id}` | all | Lookup by opaque ID, safe to bookmark |
| `POST /v1/members/lookup` `{"member_key": "SYN-M-…"}` | all | Find a member by source key |
| `POST /v1/members/{id}/outcomes` `{"outcome": "reached"}` | all | Record outreach. Send an `Idempotency-Key` so retries are safe |
| `GET /v1/members/{id}/audit` | admin | Which fields changed, when, by whom |
| `POST /v1/ingest/members`, `/v1/ingest/claims` | admin | One export page as the body |
| `GET /v1/admin/rejected`, `/v1/admin/review` | admin | Dead letters; records needing a person |
| `GET`, `PATCH /v1/admin/deadline` | admin | Read, tune or switch off the deadline weight |
| `POST /v1/sessions` | all | Swap a key for a 15-minute session. Required for care managers |

`/healthz`, `/readyz`, `/status`, `/status.json` and `/metrics` are open. They show counts only.

**Privacy.** `member_key` is a member identifier, so it goes in a request body, never a URL. Logs hold the route pattern, status, time, tenant and role: no IDs, names or query strings. Agents do not receive last name, phone, birth year or `member_key`. Outcomes accept no free text. Responses are `no-store` because workstations are shared.

## Today's 20

`/v1/today` returns up to 20 members for one care manager to call. It uses the worklist's rules and adds two things:

- **Deadline weight.** An open gap is worth 1 point, plus 2 if its measure year ends in under 30 days. So one closing gap outranks two that have time left. Ties keep the existing order: risk tier, then longest since contact.
- **Phone only.** Members without a usable, permitted phone number are left out. They stay visible in `/v1/worklist`.

**The boost does not change today's order.** Mateo confirmed COL-E and GSD both end on 2026-12-31. Every open gap is inside the window, so all rise equally. It matters once measures have different end dates.

**Why the weight is worked out at read time:** days left change every day while the member does not. Storing it would mean rewriting every record each night and would leave stale ranks if that job failed. The cost is that each request ranks the care manager's whole eligible panel, about 10,000 members at full size. The database does the ranking and returns 20 rows. On a test panel of 7,043 callable members that took 142 ms at the median and 191 ms at worst (15 requests, inside the service).

**Tuning without a redeploy:** `PATCH /v1/admin/deadline` with any of `{"enabled": false, "weight": 3, "window_days": 14, "measure_year_end": {"GSD": "2026-12-31"}}`. It applies on the next read.

## Loading the full export before the huddle

Put the export files in a folder and run `BASE_URL=... ADMIN_TOKEN=... npm run ingest -- <folder>`. The script refuses an export with missing pages, sends 500 rows per request with four workers, and retries. If it stops, run it again: finished rows are left alone.

**Measured:** 24,000 generated members loaded into a separate copy of the live setup in 22 seconds. At that rate 239,000 take about 4 minutes. That is an estimate; the full size has not been run. Pulling 4,780 pages from the source at 5 requests a second adds at least 16 minutes.

**Go-live step:** the demo pins today to 2026-12-28. Remove `AS_OF_DATE` from `wrangler.jsonc` and deploy, so the list uses the real date in Colorado.

**Fallback.** Start as soon as the batch lands. One hour before the huddle, check `/status`. If the snapshot is not complete, care managers work from the list they use today, checked against current opt-outs and deaths. A half-loaded panel would show 20 valid names, but not the right 20.

## Read path under agent traffic

- **Indexes, not caches.** Lookup is one indexed read. The worklist reads the top of a partial index that is already in rank order. Its exclusion counts scan one care manager's panel, not the tenant.
- **Member responses are not cached on purpose.** An opt-out must take effect on the next read. Status counts are cached for 10 seconds.
- **Rate limit:** 200 requests per 10 seconds per token, then `429` with `Retry-After`. On Cloudflare this is counted per location, so it is a guard against runaway agents, not an exact quota.

Measured on the live service with 112 members, 300 requests per row, 5 at a time (`scripts/latency.mjs`; [run from a US runner](https://github.com/arshilk/heron-golden-records/actions/runs/52394606175)). The target is p95 under 200 ms for lookups.

| p95 | Inside the service | Seen from a US (Dallas) client |
|---|---|---|
| Member lookup | 57 ms | 198 ms |
| Worklist | 55 ms | 207 ms |
| `/healthz`, no database | 0 ms | 169 ms |

Lookups meet the target from the US with almost no room to spare, and most of that time is network. From India the lookup p95 is about 560 ms, because the service sits next to its database in the western US, near the plan. Query time stays flat with size: on local SQLite, lookup p95 was 0.12 ms at 20,000 rows and 0.01 ms at 300,000; worklist 0.33 ms and 0.09 ms.

## Assumptions

1. **Event time.** Member rows have no timestamp of their own, so `snapshot_date` is the event time of the row. `last_contact_at` is its own event, merged with outcomes posted here.
2. **"Today" is 2026-12-28**, the brief's snapshot date (`AS_OF_DATE`). Remove the setting to use the real date.
3. **Ranking:** reachable first, then more open gaps (one call can close two), then higher risk tier, then longest since contact. Tier 4 is taken as the highest risk; the field dictionary does not say.
4. **Capacity:** 20 members per care manager per day, the default list size.
5. **Contacted in the last 7 days:** left off the list. Any outcome counts, including voicemail.
6. **Pending enrollment** stays on the list with a prompt to confirm it. Any status other than active or pending is left off.
7. **No working phone, or last outcome `wrong_number`:** kept, ranked last, marked as needing a number.
8. **A claim is evidence, not proof,** so the gap is `pending` until a snapshot confirms it.

## Data issues found

| Issue | Count | Handling |
|---|---|---|
| Deceased but still listing open gaps | 3 | Never on a worklist |
| Opted out | 5 | Never on a worklist, phone withheld |
| Opted out while `phone` and `sms` are both true (one of the 5) | 1 | Opt-out wins |
| Unusable phone: `N/A`, blank, all zeros, too short | 5 | Kept, flagged, ranked last |
| `informational` claims (A1C-LAB, AWV) that could be mistaken for closures | 4 | Do not close anything |
| Claim with a `received_date` of 2026-12-29, after the brief's snapshot date | 1 | Accepted |
| Open COL-E gap but over 75, outside the usual HEDIS age range | 22 | Kept and flagged, because the source owns eligibility |
| Rows rejected, keys repeated | 0 | Both paths are covered by tests |

## Tests run

26 tests (`npm test`): replay, shuffled order, claims before members, event-time wins, sticky safety fields, claim reversal, dead letters, worklist exclusions and order, outcome idempotency, restart, tenant isolation, roles, session expiry, no member data in logs, paging, rate limiting, and the today's-20 ranking pinned on a small fixture.

CI also builds the Docker image, ingests, restarts the container, ingests again and fails if any count differs. The same double ingest was run against the live service.

## Architecture note: 5M records per tenant

**Ingest.** A nightly job puts one message per export page on a queue (Cloudflare Queues), with the raw page in object storage. At 50 rows a page, 5M records is 100,000 pages. At the source's limit of 5 requests a second that takes about 5.6 hours, so a nightly full pull only just fits. I would ask for a changed-since filter or bulk file first.

**Backpressure.** The puller obeys the source limit and `Retry-After`, and pauses when the queue is too deep. Consumers run at a small fixed concurrency per tenant, because D1 has one writer. Larger batches cut round trips. Failed messages retry with backoff, then go to a dead-letter queue. At-least-once delivery is safe because replays change nothing.

**Reads.** Queries use indexes, so cost follows the result size, not the table size. Next step for agent load is D1 read replicas for lookups, with worklists and opt-out checks staying on the primary. Status counts scan the table and would become stored counters.

**What the store gives up.** D1 is cheap and isolates each tenant, but allows one writer and 10 GB per database. In a local test a golden row with its indexes took about 0.6 KB, so 5M is roughly 3 GB before version history, which may double or triple it. I would move old versions to object storage. If a tenant nears 10 GB, or writes cannot finish overnight, I would move to Postgres partitioned by tenant. The merge function would not change; the SQL would need porting.

**Not proven.** Queries were tested on 300,000 rows locally, not 5M on D1.

## Cut list

- Scheduled pulls from the source API. Exports are loaded with `npm run ingest`.
- A queue. Ingest is synchronous, one page per request.
- Fuzzy matching. Only exact name and birth year are flagged.
- A way for a reviewer to clear a sticky opt-out or merge two keys.
- Single sign-on, key rotation, and an audit trail of who *read* a record. Real PHI would need all three.
- Search by name.
