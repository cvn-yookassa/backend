import { createPublicKey, verify } from 'node:crypto';
import { audit, first, getConfig, iso, plus, transaction } from '../shared.ts';
import { archiveProjection, getIntent, intentBasis, lockIntentScope } from '../api/intents.ts';
import { creation, monetary } from '../orders.ts';
import { claim, currentLease, release, tenants } from './queue.ts';
import { openAmount, sealAmount } from '../finance.ts';

const terminal = new Set(['SUCCEEDED','FAILED','STALE','EXPIRED','REJECTED']);
const payKind = { REFUND: 'refund', ISSUE_PAYMENT: 'payment', ISSUE_INVOICE: 'invoice' };
const hex = /^[a-f0-9]{64}$/;
export function archiveVerifier(pem, signerId) {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519' || !signerId) throw new Error('ARCHIVE_PUBLIC_KEY_INVALID');
  return {
    async verify(event, receipt) {
      if (!receipt || receipt.signer_key_id !== signerId || !hex.test(receipt.manifest_digest) ||
          typeof receipt.object_version !== 'string' || !receipt.object_version ||
          !/^[A-Za-z0-9_-]{86}$/.test(receipt.signature ?? '') ||
          !Object.keys(event).every(name => receipt[name] === event[name])) return false;
      const bytes = JSON.stringify(['archive.v1', event.tenant_ref, event.seq, event.event_ref, event.approval_version,
        event.intent_id, event.projection_digest, receipt.manifest_digest, receipt.object_version, receipt.signer_key_id]);
      return verify(null, Buffer.from(bytes), key, Buffer.from(receipt.signature, 'base64url'));
    }
  };
}

export async function allPages(read, maximum = 100) {
  const items = [];
  const cursors = new Set();
  let cursor;
  let checkedAt;
  for (let page = 0; page < maximum; page++) {
    const reply = await read(cursor);
    if (!reply?.ok || !Array.isArray(reply.data?.items)) return null;
    items.push(...reply.data.items);
    checkedAt = reply.checked_at;
    cursor = reply.data.next_cursor;
    if (cursor === null) return { items, checkedAt };
    if (typeof cursor !== 'string' || !cursor || cursors.has(cursor) || cursor.length > 1024) return null;
    cursors.add(cursor);
  }
  return null;
}

function providerScope(ctx, payment) {
  return { tenant_ref: ctx.tenant, connection_ref: payment?.connection_ref ?? ctx.tenant + '-payment',
    environment: 'test', trace_id: ctx.trace };
}

async function preflight(ctx, intent, settings) {
  if (intent.type === 'SEND_MESSAGE') return { retry: false };
  if (settings.integrations.freshOrder) {
    const facts = await transaction(settings.pool, ctx.tenant, async tx => ({
      order: await openAmount(tx, 'order', await first(tx, 'SELECT * FROM order_snapshot WHERE id=$1', [intent.order_id])),
      profile: (await getConfig(tx, 'profile')).value
    }));
    try {
      if (!await settings.integrations.freshOrder(ctx, intent, facts.order, facts.profile)) return { stale: true };
    } catch { return { retry: true }; }
  }
  const payment = intent.payment_id
    ? await transaction(settings.pool, ctx.tenant, async tx => openAmount(tx, 'payment',
      await first(tx, 'SELECT * FROM payment_attempt WHERE id=$1', [intent.payment_id])))
    : null;
  const scope = providerScope(ctx, payment);
  const reading = settings.integrations.paymentRead;
  if (!reading) return { retry: true };
  if (intent.type === 'REFUND' || intent.type === 'FIX_ORDER') {
    if (!payment || !intent.payment_id) return { stale: true };
    const result = await reading.getPayment(scope, payment.provider_id);
    if (!result?.ok) return { retry: true };
    const { data } = result;
    if (data.id !== payment.provider_id || data.status !== 'succeeded' ||
        data.amount_minor !== payment.amount_minor || data.currency !== payment.currency) return { stale: true };
    if (intent.type === 'REFUND') {
      const external = await allPages(cursor => reading.listRefunds(scope, payment.provider_id, cursor));
      if (!external || external.items.some(refund => refund.payment_id !== payment.provider_id ||
          refund.currency !== payment.currency || !Number.isSafeInteger(refund.amount_minor) || refund.amount_minor < 1 ||
          !['pending','succeeded','canceled'].includes(refund.status))) return { retry: true };
      return { payment, scope, external: external.items };
    }
    return { payment, scope };
  }
  if (!await settings.integrations.proveCreation(ctx, intent, payment)) return { retry: true };
  return { payment, scope };
}

async function fiscalProof(ctx, intent, job, adapters, proof) {
  if (!monetary.has(intent.type) || proof.retry || proof.stale) return proof;
  const required = await adapters.requiresFiscal?.(ctx.tenant, proof.scope?.connection_ref);
  if (!intent.fiscal_recipe_ref) return required ? { ...proof, stale: true } : proof;
  const answer = await adapters.resolveFiscal?.(ctx, intent, job);
  if (answer?.status === 'invalid') return { ...proof, stale: true };
  if (answer?.status !== 'ready') return { ...proof, retry: true };
  if (answer.data.mode === 'automatic_full_refund') {
    if (intent.type !== 'REFUND' || proof.payment?.amount_minor !== intent.preview.amount_minor ||
        proof.external.some(row => row.status !== 'canceled')) return { ...proof, stale: true };
    return proof;
  }
  if (answer.data.mode !== 'with_receipt' || !answer.data.receipt) return { ...proof, stale: true };
  return { ...proof, fiscalReceipt: answer.data.receipt };
}

async function transition(ctx, intent, state, change = {}) {
  const hasProvider = Object.hasOwn(change, 'provider');
  const current = await first(ctx.tx, `UPDATE action_intent SET state=$3,version=version+1,observed_at=$4,
    provider_ref=CASE WHEN $5 THEN $6 ELSE provider_ref END,
    provider_state=CASE WHEN $5 THEN $7 ELSE provider_state END,
    link_ready=COALESCE($8,link_ready),link_expires_at=COALESCE($9,link_expires_at)
    WHERE id=$1 AND version=$2 RETURNING *`, [intent.id, intent.version, state, ctx.clock(), hasProvider,
    change.provider ?? null, change.providerState ?? null, change.linkReady ?? null, change.linkExpires ?? null]);
  if (!current) throw new Error('INTENT_WRITE_CONFLICT');
  if (intent.type === 'REFUND') {
    const map = { UNKNOWN: 'UNKNOWN', SUBMITTED: 'SUBMITTED', FAILED: 'RELEASED', EXPIRED: 'RELEASED',
      STALE: 'RELEASED', SUCCEEDED: 'SUCCEEDED' };
    if (map[state]) await ctx.tx.query(`UPDATE refund_record SET state=$2,provider_ref=COALESCE($3,provider_ref)
      WHERE intent_id=$1`, [intent.id, map[state], change.provider ?? null]);
  }
  await audit(ctx, 'intent.' + state.toLowerCase(), {
    caseId: intent.case_id, intentId: intent.id, refundRequestId: intent.refund_request_id
  });
  return { ...current, preview: intent.preview };
}

function completeArchiveMarker(ctx, intent, version) {
  return ctx.tx.query(`UPDATE outbox SET finished_at=$3 WHERE intent_id=$1 AND version=$2
    AND kind='ARCHIVE_AUTHORIZATION' AND finished_at IS NULL`, [intent.id, version, ctx.clock()]);
}

async function begin(context, job, candidate, proof, settings) {
  return transaction(settings.pool, context.tenant, async tx => {
    const ctx = { ...context, tx };
    const locked = await lockIntentScope(tx, candidate);
    const intent = await getIntent(tx, candidate.id, true);
    if (!await currentLease(ctx, job)) return;
    if (terminal.has(intent.state)) return release(ctx, job, true);
    if (intent.state !== 'APPROVED') return { intent, send: false };

    const approval = await first(tx, `SELECT a.*,m.role,m.active FROM approval a JOIN membership m
      ON (m.tenant_id,m.id)=(a.tenant_id,a.member_id) WHERE a.intent_id=$1 AND a.version=$2`, [intent.id, job.version]);
    const expired = intent.expires_at <= ctx.clock();
    if (expired || !approval?.active || approval.version !== intent.version ||
        (approval.role !== 'owner' && (approval.role !== 'manager' || intent.eligible_role === 'owner')) ||
        approval.event.projection_digest !== archiveProjection(intent) || proof.stale) {
      await transition(ctx, intent, expired ? 'EXPIRED' : 'STALE');
      if (monetary.has(intent.type)) await completeArchiveMarker(ctx, intent, job.version);
      return release(ctx, job, true);
    }
    if (proof.retry) return release(ctx, job, false);
    if (monetary.has(intent.type)) {
      const row = await first(tx, `SELECT receipt FROM orderrescue_archive.receipts
        WHERE tenant_ref=$1 AND event_ref=$2 AND approval_version=$3`,
        [ctx.tenant, approval.event.event_ref, approval.version]);
      if (!row || !await settings.integrations.archive?.verify(approval.event, row.receipt)) {
        return release(ctx, job, false);
      }
      await completeArchiveMarker(ctx, intent, job.version);
    }
    if (!await intentBasis(ctx, intent, locked, proof.external) ||
        (proof.payment && intent.type === 'REFUND' && (locked.provider_id !== proof.payment.provider_id ||
          locked.connection_ref !== proof.payment.connection_ref))) {
      await transition(ctx, intent, 'STALE');
      return release(ctx, job, true);
    }
    return { intent: await transition(ctx, intent, 'SENDING'), send: true };
  });
}

function validMoney(item, intent, payment) {
  return item && typeof item.id === 'string' && item.id &&
    item.amount_minor === intent.preview.amount_minor && item.currency === intent.preview.currency &&
    (intent.type !== 'REFUND' || item.payment_id === payment?.provider_id);
}

async function send(ctx, job, intent, proof, settings) {
  const adapters = settings.integrations;
  if (intent.type === 'FIX_ORDER') return adapters.fixOrder(ctx, intent, proof.payment);
  if (intent.type === 'SEND_MESSAGE') return adapters.sendDelivery(ctx, intent);
  const writer = adapters.paymentWrite;
  if (!writer) return { outcome: 'rejected', definitive: true, reason_code: 'CAPABILITY_OFF' };
  const attempt = { ...proof.scope, intent_id: intent.id, attempt_id: intent.attempt_ref, approval_version: job.version,
    capability_version: intent.capability_version };
  const amount = { amount_minor: intent.preview.amount_minor, currency: 'RUB' };
  const description = 'OrderRescue ' + intent.attempt_ref;
  const fiscal = proof.fiscalReceipt;
  const receipt = fiscal ? { receipt: fiscal } : {};
  if (intent.type === 'REFUND') return writer.createRefund(attempt, {
    ...amount, payment_id: proof.payment.provider_id, description, ...receipt
  });
  if (intent.type === 'ISSUE_INVOICE') {
    const suppliedInvoice = fiscal ? {
      cart: fiscal.items.map(line => ({ description: line.description, price: line.unit_amount, quantity: Number(line.quantity) })),
      expires_at: iso(plus(ctx.clock(), 900000))
    } : await adapters.invoiceInput(ctx, intent);
    if (!suppliedInvoice) return { outcome: 'rejected', definitive: true, reason_code: 'CAPABILITY_OFF' };
    return writer.createInvoice(attempt, { ...suppliedInvoice, ...amount, ...receipt });
  }
  return writer.createPayment(attempt, { ...amount, description, ...receipt });
}

async function receiptLookup(ctx, intent, scope, externalId, settings) {
  const kind = intent.type === 'REFUND' ? 'refund' : 'payment';
  const filter = kind === 'refund' ? { refund_id: externalId } : { payment_id: externalId };
  const reply = await allPages(cursor => settings.integrations.paymentRead.receipts(scope, filter, cursor));
  if (!reply) return { state: 'unavailable', items: [], checked_at: iso(ctx.clock()), reason_code: 'SOURCE_UNAVAILABLE' };
  const seen = new Set();
  const items = reply.items.filter(item => {
    if (item.kind !== kind || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  }).map((item, index) => ({ receipt_ref: intent.id + ':' + (index + 1), object_ref: intent.id, kind, status: item.status }));
  return { state: items.length ? 'available' : 'empty', items,
    checked_at: reply.checkedAt, reason_code: items.length ? null : 'NOT_REGISTERED' };
}

async function observe(ctx, job, intent, settings) {
  const adapters = settings.integrations;
  if (intent.type === 'FIX_ORDER') {
    const result = await adapters.readFixedOrder(ctx, intent);
    return result?.ok && result.data.paid ? { state: 'SUCCEEDED', provider: intent.order_id, providerState: 'paid' } : { state: 'UNKNOWN' };
  }
  if (intent.type === 'SEND_MESSAGE') {
    const result = await adapters.deliveryReceipt(ctx, intent);
    if (!result?.ok) return { state: 'UNKNOWN' };
    const { provider_ref: provider, state } = result.data;
    const final = { DELIVERED: 'SUCCEEDED', ACCEPTED: 'SUBMITTED', FAILED: 'FAILED', UNKNOWN: 'UNKNOWN' }[state];
    return { state: final ?? 'UNKNOWN', provider, providerState: state };
  }
  const payment = intent.payment_id && await transaction(settings.pool, ctx.tenant,
    async tx => openAmount(tx, 'payment', await first(tx, 'SELECT * FROM payment_attempt WHERE id=$1', [intent.payment_id])));
  const scope = providerScope(ctx, payment);
  const read = adapters.paymentRead;
  let externalId = intent.provider_ref;
  if (!externalId && job.candidate_box && settings.box) {
    const candidate = settings.box.open('candidate:' + ctx.tenant + ':' + intent.id, job.candidate_box);
    if (await adapters.verifyCandidate(ctx, intent, candidate, scope)) externalId = candidate.candidate_provider_id;
  }
  if (!externalId || !read) return { state: 'UNKNOWN' };

  const kind = payKind[intent.type];
  const result = await (kind === 'refund' ? read.getRefund(scope, externalId)
    : kind === 'invoice' ? read.getInvoice(scope, externalId) : read.getPayment(scope, externalId));
  if (!result?.ok || result.data.id !== externalId || !validMoney(result.data, intent, payment)) return { state: 'UNKNOWN' };
  const { status, payment_details: details } = result.data;
  if (kind === 'invoice' && details?.status === 'succeeded') {
    const paid = await read.getPayment(scope, details.id);
    if (!paid.ok || paid.data.id !== details.id || !validMoney(paid.data, intent, payment) || paid.data.status !== 'succeeded') {
      return { state: 'UNKNOWN' };
    }
  }
  const state = kind === 'invoice' && details?.status === 'succeeded' ? 'SUCCEEDED'
    : status === 'succeeded' && kind !== 'invoice' ? 'SUCCEEDED'
    : ['canceled','expired','failed'].includes(status) ? 'FAILED' : 'SUBMITTED';
  let receipts;
  if (state === 'SUCCEEDED') receipts = await receiptLookup(ctx, intent, scope, kind === 'invoice' ? details.id : externalId, settings);
  return { state, provider: externalId, providerState: status, receipts,
    ...(state === 'SUCCEEDED' && creation.includes(intent.type) && {
      paidId: kind === 'invoice' ? details.id : externalId, connection: scope.connection_ref
    }) };
}

async function persist(context, job, candidate, result, settings) {
  return transaction(settings.pool, context.tenant, async tx => {
    const ctx = { ...context, tx };
    await lockIntentScope(tx, candidate);
    const intent = await getIntent(tx, candidate.id, true);
    if (!await currentLease(ctx, job)) return;
    if (terminal.has(intent.state)) return release(ctx, job, true);
    if (intent.version !== candidate.version) return release(ctx, job, false);
    if (result.linkBox) await tx.query(`INSERT INTO protected_link VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [ctx.tenant, intent.id, result.linkBox]);
    if (result.receipts) await tx.query(`INSERT INTO receipt_snapshot VALUES ($1,$2,$3,$4)
      ON CONFLICT (tenant_id,case_id,object_ref) DO UPDATE SET response=EXCLUDED.response`,
      [ctx.tenant, intent.case_id, intent.id, result.receipts]);
    if (result.paidId) {
      const box = await sealAmount(tx, 'payment', ctx.tenant, intent.id, intent.preview.amount_minor, intent.preview.currency);
      await tx.query(`INSERT INTO payment_attempt (tenant_id,id,order_id,connection_ref,provider_id,
        state,amount_box,currency,checked_at) VALUES ($1,$2,$3,$4,$5,'succeeded',$6,$7,$8)
        ON CONFLICT (tenant_id,connection_ref,provider_id) DO NOTHING`, [ctx.tenant, intent.id, intent.order_id,
        result.connection, result.paidId, box, intent.preview.currency, ctx.clock()]);
    }
    if (result.state !== intent.state || (result.provider && (result.provider !== intent.provider_ref ||
        result.providerState !== intent.provider_state))) {
      await transition(ctx, intent, result.state, {
        ...(result.provider && { provider: result.provider, providerState: result.providerState }),
        ...(result.linkBox && { linkReady: true, linkExpires: plus(ctx.clock(), 900000) })
      });
    }
    await release(ctx, job, terminal.has(result.state));
  });
}

async function processJob(job, tenant, settings) {
  const ctx = { tenant, clock: settings.clock, trace: job.trace_id };
  const candidate = await transaction(settings.pool, tenant, tx => getIntent(tx, job.intent_id));
  const proof = candidate.state === 'APPROVED' && candidate.expires_at > ctx.clock()
    ? await fiscalProof(ctx, candidate, job, settings.integrations, await preflight(ctx, candidate, settings)) : {};
  const decision = await begin(ctx, job, candidate, proof, settings);
  if (!decision?.intent) return;
  const { intent } = decision;
  if (!decision.send) return persist(ctx, job, intent, await observe(ctx, job, intent, settings), settings);

  let sent;
  try { sent = await send(ctx, job, intent, proof, settings); }
  catch { sent = { outcome: 'uncertain', reason_code: 'UNAVAILABLE' }; }
  if (settings.afterDispatch) await settings.afterDispatch(intent, sent);
  if (sent.outcome === 'rejected' && sent.definitive) {
    return persist(ctx, job, intent, { state: 'FAILED' }, settings);
  }
  if (sent.outcome !== 'observed') return persist(ctx, job, intent, { state: 'UNKNOWN' }, settings);
  const data = sent.data;
  if (intent.type === 'FIX_ORDER' || intent.type === 'SEND_MESSAGE') {
    return persist(ctx, job, intent, await observe(ctx, job, intent, settings), settings);
  }
  if (!validMoney(data, intent, proof.payment)) return persist(ctx, job, intent, { state: 'UNKNOWN' }, settings);
  const link = data.confirmation_url ?? data.url;
  const linkBox = link && creation.includes(intent.type) && settings.linkBox &&
    typeof link === 'string' && new URL(link).protocol === 'https:'
    ? settings.linkBox.seal('link:' + ctx.tenant + ':' + intent.id, link) : null;
  return persist(ctx, job, intent, { state: 'SUBMITTED', provider: data.id, providerState: data.status, linkBox }, settings);
}

export async function executionTick(settings, kind = 'PAYMENT') {
  let count = 0;
  for (const tenant of await tenants(settings.pool)) {
    const job = await claim(settings.pool, tenant, [kind], settings.clock());
    if (job) {
      await processJob(job, tenant, settings);
      count++;
    }
  }
  return count;
}
