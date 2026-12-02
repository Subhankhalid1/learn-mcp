-- FIRST NORMAL FORM: one value per cell.
-- A few cells in staging.flat_sales hold several products ('A; B'). Split each of those rows
-- into one row per product. The four lists are split side by side, so values stay paired.
-- flat_sales is left as it is, so the two designs can be compared later.

CREATE TABLE staging.sales_1nf (
  order_id         integer       NOT NULL,
  line_no          integer       NOT NULL,
  order_date       date          NOT NULL,
  customer_name    text          NOT NULL,
  customer_email   text          NOT NULL,
  customer_city    text          NOT NULL,
  product_name     text          NOT NULL,
  product_category text          NOT NULL,
  unit_price       numeric(10,2) NOT NULL,
  quantity         integer       NOT NULL,
  PRIMARY KEY (order_id, line_no)
);

INSERT INTO staging.sales_1nf
SELECT f.order_id,
       -- Number the lines of each order again, because a split row became two lines.
       row_number() OVER (PARTITION BY f.order_id ORDER BY f.line_no, item.position),
       f.order_date, f.customer_name, f.customer_email, f.customer_city,
       item.product_name, item.product_category, item.unit_price::numeric, item.quantity::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, '; '),
  string_to_array(f.product_category, '; '),
  string_to_array(f.unit_price, '; '),
  string_to_array(f.quantity, '; ')
) WITH ORDINALITY AS item(product_name, product_category, unit_price, quantity, position);
