-- Two roles. The OWNER (neondb_owner) runs migrations and seeds from your computer. The
-- CONNECTOR below is what the Worker signs in as: it reads and writes business rows, and
-- cannot change the schema.
--
-- It is made here in SQL on purpose. A role made in the Neon console or API joins
-- neon_superuser and gets BYPASSRLS, which would skip every row-level security policy.
-- It has no password here, so none is committed: scripts/set-connector-password.mjs sets one.

DO $$
BEGIN
  -- Roles are copied into child branches, so this one may already exist.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector WITH LOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END $$;

-- Nobody but the owner may create objects.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA staging FROM PUBLIC;

GRANT USAGE ON SCHEMA public, staging TO stockroom_connector;

-- Only what the tools need. No DELETE, no TRUNCATE, and nothing on schema_migrations.
GRANT SELECT, INSERT, UPDATE ON customers, categories, products, orders, order_items TO stockroom_connector;
-- compare_designs reads the old spreadsheet, and never writes it.
GRANT SELECT ON staging.flat_sales TO stockroom_connector;
