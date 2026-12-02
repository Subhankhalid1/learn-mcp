# Step 05: Stockroom's sales database

**Live `/mcp` URL:** https://learn-mcp-step-05.mcp-forall.workers.dev/mcp

## Normalizing the spreadsheet

We start with `staging.flat_sales` ([0001](db/migrations/0001_flat_sales.sql)): a year of made-up sales, one row per order line, 480 rows. It has update, insert and delete anomalies ([anomalies.sql](db/demos/anomalies.sql)).

The `staging` tables are the working steps. The app's tables are the five in the default schema.

### First normal form ([0002](db/migrations/0002_first_normal_form.sql))

**Rule:** each cell holds one value, and there are no repeating groups.

**What breaks it:** `product_name`, `product_category`, `unit_price` and `quantity` hold lists in four rows, for example `Turmeric 1kg; Black Tea 1kg` with quantity `7; 7`.

**Fix:** `staging.sales_1nf` has one row per product, keyed by `(order_id, line_no)`. Price and quantity become numbers. 480 rows become 484.

### Second normal form ([0003](db/migrations/0003_second_normal_form.sql))

**Rule:** 1NF, and every non-key column depends on the whole key.

**What breaks it:** `order_date`, `customer_name`, `customer_email` and `customer_city` depend on `order_id` alone, not on `(order_id, line_no)`.

**Fix:** `staging.orders_2nf` has one row per order (240). `staging.order_lines_2nf` keeps the line's columns (484).

### Third normal form ([0004](db/migrations/0004_third_normal_form.sql))

**Rule:** 2NF, and no non-key column depends on another non-key column.

**What breaks it:**

- In `orders_2nf`: `customer_name` and `customer_city` depend on `customer_email`, which identifies the customer, not the order.
- In `order_lines_2nf`: `product_category` and the product's catalog price depend on `product_name`, not on the order line.

**Fix:** customers and products get their own tables, and orders and lines point to them.

Categories also get their own table. 3NF alone does not require this: it is a design choice, so a category is spelled once and can exist before it has products.

### The copy kept on purpose: `order_items.unit_price`

`products.list_price` is the price **today**. `order_items.unit_price` is the price **agreed at the time of sale**. They are equal in the sample data, but they are different facts. If the line looked up the product's price instead, raising a price would change last year's revenue.

### A choice the data forced

Indus Traders has two cities in the spreadsheet: Hyderabad, then Sukkur from June. A customer now has one city, and the most recent order wins (Sukkur). The old value survives only in the `staging` tables. A business that needs address history would have to store it as its own data.

## The design

```mermaid
erDiagram
    customers ||--o{ orders : places
    categories ||--o{ products : groups
    orders ||--o{ order_items : contains
    products ||--o{ order_items : "is sold as"

    customers {
        text org_id PK
        int customer_id PK
        text name
        text email UK "unique per company"
        text city
    }
    categories {
        text org_id PK
        int category_id PK
        text name UK "unique per company"
    }
    products {
        text org_id PK, FK
        int product_id PK
        int category_id FK
        text name UK "unique per company"
        numeric list_price
    }
    orders {
        text org_id PK, FK
        int order_id PK
        int customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        int order_id PK, FK
        int line_no PK
        int product_id FK
        int quantity
        numeric unit_price "price at time of sale"
    }
```

### The company is in every key

Every business table has `org_id`, the company ID from step 4. It is part of every primary key, foreign key and unique constraint. An order's foreign key is `(org_id, customer_id)`, so it cannot point at another company's customer.

This keeps rows from **linking** across companies. It does not stop a query from **reading** another company's rows: every query must still filter by `org_id`.

### Other rules the database enforces

- Every column is `NOT NULL`.
- `CHECK`: quantities and IDs are positive, prices are not negative, names are not blank, an email contains `@`.
- `UNIQUE` per company: customer email, product name, category name.

IDs are plain integers supplied by the writer. Step 06 adds writes and will need to decide how new IDs are generated.

## The tools

All three are read-only. The SQL is fixed in [src/sales.ts](src/sales.ts), and the company comes from the signed-in user.

- `describe_schema`: tables, columns and keys.
- `answer_business_question`: ten named reports.
- `compare_designs`: revenue by city, category or product, from the flat table and from the normalized tables, with the spreadsheet's anomalies.

[0005](db/migrations/0005_flat_sales_company.sql) gives the flat rows an `org_id`, so `compare_designs` reads only the caller's company.

The notes tools from steps 2 to 4, and the `NOTES` KV binding, are gone. `whoami` and `list_company_members` remain.

## Databases

- **Neon (sales data):** the branch `step-05` serves the deployed Worker, `dev` (created from it) is for experiments, and a fresh `verify` branch was used to check that all five migrations run cleanly.
- **D1 (sign-in data):** this step has its own database, `learn-mcp-auth-step-05`, so it cannot affect step 4's.
- **Driver:** `@neondatabase/serverless` sends each query over HTTPS, so the Worker holds no database connection.
- **Secrets:** `DATABASE_URL` and `BETTER_AUTH_SECRET` are Wrangler secrets. Locally they are in `.dev.vars`, which git ignores.

## Running it

```bash
npm run db:migrate                 # applies new files in db/migrations/, once each
npm run db:seed -- <company id>    # copies the demo company's data into yours
npm test
npm run deploy
```

Both database commands use `DATABASE_URL` from `.dev.vars` and print the database host first. Check it before relying on the result. To use another branch, add its connection string under another name and pass `-- --url-env <name>`.

The migrations load the sample data for the company `demo`. To see it when signed in, ask `whoami` for your company ID and run `db:seed` with it. The seed refuses to run if that company already has data.

The automated tests check the tools, sign-in and that every sales query filters by company. They do not connect to Neon.

## Tested in Claude and ChatGPT

| | Explaining the schema | A business question |
|---|---|---|
| Claude | [claude.png](claude.png) | [claude-2.png](claude-2.png) |
| ChatGPT | [chatgpt.png](chatgpt.png) | [chatgpt-2.png](chatgpt-2.png) |
