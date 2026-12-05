CREATE TABLE fiscal_recipe (
  tenant_id text NOT NULL,
  id text NOT NULL,
  order_id text NOT NULL,
  order_version integer NOT NULL CHECK (order_version>0),
  operation text NOT NULL CHECK (operation IN ('ISSUE_PAYMENT','ISSUE_INVOICE','REFUND')),
  refund_request_id text,
  refund_request_version integer,
  version integer NOT NULL CHECK (version>0),
  envelope bytea NOT NULL CHECK (octet_length(envelope)>0),
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,order_id) REFERENCES order_snapshot,
  FOREIGN KEY (tenant_id,refund_request_id) REFERENCES refund_request,
  CHECK ((operation='REFUND') = (refund_request_id IS NOT NULL)),
  CHECK ((refund_request_id IS NULL AND refund_request_version IS NULL) OR
    (refund_request_id IS NOT NULL AND refund_request_version>0))
);
CREATE UNIQUE INDEX fiscal_recipe_revision ON fiscal_recipe (tenant_id,order_id,order_version,operation,
  refund_request_id,refund_request_version,version) NULLS NOT DISTINCT;
ALTER TABLE fiscal_recipe ENABLE ROW LEVEL SECURITY;
ALTER TABLE fiscal_recipe FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_context ON fiscal_recipe USING (tenant_id=nullif(current_setting('app.tenant_id',true),''))
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),''));

ALTER TABLE action_intent ADD COLUMN fiscal_recipe_ref text;
ALTER TABLE action_intent ADD FOREIGN KEY (tenant_id,fiscal_recipe_ref) REFERENCES fiscal_recipe;
GRANT SELECT (tenant_id,id,order_id,order_version,operation,refund_request_id,refund_request_version,version)
  ON fiscal_recipe TO or_web,or_payment;
GRANT SELECT, INSERT ON fiscal_recipe TO or_protected;
GRANT SELECT ON refund_request,payment_attempt TO or_protected;
