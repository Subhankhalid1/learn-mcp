-- THIRD NORMAL FORM: no column depends on another column that is not the key.
-- The customer's name and city depend on the customer (known by email), not on the order.
-- The product's category and list price depend on the product, not on the order line.
--
-- Every business table is owned by a company (org_id), and org_id is part of every primary,
-- foreign and unique key, so a row can never point at another company's row.
-- The sample data is loaded for the company 'demo'.

CREATE TABLE customers (
  org_id      text    NOT NULL CHECK (org_id <> ''),
  customer_id integer NOT NULL CHECK (customer_id > 0),
  name        text    NOT NULL CHECK (btrim(name) <> ''),
  email       text    NOT NULL CHECK (position('@' in email) > 1),
  city        text    NOT NULL CHECK (btrim(city) <> ''),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE categories (
  org_id      text    NOT NULL CHECK (org_id <> ''),
  category_id integer NOT NULL CHECK (category_id > 0),
  name        text    NOT NULL CHECK (btrim(name) <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id      text          NOT NULL CHECK (org_id <> ''),
  product_id  integer       NOT NULL CHECK (product_id > 0),
  category_id integer       NOT NULL,
  name        text          NOT NULL CHECK (btrim(name) <> ''),
  list_price  numeric(10,2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      text    NOT NULL CHECK (org_id <> ''),
  order_id    integer NOT NULL CHECK (order_id > 0),
  customer_id integer NOT NULL,
  order_date  date    NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text          NOT NULL CHECK (org_id <> ''),
  order_id   integer       NOT NULL,
  line_no    integer       NOT NULL CHECK (line_no > 0),
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  -- A copy on purpose: the price at the time of sale. products.list_price may change later.
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- One row per email. Where the spreadsheet disagrees with itself (one customer has two
-- cities), the row from the most recent order wins.
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT 'demo', row_number() OVER (ORDER BY customer_email), customer_name, customer_email, customer_city
FROM (
  SELECT DISTINCT ON (customer_email) customer_email, customer_name, customer_city
  FROM staging.orders_2nf
  ORDER BY customer_email, order_date DESC, order_id DESC
) AS latest;

INSERT INTO categories (org_id, category_id, name)
SELECT 'demo', row_number() OVER (ORDER BY product_category), product_category
FROM (SELECT DISTINCT product_category FROM staging.order_lines_2nf) AS c;

INSERT INTO products (org_id, product_id, category_id, name, list_price)
SELECT 'demo', row_number() OVER (ORDER BY latest.product_name), c.category_id, latest.product_name, latest.unit_price
FROM (
  SELECT DISTINCT ON (l.product_name) l.product_name, l.product_category, l.unit_price
  FROM staging.order_lines_2nf AS l JOIN staging.orders_2nf AS o USING (order_id)
  ORDER BY l.product_name, o.order_date DESC, o.order_id DESC
) AS latest
JOIN categories AS c ON c.org_id = 'demo' AND c.name = latest.product_category;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT 'demo', o.order_id, c.customer_id, o.order_date
FROM staging.orders_2nf AS o
JOIN customers AS c ON c.org_id = 'demo' AND c.email = o.customer_email;

INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT 'demo', l.order_id, l.line_no, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf AS l
JOIN products AS p ON p.org_id = 'demo' AND p.name = l.product_name;
