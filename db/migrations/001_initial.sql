CREATE TABLE tenant (
  id text PRIMARY KEY,
  label text NOT NULL,
  timezone text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('demo','test','live'))
);

CREATE TABLE membership (
  tenant_id text REFERENCES tenant,
  id text NOT NULL,
  issuer text NOT NULL,
  subject text NOT NULL,
  role text NOT NULL CHECK (role IN ('viewer','manager','owner')),
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,issuer,subject)
);

CREATE FUNCTION memberships_for(p_issuer text, p_subject text)
RETURNS TABLE (tenant_ref text, member_ref text, label text, timezone text, environment text, role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = orderrescue_app, pg_catalog AS $$
DECLARE shop record;
BEGIN
  FOR shop IN SELECT * FROM tenant ORDER BY id LOOP
    PERFORM set_config('app.tenant_id', shop.id, true);
    RETURN QUERY SELECT shop.id, m.id, shop.label, shop.timezone, shop.environment, m.role
      FROM membership m WHERE m.issuer=p_issuer AND m.subject=p_subject AND m.active;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION memberships_for(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION memberships_for(text,text) TO or_web;

CREATE TABLE session (
  id_hash text PRIMARY KEY,
  issuer text NOT NULL,
  subject text NOT NULL,
  tenant_id text REFERENCES tenant,
  epoch integer NOT NULL DEFAULT 1,
  csrf text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX session_expiry ON session (expires_at);

CREATE TABLE oidc_transaction (
  state_hash text PRIMARY KEY,
  browser_hash text NOT NULL,
  verifier text NOT NULL,
  nonce text NOT NULL,
  issuer text NOT NULL,
  demo boolean NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX oidc_expiry ON oidc_transaction (expires_at);
CREATE TABLE demo_grant (
  handle_hash text PRIMARY KEY,
  browser_hash text NOT NULL,
  context_digest text NOT NULL,
  jti text NOT NULL UNIQUE,
  ticket text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE INDEX grant_expiry ON demo_grant (expires_at);
CREATE TABLE login_rate (
  bucket text PRIMARY KEY,
  attempts integer NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE config (
  tenant_id text REFERENCES tenant,
  key text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  value jsonb NOT NULL,
  PRIMARY KEY (tenant_id,key)
);
CREATE TABLE order_snapshot (
  tenant_id text REFERENCES tenant,
  id text NOT NULL,
  order_ref text NOT NULL,
  created_at timestamptz NOT NULL,
  source_version integer NOT NULL,
  checked_at timestamptz NOT NULL,
  store_state text NOT NULL CHECK (store_state IN ('waiting','paid')),
  amount_minor integer NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency='RUB'),
  reservation text NOT NULL,
  complete boolean NOT NULL,
  sku_ref text NOT NULL,
  subject_ref text,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,order_ref)
);
CREATE TABLE pii_subject (
  tenant_id text REFERENCES tenant,
  id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  envelope jsonb NOT NULL,
  PRIMARY KEY (tenant_id,id)
);
ALTER TABLE order_snapshot ADD FOREIGN KEY (tenant_id,subject_ref) REFERENCES pii_subject;
CREATE TABLE subject_projection (
  tenant_id text NOT NULL,
  subject_ref text NOT NULL,
  version integer NOT NULL,
  projection jsonb NOT NULL,
  PRIMARY KEY (tenant_id,subject_ref),
  FOREIGN KEY (tenant_id,subject_ref) REFERENCES pii_subject
);
CREATE TABLE payment_attempt (
  tenant_id text NOT NULL,
  id text NOT NULL,
  order_id text NOT NULL,
  connection_ref text NOT NULL,
  provider_id text NOT NULL,
  state text NOT NULL,
  amount_minor integer NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency='RUB'),
  checked_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,connection_ref,provider_id),
  UNIQUE (tenant_id,id,order_id),
  FOREIGN KEY (tenant_id,order_id) REFERENCES order_snapshot
);
CREATE INDEX payments_by_order ON payment_attempt (tenant_id,order_id);

CREATE TABLE refund_request (
  tenant_id text NOT NULL,
  id text NOT NULL,
  order_id text NOT NULL,
  payment_id text NOT NULL,
  amount_minor integer NOT NULL CHECK (amount_minor > 0),
  version integer NOT NULL DEFAULT 1,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,payment_id,order_id) REFERENCES payment_attempt (tenant_id,id,order_id)
);
CREATE TABLE case_record (
  tenant_id text NOT NULL,
  id text NOT NULL,
  order_id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  checked_at timestamptz NOT NULL,
  facts jsonb NOT NULL,
  reasons text[] NOT NULL,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,order_id),
  UNIQUE (tenant_id,id,order_id),
  FOREIGN KEY (tenant_id,order_id) REFERENCES order_snapshot
);
CREATE TABLE action_intent (
  tenant_id text NOT NULL,
  id text NOT NULL,
  case_id text NOT NULL,
  order_id text NOT NULL,
  payment_id text,
  refund_request_id text,
  member_id text NOT NULL,
  type text NOT NULL CHECK (type IN ('REFUND','ISSUE_PAYMENT','ISSUE_INVOICE','FIX_ORDER','SEND_MESSAGE')),
  state text NOT NULL CHECK (state IN ('PREPARED','APPROVED','SENDING','SUBMITTED','UNKNOWN','SUCCEEDED','FAILED','EXPIRED','STALE','REJECTED')),
  version integer NOT NULL DEFAULT 1,
  case_version integer NOT NULL,
  order_version integer NOT NULL,
  policy_version integer NOT NULL,
  capability_version integer NOT NULL,
  refund_request_version integer,
  subject_version integer,
  eligible_role text NOT NULL CHECK (eligible_role IN ('manager','owner')),
  business_key text NOT NULL,
  preview jsonb NOT NULL,
  source_intent_id text,
  attempt_ref text NOT NULL,
  provider_ref text,
  provider_state text,
  link_expires_at timestamptz,
  link_ready boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  observed_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,attempt_ref),
  FOREIGN KEY (tenant_id,case_id,order_id) REFERENCES case_record (tenant_id,id,order_id),
  FOREIGN KEY (tenant_id,payment_id,order_id) REFERENCES payment_attempt (tenant_id,id,order_id),
  FOREIGN KEY (tenant_id,refund_request_id) REFERENCES refund_request,
  FOREIGN KEY (tenant_id,source_intent_id) REFERENCES action_intent,
  FOREIGN KEY (tenant_id,member_id) REFERENCES membership,
  CHECK ((type='REFUND') = (refund_request_id IS NOT NULL)),
  CHECK (type <> 'REFUND' OR (payment_id IS NOT NULL AND refund_request_version IS NOT NULL)),
  CHECK ((type='SEND_MESSAGE') = (source_intent_id IS NOT NULL))
);
CREATE UNIQUE INDEX intent_business ON action_intent (tenant_id,business_key)
  WHERE state IN ('PREPARED','APPROVED','SENDING','SUBMITTED','UNKNOWN','SUCCEEDED');
CREATE INDEX intents_by_order ON action_intent (tenant_id,order_id);
CREATE TABLE refund_record (
  tenant_id text NOT NULL,
  id text NOT NULL,
  payment_id text NOT NULL,
  intent_id text,
  business_key text NOT NULL,
  provider_ref text,
  amount_minor integer NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency='RUB'),
  state text NOT NULL CHECK (state IN ('RESERVED','SUBMITTED','UNKNOWN','SUCCEEDED','RELEASED')),
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,business_key),
  UNIQUE (tenant_id,intent_id),
  FOREIGN KEY (tenant_id,payment_id) REFERENCES payment_attempt,
  FOREIGN KEY (tenant_id,intent_id) REFERENCES action_intent
);
CREATE INDEX refunds_by_payment ON refund_record (tenant_id,payment_id,state);
CREATE UNIQUE INDEX refund_provider ON refund_record (tenant_id,payment_id,provider_ref) WHERE provider_ref IS NOT NULL;
CREATE TABLE audit_counter (
  tenant_id text PRIMARY KEY REFERENCES tenant,
  seq integer NOT NULL DEFAULT 0
);
CREATE TABLE audit_event (
  tenant_id text REFERENCES tenant,
  seq integer NOT NULL,
  source_event_ref text NOT NULL,
  event_code text NOT NULL,
  occurred_at timestamptz NOT NULL,
  member_id text,
  actor_role text,
  case_id text,
  intent_id text,
  refund_request_id text,
  trace_id uuid NOT NULL,
  PRIMARY KEY (tenant_id,seq),
  UNIQUE (tenant_id,source_event_ref),
  FOREIGN KEY (tenant_id,member_id) REFERENCES membership,
  FOREIGN KEY (tenant_id,case_id) REFERENCES case_record,
  FOREIGN KEY (tenant_id,intent_id) REFERENCES action_intent,
  FOREIGN KEY (tenant_id,refund_request_id) REFERENCES refund_request
);
CREATE INDEX audit_case ON audit_event (tenant_id,case_id,seq DESC);
CREATE INDEX audit_time ON audit_event (tenant_id,occurred_at,seq);

CREATE TABLE approval (
  tenant_id text NOT NULL,
  intent_id text NOT NULL,
  version integer NOT NULL,
  member_id text NOT NULL,
  event_seq integer NOT NULL,
  event jsonb NOT NULL,
  PRIMARY KEY (tenant_id,intent_id,version),
  FOREIGN KEY (tenant_id,intent_id) REFERENCES action_intent,
  FOREIGN KEY (tenant_id,member_id) REFERENCES membership,
  FOREIGN KEY (tenant_id,event_seq) REFERENCES audit_event
);
CREATE TABLE scan_run (
  tenant_id text NOT NULL,
  id text NOT NULL,
  member_id text NOT NULL,
  started_at timestamptz NOT NULL,
  settings jsonb NOT NULL,
  response jsonb NOT NULL,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,member_id) REFERENCES membership
);
CREATE INDEX runs_by_member ON scan_run (tenant_id,member_id,started_at DESC);
CREATE TABLE run_case (
  tenant_id text NOT NULL,
  run_id text NOT NULL,
  case_id text NOT NULL,
  case_version integer NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY (tenant_id,run_id,case_id),
  FOREIGN KEY (tenant_id,run_id) REFERENCES scan_run,
  FOREIGN KEY (tenant_id,case_id) REFERENCES case_record
);
CREATE TABLE outbox (
  tenant_id text REFERENCES tenant,
  id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('SCAN','PAYMENT','ARCHIVE_AUTHORIZATION','DELIVERY')),
  intent_id text,
  run_id text,
  version integer NOT NULL,
  trace_id uuid NOT NULL,
  available_at timestamptz NOT NULL,
  lease_until timestamptz,
  lease_id text,
  finished_at timestamptz,
  candidate_box jsonb,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,kind,intent_id,version),
  UNIQUE (tenant_id,kind,run_id,version),
  CHECK ((kind='SCAN' AND run_id IS NOT NULL AND intent_id IS NULL) OR
    (kind<>'SCAN' AND intent_id IS NOT NULL AND run_id IS NULL)),
  FOREIGN KEY (tenant_id,intent_id) REFERENCES action_intent,
  FOREIGN KEY (tenant_id,run_id) REFERENCES scan_run
);
CREATE INDEX pending_jobs ON outbox (tenant_id,kind,available_at,id) WHERE finished_at IS NULL;
CREATE TABLE request_dedup (
  tenant_id text NOT NULL,
  member_id text NOT NULL,
  route text NOT NULL,
  key_hash text NOT NULL,
  body_hash text NOT NULL,
  response jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,member_id,route,key_hash),
  FOREIGN KEY (tenant_id,member_id) REFERENCES membership
);
CREATE TABLE receipt_snapshot (
  tenant_id text NOT NULL,
  case_id text NOT NULL,
  object_ref text NOT NULL,
  response jsonb NOT NULL,
  PRIMARY KEY (tenant_id,case_id,object_ref),
  FOREIGN KEY (tenant_id,case_id) REFERENCES case_record
);
CREATE TABLE protected_link (
  tenant_id text NOT NULL,
  intent_id text NOT NULL,
  envelope jsonb NOT NULL,
  PRIMARY KEY (tenant_id,intent_id),
  FOREIGN KEY (tenant_id,intent_id) REFERENCES action_intent
);

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['membership','config','order_snapshot','pii_subject','subject_projection','payment_attempt',
    'refund_request','case_record','action_intent','refund_record','audit_counter','audit_event','approval','scan_run',
    'run_case','outbox','request_dedup','receipt_snapshot','protected_link']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('CREATE POLICY tenant_context ON %I USING (tenant_id=nullif(current_setting(''app.tenant_id'',true),'''')) WITH CHECK (tenant_id=nullif(current_setting(''app.tenant_id'',true),''''))',tbl);
  END LOOP;
END $$;

GRANT SELECT ON tenant TO or_web, or_scan, or_payment, or_protected;
GRANT SELECT, INSERT, UPDATE, DELETE ON session,oidc_transaction,demo_grant,login_rate TO or_web;
GRANT SELECT ON membership,order_snapshot,payment_attempt,refund_request,case_record,approval,run_case,receipt_snapshot TO or_web;
GRANT SELECT ON subject_projection TO or_web;
GRANT SELECT, INSERT ON approval TO or_web;
GRANT SELECT, INSERT, UPDATE ON config,scan_run,action_intent,refund_record,outbox,request_dedup TO or_web;
GRANT UPDATE (checked_at) ON payment_attempt, order_snapshot TO or_web;
GRANT SELECT ON membership,config,order_snapshot,payment_attempt,refund_request,action_intent,refund_record TO or_scan;
GRANT SELECT, INSERT, UPDATE ON case_record,scan_run,run_case,outbox,receipt_snapshot TO or_scan;
GRANT SELECT ON membership,config,case_record,refund_request,approval TO or_payment;
GRANT SELECT, UPDATE ON order_snapshot,payment_attempt,action_intent,outbox TO or_payment;
GRANT SELECT, INSERT, UPDATE ON refund_record,receipt_snapshot TO or_payment;
GRANT INSERT ON protected_link TO or_payment;
GRANT SELECT ON membership,config,case_record,order_snapshot,approval,protected_link TO or_protected;
GRANT SELECT, UPDATE ON action_intent,outbox TO or_protected;
GRANT SELECT, INSERT, UPDATE ON pii_subject,subject_projection TO or_protected;
GRANT SELECT, INSERT ON audit_event TO or_web,or_scan,or_payment,or_protected;
GRANT SELECT, INSERT, UPDATE ON audit_counter TO or_web,or_scan,or_payment,or_protected;
