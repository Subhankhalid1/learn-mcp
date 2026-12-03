# Step 06: production data access

**Live `/mcp` URL:** https://learn-mcp-step-06.mcp-forall.workers.dev/mcp

## What I built

I made Stockroom's sales server ready for real users. It connects to the Neon database through Hyperdrive. In Claude or ChatGPT, a user can see orders page by page, get sales totals and create a new order. Each company can see only its own data. The database checks this too (row-level security), not only my code.

**One choice:** I turned off Hyperdrive caching. Two companies can send the same query, so a cache could show one company the other company's orders ([more below](#why-query-caching-is-off)).

## How to run it

```bash
npm install
npm test                           # tools, data matrix and query check; no Neon needed
npm run db:migrate                 # owner string in .env.owner; check the host it prints
npm run test:db                    # roles and policies on that branch
npm run db:seed -- <company id>    # sample data; get the ID from whoami
npm run deploy                     # BETTER_AUTH_SECRET is a Wrangler secret
```

## Tested in Claude and ChatGPT

- **Claude:** listed recent orders ([claude.png](claude.png)) and created order #1241 after I confirmed it ([claude-2.png](claude-2.png)).
- **ChatGPT:** listed recent orders, including #1241 ([chatgpt.png](chatgpt.png)).
- **Hyperdrive:** 40 queries, no errors and no cache hits ([Hyperdrive-cloudflare.png](Hyperdrive-cloudflare.png)).

## Two roles

| Role | Used by | Can do |
|---|---|---|
| `neondb_owner` | Migrations, seed and role tests, from your computer | Change the schema |
| `stockroom_connector` | The Worker | Read, add and change business rows. No schema changes, no `DELETE` or `TRUNCATE`, no `BYPASSRLS` |

The connector is created in SQL ([0006](db/migrations/0006_connector_role.sql)). A role made in the Neon console or API joins `neon_superuser` and gets `BYPASSRLS`, which skips every row-level security policy. `npm run test:db` reads `rolbypassrls` and fails if it is true.

Row-level security (below) makes the database keep companies apart for this role.

## Branches

- `step-06`: this step's production branch, behind Hyperdrive.
- `step-06-dev`: created from `step-06`, for local runs.

## What pooling changes

Opening a Postgres connection takes several round trips, and a database allows only so many at once. A Worker handles many short requests, so connecting to Neon directly pays that cost each time and can run out of connections. Hyperdrive keeps connections to Neon open and lends them out.

It pools in **transaction mode**: a connection is yours for one transaction (or one query outside a transaction), then goes to someone else. So:

- Session state does not carry from one query to the next.
- A setting such as the current company must be made inside the same transaction as the queries that rely on it: `set_config('app.tenant_id', $1, true)`.

Hyperdrive gets Neon's **direct** connection string, not the `-pooler` one, so there is one pool rather than two.

## Why query caching is off

Hyperdrive caches read results by default. Under row-level security, two companies send the **same SQL text with the same parameters**: the company is not in the query, it is a setting made separately. A cache that matches on the query and cannot see that setting could answer company B with the rows it stored for company A. The database policy never runs, because the query never reaches the database.

Cached rows are also not cleared when data is written, so a new order could be missing from the next list.

## Connection strings

| Where | Holds | Used by |
|---|---|---|
| Hyperdrive config | connector, `step-06` | The deployed Worker |
| `.env` | connector, `step-06-dev` | `npm run dev` |
| `.env.owner` | owner strings | Migration, seed and test scripts |

All local files are git-ignored. Copy [.env.example](.env.example) and [env.owner.example](env.owner.example).

## Row-level security

[0008](db/migrations/0008_row_level_security.sql) enables and **forces** row-level security on every table with an `org_id`, with one policy for all roles: `USING` and `WITH CHECK` both require `org_id = current_setting('app.tenant_id', true)`. With no company set, a query sees nothing.

Every data tool goes through `forTenant` ([tenant.ts](src/tenant.ts)): `BEGIN`, `set_config('app.tenant_id', $1, true)` with the company from the verified token, the queries, `COMMIT`. [db.ts](src/db.ts) exports no other way to reach the database.

**On Neon, `neondb_owner` has `BYPASSRLS`,** so `FORCE` does not restrain it. The migration and seed scripts still set the company, so they also work under an owner without that right. What protects tenants is that the Worker signs in as `stockroom_connector`.

### Gaps row-level security does not cover

| Gap | What closes it |
|---|---|
| `TRUNCATE` ignores policies | Revoked from both roles. A new table needs the same `REVOKE`; `npm run test:db` checks all tables |
| `SECURITY DEFINER` functions, views without `security_invoker`, materialized views | None reachable by the connector (checked) |
| "Not found" revealing that a row exists | Same answer for another company's row and a missing one (checked) |
| Keys and unique constraints ignore policies | `org_id` is part of every key |
| Rows in logs or errors | Only error codes are logged; database error text never reaches the model |

## Which check catches which bug

Each bug was planted, the checks were run, and the code was restored.

| Planted bug | Data matrix | Query check | Search for `org_id = $1` |
|---|---|---|---|
| `orders` policy with `WITH CHECK (true)` | **Caught** | Missed | Missed |
| `list_orders` runs outside `forTenant` | **Caught** | **Caught** | Missed |
| `list_orders` has no `org_id` in its `WHERE` | Missed | **Caught** | Missed |

- **Data matrix** ([data-matrix.test.ts](matrix/data-matrix.test.ts)): acts as one company, with the connector's rights, against every table and tool.
- **Query check** ([query-check.test.ts](matrix/query-check.test.ts)): runs each tool as the connector and as a role that bypasses row-level security, and requires the same answer.

The matrix cannot catch the third bug because row-level security still hides the other company's rows: the tool behaves correctly although its query is wrong. The text search misses it too, because another part of the same statement still contains `org_id = $1`.

`npm test` runs both on in-memory Postgres (PGlite). `npm run test:db` checks the roles and policies on a real Neon branch.

## Setting up the dev branch

1. In Neon, create `step-06-dev` with parent `step-06`.
2. Add its owner string to `.env.owner` as `DATABASE_URL_OWNER_DEV`.
3. Give the connector a password there and write `.env`:

```bash
node scripts/set-connector-password.mjs .env CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE --url-env DATABASE_URL_OWNER_DEV
npm run test:db -- --url-env DATABASE_URL_OWNER_DEV
```

## Confirming requests go through Hyperdrive

- **Only path:** `npx wrangler secret list` shows `BETTER_AUTH_SECRET` alone. The Worker has no connection string, so sales data can only be reached through the `HYPERDRIVE` binding.
- **Traffic:** Cloudflare dashboard, Hyperdrive, `learn-mcp-step-06`, Metrics. The query count rises after tool calls, and no query is served from cache.
- **At Neon:** in the SQL editor, on branch `step-06`, soon after a tool call:
  `SELECT usename, state, backend_start FROM pg_stat_activity WHERE usename = 'stockroom_connector';`

## Reflection

- **What I learned:** The database can protect each company's data by itself with row-level security, and Hyperdrive reuses database connections.
- **What was hard and how I got past it:** One test could not find a query with no company filter, because row-level security still hid the other rows. A second check of the queries found it.
- **What I will learn next on my own:** I will learn how to design a server for many companies, and how to test that their data stays apart.

