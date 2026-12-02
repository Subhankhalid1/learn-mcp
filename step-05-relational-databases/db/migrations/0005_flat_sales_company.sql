-- compare_designs reads the flat table for the signed-in company only, so the flat rows need
-- an owner too. The sample rows belong to the company 'demo', like the normalized sample data.

ALTER TABLE staging.flat_sales ADD COLUMN org_id text NOT NULL DEFAULT 'demo' CHECK (org_id <> '');
-- The default only filled the existing rows. From now on a row must name its company.
ALTER TABLE staging.flat_sales ALTER COLUMN org_id DROP DEFAULT;
ALTER TABLE staging.flat_sales DROP CONSTRAINT flat_sales_pkey;
ALTER TABLE staging.flat_sales ADD PRIMARY KEY (org_id, order_id, line_no);
