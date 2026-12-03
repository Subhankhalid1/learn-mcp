-- ROW-LEVEL SECURITY: the database itself keeps companies apart, even if a query forgets to.
--
-- Every table with an org_id gets the same policy, for ALL roles. The company is the setting
-- app.tenant_id, made for one transaction at a time (see src/tenant.ts). With no company set,
-- current_setting gives NULL (or '' on a reused connection), which matches no row.
--
-- FORCE applies the policies to the table's owner too. A role with BYPASSRLS still skips them,
-- which is why the Worker signs in as stockroom_connector and never as the owner.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.customers', 'public.categories', 'public.products', 'public.orders',
    'public.order_items', 'public.order_counters', 'public.order_requests', 'staging.flat_sales']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($policy$CREATE POLICY tenant_isolation ON %s
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$policy$, t);
  END LOOP;

  -- TRUNCATE ignores row-level security, so neither role keeps the right, not even the owner.
  FOR t IN SELECT format('%I.%I', schemaname, tablename) FROM pg_tables WHERE schemaname IN ('public', 'staging')
  LOOP
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, stockroom_connector, CURRENT_USER', t);
  END LOOP;
END $$;
