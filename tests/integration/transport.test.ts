import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createOpenCodeGoGateway, openCodeGoBase, openCodeGoCredential } from '../../apps/providers/opencode-go.ts';
import { fiscalReceipt } from '../../apps/fiscal.ts';

const directory = process.env.ORDERRESCUE_ADAPTERS_ROOT ??
  fileURLToPath(new URL('../../../deploy/dist/src/', import.meta.url));
const load = name => import(pathToFileURL(resolve(directory, name + '.js')).href);
const { createPaymentRead, createModelGateway } = await load('index');
const { createPaymentWrite } = await load('payment-write');
const scope = { tenant_ref: 'beta', environment: 'test', connection_ref: 'beta-payment', trace_id: 'wire-trace' };
const target = { tenant_ref: scope.tenant_ref, environment: scope.environment, binding_revision: 'r1',
  endpoint_ref: 'fixture', credential_slot: 'payment_write' };

test('fiscal payloads reach the actual payment adapter wire for each supported operation', async () => {
  const effects = [];
  const currency = 'RUB';
  const base = { amount_minor: 90000, currency };
  const tender = fiscalReceipt({
    customer: { email: 'buyer@example.test' },
    items: [{ line_ref: 'sku', description: 'Synthetic item', quantity: '2', unit_amount: { amount_minor: 45000, currency },
      vat_code: 1, measure: 'piece', payment_subject: 'commodity', payment_mode: 'full_payment' }],
    internet: true, tax_system_code: 1
  }, base.amount_minor, 'ISSUE_INVOICE');
  const endpoint = 'https://payments.test/mcp';
  const binding = { ...scope, endpoint, target, capability_version: 1, confirmationOrigins: new Set() };
  const names = ['create_payment','create_invoice','create_refund','get_receipts'];
  const options = { origins: new Set(['https://payments.test']), bindings: [binding],
    secrets: { async resolve() { return { secret: Buffer.from('synthetic-mcp'), secret_version: '1' }; } },
    async fetch(input, request) {
      assert.equal(String(input), endpoint);
      assert.equal(request.redirect, 'error');
      const { id, method, params } = JSON.parse(String(request.body));
      const reply = result => Response.json({ jsonrpc: '2.0', id, result });
      if (method === 'initialize') return reply({ protocolVersion: params.protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } });
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (method === 'tools/list') return reply({ tools: names.map(name => ({ name, inputSchema: { type: 'object' } })) });
      assert.equal(method, 'tools/call');
      if (params.name === 'get_receipts') {
        assert.deepEqual(params.arguments, { refund_id: 'refund_mock', limit: 100 });
        return reply({ structuredContent: { items: [{ id: 'check_1', type: 'refund', status: 'succeeded' }],
          next_cursor: null }, content: [] });
      }
      effects.push(params);
      return reply({ structuredContent: {
        id: params.name === 'create_refund' ? 'refund_mock' : 'object_mock',
        amount: { value: '900.00', currency }, status: 'pending',
        ...(params.name === 'create_refund' && { payment_id: 'payment_mock' })
      }, content: [] });
    }
  };
  const found = await createPaymentRead(options).capabilities(scope);
  assert.ok(found.ok);
  const proof = { schema_hash: found.data.schema_hash, secret_version: '1', verified: names.slice(0, 3) };
  const accepted = { ...options, bindings: [{ ...binding, proof }] };
  const writer = createPaymentWrite(accepted);
  const attempt = { ...scope, approval_version: 2, capability_version: 1, intent_id: 'approved', attempt_id: 'attempt' };
  const withReceipt = { ...base, receipt: tender };
  assert.equal((await writer.createPayment(attempt, { ...withReceipt, description: 'Synthetic payment' })).outcome, 'observed');
  assert.equal((await writer.createInvoice(attempt, { ...withReceipt, expires_at: '2026-12-05T19:00:00Z',
    cart: [{ description: 'Synthetic item', price: tender.items[0].unit_amount, quantity: 2 }] })).outcome, 'observed');
  assert.equal((await writer.createRefund(attempt, { ...withReceipt, payment_id: 'payment_mock', description: 'Synthetic refund' })).outcome, 'observed');
  assert.deepEqual(effects.map(call => call.name), names.slice(0, 3));
  for (const call of effects) {
    assert.deepEqual(call.arguments.receipt.items[0].amount, { value: '450.00', currency });
    assert.deepEqual(call.arguments.receipt.customer, { email: 'buyer@example.test' });
  }
  const state = await createPaymentRead(accepted).receipts(scope, { refund_id: 'refund_mock' });
  assert.equal(state.data.items[0].status, 'succeeded');
});

test('same OpenCode Go adapter validates both tool calls and JSON replies', async () => {
  const modelTarget = { ...target, credential_slot: 'model_api' };
  let requests = 0;
  const sessions = new Set();
  const gateway = createOpenCodeGoGateway(createModelGateway, {
    lookup: async (_scope, revision) => revision === target.binding_revision ? {
      target: modelTarget, credential: { source: openCodeGoCredential }, base_url: openCodeGoBase, model_id: 'fixture-go'
    } : undefined,
    toolSchemas: {}, planSchemas: {}, intentCodes: new Set(), sourceCodes: new Set(), facts: {}
  }, { credential: () => 'synthetic-opencode', jsonMode: 'json_object', async fetch(url, request) {
    requests++;
    assert.equal(url, openCodeGoBase + '/chat/completions');
    assert.equal(new Headers(request.headers).get('authorization'), 'Bearer synthetic-opencode');
    assert.equal(new Headers(request.headers).get('user-agent'), 'OrderRescue/1.4.1');
    sessions.add(new Headers(request.headers).get('x-opencode-session'));
    const body = JSON.parse(request.body);
    let response;
    if (body.tool_choice) {
      assert.equal(body.tool_choice.function.name, 'integration_check');
      response = { finish_reason: 'tool_calls', message: { content: null, tool_calls: [
        { id: 'check', type: 'function', function: { name: 'integration_check', arguments: '{"ready":true}' } }
      ] } };
    } else {
      assert.deepEqual(body.response_format, { type: 'json_object' });
      response = { finish_reason: 'stop', message: { content: '{"ready":true}' } };
    }
    return Response.json({ choices: [response] });
  } });
  const result = await gateway.check(scope, 'r1');
  assert.equal(result.data.status, 'READY');
  assert.equal(requests, 2);
  assert.equal(sessions.size, 1);
  assert.ok([...sessions][0]);
});
