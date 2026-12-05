import { readFile } from 'node:fs/promises';
import { fail, first, getConfig, plus, iso, lockScope, object, ref, setTenant, transaction } from './shared.ts';
import { sealEnvelope } from './boxes.ts';

const csvColumns = ['order_ref', 'amount_minor', 'store_state', 'payment_state', 'reservation', 'refund_minor'];
const alpha = [
  { order_ref: 'A17', amount_minor: 429000, store_state: 'waiting', payment_state: 'canceled', reservation: 'active' },
  { order_ref: 'A18', amount_minor: 429000, store_state: 'waiting', payment_state: 'succeeded', reservation: 'active' },
  { order_ref: 'A19', amount_minor: 429000, store_state: 'paid', payment_state: 'succeeded', reservation: 'active', refund_minor: 150000 },
  { order_ref: 'A20', amount_minor: 429000, store_state: 'paid', payment_state: 'succeeded', reservation: 'active' }
];
const beta = csvColumns.join(',') + '\nB31,690000,paid,succeeded,active,90000\nB32,690000,paid,succeeded,active,\n';

export const expectedReasons = {
  ISSUE_PAYMENT: 'PAYMENT_MISSING', FIX_ORDER: 'STORE_STATUS_DIFFERS', REFUND: 'REFUND_REQUESTED'
};
export const profileDefault = tenant => ({
  manager_limit_minor: 500000, owner_required: tenant === 'beta', require_reservation: true
});
export const monetary = new Set(['ISSUE_PAYMENT', 'ISSUE_INVOICE', 'REFUND']);
export const creation = ['ISSUE_PAYMENT', 'ISSUE_INVOICE'];

export function normalizeOrders(preset, raw) {
  let records = raw;
  if (preset === 'beta_csv') {
    // Beta's fixed-width export has only identifiers, codes and integer amounts.
    const [header, ...lines] = raw.trimEnd().split(/\r?\n/);
    if (header !== csvColumns.join(',')) throw new Error('BETA_COLUMNS_INVALID');
    records = lines.map(line => {
      const cells = line.split(',');
      if (cells.length !== csvColumns.length) throw new Error('BETA_ROW_INVALID');
      return Object.fromEntries(csvColumns.map((key, index) => [key, cells[index]]));
    });
  }
  if (!Array.isArray(records)) throw new Error('ORDER_SOURCE_INVALID');
  const seen = new Set();
  return records.map(row => {
    const amount = Number(row.amount_minor);
    const refund = row.refund_minor ? Number(row.refund_minor) : 0;
    if (!/^[A-Z][A-Z0-9]{1,39}$/.test(row.order_ref) || seen.has(row.order_ref) ||
        !['paid','waiting'].includes(row.store_state) ||
        !['succeeded','canceled','pending','waiting_for_capture'].includes(row.payment_state) ||
        !['active','expired','unknown'].includes(row.reservation) ||
        !Number.isSafeInteger(amount) || amount <= 0 || amount > 2147483647 ||
        !Number.isSafeInteger(refund) || refund < 0 || refund > amount ||
        (refund && row.payment_state !== 'succeeded')) throw new Error('ORDER_ROW_INVALID');
    seen.add(row.order_ref);
    return { ...row, amount_minor: amount, refund_minor: refund };
  });
}

export async function importOrders(tx, tenant, rows, at) {
  for (const row of rows) {
    const observed = await first(tx, `INSERT INTO order_snapshot (tenant_id,id,order_ref,created_at,source_version,
      checked_at,store_state,amount_minor,currency,reservation,complete,sku_ref)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'RUB',$9,true,$10)
      ON CONFLICT (tenant_id,order_ref) DO UPDATE SET source_version=EXCLUDED.source_version,checked_at=EXCLUDED.checked_at,
        store_state=EXCLUDED.store_state,amount_minor=EXCLUDED.amount_minor,reservation=EXCLUDED.reservation
      WHERE order_snapshot.source_version<EXCLUDED.source_version RETURNING id`,
      [tenant, ref(), row.order_ref, row.created_at, row.version, at, row.store_state,
        row.amount_minor, row.reservation, row.sku_ref ?? 'sku_' + row.order_ref.toLowerCase()]);
    if (!observed) continue;
    const payment = await first(tx, `INSERT INTO payment_attempt (tenant_id,id,order_id,connection_ref,provider_id,
      state,amount_minor,currency,checked_at) VALUES ($1,$2,$3,$4,$5,'unverified',$6,'RUB',$7)
      ON CONFLICT (tenant_id,connection_ref,provider_id) DO NOTHING RETURNING id`,
      [tenant, ref(), observed.id, row.connection_ref, row.provider_payment_ref, row.amount_minor, at]);
    const linked = payment ?? await first(tx, `SELECT id FROM payment_attempt
      WHERE connection_ref=$1 AND provider_id=$2 AND order_id=$3`, [row.connection_ref, row.provider_payment_ref, observed.id]);
    if (!linked) {
      await tx.query('UPDATE order_snapshot SET complete=false WHERE id=$1', [observed.id]);
      continue;
    }
    await tx.query('UPDATE refund_request SET active=false WHERE order_id=$1 AND id<>$2',
      [observed.id, row.refund_request_ref ?? '']);
    if (row.refund_minor > 0) await tx.query(`INSERT INTO refund_request (tenant_id,id,order_id,payment_id,amount_minor,version)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id,id) DO UPDATE SET
        amount_minor=EXCLUDED.amount_minor,version=EXCLUDED.version,active=true
      WHERE refund_request.order_id=EXCLUDED.order_id AND refund_request.payment_id=EXCLUDED.payment_id
        AND refund_request.version<EXCLUDED.version`, [tenant, row.refund_request_ref,
      observed.id, linked.id, row.refund_minor, row.refund_request_version]);
  }
}

export async function seed(pool, config) {
  const at = config.clock();
  for (const [tenant, label, rows] of [
    ['alpha', 'Alpha Fashion', normalizeOrders('alpha_json', alpha)],
    ['beta', 'Beta Gadgets', normalizeOrders('beta_csv', beta)]
  ]) {
    await transaction(pool, tenant, async tx => {
      await tx.query(`INSERT INTO tenant VALUES ($1,$2,'Europe/Moscow','demo') ON CONFLICT DO NOTHING`, [tenant, label]);
      for (const member of config.members) {
        const role = member.roles[tenant];
        if (!role) continue;
        await tx.query(`INSERT INTO membership (tenant_id,id,issuer,subject,role) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (tenant_id,issuer,subject) DO NOTHING`, [tenant, ref(), member.issuer, member.sub, role]);
      }
      for (const input of rows) {
        const lower = input.order_ref.toLowerCase();
        const orderId = 'order_' + lower;
        const paymentId = 'pay_' + lower;
        const subjectId = config.keys ? 'subject_' + lower : null;
        if (subjectId && !await first(tx, 'SELECT id FROM pii_subject WHERE id=$1', [subjectId])) {
          const digits = input.order_ref.slice(1).padStart(2, '0');
          const phone = '+799900000' + digits;
          const envelope = await sealEnvelope(config.keys, tenant, subjectId + ':1',
            { customer: 'Тестовый покупатель', phone });
          await tx.query('INSERT INTO pii_subject VALUES ($1,$2,1,$3)', [tenant, subjectId, envelope]);
          await tx.query('INSERT INTO subject_projection VALUES ($1,$2,1,$3)', [tenant, subjectId, {
            customer: { state: 'masked', value: 'Тестовый П.' }, phone: { state: 'masked', value: '+7 (999) ••• ••-' + digits }
          }]);
        }
        await tx.query(`INSERT INTO order_snapshot VALUES ($1,$2,$3,$4,1,$4,$5,$6,'RUB',$7,true,$8,$9)
          ON CONFLICT DO NOTHING`, [tenant, orderId, input.order_ref, at, input.store_state, input.amount_minor,
          input.reservation, 'sku_' + lower, subjectId]);
        await tx.query(`INSERT INTO payment_attempt VALUES ($1,$2,$3,$4,$5,$6,$7,'RUB',$8)
          ON CONFLICT DO NOTHING`, [tenant, paymentId, orderId, tenant + '-payment',
          'fixture_' + paymentId, input.payment_state, input.amount_minor, at]);
        if (input.refund_minor) await tx.query(`INSERT INTO refund_request (tenant_id,id,order_id,payment_id,amount_minor)
          VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [tenant, 'rr_' + lower + '_1', orderId, paymentId, input.refund_minor]);
        const actions = determine({
          ...input, complete: true, payment: { state: input.payment_state, amount_minor: input.amount_minor }, refund: !!input.refund_minor
        });
        if (actions.length) {
          const reasons = [...new Set(actions.map(action => expectedReasons[action] ?? 'PAYMENT_MISSING'))];
          const factRows = facts(input.order_ref, { id: paymentId, amount_minor: input.amount_minor, state: input.payment_state }, at);
          await tx.query(`INSERT INTO case_record VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
            [tenant, 'case_' + lower, orderId, lower === 'b31' ? 8 : 1, at, JSON.stringify(factRows), reasons]);
        }
      }
    });
  }
}

export function determine(order) {
  const payment = order.payment;
  if (payment?.state === 'succeeded' && payment.amount_minor === order.amount_minor) {
    if (order.refund) return ['REFUND'];
    if (order.store_state === 'waiting') return ['FIX_ORDER'];
  }
  if (payment?.state === 'canceled' && order.store_state === 'waiting' && order.complete &&
      (!order.require_reservation || order.reservation === 'active')) return creation;
  return [];
}

export function facts(orderRef, payment, at) {
  return payment ? [{ fact_ref: 'fact_' + orderRef.toLowerCase(), source: 'payments',
    fact_code: 'PAYMENT_' + payment.state.toUpperCase(), object_ref: payment.id,
    amount_minor: payment.amount_minor, currency: 'RUB', checked_at: iso(at) }] : [];
}

export async function currentPolicy(tx, tenant) {
  const row = await getConfig(tx, 'profile');
  const settings = row.value?.settings;
  return { ...profileDefault(tenant), ...(settings?.refund_policy ?? {}),
    require_reservation: settings?.require_reservation ?? true,
    version: row.version + 1, configVersion: row.version,
    capabilityVersion: row.value?.capability_version ?? 1 };
}

export async function availableRefund(tx, paymentId, amount, external = []) {
  const { rows } = await tx.query(`SELECT * FROM refund_record WHERE payment_id=$1 AND state<>'RELEASED'`, [paymentId]);
  let used = 0;
  let unknown = false;
  const observed = new Map(external.map(item => [item.id, item]));
  for (const row of rows) {
    if (row.state === 'UNKNOWN') unknown = true;
    const provider = observed.get(row.provider_ref);
    if (provider && (provider.amount_minor !== row.amount_minor || provider.currency !== row.currency)) unknown = true;
    observed.delete(row.provider_ref);
    used += row.amount_minor;
  }
  for (const provider of observed.values()) {
    if (provider.status !== 'canceled') used += provider.amount_minor;
    if (provider.status === 'pending') unknown = true;
  }
  return { remaining: Math.max(0, amount - used), overdrawn: used > amount, unknown };
}

export async function caseFacts(tx, id) {
  return object(await first(tx, `SELECT c.*,o.order_ref,o.source_version,o.subject_ref,o.store_state,o.amount_minor,
    o.currency,o.reservation,o.complete,o.sku_ref FROM case_record c JOIN order_snapshot o
    ON (o.tenant_id,o.id)=(c.tenant_id,c.order_id) WHERE c.id=$1`, [id]));
}

export async function orderBasis(tx, orderId) {
  const payments = (await tx.query('SELECT * FROM payment_attempt WHERE order_id=$1 ORDER BY id', [orderId])).rows;
  const paid = payments.filter(row => row.state === 'succeeded');
  const payment = paid.length === 1 ? paid[0] : payments.length === 1 ? payments[0] : null;
  const blocked = payments.some(row => ['pending','waiting_for_capture','succeeded'].includes(row.state));
  const open = await first(tx, `SELECT id FROM action_intent WHERE order_id=$1 AND type=ANY($2)
    AND state=ANY($3) LIMIT 1`, [orderId, creation, ['APPROVED','SENDING','SUBMITTED','UNKNOWN','SUCCEEDED']]);
  const refund = await first(tx, 'SELECT id FROM refund_request WHERE order_id=$1 AND active LIMIT 1', [orderId]);
  return { payment, blocked: blocked || Boolean(open), refund: Boolean(refund) };
}

export async function caseView(ctx) {
  const record = await caseFacts(ctx.tx, ctx.params.id);
  const basis = await orderBasis(ctx.tx, record.order_id);
  const policy = await currentPolicy(ctx.tx, ctx.tenant);
  const { rows } = await ctx.tx.query(`SELECT r.id,r.payment_id,r.amount_minor,p.amount_minor AS total
    FROM refund_request r JOIN payment_attempt p ON (p.tenant_id,p.id)=(r.tenant_id,r.payment_id)
    WHERE r.order_id=$1 AND r.active ORDER BY r.id`, [record.order_id]);
  const refund_requests = [];
  for (const row of rows) {
    const balance = await availableRefund(ctx.tx, row.payment_id, row.total);
    refund_requests.push({ payment_ref: row.payment_id, refund_request_ref: row.id,
      requested_minor: row.amount_minor, currency: 'RUB', available_minor: balance.remaining });
  }
  const actions = record.reasons.includes('MANUAL_REVIEW') ? [] :
    determine({ ...record, ...basis, require_reservation: policy.require_reservation })
    .filter(action => !(basis.blocked && creation.includes(action)));
  const projection = ctx.role === 'viewer' ? null : await first(ctx.tx,
    'SELECT projection FROM subject_projection WHERE subject_ref=$1', [record.subject_ref]);
  return { case_id: record.id, case_version: record.version, order_ref: record.order_ref, facts: record.facts,
    possible_actions: ctx.role === 'viewer' ? [] : actions, checked_at: iso(record.checked_at), reason_codes: record.reasons,
    subject: projection?.projection ?? { customer: { state: 'hidden' }, phone: { state: 'hidden' } },
    refund_requests, ui: { ui_version: 'ui.v1', component: 'fact_card', case_id: record.id, snapshot_version: record.version } };
}

export async function inspectReceipts(ctx) {
  const record = await caseFacts(ctx.tx, ctx.params.id);
  const requested = ctx.query.object_ref;
  const payment = await first(ctx.tx, 'SELECT id FROM payment_attempt WHERE id=$1 AND order_id=$2', [requested, record.order_id]);
  const intent = await first(ctx.tx, 'SELECT * FROM action_intent WHERE id=$1 AND case_id=$2 AND provider_ref IS NOT NULL',
    [requested, record.id]);
  if (!payment && !intent) fail(404, 'OBJECT_NOT_FOUND');
  const snapshot = await first(ctx.tx, 'SELECT response FROM receipt_snapshot WHERE case_id=$1 AND object_ref=$2',
    [record.id, requested]);
  return snapshot?.response ?? { state: 'unavailable', items: [],
    checked_at: iso(ctx.clock()), reason_code: 'SOURCE_UNAVAILABLE' };
}
