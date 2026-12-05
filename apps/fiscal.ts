import { openEnvelope, sealEnvelope } from './boxes.ts';
import { openAmount } from './finance.ts';
import { first, ref, transaction } from './shared.ts';
import { archiveProjection, getIntent } from './api/intents.ts';
import { fiscalReference } from './orders.ts';

const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const modes = new Set(['full_payment','full_prepayment','prepayment','advance','partial_payment','credit','credit_payment']);
const measures = new Set(['piece','gram','kilogram','ton','centimeter','decimeter','meter','square_centimeter',
  'square_decimeter','square_meter','milliliter','liter','cubic_meter','hour','minute','second','day','week','month','year','another']);
const operations = new Set(['ISSUE_PAYMENT','ISSUE_INVOICE','REFUND']);
const reference = value => typeof value === 'string' && idPattern.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const receiptKey = (row) => JSON.stringify(['fiscal.v1',row.id,row.order_id,row.order_version,row.operation,
  row.refund_request_id,row.refund_request_version,row.version]);

function invalid(): never { throw new Error('FISCAL_INPUT_INVALID'); }

function normalizeContact(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid();
  const names = Object.keys(input);
  if (names.length !== 1) invalid();
  if (names[0] === 'email' && typeof input.email === 'string' && input.email.length <= 254 &&
      /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(input.email)) return { email: input.email };
  if (names[0] === 'phone' && typeof input.phone === 'string' && /^\+[1-9]\d{7,14}$/.test(input.phone)) return { phone: input.phone };
  invalid();
}

export function fiscalReceipt(input, amount, operation) {
  if (!positive(amount) || !operations.has(operation) || !input || !Array.isArray(input.items) ||
      input.items.length < 1 || input.items.length > 100 || typeof input.internet !== 'boolean' ||
      !Number.isInteger(input.tax_system_code) || input.tax_system_code < 1 || input.tax_system_code > 6) invalid();
  const refs = new Set();
  let total = 0n;
  const items = input.items.map(line => {
    if (!line || !reference(line.line_ref) || refs.has(line.line_ref) || typeof line.description !== 'string' ||
        line.description.length < 1 || line.description.length > 128 || /[\u0000-\u001f]/u.test(line.description) ||
        typeof line.quantity !== 'string' || !/^(?:[1-9]\d{0,5}(?:\.\d{1,3})?|0\.(?=\d{0,2}[1-9])\d{1,3})$/.test(line.quantity) ||
        line.unit_amount?.currency !== 'RUB' || !positive(line.unit_amount.amount_minor) ||
        !Number.isInteger(line.vat_code) || line.vat_code < 1 || line.vat_code > 12 ||
        !measures.has(line.measure) || !reference(line.payment_subject) || !modes.has(line.payment_mode)) invalid();
    const [whole, fraction = ''] = line.quantity.split('.');
    const thousandths = BigInt(whole) * 1000n + BigInt(fraction.padEnd(3, '0'));
    const lineAmount = BigInt(line.unit_amount.amount_minor) * thousandths;
    if (lineAmount % 1000n !== 0n || (operation === 'ISSUE_INVOICE' && thousandths % 1000n !== 0n)) invalid();
    total += lineAmount / 1000n;
    refs.add(line.line_ref);
    return { line_ref: line.line_ref, description: line.description, quantity: line.quantity,
      unit_amount: { amount_minor: line.unit_amount.amount_minor, currency: 'RUB' },
      vat_code: line.vat_code, measure: line.measure, payment_subject: line.payment_subject, payment_mode: line.payment_mode };
  });
  if (total !== BigInt(amount)) invalid();
  return { customer: normalizeContact(input.customer), items, internet: input.internet, tax_system_code: input.tax_system_code };
}

export async function importFiscal(pool, keys, records) {
  if (!keys || !Array.isArray(records) || !records.length || records.length > 500) invalid();
  for (const raw of records) {
    if (!raw || !reference(raw.tenant_ref) || !reference(raw.order_ref) || !operations.has(raw.type) ||
        !positive(raw.order_version) || !positive(raw.version) ||
        (raw.type === 'REFUND' ? !reference(raw.refund_request_ref) || !positive(raw.refund_request_version)
          : raw.refund_request_ref != null || raw.refund_request_version != null)) invalid();
    await transaction(pool, raw.tenant_ref, async tx => {
      const order = await openAmount(tx, 'order', await first(tx, `SELECT * FROM order_snapshot
        WHERE order_ref=$1 AND source_version=$2 FOR UPDATE`, [raw.order_ref, raw.order_version]));
      if (!order) invalid();
      const rr = raw.type === 'REFUND' ? await openAmount(tx, 'refundRequest', await first(tx, `SELECT * FROM refund_request
        WHERE id=$1 AND version=$2 AND order_id=$3 AND active`, [raw.refund_request_ref, raw.refund_request_version, order.id])) : null;
      if (raw.type === 'REFUND' && !rr) invalid();
      const row = { id: ref(), order_id: order.id, order_version: order.source_version, operation: raw.type,
        refund_request_id: rr?.id ?? null, refund_request_version: rr?.version ?? null, version: raw.version };
      const amount = rr?.amount_minor ?? order.amount_minor;
      let body;
      if (raw.mode === 'automatic_full_refund') {
        const payment = rr && await openAmount(tx, 'payment', await first(tx, 'SELECT * FROM payment_attempt WHERE id=$1', [rr.payment_id]));
        if (!payment || payment.amount_minor !== amount || raw.receipt !== undefined) invalid();
        body = { mode: raw.mode, amount_minor: amount, currency: 'RUB' };
      } else {
        if (raw.mode !== 'with_receipt') invalid();
        body = { mode: raw.mode, receipt: fiscalReceipt(raw.receipt, amount, raw.type) };
      }
      const envelope = await sealEnvelope(keys, raw.tenant_ref, receiptKey(row), body);
      await tx.query(`INSERT INTO fiscal_recipe (tenant_id,id,order_id,order_version,operation,refund_request_id,
        refund_request_version,version,envelope) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
        [raw.tenant_ref,row.id,row.order_id,row.order_version,row.operation,row.refund_request_id,
          row.refund_request_version,row.version,Buffer.from(JSON.stringify(envelope))]);
    });
  }
}

export async function resolveFiscal(pool, keys, request, clock) {
  if (!keys || !request || !reference(request.tenant_ref) || !reference(request.intent_id) ||
      !reference(request.attempt_ref) || !reference(request.lease_id) || !positive(request.approval_version)) return null;
  return transaction(pool, request.tenant_ref, async tx => {
    const intent = await getIntent(tx, request.intent_id);
    if (intent.state !== 'APPROVED' || intent.attempt_ref !== request.attempt_ref ||
        intent.version !== request.approval_version || intent.expires_at <= clock() ||
        !intent.fiscal_recipe_ref || !operations.has(intent.type)) return null;
    const lease = await first(tx, `SELECT id FROM outbox WHERE kind='PAYMENT' AND intent_id=$1 AND version=$2
      AND lease_id=$3 AND lease_until>$4 AND finished_at IS NULL`,
      [intent.id, request.approval_version, request.lease_id, clock()]);
    const approval = await first(tx, `SELECT a.event,m.active,m.role FROM approval a JOIN membership m
      ON (m.tenant_id,m.id)=(a.tenant_id,a.member_id) WHERE a.intent_id=$1 AND a.version=$2`,
      [intent.id, request.approval_version]);
    if (!lease || !approval?.active || (approval.role !== 'owner' && approval.role !== intent.eligible_role) ||
        approval.event.projection_digest !== archiveProjection(intent) ||
        await fiscalReference(tx, intent) !== intent.fiscal_recipe_ref) return null;
    const row = await first(tx, `SELECT f.* FROM fiscal_recipe f JOIN order_snapshot o
      ON (o.tenant_id,o.id)=(f.tenant_id,f.order_id) WHERE f.id=$1 AND o.source_version=f.order_version`,
      [intent.fiscal_recipe_ref]);
    if (!row) return null;
    if (intent.type === 'REFUND' && !await first(tx, 'SELECT 1 FROM refund_request WHERE id=$1 AND version=$2 AND active',
      [intent.refund_request_id, intent.refund_request_version])) return null;
    const data = await openEnvelope(keys, request.tenant_ref, receiptKey(row), JSON.parse(row.envelope.toString('utf8')));
    if (data.mode === 'automatic_full_refund') {
      const payment = await openAmount(tx, 'payment', await first(tx, 'SELECT * FROM payment_attempt WHERE id=$1', [intent.payment_id]));
      if (intent.type !== 'REFUND' || payment?.state !== 'succeeded' ||
          intent.preview.amount_minor !== payment.amount_minor || data.amount_minor !== payment.amount_minor) return null;
      return { mode: data.mode, recipe_ref: row.id };
    }
    const receipt = fiscalReceipt(data.receipt, intent.preview.amount_minor, intent.type);
    return { mode: 'with_receipt', recipe_ref: row.id, receipt };
  });
}
