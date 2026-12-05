ALTER TABLE receipt_snapshot ADD COLUMN refreshed_at timestamptz NOT NULL DEFAULT '-infinity';

CREATE TABLE receipt_refresh (
  tenant_id text NOT NULL,
  case_id text NOT NULL,
  object_ref text NOT NULL,
  available_at timestamptz NOT NULL,
  lease_id text,
  lease_until timestamptz,
  PRIMARY KEY (tenant_id,case_id,object_ref),
  FOREIGN KEY (tenant_id,case_id) REFERENCES case_record
);
CREATE INDEX receipt_refresh_ready ON receipt_refresh (tenant_id,available_at);
ALTER TABLE receipt_refresh ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_refresh FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_context ON receipt_refresh USING (tenant_id=nullif(current_setting('app.tenant_id',true),''))
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),''));
GRANT SELECT, INSERT ON receipt_refresh TO or_web;
GRANT SELECT, INSERT, UPDATE, DELETE ON receipt_refresh TO or_scan;
