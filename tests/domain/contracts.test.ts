import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { findRoute, operations, validResponse, validateInput } from '../../apps/api/contract.ts';
import { periodBounds } from '../../apps/api/runs.ts';
import { defaultGraph, executeGraph, validateGraph } from '../../apps/graph.ts';
import { allPages, archiveVerifier } from '../../apps/workers/executor.ts';
import { normalizeOrders } from '../../apps/orders.ts';

const contract = name => readFileSync(new URL('../../packages/contracts/' + name, import.meta.url));

test('shared OpenAPI, fixtures and adapter ports keep their published bytes', () => {
  for (const [file, digest] of Object.entries({
    'openapi.json': 'af33758e7a353a7a8a8b4925d6a72dc1e840a8039998e0451373e080af44a440',
    'fixtures.json': '9b83d412537e8f5e1976a728d7f736c042e64dc5eb5d07c283fa687f35f9b96a',
    'ports.ts': 'c3a26c37c41ac98562ee449b1041a05f7f41bac06e4f48ed6c3cce9faede676d'
  })) {
    assert.equal(createHash('sha256').update(contract(file)).digest('hex'), digest);
  }
  assert.equal(operations.length, 46);
  assert.equal(new Set(operations.map(route => route.id)).size, 46);
});

test('public router uses the request and response schemas', () => {
  for (const example of JSON.parse(contract('fixtures.json')).http_examples) {
    if (!example.path_template || !example.method || !example.response) continue;
    const method = example.method;
    const path = example.path_template.replace(/\{([^}]+)\}/g,
      (_, key) => encodeURIComponent(example.path_params?.[key] ?? 'example'));
    const { route } = findRoute(method, path);
    if (example.status < 300) validResponse(route, { status: example.status, body: example.response });
  }
  const { route } = findRoute('POST', '/v1/runs');
  assert.throws(() => validateInput(route, new URLSearchParams(), { kind: 'scan_exceptions', period: 'today', tenant: 'beta' }),
    error => error.status === 422);
  assert.throws(() => findRoute('GET', '/v1/cases/%ff'), error => error.status === 404);
});

test('store period is half-open and follows daylight saving changes', () => {
  const local = periodBounds('today', new Date('2026-03-29T10:00:00Z'), 'Europe/Chisinau');
  assert.equal(+new Date(local.to) - +new Date(local.from), 23 * 60 * 60 * 1000);
  assert.deepEqual(periodBounds('today', new Date('2026-12-05T23:00:00Z'), 'Europe/Moscow'), {
    from: '2026-12-05T21:00:00.000Z', to: '2026-12-06T21:00:00.000Z'
  });
});

test('graph demands correct incoming facts and handles unavailable reads', async () => {
  validateGraph(defaultGraph, false);
  assert.equal((await executeGraph(defaultGraph, async () => ({ refund_requested: true }))).outcome_code, 'refund_preview');
  assert.equal((await executeGraph(defaultGraph, async () => null)).outcome_code, 'manual_review');
  const graph = structuredClone(defaultGraph);
  graph.edges[0].to = 'request';
  assert.throws(() => validateGraph(graph, false), { message: 'INVALID_GRAPH' });
});

test('signed archive receipt is bound to the exact approval and signer', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const verifier = archiveVerifier(publicKey.export({ type: 'spki', format: 'pem' }), 'test');
  const event = { tenant_ref: 'alpha', seq: 2, event_ref: 'event_2', approval_version: 2,
    intent_id: 'intent_a', projection_digest: '2'.repeat(64) };
  const manifest_digest = 'a'.repeat(64), object_version = '1';
  const signature = sign(null, Buffer.from(JSON.stringify(['archive.v1', event.tenant_ref,event.seq,
    event.event_ref,event.approval_version,event.intent_id,event.projection_digest,manifest_digest,object_version,'test'])),
    privateKey).toString('base64url');
  const receipt = { ...event, manifest_digest, object_version, signer_key_id: 'test', signature };
  assert.equal(await verifier.verify(event, receipt), true);
  assert.equal(await verifier.verify({ ...event, tenant_ref: 'beta' }, receipt), false);
  assert.equal(await verifier.verify(event, { ...receipt, object_version: '2' }), false);
  assert.equal(await verifier.verify(event, { ...receipt, approval_version: 3 }), false);
});

test('source normalization and pagination refuse incomplete data', async () => {
  const records = normalizeOrders('beta_csv', 'order_ref,amount_minor,store_state,payment_state,reservation,refund_minor\nB31,690000,paid,succeeded,active,90000\n');
  assert.equal(records[0].refund_minor, 90000);
  assert.throws(() => normalizeOrders('alpha_json', [{ ...records[0], amount_minor: 2.5 }]));
  const repeated = await allPages(() => ({ ok: true, checked_at: '2026-12-05T18:00:00Z', data: { items: [], next_cursor: 'same' } }));
  assert.equal(repeated, null);
});
