import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { makeServer } from '../../apps/api/server.ts';
import { makeBox } from '../../apps/boxes.ts';
import { importOrders, seed } from '../../apps/orders.ts';
import { first, migrate, transaction } from '../../apps/shared.ts';
import { archiveVerifier, executionTick } from '../../apps/workers/executor.ts';
import { scanTick } from '../../apps/workers/scan.ts';
import { openAmount, sealAmount, sealFinancial, withFinanceKeys } from '../../apps/finance.ts';
import { importFiscal } from '../../apps/fiscal.ts';
import { fiscalClient, fiscalServer } from '../../apps/fiscal-rpc.ts';
import { receiptTick } from '../../apps/workers/receipts.ts';

const databases = JSON.parse(process.env.ORDERRESCUE_TEST_DATABASES);
const kek = makeBox(Buffer.alloc(32, 7));
const financeKeys = {
  async wrap(tenant, context, dek) {
    return { key_version: 'test-1', wrapped_dek: Buffer.from(JSON.stringify(kek.seal(
      JSON.stringify([tenant, context]), Buffer.from(dek).toString('base64url')))) };
  },
  async unwrap(tenant, context, version, wrapped) {
    assert.equal(version, 'test-1');
    return Buffer.from(kek.open(JSON.stringify([tenant, context]), JSON.parse(Buffer.from(wrapped).toString())), 'base64url');
  }
};
const pool = (role, max = 1) => withFinanceKeys(
  new pg.Pool({ connectionString: databases[role], options: '-c search_path=orderrescue_app,pg_catalog', max }), financeKeys);
const origin = 'https://orderrescue.test';
const primary = { issuer: origin + '/idp/realms/orderrescue', client: 'orderrescue-web', secret: 'integration-primary' };
const demo = { issuer: origin + '/idp/realms/orderrescue-demo', client: 'orderrescue-demo', secret: 'integration-demo' };
const signers = {
  ticket: generateKeyPairSync('ed25519'), archive: generateKeyPairSync('ed25519'), oidc: generateKeyPairSync('rsa', { modulusLength: 2048 })
};
const clockSeed = +new Date('2026-12-05T18:00:00Z');
let time = clockSeed;
const clock = () => new Date(time);
const enc = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const expiry = 900000;

function createEnvironment() {
  const keys = { wrap: async (_tenant, _context, dek) => ({ key_version: 'test-1', wrapped_dek: Buffer.from(dek) }),
    unwrap: async (_tenant, _context, _version, dek) => dek };
  const boxes = { linkBox: makeBox(Buffer.alloc(32, 1)), box: makeBox(Buffer.alloc(32, 2)) };
  const refunds = new Map(), issued = new Map(), delivery = new Set();
  const state = { writes: 0, refunds: 0, deliveries: 0, stock: true, requiredFiscal: false, receiptStatus: 'succeeded' };
  const paid = ref => ({ id: ref, amount_minor: ref.includes('b3') ? 690000 : 429000, currency: 'RUB',
    status: ref.endsWith('a17') ? 'canceled' : 'succeeded' });
  const result = data => ({ ok: true, checked_at: clock().toISOString(), data });
  const observed = data => ({ outcome: 'observed', data, checked_at: clock().toISOString() });
  const ports = {
    endpointAllowed: url => url.origin === 'https://model.example.test',
    storeCredential: (tenant, provider, revision, value) =>
      ({ revision, envelope: boxes.box.seal('model:' + tenant + ':' + provider, value) }),
    checkProvider: (_tenant, value) => ({ status: value.model_id === 'invalid' ? 'FAILED' : 'READY',
      reason_code: value.model_id === 'invalid' ? 'MODEL_NOT_FOUND' : null }),
    checkWarehouse: () => result({ available: true }),
    warehouse: async (_ctx, _skill, order) => {
      if (state.stockGate) await state.stockGate();
      return state.stock === null ? { ok: false, code: 'TIMEOUT' } : result({ available: state.stock && order.order_ref !== 'B32' });
    },
    checkConnection: (_tenant, _input, now) => ({ mapping_errors: [],
      capabilities: [{ code: 'ISSUE_PAYMENT', advertised: true, verified: true, reason_code: 'VERIFIED', checked_at: now().toISOString() }],
      schema_hash: 'test-schema' }),
    paymentRead: {
      getPayment: async (_scope, id) => result(issued.get(id) ?? paid(id)),
      getRefund: async (_scope, id) => refunds.has(id) ? result(refunds.get(id)) : { ok: false, code: 'UNAVAILABLE' },
      getInvoice: async (_scope, id) => issued.has(id) ? result(issued.get(id)) : { ok: false, code: 'UNAVAILABLE' },
      listRefunds: async (_scope, id) => result({ items: [...refunds.values()].filter(item => item.payment_id === id), next_cursor: null }),
      receipts: async (_scope, filter, cursor) => result({ items: [{ id: cursor ? 'check-2' : 'check-1',
        kind: filter.payment_id ? 'payment' : 'refund', status: state.receiptStatus }], next_cursor: cursor ? null : 'page-two' })
    },
    paymentWrite: {
      async createRefund(attempt, { amount_minor, currency, payment_id, receipt }) {
        state.lastFiscal = receipt;
        state.writes++; state.refunds++;
        const value = { id: 'refund-' + attempt.attempt_id, amount_minor, currency, payment_id, status: 'succeeded' };
        refunds.set(value.id, value);
        return observed(value);
      },
      async createPayment(attempt, { amount_minor, currency }) {
        state.writes++;
        const value = { id: 'payment-' + attempt.attempt_id, amount_minor, currency,
          status: 'pending', confirmation_url: 'https://payment.example.test/link' };
        issued.set(value.id, value);
        return observed(value);
      },
      async createInvoice(attempt, { amount_minor, currency }) {
        state.writes++;
        const value = { id: 'invoice-' + attempt.attempt_id, amount_minor, currency,
          status: 'pending', url: 'https://payment.example.test/invoice' };
        issued.set(value.id, value);
        return observed(value);
      }
    },
    requiresFiscal: tenant => tenant === 'beta' && state.requiredFiscal,
    async fixOrder(ctx, intent) {
      const fixture = pool('payment');
      try {
        const updated = await transaction(fixture, ctx.tenant, tx => tx.query(`UPDATE order_snapshot SET store_state='paid',
          source_version=source_version+1,checked_at=$3 WHERE id=$1 AND source_version=$2 AND store_state='waiting'`,
          [intent.order_id, intent.order_version, clock()]));
        return updated.rowCount
          ? observed({ paid: true }) : { outcome: 'rejected', definitive: true, reason_code: 'VERSION_CHANGED' };
      } finally { await fixture.end(); }
    },
    async readFixedOrder(ctx, intent) {
      const fixture = pool('payment');
      try {
        const row = await transaction(fixture, ctx.tenant, tx => first(tx, 'SELECT store_state FROM order_snapshot WHERE id=$1', [intent.order_id]));
        return result({ paid: row?.store_state === 'paid' });
      } finally { await fixture.end(); }
    },
    proveCreation: () => true,
    invoiceInput: (_ctx, intent) => ({ cart: [{ description: 'fixture',
      price: { amount_minor: intent.preview.amount_minor, currency: 'RUB' }, quantity: 1 }],
      expires_at: new Date(+clock() + expiry).toISOString() }),
    verifyCandidate: () => false,
    async sendDelivery(_ctx, intent) { state.deliveries++; delivery.add(intent.attempt_ref); return observed({ state: 'DELIVERED' }); },
    deliveryReceipt: async (_ctx, intent) => delivery.has(intent.attempt_ref)
      ? result({ provider_ref: 'del-' + intent.attempt_ref, state: 'DELIVERED' }) : { ok: false, code: 'UNAVAILABLE' },
    archive: archiveVerifier(signers.archive.publicKey.export({ type: 'spki', format: 'pem' }), 'test-archive')
  };
  return { keys, ports, boxes, state };
}

test('PostgreSQL and HTTP OrderRescue acceptance', async t => {
  const migrator = pool('migrator'), web = pool('web', 4), scan = pool('scan'), payment = pool('payment');
  const protectedPool = pool('protected'), archive = pool('archive'), verifier = pool('verify'), single = pool('web');
  const { keys, ports, boxes, state } = createEnvironment();
  let app;
  let fiscalApi;
  t.after(async () => {
    if (app) await new Promise(resolve => app.close(resolve));
    if (fiscalApi) await new Promise(resolve => fiscalApi.close(resolve));
    await Promise.all([migrator, web, scan, payment, protectedPool, archive, verifier, single].map(item => item.end()));
  });

  await migrate(migrator, 3);
  await transaction(migrator, 'legacy', async tx => {
    await tx.query("INSERT INTO tenant VALUES ('legacy','Legacy','Europe/Moscow','demo')");
    await tx.query(`INSERT INTO order_snapshot (tenant_id,id,order_ref,created_at,source_version,checked_at,store_state,
      amount_minor,currency,reservation,complete,sku_ref) VALUES ('legacy','legacy_order','L100',$1,1,$1,'paid',123456789,
      'RUB','active',true,'legacy_sku')`, [clock()]);
    await tx.query(`INSERT INTO payment_attempt (tenant_id,id,order_id,connection_ref,provider_id,state,amount_minor,currency,checked_at)
      VALUES ('legacy','old_pay','legacy_order','legacy-payment','legacy-external','succeeded',123456789,'RUB',$1),
      ('legacy','other_pay','legacy_order','legacy-payment','legacy-other','succeeded',7654321,'RUB',$1)`, [clock()]);
  });
  await migrate(migrator);
  await migrate(migrator);
  await t.test('legacy amount is re-encrypted and context rejects swaps', async () => {
    await transaction(migrator, 'legacy', async tx => {
      const stored = await first(tx, "SELECT * FROM payment_attempt WHERE id='old_pay'");
      const other = await first(tx, "SELECT * FROM payment_attempt WHERE id='other_pay'");
      assert.equal(stored.amount_minor, undefined);
      assert.equal(stored.amount_box.includes(Buffer.from('123456789')), false);
      assert.equal((await openAmount(tx, 'payment', stored)).amount_minor, 123456789);
      await assert.rejects(() => openAmount(tx, 'payment', { ...stored, amount_box: other.amount_box }));
      await assert.rejects(() => openAmount(tx, 'payment', { ...stored, tenant_id: 'beta' }));
    });
  });
  const members = [
    { issuer: primary.issuer, sub: 'dual', roles: { alpha: 'manager', beta: 'manager' } },
    { issuer: primary.issuer, sub: 'alpha-manager', roles: { alpha: 'manager' } },
    { issuer: primary.issuer, sub: 'alpha-owner', roles: { alpha: 'owner' } },
    { issuer: primary.issuer, sub: 'beta-manager', roles: { beta: 'manager' } },
    { issuer: primary.issuer, sub: 'beta-owner', roles: { beta: 'owner' } },
    { issuer: primary.issuer, sub: 'beta-viewer', roles: { beta: 'viewer' } },
    { issuer: demo.issuer, sub: 'demo-beta-owner', roles: { beta: 'owner' } }
  ];
  await seed(migrator, { members, clock, keys });
  await seed(migrator, { members, clock, keys });
  const channel = makeBox(Buffer.alloc(32, 13));
  fiscalApi = fiscalServer(protectedPool, financeKeys, channel, clock);
  fiscalApi.listen(0, '127.0.0.1');
  await once(fiscalApi, 'listening');
  const fiscalUrl = 'http://127.0.0.1:' + fiscalApi.address().port + '/internal/fiscal/resolve';
  ports.resolveFiscal = fiscalClient(channel, fiscalUrl);

  const loginClaims = new Map();
  function oidcFetch(uri, options) {
    if (uri.endsWith('/certs')) {
      const jwk = signers.oidc.publicKey.export({ format: 'jwk' });
      return Response.json({ keys: [{ ...jwk, kid: 'test-idp' }] });
    }
    const input = options.body;
    const entry = loginClaims.get(input.get('code'));
    if (!entry || entry.client !== input.get('client_id') ||
        entry.challenge !== createHash('sha256').update(input.get('code_verifier')).digest('base64url')) {
      return new Response(null, { status: 401 });
    }
    loginClaims.delete(input.get('code'));
    const bytes = enc({ alg: 'RS256', kid: 'test-idp' }) + '.' + enc({
      iss: entry.issuer, aud: entry.client, sub: entry.sub, nonce: entry.nonce,
      exp: Math.floor(+clock() / 1000) + 60, iat: Math.floor(+clock() / 1000)
    });
    return Response.json({ id_token: bytes + '.' + sign('sha256', Buffer.from(bytes), signers.oidc.privateKey).toString('base64url') });
  }
  app = await makeServer(web, { origin, clock, primary, demo, signer: signers.ticket.privateKey,
    oidcFetch, integrations: ports, box: boxes.box });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const base = 'http://127.0.0.1:' + app.address().port;
  const acceptance = [];
  let traceId;
  const scenario = async (label, check) => t.test(label, async () => {
    traceId = undefined;
    await check();
    acceptance.push({ label, status: 'passed', trace_id: traceId ?? null });
  });
  t.after(async () => {
    const destination = process.env.ORDERRESCUE_ACCEPTANCE_REPORT;
    if (destination) await writeFile(destination, JSON.stringify({
      contract: '1.4.1', profile: 'autonomous', database: 'PostgreSQL 17.9',
      local_provider_doubles: true, fixture_clock: new Date(clockSeed).toISOString(),
      external_stand: 'pending', checks: acceptance
    }, null, 2) + '\n');
  });
  const request = async (path, session = null, options = {}) => {
    const headers = { origin, ...(session && { cookie: session.cookie }), ...options.headers };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(base + path, { method: options.method ?? 'GET', headers, redirect: 'manual',
      ...(options.body !== undefined && { body: JSON.stringify(options.body) }) });
    traceId = response.headers.get('x-trace-id') ?? traceId;
    return { status: response.status, headers: response.headers,
      body: response.headers.get('content-type')?.includes('json') ? await response.json() : null };
  };
  const arr = response => response.headers.getSetCookie().map(value => value.split(';')[0]);
  const view = (session) => request('/v1/session', session);
  let nextKey = 0;
  const mutation = (path, session, body, options = {}) => request(path, session,
    { method: options.method ?? 'POST', body, headers: { 'x-csrf-token': session.csrf_token,
      'x-session-epoch': String(session.session_epoch), 'idempotency-key': options.key ?? 'request-' + nextKey++,
      ...(options.version !== undefined && { 'If-Match': '"' + options.version + '"' }), ...options.headers } });
  const form = async (path, cookie, fields) => fetch(base + path, { method: 'POST', redirect: 'manual',
    headers: { origin, cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });

  async function completeLogin(begin, subject) {
    const location = new URL(begin.headers.get('location'));
    const browser = arr(begin)[0];
    const query = location.searchParams;
    const code = 'auth-' + nextKey++;
    const issuer = location.href.split('/protocol/')[0];
    loginClaims.set(code, { sub: subject, client: query.get('client_id'), issuer,
      nonce: query.get('nonce'), challenge: query.get('code_challenge') });
    const callback = '/auth/callback?' + new URLSearchParams({ code, iss: issuer, state: query.get('state') });
    const result = await request(callback, { cookie: browser });
    assert.equal(result.status, 303, JSON.stringify(result.body));
    const session = { cookie: arr(result)[0] };
    const accepted = await view(session);
    assert.equal(accepted.status, 200);
    return { session: { ...session, ...accepted.body }, callback, browser };
  }
  const login = async subject => (await completeLogin(await request('/auth/login'), subject)).session;
  const run = async (session, options = {}) => {
    const created = await mutation('/v1/runs', session, { kind: 'scan_exceptions', period: 'today', ...options });
    assert.equal(created.status, 202, JSON.stringify(created.body));
    await scanTick({ clock, pool: scan, integrations: ports });
    const response = await request('/v1/runs/' + created.body.run_id, session);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const refundInput = (caseId, caseVersion, requestId, amount) => ({ type: 'REFUND', expected_case_version: caseVersion,
    payment_ref: 'pay_' + caseId, refund_request_ref: requestId, mode: 'partial', requested_minor: amount });
  const get = (s, id) => request('/v1/intents/' + id, s);
  const prep = async (s, id, input) => {
    const r = await mutation('/v1/cases/case_' + id + '/intents', s, input);
    assert.ok([200,201].includes(r.status), JSON.stringify(r.body));
    return r.body;
  };
  const approve = (s, i, token = i.action_token, key = undefined) =>
    mutation('/v1/intents/' + i.intent_id + '/approve', s, { action_token: token }, { version: i.version, key });
  const tick = (override = {}) => executionTick({ pool: payment, clock, integrations: ports, ...boxes, ...override });
  const deliveryTick = () => executionTick({ pool: protectedPool, clock, integrations: ports, ...boxes }, 'DELIVERY');
  async function addRefundRequest(tx, tenant, id, order, paymentRef, amount, version) {
    const box = await sealAmount(tx, 'refundRequest', tenant, id, amount);
    await tx.query(`INSERT INTO refund_request (tenant_id,id,order_id,payment_id,amount_box,version)
      VALUES ($1,$2,$3,$4,$5,$6)`, [tenant,id,order,paymentRef,box,version]);
  }

  async function publishReceipts(mutate = item => item) {
    const pending = (await verifier.query(`SELECT j.* FROM orderrescue_archive.jobs j
      WHERE NOT EXISTS (SELECT 1 FROM orderrescue_archive.receipts r WHERE
        (r.tenant_ref,r.event_ref,r.approval_version)=(j.tenant_ref,j.event_ref,j.approval_version))
      ORDER BY j.tenant_ref,j.seq`)).rows;
    for (const row of pending) {
      const e = row.event;
      const fields = ['archive.v1', e.tenant_ref, e.seq, e.event_ref, e.approval_version,
        e.intent_id, e.projection_digest, '4'.repeat(64), 'test-version', 'test-archive'];
      const receipt = { ...e, manifest_digest: fields[7], object_version: fields[8], signer_key_id: fields[9],
        signature: sign(null, Buffer.from(JSON.stringify(fields)), signers.archive.privateKey).toString('base64url') };
      await archive.query('INSERT INTO orderrescue_archive.receipts (tenant_ref,event_ref,approval_version,receipt) VALUES ($1,$2,$3,$4)',
        [e.tenant_ref,e.event_ref,e.approval_version,mutate(receipt)]);
    }
  }

  let alphaManager, alphaOwner, betaManager, betaOwner, betaViewer;
  await scenario('UC-00 OIDC, ticket consumption and logout', async () => {
    const listing = await request('/auth/demo-accounts');
    assert.equal(listing.status, 200);
    const start = await form('/auth/demo/start', arr(listing)[0],
      { csrf_token: listing.headers.get('x-csrf-token'), persona_key: 'beta-owner' });
    assert.equal(start.status, 303);
    const handle = new URL(start.headers.get('location')).searchParams.get('demo_grant');
    const ticket = await request('/internal/demo-grants/read', null, { method: 'POST', body: { handle } });
    assert.equal(ticket.status, 200);
    const claims = JSON.parse(Buffer.from(ticket.body.ticket_jws.split('.')[1], 'base64url').toString());
    const input = { handle, jti: claims.jti, context_digest: claims.context_digest, browser_binding: arr(start)[0].split('=')[1] };
    const statuses = await Promise.all([1,2].map(() => request('/internal/demo-grants/consume', null, { method: 'POST', body: input })));
    assert.deepEqual(statuses.map(r => r.status).sort(), [204,404]);
    const entry = await completeLogin(start, 'demo-beta-owner');
    assert.equal(entry.session.active_tenant, 'beta');
    assert.equal((await request(entry.callback, { cookie: entry.browser })).status, 401);
    assert.equal((await form('/auth/logout', entry.session.cookie, { csrf_token: entry.session.csrf_token })).status, 303);
    assert.equal((await view(entry.session)).status, 401);
  });
  await scenario('UC-01 live PostgreSQL RLS and context change', async () => {
    const dual = await login('dual');
    const switched = await mutation('/v1/session/switch', dual, { target_tenant_ref: 'beta' });
    assert.equal(switched.status, 200);
    assert.equal(switched.body.active_tenant, 'beta');
    assert.equal((await mutation('/v1/runs', dual, { kind: 'scan_exceptions', period: 'today' })).body.code, 'SESSION_CONTEXT_CHANGED');
    const wrong = await request('/v1/cases/case_a17', dual);
    const missing = await request('/v1/cases/unknown', dual);
    assert.equal(wrong.status, 404);
    assert.equal(wrong.body.code, missing.body.code);
    const connection = async tenant => transaction(single, tenant, async tx => ({
      backend: (await first(tx, 'SELECT pg_backend_pid() AS pid')).pid,
      refs: (await tx.query('SELECT order_ref FROM order_snapshot ORDER BY order_ref')).rows.map(row => row.order_ref)
    }));
    const alpha = await connection('alpha');
    const beta = await connection('beta');
    const empty = await connection(null);
    assert.equal(alpha.backend, beta.backend);
    assert.equal(beta.backend, empty.backend);
    assert.deepEqual(alpha.refs, ['A17','A18','A19','A20']);
    assert.deepEqual(beta.refs, ['B31','B32']);
    assert.deepEqual(empty.refs, []);
    alphaManager = await login('alpha-manager');
    alphaOwner = await login('alpha-owner');
    betaManager = await login('beta-manager');
    betaOwner = await login('beta-owner');
    betaViewer = await login('beta-viewer');
  });

  let b31;
  await scenario('UC-02, UC-03 read-only run snapshots and request replay', async () => {
    const payload = { kind: 'scan_exceptions', period: 'today', request_text: 'Проверить A18' };
    const first = await mutation('/v1/runs', alphaManager, payload, { key: 'same-run' });
    const replay = await mutation('/v1/runs', alphaManager, payload, { key: 'same-run' });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.deepEqual(first.body, replay.body);
    const history = await request('/v1/runs', alphaManager);
    assert.equal(history.body[0].name, payload.request_text);
    assert.equal(history.body[0].id, first.body.run_id);
    assert.ok(!(await request('/v1/runs', betaManager)).body.some(item => item.id === first.body.run_id));
    assert.equal((await mutation('/v1/runs', alphaManager, { ...payload, period: 'yesterday' }, { key: 'same-run' })).status, 409);
    await scanTick({ clock, pool: scan, integrations: ports });
    const r = (await request('/v1/runs/' + first.body.run_id, alphaManager)).body;
    assert.equal(r.run_state, 'COMPLETE');
    const streamed = await fetch(base + '/v1/runs/' + first.body.run_id, {
      headers: { cookie: alphaManager.cookie, accept: 'application/x-ndjson, application/json;q=0.9' }
    });
    assert.equal(streamed.headers.get('content-type'), 'application/x-ndjson');
    assert.deepEqual(JSON.parse((await streamed.text()).trim()), r);
    assert.ok(!(await request('/v1/runs', alphaOwner)).body.some(item => item.id === first.body.run_id));
    assert.deepEqual(r.cases.map(item => item.order_ref), ['A17','A18','A19']);
    const b = await run(betaManager);
    assert.equal(b.cases[0].order_ref, 'B31');
    b31 = (await request('/v1/cases/case_b31', betaManager)).body;
    assert.equal(b31.facts[0].object_ref, 'pay_b31');
    assert.equal(b31.subject.phone.state, 'masked');
    const viewer = await request('/v1/cases/case_b31', betaViewer);
    assert.deepEqual(viewer.body.subject.phone, { state: 'hidden' });
    assert.deepEqual(viewer.body.possible_actions, []);
  });

  let bIntent, previousApprovalToken;
  await scenario('UC-06 B31 manager handoff, archive gate and refund balance', async () => {
    state.requiredFiscal = true;
    state.receiptStatus = 'pending';
    const data = refundInput('b31', b31.case_version, 'rr_b31_1', 90000);
    const unavailable = await mutation('/v1/cases/case_b31/intents', betaManager, data);
    assert.equal(unavailable.body?.code, 'FISCAL_RECIPE_REQUIRED');
    const raw = { tenant_ref: 'beta', order_ref: 'B31', order_version: 1, type: 'REFUND', refund_request_ref: 'rr_b31_1',
      refund_request_version: 1, version: 1, mode: 'with_receipt', receipt: { customer: { email: 'fiscal-marker@example.test' },
        items: [{ line_ref: 'item_b31', description: 'fixture-line', quantity: '1',
          unit_amount: { amount_minor: 90000, currency: 'RUB' }, vat_code: 1, measure: 'piece',
          payment_subject: 'commodity', payment_mode: 'full_payment' }], internet: true, tax_system_code: 1 } };
    await importFiscal(protectedPool, financeKeys, [raw]);
    const stored = await transaction(protectedPool, 'beta', tx => first(tx, 'SELECT envelope FROM fiscal_recipe'));
    assert.equal(stored.envelope.includes(Buffer.from(raw.receipt.customer.email)), false);
    const unauthorized = await fetch(fiscalUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant_ref: 'beta', intent_id: 'any' }) });
    assert.equal(unauthorized.status, 403);
    bIntent = await prep(betaManager, 'b31', refundInput('b31', b31.case_version, 'rr_b31_1', 90000));
    assert.equal(bIntent.eligible_role, 'owner');
    assert.equal(bIntent.action_token, undefined);
    const handoff = await get(betaOwner, bIntent.intent_id);
    assert.equal(handoff.status, 200, JSON.stringify(handoff.body));
    const token = handoff.body.ui.primary_action.action_token;
    previousApprovalToken = token;
    assert.equal((await approve(betaManager, bIntent, token)).status, 403);
    const accepted = await approve(betaOwner, bIntent, token, 'beta-approval');
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    const replay = await approve(betaOwner, bIntent, token, 'beta-approval');
    assert.deepEqual(replay.body, accepted.body);
    await tick();
    assert.equal(state.writes, 0);
    await publishReceipts();
    time += 3001;
    await tick();
    assert.equal(state.refunds, 1);
    assert.deepEqual(state.lastFiscal, raw.receipt);
    time += 3001;
    await tick();
    const result = await get(betaOwner, bIntent.intent_id);
    assert.equal(result.body.intent_state, 'SUCCEEDED');
    const cas = await request('/v1/cases/case_b31', betaManager);
    assert.equal(cas.body.refund_requests[0].available_minor, 600000);
    const duplicate = await prep(betaManager, 'b31', refundInput('b31', b31.case_version, 'rr_b31_1', 90000));
    assert.equal(duplicate.intent_id, bIntent.intent_id);
    state.requiredFiscal = false;
  });

  await scenario('UC-07 receipt filter, visibility and all pages', async () => {
    const r = await request('/v1/cases/case_b31/receipts?object_ref=' + bIntent.intent_id, betaManager);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.items.map(item => item.kind), ['refund','refund']);
    assert.ok(r.body.items.every(item => item.status === 'pending'));
    state.receiptStatus = 'succeeded';
    await receiptTick({ pool: scan, clock, integrations: ports });
    const refreshed = await request('/v1/cases/case_b31/receipts?object_ref=' + bIntent.intent_id, betaManager);
    assert.ok(refreshed.body.items.every(item => item.status === 'succeeded'));
    assert.equal((await request('/v1/cases/case_b31/receipts?object_ref=pay_a17', betaManager)).status, 404);
  });

  await scenario('UC-04 one order lock shared by invoice and payment; UC-08 send once', async () => {
    const r = await request('/v1/cases/case_a17', alphaManager);
    const v = r.body.case_version;
    const paymentIntent = await prep(alphaManager, 'a17', { type: 'ISSUE_PAYMENT', expected_case_version: v });
    const invoice = await prep(alphaOwner, 'a17', { type: 'ISSUE_INVOICE', expected_case_version: v });
    const approvals = await Promise.all([approve(alphaManager, paymentIntent), approve(alphaOwner, invoice)]);
    assert.deepEqual(approvals.map(item => item.status).sort(), [202,409]);
    await publishReceipts();
    await tick();
    const winner = approvals.find(item => item.status === 202).body.intent_id;
    const link = (await get(alphaManager, winner)).body;
    assert.equal(link.link_ready, true, JSON.stringify(link));
    assert.doesNotMatch(JSON.stringify(link), /payment\.example/);
    const message = await prep(alphaManager, 'a17', { type: 'SEND_MESSAGE', expected_case_version: v,
      source_intent_id: winner, template_id: 'payment_ready' });
    assert.equal((await approve(alphaManager, message)).status, 202);
    await deliveryTick();
    assert.equal((await get(alphaManager, message.intent_id)).body.intent_state, 'SUCCEEDED');
    await deliveryTick();
    assert.equal(state.deliveries, 1);
  });

  await scenario('UC-05 order correction is verified by reading the store', async () => {
    const r = await request('/v1/cases/case_a18', alphaManager);
    const prepared = await prep(alphaManager, 'a18', { type: 'FIX_ORDER', expected_case_version: r.body.case_version });
    assert.equal((await approve(alphaManager, prepared)).status, 202);
    for (let i = 0; i < 3 && (await get(alphaManager, prepared.intent_id)).body.intent_state !== 'SUCCEEDED'; i++) await tick();
    assert.equal((await get(alphaManager, prepared.intent_id)).body.intent_state, 'SUCCEEDED');
    const after = await run(alphaManager);
    assert.ok(after.cases.every(item => item.order_ref !== 'A18'));
  });

  await scenario('UC-06 A19 manager completes a partial refund', async () => {
    const r = await request('/v1/cases/case_a19', alphaManager);
    const prepared = await prep(alphaManager, 'a19', refundInput('a19', r.body.case_version, 'rr_a19_1', 150000));
    assert.equal(prepared.eligible_role, 'manager');
    assert.equal((await approve(alphaManager, prepared)).status, 202);
    await publishReceipts();
    for (let i = 0; i < 6 && (await get(alphaManager, prepared.intent_id)).body.intent_state !== 'SUCCEEDED'; i++) {
      time += 3001;
      await tick();
    }
    assert.equal((await get(alphaManager, prepared.intent_id)).body.intent_state, 'SUCCEEDED');
    assert.equal((await request('/v1/cases/case_a19', alphaManager)).body.refund_requests[0].available_minor, 279000);
  });

  await scenario('UC-06, UC-09 concurrent reservations and restart after dispatch', async () => {
    await transaction(migrator, 'alpha', async tx => {
      await tx.query(`INSERT INTO order_snapshot (tenant_id,id,order_ref,created_at,source_version,checked_at,
        store_state,amount_box,currency,reservation,complete,sku_ref,subject_ref)
        SELECT tenant_id,'order_a21','A21',created_at,source_version,checked_at,store_state,$1,currency,
        reservation,complete,'sku_a21',NULL FROM order_snapshot WHERE id='order_a19'`,
        [await sealAmount(tx, 'order', 'alpha', 'order_a21', 429000)]);
      await tx.query(`INSERT INTO payment_attempt (tenant_id,id,order_id,connection_ref,provider_id,state,amount_box,currency,checked_at)
        SELECT tenant_id,'pay_a21','order_a21',connection_ref,'fixture_pay_a21',state,$1,currency,checked_at
        FROM payment_attempt WHERE id='pay_a19'`, [await sealAmount(tx, 'payment', 'alpha', 'pay_a21', 429000)]);
      await tx.query(`INSERT INTO case_record (tenant_id,id,order_id,version,checked_at,facts_box,reasons)
        SELECT tenant_id,'case_a21','order_a21',1,checked_at,$1,reasons FROM case_record WHERE id='case_a19'`,
        [await sealFinancial(tx, 'facts', 'alpha', ['case_a21'], [])]);
      await addRefundRequest(tx, 'alpha', 'rr_a21_1', 'order_a21', 'pay_a21', 300000, 1);
      await addRefundRequest(tx, 'alpha', 'rr_a21_2', 'order_a21', 'pay_a21', 300000, 2);
    });
    const r = await request('/v1/cases/case_a21', alphaManager);
    const left = await prep(alphaManager, 'a21', refundInput('a21', r.body.case_version, 'rr_a21_1', 300000));
    const right = await prep(alphaOwner, 'a21', refundInput('a21', r.body.case_version, 'rr_a21_2', 300000));
    const approved = await Promise.all([approve(alphaManager, left), approve(alphaOwner, right)]);
    assert.deepEqual(approved.map(item => item.status).sort(), [202,409]);
    const intent = approved.find(item => item.status === 202).body;
    const before = state.writes;
    await publishReceipts();
    const simulateRestart = () => tick({ afterDispatch() { throw new Error('simulated restart'); } });
    await assert.rejects(async () => {
      for (let i = 0; i < 3; i++) await simulateRestart();
    }, /simulated restart/);
    assert.equal(state.writes, before + 1);
    assert.equal((await get(alphaOwner, intent.intent_id)).body.intent_state, 'SENDING');
    time += 30001;
    await tick();
    if ((await get(alphaOwner, intent.intent_id)).body.intent_state === 'SENDING') await tick();
    assert.equal((await get(alphaOwner, intent.intent_id)).body.intent_state, 'UNKNOWN');
    time += 3001;
    await tick();
    assert.equal(state.writes, before + 1);
    const reserved = await transaction(migrator, 'alpha', async tx => {
      const { rows } = await tx.query("SELECT * FROM refund_record WHERE payment_id='pay_a21' AND state='UNKNOWN'");
      assert.equal(rows.length, 1);
      return openAmount(tx, 'refund', rows[0]);
    });
    assert.equal(reserved.amount_minor, 300000);
  });

  await scenario('UC-09 expired authorization stays unsent with late archive receipt', async () => {
    await transaction(migrator, 'beta', tx => addRefundRequest(tx, 'beta', 'rr_b31_2', 'order_b31', 'pay_b31', 100000, 2));
    const r = await request('/v1/cases/case_b31', betaManager);
    const next = await prep(betaOwner, 'b31', refundInput('b31', r.body.case_version, 'rr_b31_2', 100000));
    assert.equal((await approve(betaOwner, next, previousApprovalToken)).status, 403);
    assert.equal((await approve(betaOwner, next)).status, 202);
    const before = state.writes;
    await tick();
    time += expiry + 1;
    await publishReceipts();
    await tick();
    assert.equal((await get(betaOwner, next.intent_id)).body.intent_state, 'EXPIRED');
    assert.equal(state.writes, before);
  });

  await scenario('UC-10, UC-11 configuration, commands and run-bound dashboard', async () => {
    const command = { kind: 'scan_exceptions', period_rule: 'today', filters: {}, label_code: 'scan_today', scope: 'personal' };
    const saved = await mutation('/v1/commands', alphaManager, command);
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.deepEqual((await request('/v1/commands', alphaOwner)).body, []);
    const checked = await mutation('/v1/connections/check', alphaOwner,
      { source_kind: 'store', source_ref: 'local-alpha', preset: 'alpha_json', environment: 'test' });
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    const published = await mutation('/v1/profiles', alphaOwner, { check_ref: checked.body.check_ref, preset: 'alpha_json',
      timezone: 'Europe/Moscow', status_map: [{ source: 'paid', target: 'paid' }], wait_minutes: 15,
      refund_policy: { manager_limit_minor: 500000, owner_required: false }, require_reservation: true },
      { headers: { 'If-None-Match': '*' } });
    assert.equal(published.status, 201, JSON.stringify(published.body));
    const profile = await request('/v1/profiles', alphaOwner);
    assert.equal(profile.body.profile.version, published.body.version);
    const result = await run(alphaManager);
    const pair = await mutation('/v1/runs/' + result.run_id + '/benchmark-pairs', alphaManager, {
      snapshot_ref: result.snapshot_ref, protocol: 'diagnosis_v1',
      manual: { active_seconds: 420, human_steps: 12 }, assisted: { active_seconds: 120, human_steps: 3 }
    });
    assert.equal(pair.status, 201, JSON.stringify(pair.body));
    const dash = await request('/v1/dashboard?run_id=' + result.run_id, alphaManager);
    assert.equal(dash.status, 200, JSON.stringify(dash.body));
    assert.equal(dash.body.comparison.delta_seconds, 300);
    assert.equal(dash.body.comparison.source, 'operator_entered');
  });

  await scenario('UC-12, UC-16 audit visibility, snapshot cutoff and limits', async () => {
    const q = '?from=' + encodeURIComponent(new Date(clockSeed - 1000).toISOString()) +
      '&to=' + encodeURIComponent(new Date(+clock() + 1000).toISOString());
    assert.equal((await request('/v1/audit' + q, betaManager)).status, 403);
    const ownerAudit = await request('/v1/audit' + q, betaOwner);
    assert.equal(ownerAudit.status, 200, JSON.stringify(ownerAudit.body));
    assert.ok(ownerAudit.body.events.some(e => e.event_code === 'intent.approved' && e.actor_role === 'owner'));
    const old = await run(betaViewer);
    const url = '/v1/evidence/audit?run_id=' + old.run_id + '&case_id=case_b31&before_seq=' + old.before_seq;
    assert.equal((await request(url + '&limit=0', betaViewer)).status, 422);
    const oldEvidence = await request(url + '&limit=50', betaViewer);
    assert.equal(oldEvidence.status, 200, JSON.stringify(oldEvidence.body));
    assert.equal(oldEvidence.body.limit, 10);
    assert.ok(oldEvidence.body.items.every(item => item.kind === 'intent.succeeded' || item.kind === 'intent.submitted'));
    const changed = await mutation('/v1/evidence/policy', betaOwner, { depth: 1 }, { method: 'PUT', version: 1 });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal((await request(url + '&limit=50', betaViewer)).body.limit, 1);
  });

  await scenario('UC-13 provider revisions and activation', async () => {
    const endpoint = await mutation('/v1/ai/endpoints', betaOwner,
      { display_label: 'Test model', base_url: 'https://model.example.test' });
    assert.equal(endpoint.status, 201, JSON.stringify(endpoint.body));
    const profile = await mutation('/v1/ai/providers', betaOwner,
      { display_label: 'Test model', endpoint_ref: endpoint.body.endpoint_ref, model_id: 'fixture-model',
        adapter_kind: 'openai_chat', credential: 'synthetic-credential' });
    assert.equal(profile.status, 201, JSON.stringify(profile.body));
    const checked = await mutation('/v1/ai/providers/' + profile.body.provider_id + '/revisions/1/check', betaOwner, {});
    assert.equal(checked.body.status, 'READY', JSON.stringify(checked.body));
    const active = await mutation('/v1/ai/active-provider', betaOwner, { provider_id: profile.body.provider_id, revision: 1 },
      { method: 'PUT', version: 1 });
    assert.equal(active.status, 200, JSON.stringify(active.body));
    assert.equal((await request('/v1/ai/providers', betaViewer)).status, 403);
    const list = await request('/v1/ai/providers', betaOwner);
    assert.doesNotMatch(JSON.stringify(list.body), /synthetic-credential/);
    assert.equal((await mutation('/v1/ai/active-provider', betaOwner, undefined,
      { method: 'DELETE', version: active.body.binding_version })).status, 204);
  });

  await scenario('UC-14, UC-15 graph preview, external stock and disabled tool', async () => {
    const draftSkill = await mutation('/v1/skills/warehouse/draft', betaOwner,
      { package: 'warehouse-availability@1.0.0', bindings: { warehouse_api: { source: 'env', name: 'WAREHOUSE_TOKEN' } } },
      { method: 'PUT', headers: { 'If-None-Match': '*' } });
    assert.equal(draftSkill.status, 200, JSON.stringify(draftSkill.body));
    const checked = await mutation('/v1/skills/warehouse/check', betaOwner, { draft_revision: draftSkill.body.draft_revision });
    const skill = await mutation('/v1/skills/warehouse/enable', betaOwner,
      { draft_revision: draftSkill.body.draft_revision, check_ref: checked.body.check_ref },
      { version: draftSkill.body.capability_version });
    assert.equal(skill.status, 200, JSON.stringify(skill.body));
    const flow = '/v1/response-flows/order_triage';
    const graph = { version: 1, entry: 'start',
      nodes: [{ id: 'start', kind: 'start', ref: 'start' },{ id: 'o', kind: 'read', ref: 'order' },
        { id: 'stock', kind: 'read', ref: 'warehouse_available' },
        { id: 'q', kind: 'condition', ref: 'warehouse_available' },{ id: 'yes', kind: 'response', ref: 'order_status' },
        { id: 'no', kind: 'response', ref: 'manual_review' }],
      edges: [{ from: 'start', port: 'next', to: 'o' },{ from: 'o', port: 'next', to: 'stock' },
        { from: 'stock', port: 'next', to: 'q' },{ from: 'q', port: 'yes', to: 'yes' },
        { from: 'q', port: 'no', to: 'no' }] };
    const cyclic = structuredClone(graph);
    cyclic.edges[4].to = 'o';
    assert.equal((await mutation(flow + '/draft', betaOwner, { definition: cyclic },
      { method: 'PUT', headers: { 'If-None-Match': '*' } })).status, 422);
    const draft = await mutation(flow + '/draft', betaOwner, { definition: graph },
      { method: 'PUT', headers: { 'If-None-Match': '*' } });
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    const preview = await mutation(flow + '/preview', betaOwner, { draft_revision: draft.body.revision, snapshot_ref: 'order_b32' });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.outcome_code, 'manual_review');
    const published = await mutation(flow + '/publish', betaOwner,
      { draft_revision: draft.body.revision, expected_published_revision: 0, preview_id: preview.body.preview_id });
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal((await run(betaOwner)).cases.find(item => item.order_ref === 'B32').reason_codes[0], 'MANUAL_REVIEW');
    state.stock = null;
    assert.equal((await run(betaOwner)).run_state, 'PARTIAL');
    state.stock = true;
    let resolveStarted;
    const networkStarted = new Promise(resolve => { resolveStarted = resolve; });
    let resolveNetwork;
    const network = new Promise(resolve => { resolveNetwork = resolve; });
    state.stockGate = () => { resolveStarted(); return network; };
    const running = run(betaOwner);
    await networkStarted;
    const disabled = await mutation('/v1/skills/warehouse/disable', betaOwner, {}, { version: skill.body.capability_version });
    assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
    resolveNetwork();
    const revoked = await running;
    assert.equal(revoked.run_state, 'PARTIAL');
  });

  await scenario('UC-02 source imports preserve identity and reject previous versions', async () => {
    const initial = { order_ref: 'A99', amount_minor: 429000, store_state: 'waiting',
      reservation: 'active', created_at: clock().toISOString(), version: 1, refund_minor: 0,
      connection_ref: 'alpha-payment', provider_payment_ref: 'fixture_a99' };
    const importVersion = row => transaction(scan, 'alpha', tx => importOrders(tx, 'alpha', [row], clock()));
    const read = () => transaction(scan, 'alpha', tx =>
      first(tx, "SELECT id,source_version,store_state FROM order_snapshot WHERE order_ref='A99'"));
    await importVersion(initial);
    const firstVersion = await read();
    await importVersion({ ...initial, version: 2, store_state: 'paid' });
    await importVersion(initial);
    assert.deepEqual(await read(), { id: firstVersion.id, source_version: 2, store_state: 'paid' });
  });
});
