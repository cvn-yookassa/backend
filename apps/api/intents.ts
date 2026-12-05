import { audit, canonical, digest, enqueue, equal, fail, first, iso, lockScope, mac, match, object, plus, ref } from '../shared.ts';
import { availableRefund, caseFacts, creation, currentPolicy, determine, fiscalReference, monetary, orderBasis } from '../orders.ts';
import { success } from './contract.ts';
import { decodeField, openAmount, sealAmount, sealFinancial } from '../finance.ts';

export const accepted = intent => ({ intent_id: intent.id, version: intent.version, intent_state: intent.state });
const ranks = { viewer: 0, manager: 1, owner: 2 };
const approver = (intent, role) => ranks[role] >= ranks[intent.eligible_role];
export const archiveProjection = intent => digest(canonical({
  intent_id: intent.id, type: intent.type, order_id: intent.order_id, order_version: intent.order_version,
  case_version: intent.case_version, payment_id: intent.payment_id, refund_request_id: intent.refund_request_id,
  refund_request_version: intent.refund_request_version, source_intent_id: intent.source_intent_id,
  subject_version: intent.subject_version, policy_version: intent.policy_version, capability_version: intent.capability_version,
  business_key: intent.business_key, preview: intent.preview, expires_at: iso(intent.expires_at),
  ...(intent.fiscal_recipe_ref && { fiscal_recipe_ref: intent.fiscal_recipe_ref })
}));

function actionToken(ctx, intent) {
  return mac(ctx.session.csrf, JSON.stringify([ctx.session.id_hash, ctx.session.epoch, ctx.tenant, ctx.member,
    intent.id, intent.version, archiveProjection(intent)]));
}

async function allowedToken(ctx, intent) {
  if (intent.state !== 'PREPARED' || intent.expires_at <= ctx.clock() || !approver(intent, ctx.role)) return;
  const policy = await currentPolicy(ctx.tx, ctx.tenant);
  const c = await caseFacts(ctx.tx, intent.case_id);
  if (policy.version === intent.policy_version && c.version === intent.case_version && c.source_version === intent.order_version &&
      (!monetary.has(intent.type) || await fiscalReference(ctx.tx, intent) === intent.fiscal_recipe_ref)) {
    return actionToken(ctx, intent);
  }
}

export function previewView(intent) {
  return { ...accepted(intent), preview: intent.preview,
    policy_version: intent.policy_version, eligible_role: intent.eligible_role, expires_at: iso(intent.expires_at) };
}

export async function materializeIntent(ctx, result) {
  const operation = ctx.operation;
  if (!['post_v1_cases_id_intents','get_v1_intents_id','post_v1_intents_id_reconcile'].includes(operation)) return result;
  if (operation === 'post_v1_intents_id_reconcile' && result.status !== 200) return result;
  const intent = await getIntent(ctx.tx, result.body.intent_id);
  const token = await allowedToken(ctx, intent);
  if (!token) return result;
  if (operation === 'post_v1_cases_id_intents' && intent.version === result.body.version) {
    return { ...result, body: { ...result.body, action_token: token } };
  }
  if (operation !== 'get_v1_intents_id') return result;
  return { ...result, body: { ...result.body, ui: { ...result.body.ui, primary_action: {
    kind: 'approve_intent', intent_id: intent.id, intent_version: intent.version, label: 'Подтвердить',
    expires_at: iso(intent.expires_at), action_token: token
  } } } };
}

export async function getIntent(tx, id, lock = false) {
  return decodeField(tx, 'preview',
    object(await first(tx, 'SELECT * FROM action_intent WHERE id=$1' + (lock ? ' FOR UPDATE' : ''), [id])));
}

export function outcome(intent) {
  const kind = { REFUND: 'refund', ISSUE_PAYMENT: 'payment', ISSUE_INVOICE: 'invoice',
    SEND_MESSAGE: 'delivery', FIX_ORDER: 'order' }[intent.type];
  return { ...accepted(intent), preview: intent.preview, provider_kind: kind,
    provider_state: intent.provider_state, observed_at: iso(intent.observed_at),
    next_action: ['UNKNOWN','SUBMITTED','SENDING'].includes(intent.state) ? 'reconcile' : null,
    ...(intent.provider_ref && { object_ref: intent.id }),
    ...(creation.includes(intent.type) && { link_ready: intent.link_ready,
      link_expires_at: intent.link_expires_at && iso(intent.link_expires_at) }),
    ...(intent.type === 'SEND_MESSAGE' && intent.provider_state && { delivery_state: intent.provider_state }),
    ...(intent.preview.amount_minor && { amount_minor: intent.preview.amount_minor, currency: 'RUB' }),
    ui: { ui_version: 'ui.v1', component: 'outcome' } };
}

const mismatch = field => fail(409, 'FACTS_CHANGED', field);
const insufficient = () => fail(409, 'REFUND_BALANCE_CHANGED', 'requested_minor');

export async function prepare(ctx) {
  const input = ctx.body;
  let c = await caseFacts(ctx.tx, ctx.params.id);
  const payment = input.type === 'REFUND' ? await first(ctx.tx,
    'SELECT * FROM payment_attempt WHERE id=$1 AND order_id=$2', [input.payment_ref, c.order_id]) : null;
  if (input.type === 'REFUND' && !payment) fail(404, 'OBJECT_NOT_FOUND');
  await lockScope(ctx.tx, 'order', c.order_id);
  if (payment) await lockScope(ctx.tx, 'payment', payment.id);
  c = await caseFacts(ctx.tx, ctx.params.id);
  if (c.version !== input.expected_case_version) fail(409, 'CASE_VERSION_CHANGED', 'expected_case_version');
  if (c.reasons.includes('MANUAL_REVIEW') && input.type !== 'SEND_MESSAGE') mismatch('type');
  const policy = await currentPolicy(ctx.tx, ctx.tenant);
  const basis = await orderBasis(ctx.tx, c.order_id);
  const preview = { type: input.type, order_ref: c.order_ref };
  let refund = null;
  let source = null;
  let subject = null;
  let eligible = 'manager';

  if (payment) {
    refund = await openAmount(ctx.tx, 'refundRequest', await first(ctx.tx,
      'SELECT * FROM refund_request WHERE id=$1 AND order_id=$2 AND payment_id=$3 AND active',
      [input.refund_request_ref, c.order_id, payment.id]));
    if (!refund) fail(404, 'OBJECT_NOT_FOUND');
    const fresh = await openAmount(ctx.tx, 'payment',
      await first(ctx.tx, 'SELECT * FROM payment_attempt WHERE id=$1', [payment.id]));
    if (fresh.state !== 'succeeded' || fresh.amount_minor !== c.amount_minor || fresh.currency !== c.currency) mismatch('payment_ref');
    const existing = await decodeField(ctx.tx, 'preview', await first(ctx.tx, `SELECT i.* FROM refund_record r JOIN action_intent i
      ON (i.tenant_id,i.id)=(r.tenant_id,r.intent_id) WHERE r.business_key=$1`, ['refund:' + payment.id + ':' + refund.id]));
    if (existing) {
      if (input.mode === 'partial' && existing.preview.amount_minor !== input.requested_minor) mismatch('requested_minor');
      return success(previewView(existing), 200, existing.version);
    }
    const balance = await availableRefund(ctx.tx, payment.id, fresh.amount_minor);
    const amount = input.mode === 'full' ? balance.remaining : input.requested_minor;
    if (balance.unknown || !amount || amount > balance.remaining) insufficient();
    if (amount !== refund.amount_minor) fail(422, 'INVALID_FIELD', 'requested_minor');
    Object.assign(preview, { amount_minor: amount, currency: c.currency });
    eligible = policy.owner_required || amount > policy.manager_limit_minor ? 'owner' : 'manager';
  } else if (input.type === 'SEND_MESSAGE') {
    source = await getIntent(ctx.tx, input.source_intent_id);
    if (source.order_id !== c.order_id) fail(404, 'OBJECT_NOT_FOUND');
    if (!creation.includes(source.type) || !source.link_ready || source.link_expires_at <= ctx.clock() ||
        !['payment_ready'].includes(input.template_id)) mismatch('source_intent_id');
    subject = await first(ctx.tx, 'SELECT version FROM subject_projection WHERE subject_ref=$1', [c.subject_ref]);
    if (!subject) mismatch('template_id');
    preview.template_id = input.template_id;
  } else {
    const actions = determine({ ...c, ...basis, require_reservation: policy.require_reservation });
    if (!actions.includes(input.type) || (creation.includes(input.type) && basis.blocked)) mismatch('type');
    if (monetary.has(input.type)) Object.assign(preview, { amount_minor: c.amount_minor, currency: c.currency });
  }

  const business = refund ? 'refund:' + payment.id + ':' + refund.id :
    [input.type, c.order_id, source?.id ?? c.source_version, source ? preview.template_id : ''].join(':');
  const fiscalRecipe = await fiscalReference(ctx.tx, { type: input.type, order_id: c.order_id, order_version: c.source_version,
    refund_request_id: refund?.id, refund_request_version: refund?.version });
  if (!fiscalRecipe && monetary.has(input.type) && await ctx.integrations.requiresFiscal?.(ctx.tenant, payment?.connection_ref ?? basis.payment?.connection_ref)) {
    fail(409, 'FISCAL_RECIPE_REQUIRED');
  }
  const existing = await decodeField(ctx.tx, 'preview', await first(ctx.tx, `SELECT * FROM action_intent WHERE business_key=$1 AND
    state IN ('PREPARED','APPROVED','SENDING','SUBMITTED','UNKNOWN','SUCCEEDED')`, [business]));
  if (existing && !(existing.state === 'PREPARED' && (existing.expires_at <= ctx.clock() ||
      existing.case_version !== c.version || existing.policy_version !== policy.version ||
      existing.refund_request_version !== (refund?.version ?? null) || existing.fiscal_recipe_ref !== fiscalRecipe))) {
    if (canonical(preview) !== canonical(existing.preview)) mismatch('requested_minor');
    return success(previewView(existing), 200, existing.version);
  }
  if (existing) await ctx.tx.query(`UPDATE action_intent SET state=$2,version=version+1,observed_at=$3 WHERE id=$1 AND state='PREPARED'`,
    [existing.id, existing.expires_at <= ctx.clock() ? 'EXPIRED' : 'STALE', ctx.clock()]);
  const intentId = ref();
  const intent = await first(ctx.tx, `INSERT INTO action_intent (tenant_id,id,case_id,order_id,payment_id,refund_request_id,
    member_id,type,state,case_version,order_version,policy_version,capability_version,refund_request_version,subject_version,
    eligible_role,business_key,preview_box,source_intent_id,attempt_ref,created_at,observed_at,expires_at,fiscal_recipe_ref)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PREPARED',$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$20,$21,$22)
    RETURNING *`, [
    ctx.tenant, intentId, c.id, c.order_id, payment?.id ?? basis.payment?.id ?? null, refund?.id ?? null,
    ctx.member, input.type, c.version, c.source_version, policy.version, policy.capabilityVersion, refund?.version ?? null,
    subject?.version ?? null, eligible, business, await sealFinancial(ctx.tx, 'preview', ctx.tenant, [intentId], preview),
    source?.id ?? null, ref(), ctx.clock(), plus(ctx.clock(), 900000), fiscalRecipe
  ]);
  await audit(ctx, 'intent.prepared', { caseId: c.id, intentId: intent.id, refundRequestId: refund?.id });
  return success(previewView({ ...intent, preview }), 201, intent.version);
}

export async function intentBasis(ctx, intent, lockedScope, external = []) {
  const c = await caseFacts(ctx.tx, intent.case_id);
  const policy = await currentPolicy(ctx.tx, ctx.tenant);
  if (c.reasons.includes('MANUAL_REVIEW') && intent.type !== 'SEND_MESSAGE') return false;
  if (c.version !== intent.case_version || c.source_version !== intent.order_version ||
      policy.version !== intent.policy_version || policy.capabilityVersion !== intent.capability_version) return false;
  if (monetary.has(intent.type) && await fiscalReference(ctx.tx, intent) !== intent.fiscal_recipe_ref) return false;
  if (intent.type === 'REFUND') {
    const rr = await openAmount(ctx.tx, 'refundRequest',
      await first(ctx.tx, 'SELECT * FROM refund_request WHERE id=$1 AND active', [intent.refund_request_id]));
    if (!rr || rr.version !== intent.refund_request_version || rr.amount_minor !== intent.preview.amount_minor ||
        lockedScope.state !== 'succeeded' || lockedScope.currency !== intent.preview.currency ||
        lockedScope.amount_minor !== c.amount_minor) return false;
    const available = await availableRefund(ctx.tx, intent.payment_id, lockedScope.amount_minor, external);
    const reserve = intent.state === 'APPROVED'
      ? await openAmount(ctx.tx, 'refund', await first(ctx.tx,
        "SELECT * FROM refund_record WHERE intent_id=$1 AND state='RESERVED'", [intent.id]))
      : null;
    return !available.unknown && !available.overdrawn &&
      (intent.state !== 'APPROVED' || reserve?.amount_minor === rr.amount_minor) &&
      available.remaining >= (reserve ? 0 : rr.amount_minor);
  }
  if (intent.type === 'SEND_MESSAGE') {
    const source = await getIntent(ctx.tx, intent.source_intent_id);
    const subject = await first(ctx.tx, 'SELECT version FROM subject_projection WHERE subject_ref=$1', [c.subject_ref]);
    return source.link_ready && source.link_expires_at > ctx.clock() && subject?.version === intent.subject_version;
  }
  const basis = await orderBasis(ctx.tx, c.order_id);
  if (!determine({ ...c, ...basis, require_reservation: policy.require_reservation }).includes(intent.type)) return false;
  if (creation.includes(intent.type)) {
    const other = await first(ctx.tx, `SELECT id FROM action_intent WHERE order_id=$1 AND id<>$2 AND type=ANY($3)
      AND state=ANY($4) LIMIT 1`, [c.order_id, intent.id, creation, ['APPROVED','SENDING','SUBMITTED','UNKNOWN','SUCCEEDED']]);
    return !other;
  }
  return true;
}

export async function lockIntentScope(tx, intent) {
  const order = await lockScope(tx, 'order', intent.order_id);
  return intent.type === 'REFUND' ? lockScope(tx, 'payment', intent.payment_id) : order;
}

export async function approve(ctx) {
  const candidate = await getIntent(ctx.tx, ctx.params.id);
  const locked = await lockIntentScope(ctx.tx, candidate);
  const intent = await getIntent(ctx.tx, candidate.id, true);
  match(ctx.req, intent.version);
  if (!approver(intent, ctx.role)) fail(403, 'APPROVER_REQUIRED');
  if (intent.expires_at <= ctx.clock()) fail(410, 'INTENT_EXPIRED');
  if (intent.state !== 'PREPARED') fail(409, 'INVALID_TRANSITION');
  if (!equal(ctx.body.action_token, actionToken(ctx, intent))) fail(403, 'ACTION_TOKEN_INVALID');
  if (!await intentBasis(ctx, intent, locked)) mismatch(intent.type === 'REFUND' ? 'refund_request_ref' : 'type');

  const authorization = await audit(ctx, 'intent.approved', { caseId: intent.case_id, intentId: intent.id,
    refundRequestId: intent.refund_request_id });
  const version = intent.version + 1;
  const event = { tenant_ref: ctx.tenant, seq: authorization.seq, event_ref: authorization.eventRef,
    approval_version: version, intent_id: intent.id, projection_digest: archiveProjection(intent) };
  await ctx.tx.query('INSERT INTO approval VALUES ($1,$2,$3,$4,$5,$6)',
    [ctx.tenant, intent.id, version, ctx.member, event.seq, event]);
  if (intent.type === 'REFUND') {
    const refundId = ref();
    const amountBox = await sealAmount(ctx.tx, 'refund', ctx.tenant, refundId, intent.preview.amount_minor, intent.preview.currency);
    await ctx.tx.query(`INSERT INTO refund_record
      (tenant_id,id,payment_id,intent_id,business_key,amount_box,currency,state) VALUES ($1,$2,$3,$4,$5,$6,$7,'RESERVED')`,
      [ctx.tenant, refundId, intent.payment_id, intent.id, intent.business_key, amountBox, intent.preview.currency]);
  }
  if (monetary.has(intent.type)) {
    await ctx.tx.query(`INSERT INTO orderrescue_archive.jobs (tenant_ref,event_ref,approval_version,seq,event)
      VALUES ($1,$2,$3,$4,$5)`, [ctx.tenant, event.event_ref, version, event.seq, event]);
    await enqueue(ctx, 'ARCHIVE_AUTHORIZATION', intent.id, version);
  }
  const updated = await first(ctx.tx, `UPDATE action_intent SET state='APPROVED',version=version+1,observed_at=$2
    WHERE id=$1 AND state='PREPARED' RETURNING *`, [intent.id, ctx.clock()]);
  await enqueue(ctx, intent.type === 'SEND_MESSAGE' ? 'DELIVERY' : 'PAYMENT', intent.id, version);
  return success(accepted(updated), 202, updated.version);
}

export async function reject(ctx) {
  const candidate = await getIntent(ctx.tx, ctx.params.id);
  await lockIntentScope(ctx.tx, candidate);
  const intent = await getIntent(ctx.tx, candidate.id, true);
  match(ctx.req, intent.version);
  if (intent.state !== 'PREPARED') fail(409, 'INVALID_TRANSITION');
  const updated = await first(ctx.tx, `UPDATE action_intent SET state='REJECTED',version=version+1,observed_at=$2
    WHERE id=$1 RETURNING *`, [intent.id, ctx.clock()]);
  await audit(ctx, 'intent.rejected', { caseId: intent.case_id, intentId: intent.id, refundRequestId: intent.refund_request_id });
  return success(accepted(updated), 200, updated.version);
}

export async function reconcile(ctx) {
  const intent = await getIntent(ctx.tx, ctx.params.id, true);
  if (ctx.body.candidate_provider_id || ctx.req.headers['if-match']) match(ctx.req, intent.version);
  if (!['UNKNOWN','SUBMITTED','SENDING'].includes(intent.state)) return success(outcome(intent), 200, intent.version);
  if (ctx.body.candidate_provider_id && ctx.role !== 'owner') fail(403, 'APPROVER_REQUIRED');
  const kind = intent.type === 'SEND_MESSAGE' ? 'DELIVERY' : 'PAYMENT';
  if (ctx.body.candidate_provider_id) {
    if (!ctx.box) fail(503, 'SERVICE_UNAVAILABLE');
    const box = ctx.box.seal('candidate:' + ctx.tenant + ':' + intent.id, ctx.body);
    await ctx.tx.query(`UPDATE outbox SET candidate_box=$2 WHERE intent_id=$1 AND kind=$3 AND finished_at IS NULL`,
      [intent.id, box, kind]);
  }
  await ctx.tx.query(`UPDATE outbox SET available_at=$2 WHERE intent_id=$1 AND kind=$3 AND finished_at IS NULL`,
    [intent.id, ctx.clock(), kind]);
  return success(accepted(intent), 202, intent.version);
}
