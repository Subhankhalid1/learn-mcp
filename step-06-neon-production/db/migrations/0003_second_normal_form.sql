-- SECOND NORMAL FORM: every other column depends on the WHOLE key.
-- The key of sales_1nf is (order_id, line_no), but the date and the customer's details depend
-- on order_id alone. They move to a table with one row per order.

CREATE TABLE staging.orders_2nf (
  order_id       integer PRIMARY KEY,
  order_date     date    NOT NULL,
  customer_name  text    NOT NULL,
  customer_email text    NOT NULL,
  customer_city  text    NOT NULL
);

-- DISTINCT gives one row per order. If two lines of an order disagreed, the primary key
-- would refuse the second row and the whole migration would roll back.
INSERT INTO staging.orders_2nf
SELECT DISTINCT order_id, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;

CREATE TABLE staging.order_lines_2nf (
  order_id         integer       NOT NULL REFERENCES staging.orders_2nf (order_id),
  line_no          integer       NOT NULL,
  product_name     text          NOT NULL,
  product_category text          NOT NULL,
  unit_price       numeric(10,2) NOT NULL,
  quantity         integer       NOT NULL,
  PRIMARY KEY (order_id, line_no)
);

INSERT INTO staging.order_lines_2nf
SELECT order_id, line_no, product_name, product_category, unit_price, quantity
FROM staging.sales_1nf;
