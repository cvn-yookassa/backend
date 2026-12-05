import { canonical, first, getConfig, iso, transaction } from '../shared.ts';
import { determine, expectedReasons, facts, importOrders } from '../orders.ts';
import { executeGraph, refundApproved } from '../graph.ts';
import { claim, currentLease, release, tenants } from './queue.ts';
import { allPages } from './executor.ts';
import { decodeField, openAmount, sealAmount, sealFinancial } from '../finance.ts';

const toolSet = ['orders_find_exceptions','order_get','stock_get','catalog_get','action_prepare','message_prepare'];

export async function planFromModel(gateway, ctx, order, projection, allowedTools) {
  const calls = new Set();
  const messages = [{ role: 'user', intent_code: 'scan_exceptions', facts: projection }];
  const safeRefs = new Set(projection.map(fact => fact.fact_ref));
  let remaining = 8;
  while (remaining > 0) {
    const reply = await gateway.generate({ ...ctx, remaining_steps: remaining }, messages, allowedTools, 'diagnosis_v1');
    if (!reply?.ok) return null;
    const value = reply.data;
    if (value.kind === 'plan') {
      const plan = value.plan;
      if (!plan || plan.object_ref !== order.id || !['fact_card','case_list'].includes(plan.component) ||
          plan.template || plan.primary_action || Object.keys(plan.slots ?? {}).length ||
          !Array.isArray(plan.evidence_refs) || !plan.evidence_refs.every(id => safeRefs.has(id))) return null;
      return plan;
    }
    if (value.kind !== 'calls' || !Array.isArray(value.calls) || !value.calls.length || value.calls.length > remaining) return null;
    for (const call of value.calls) {
      if (!allowedTools.includes(call.name) || !toolSet.includes(call.name) || !/^[\w-]{1,128}$/.test(call.call_id) ||
          calls.has(call.call_id) || !call.args || Object.keys(call.args).some(key => key !== 'order_ref') ||
          (call.args.order_ref !== undefined && call.args.order_ref !== order.id)) return null;
      calls.add(call.call_id);
      messages.push({ role: 'tool', tool_call_id: call.call_id, facts: projection });
      remaining--;
    }
  }
  return null;
}

function event(response, stage, clock) {
  const seq = response.last_seq + 1;
  return { ...response, last_seq: seq, events: [...response.events, { seq, stage_code: stage, occurred_at: iso(clock()) }] };
}

async function start(settings, tenant, job, ctx, upstream) {
  return transaction(settings.pool, tenant, async tx => {
    if (!await currentLease({ ...ctx, tx }, job)) return;
    const run = await decodeField(tx, 'runSettings', await first(tx, 'SELECT * FROM scan_run WHERE id=$1 FOR UPDATE', [job.run_id]));
    if (['COMPLETE','PARTIAL','FAILED'].includes(run.response.run_state)) {
      await release({ ...ctx, tx }, job, true);
      return;
    }
    const member = await first(tx, 'SELECT id FROM membership WHERE id=$1 AND active', [run.member_id]);
    if (!member) {
      await tx.query('UPDATE scan_run SET response=$2 WHERE id=$1', [run.id,
        event({ ...run.response, run_state: 'FAILED' }, 'FAILED', settings.clock)]);
      await release({ ...ctx, tx }, job, true);
      return;
    }
    const running = run.response.run_state === 'RUNNING' ? run.response
      : event({ ...run.response, run_state: 'RUNNING' }, 'orders_find_exceptions', settings.clock);
    await tx.query('UPDATE scan_run SET response=$2 WHERE id=$1', [run.id, running]);
    if (upstream.rows) await importOrders(tx, tenant, upstream.rows, ctx.clock());
    const period = run.settings.period;
    const sealed = (await tx.query(`SELECT * FROM order_snapshot WHERE created_at>=$1 AND created_at<$2 ORDER BY order_ref`,
      [period.from, period.to])).rows;
    const orders = [];
    for (const order of sealed) orders.push(await openAmount(tx, 'order', order));
    const payments = (await tx.query('SELECT * FROM payment_attempt ORDER BY id')).rows;
    const requests = (await tx.query(`SELECT r.* FROM refund_request r WHERE r.active
      ORDER BY r.order_id,r.version DESC,r.id DESC`)).rows;
    return { ...run, response: running, orders, payments, requests, sourceUnavailable: upstream.unavailable };
  });
}

async function observeOrder(settings, ctx, run, order) {
  const known = run.payments.filter(item => item.order_id === order.id);
  const successful = known.filter(item => item.state === 'succeeded');
  const selected = successful.length === 1 ? successful[0] : known.length === 1 ? known[0] : null;
  let payment = null;
  let paymentUnavailable = false;
  const scope = { tenant_ref: ctx.tenant, connection_ref: selected?.connection_ref ?? ctx.tenant + '-payment',
    environment: 'test', trace_id: ctx.trace };
  const paymentReader = settings.integrations.paymentRead;
  if (selected) {
    const observed = await paymentReader?.getPayment(scope, selected.provider_id);
    if (observed?.ok && observed.data.id === selected.provider_id && observed.data.currency === 'RUB') {
      payment = { ...selected, state: observed.data.status, amount_minor: observed.data.amount_minor };
    } else paymentUnavailable = true;
  } else if (known.length !== 0 || !order.complete) paymentUnavailable = true;

  const request = run.requests.find(item => item.order_id === order.id && item.payment_id === payment?.id);
  const graphRead = async name => {
    if (name === 'order') return { refund_requested: Boolean(request) };
    if (name === 'audit') return { refund_approved: request && await transaction(settings.pool, ctx.tenant,
      tx => refundApproved(tx, order.id, run.settings.before_seq)) || false };
    const entitlement = async () => transaction(settings.pool, ctx.tenant, async tx => {
      const membership = await first(tx, 'SELECT id FROM membership WHERE id=$1 AND active', [run.member_id]);
      const row = await getConfig(tx, 'skill');
      return membership && run.settings.skill_revision && row.value?.active_revision === run.settings.skill_revision ? row.value : null;
    });
    const skill = await entitlement();
    if (!skill) return null;
    const result = await settings.integrations.warehouse({ ...ctx, member: run.member_id, runId: run.id }, skill, order);
    const current = await entitlement();
    return result?.ok && typeof result.data.available === 'boolean' &&
      current?.capability_version === skill.capability_version ? { warehouse_available: result.data.available } : null;
  };

  let stockUnavailable = false;
  const graph = await executeGraph(run.settings.flow, async name => {
    const value = await graphRead(name);
    if (name === 'warehouse_available' && !value) stockUnavailable = true;
    return value;
  });
  const actions = determine({ ...order, payment, refund: Boolean(request),
    require_reservation: run.settings.profile.value?.settings.require_reservation ?? true });
  const reasons = [...new Set(actions.map(action => expectedReasons[action] ?? 'PAYMENT_MISSING'))];
  if (paymentUnavailable || !order.complete || run.sourceUnavailable || graph.outcome_code === 'manual_review') {
    reasons.push('MANUAL_REVIEW');
  }

  let modelUnavailable = false;
  if (run.settings.provider) {
    const model = settings.integrations.model;
    const active = () => transaction(settings.pool, ctx.tenant, async tx => {
      const m = await first(tx, 'SELECT id FROM membership WHERE id=$1 AND active', [run.member_id]);
      const revision = run.settings.provider;
      const row = await getConfig(tx, 'provider:' + revision.provider_id + ':' + revision.revision);
      const binding = await getConfig(tx, 'active-provider');
      return m && row.value?.status === 'READY' && binding.value !== null;
    });
    const projection = [
      { fact_ref: 'state', source_code: 'orders', fact_code: 'STORE_PAYMENT_STATE', value: order.store_state },
      { fact_ref: 'refund-request', source_code: 'orders', fact_code: 'REFUND_REQUESTED', value: Boolean(request) }
    ];
    if (payment) projection.push({ fact_ref: 'payment-status', source_code: 'payments', fact_code: 'PAYMENT_STATE', value: payment.state });
    try {
      const guarded = { generate: async (...args) => await active()
        ? await model.generate(...args) : { ok: false, code: 'DENIED' } };
      const plan = model && await active() && await planFromModel(guarded, { ...scope, run_ref: run.id,
        member_ref: run.member_id, policy_version: run.response.evidence_policy_version,
        provider_revision: run.settings.provider.provider_id + ':' + run.settings.provider.revision,
        model_id: run.settings.provider.model_id, schema_version: 'plan.v1' }, order, projection, ['order_get']);
      modelUnavailable = !plan || !await active();
    } catch { modelUnavailable = true; }
  }

  let receipts;
  if (payment?.state === 'succeeded' && paymentReader) {
    const read = await allPages(cursor => paymentReader.receipts(scope, { payment_id: payment.provider_id }, cursor));
    if (read) {
      const items = [...new Map(read.items.filter(item => item.kind === 'payment').map(item => [item.id, item])).values()]
        .map((item, index) => ({ receipt_ref: payment.id + ':' + (index + 1), object_ref: payment.id, kind: 'payment', status: item.status }));
      receipts = { state: items.length ? 'available' : 'empty', items, checked_at: read.checkedAt, reason_code: null };
    }
  }
  return { order, reasons, facts: facts(order.order_ref, payment, ctx.clock()), paymentUnavailable, stockUnavailable,
    modelUnavailable, payment, receipts, graph, request };
}

async function finish(settings, tenant, ctx, job, run, observations) {
  await transaction(settings.pool, tenant, async tx => {
    if (!await currentLease({ ...ctx, tx }, job)) return;
    const cases = [];
    for (const item of observations) {
      const order = await first(tx, 'SELECT source_version FROM order_snapshot WHERE id=$1', [item.order.id]);
      if (order.source_version !== item.order.source_version) item.reasons = ['MANUAL_REVIEW'];
      if (item.payment && order.source_version === item.order.source_version) {
        const box = await sealAmount(tx, 'payment', tenant, item.payment.id, item.payment.amount_minor);
        await tx.query(`UPDATE payment_attempt SET state=$2,amount_box=$3,checked_at=$4
          WHERE id=$1 AND checked_at<=$4`, [item.payment.id, item.payment.state, box, ctx.clock()]);
      }
      const caseId = 'case_' + item.order.order_ref.toLowerCase();
      if (!item.reasons.length) continue;
      const previous = await decodeField(tx, 'facts', await first(tx, 'SELECT * FROM case_record WHERE id=$1 FOR UPDATE', [caseId]));
      const comparable = rows => rows.map(({ checked_at, ...fact }) => fact);
      const changed = !previous || canonical(previous.reasons) !== canonical(item.reasons) ||
        canonical(comparable(previous.facts)) !== canonical(comparable(item.facts));
      const record = await first(tx, `INSERT INTO case_record (tenant_id,id,order_id,version,checked_at,facts_box,reasons)
        VALUES ($1,$2,$3,1,$4,$5,$6) ON CONFLICT (tenant_id,id) DO UPDATE SET
          version=case_record.version+$7,checked_at=EXCLUDED.checked_at,facts_box=EXCLUDED.facts_box,
          reasons=EXCLUDED.reasons RETURNING version`, [tenant, caseId, item.order.id, ctx.clock(),
        await sealFinancial(tx, 'facts', tenant, [caseId], item.facts), item.reasons, changed ? 1 : 0]);
      const snapshot = await sealFinancial(tx, 'runCase', tenant, [run.id, caseId], {
        order_version: item.order.source_version, facts: item.facts, reasons: item.reasons,
        refund_request_ref: item.request?.id ?? null, graph_path: item.graph.path
      });
      await tx.query(`INSERT INTO run_case (tenant_id,run_id,case_id,case_version,snapshot_box)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [tenant, run.id, caseId, record.version, snapshot]);
      if (item.receipts) await tx.query(`INSERT INTO receipt_snapshot VALUES ($1,$2,$3,$4)
        ON CONFLICT (tenant_id,case_id,object_ref) DO UPDATE SET response=EXCLUDED.response`,
        [tenant, caseId, item.payment.id, item.receipts]);
      if (!run.settings.filters.reason_codes?.length || item.reasons.some(reason => run.settings.filters.reason_codes.includes(reason))) {
        cases.push({ case_id: caseId, order_ref: item.order.order_ref, reason_codes: item.reasons });
      }
    }
    const paymentFailures = observations.filter(item => item.paymentUnavailable).length;
    const stockFailures = observations.filter(item => item.stockUnavailable).length;
    const modelFailures = observations.filter(item => item.modelUnavailable).length;
    const incompleteOrders = observations.filter(item => !item.order.complete).length;
    const at = iso(ctx.clock());
    const coverage = (source, affected) => ({
      source, status: affected ? (affected >= observations.length ? 'unavailable' : 'partial') : 'complete',
      checked_at: at, ...(affected && { reason_code: 'SOURCE_UNAVAILABLE' })
    });
    const state = paymentFailures || stockFailures || incompleteOrders || run.sourceUnavailable ? 'PARTIAL' : 'COMPLETE';
    const response = event({ ...run.response, run_state: state,
      totals: { eligible_orders: observations.length,
        checked_orders: observations.filter(item => !item.paymentUnavailable && !item.stockUnavailable && item.order.complete).length,
        exception_orders: cases.length }, cases,
      source_coverage: [run.sourceUnavailable
        ? { source: 'orders', status: 'unavailable', checked_at: at, reason_code: 'SOURCE_UNAVAILABLE' }
        : coverage('orders', incompleteOrders), coverage('payments', paymentFailures), coverage('stock', stockFailures),
        ...(run.settings.provider ? [coverage('model', modelFailures)] : [])]
    }, state, ctx.clock);
    await tx.query('UPDATE scan_run SET response=$2 WHERE id=$1', [run.id, response]);
    await release({ ...ctx, tx }, job, true);
  });
}

export async function scanTick(settings) {
  let processed = 0;
  for (const tenant of await tenants(settings.pool)) {
    const job = await claim(settings.pool, tenant, ['SCAN'], settings.clock());
    if (!job) continue;
    const ctx = { tenant, clock: settings.clock, trace: job.trace_id };
    const upstream = { rows: null, unavailable: false };
    if (settings.integrations.readOrders) {
      const { settings: pinned } = await transaction(settings.pool, tenant, async tx =>
        decodeField(tx, 'runSettings', await first(tx, 'SELECT * FROM scan_run WHERE id=$1', [job.run_id])));
      try {
        upstream.rows = await settings.integrations.readOrders(tenant, {
          source_ref: pinned.profile.value?.source_ref, preset: pinned.profile.value?.settings.preset, period: pinned.period
        });
      } catch { upstream.unavailable = true; }
    }
    const run = await start(settings, tenant, job, ctx, upstream);
    if (!run) continue;
    const observations = [];
    for (const order of run.orders) observations.push(await observeOrder(settings, ctx, run, order));
    await finish(settings, tenant, ctx, job, run, observations);
    processed++;
  }
  return processed;
}
