-- The three anomalies of the flat table. Run the whole file: it ends with ROLLBACK,
-- so nothing is changed. (It is not in db/migrations/, so db:migrate never runs it.)
BEGIN;
-- Row-level security: say which company to look at, for this transaction only.
SELECT set_config('app.tenant_id', 'demo', true);

-- UPDATE ANOMALY: one fact is stored on many rows, so the copies can disagree.
SELECT customer_city, count(*) AS rows, min(order_date) AS first, max(order_date) AS last
FROM staging.flat_sales WHERE org_id = 'demo' AND customer_name = 'Indus Traders' GROUP BY customer_city ORDER BY first;

-- Changing the email on one order leaves the customer with two emails.
UPDATE staging.flat_sales SET customer_email = 'new@karachifoods.example'
WHERE org_id = 'demo' AND order_id = (SELECT min(order_id) FROM staging.flat_sales WHERE org_id = 'demo' AND customer_name = 'Karachi Foods');

SELECT customer_email, count(*) AS rows FROM staging.flat_sales
WHERE org_id = 'demo' AND customer_name = 'Karachi Foods' GROUP BY customer_email ORDER BY rows;

-- INSERT ANOMALY: a new product cannot be recorded until somebody orders it.
SAVEPOINT before_insert;
DO $$
BEGIN
  INSERT INTO staging.flat_sales (org_id, product_name, product_category, unit_price)
  VALUES ('demo', 'Green Cardamom 500g', 'Spices', '5200.00');
EXCEPTION WHEN not_null_violation THEN
  RAISE NOTICE 'Insert refused: %', SQLERRM;
END $$;
SELECT count(*) AS cardamom_rows FROM staging.flat_sales WHERE org_id = 'demo' AND product_name = 'Green Cardamom 500g';

-- DELETE ANOMALY: removing the only sale of a product also removes its category and price.
SELECT order_id, line_no, product_name, product_category, unit_price
FROM staging.flat_sales WHERE org_id = 'demo' AND product_name = 'Saffron 10g';

DELETE FROM staging.flat_sales WHERE org_id = 'demo' AND product_name = 'Saffron 10g';

SELECT count(*) AS saffron_rows FROM staging.flat_sales WHERE org_id = 'demo' AND product_name LIKE '%Saffron%';

ROLLBACK;
