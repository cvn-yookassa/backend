ALTER TABLE order_snapshot ALTER COLUMN amount_box SET NOT NULL, DROP COLUMN amount_minor;
ALTER TABLE payment_attempt ALTER COLUMN amount_box SET NOT NULL, DROP COLUMN amount_minor;
ALTER TABLE refund_request ALTER COLUMN amount_box SET NOT NULL, DROP COLUMN amount_minor;
ALTER TABLE refund_record ALTER COLUMN amount_box SET NOT NULL, DROP COLUMN amount_minor;
ALTER TABLE action_intent ALTER COLUMN preview_box SET NOT NULL, DROP COLUMN preview;
ALTER TABLE case_record ALTER COLUMN facts_box SET NOT NULL, DROP COLUMN facts;
ALTER TABLE scan_run ALTER COLUMN settings_box SET NOT NULL, DROP COLUMN settings;
ALTER TABLE run_case ALTER COLUMN snapshot_box SET NOT NULL, DROP COLUMN snapshot;
ALTER TABLE request_dedup ALTER COLUMN response_box SET NOT NULL, DROP COLUMN response;

-- Force RLS also applies to the migration role.
DO $$
DECLARE shop record;
BEGIN
  FOR shop IN SELECT id FROM tenant LOOP
    PERFORM set_config('app.tenant_id', shop.id, true);
    UPDATE config SET value='null'::jsonb WHERE key='profile';
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;

ALTER TABLE config ADD CONSTRAINT config_profile_encrypted CHECK (
  (key='profile' AND value='null'::jsonb AND value_box IS NOT NULL AND octet_length(value_box)>0)
  OR (key<>'profile' AND value_box IS NULL)
);
ALTER TABLE order_snapshot ADD CHECK (octet_length(amount_box)>0);
ALTER TABLE payment_attempt ADD CHECK (octet_length(amount_box)>0);
ALTER TABLE refund_request ADD CHECK (octet_length(amount_box)>0);
ALTER TABLE refund_record ADD CHECK (octet_length(amount_box)>0);
ALTER TABLE action_intent ADD CHECK (octet_length(preview_box)>0);
ALTER TABLE case_record ADD CHECK (octet_length(facts_box)>0);
ALTER TABLE scan_run ADD CHECK (octet_length(settings_box)>0);
ALTER TABLE run_case ADD CHECK (octet_length(snapshot_box)>0);
ALTER TABLE request_dedup ADD CHECK (octet_length(response_box)>0);
