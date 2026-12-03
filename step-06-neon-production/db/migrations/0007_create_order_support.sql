-- What create_order needs: a way to number new orders, and a way to refuse a repeated request.

-- The last order number each company has used. One counter per company, not one sequence for
-- everyone, so a company's order numbers say nothing about how busy the others are.
CREATE TABLE order_counters (
  org_id        text    PRIMARY KEY CHECK (org_id <> ''),
  last_order_id integer NOT NULL CHECK (last_order_id > 0)
);

-- One row per accepted create_order request. A retried call finds its row and adds no order.
CREATE TABLE order_requests (
  org_id     text    NOT NULL CHECK (org_id <> ''),
  request_id text    NOT NULL CHECK (request_id <> ''),
  order_id   integer NOT NULL,
  PRIMARY KEY (org_id, request_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id)
);

GRANT SELECT, INSERT, UPDATE ON order_counters TO stockroom_connector;
GRANT SELECT, INSERT ON order_requests TO stockroom_connector;
