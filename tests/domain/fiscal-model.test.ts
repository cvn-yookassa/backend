import test from 'node:test';
import assert from 'node:assert/strict';
import { fiscalReceipt } from '../../apps/fiscal.ts';
import { createOpenCodeGoGateway, isOpenCodeGoEndpoint, openCodeGoBase, openCodeGoCredential } from '../../apps/providers/opencode-go.ts';

const payload = () => ({
  customer: { email: 'receipt@example.test' },
  items: [{ line_ref: 'line', description: 'Item', quantity: '0.5',
    unit_amount: { amount_minor: 180000, currency: 'RUB' }, vat_code: 1, measure: 'kilogram',
    payment_subject: 'commodity', payment_mode: 'full_payment' }],
  tax_system_code: 1, internet: true
});

test('fiscal arithmetic uses exact minor units and checks the approved total', () => {
  assert.deepEqual(fiscalReceipt(payload(), 90000, 'REFUND'), payload());
  assert.throws(() => fiscalReceipt(payload(), 89999, 'REFUND'), { message: 'FISCAL_INPUT_INVALID' });
  assert.throws(() => fiscalReceipt(payload(), 90000, 'ISSUE_INVOICE'), { message: 'FISCAL_INPUT_INVALID' });
  const decimal = payload();
  decimal.items[0].unit_amount.amount_minor = 180001;
  assert.throws(() => fiscalReceipt(decimal, 90000, 'REFUND'), { message: 'FISCAL_INPUT_INVALID' });
  const duplicate = payload();
  duplicate.items.push(duplicate.items[0]);
  assert.throws(() => fiscalReceipt(duplicate, 180000, 'REFUND'), { message: 'FISCAL_INPUT_INVALID' });
});

test('OpenCode Go adapter binds managed keys and JSON fallback to the documented endpoint', async () => {
  let options;
  let sent;
  const target = { tenant_ref: 'beta', environment: 'test', binding_revision: 'r1', endpoint_ref: 'ep', credential_slot: 'model_api' };
  const expected = { base_url: openCodeGoBase, credential: { source: openCodeGoCredential }, target };
  let binding = expected;
  createOpenCodeGoGateway(opts => { options = opts; return {}; }, { lookup: async () => binding }, {
    credential: () => 'synthetic-go-token', jsonMode: 'json_object', fetch: async (url, init) => {
      sent = { url, redirect: init.redirect, body: JSON.parse(init.body) };
      return Response.json({ choices: [] });
    }
  });
  assert.ok(isOpenCodeGoEndpoint(openCodeGoBase + '/'));
  assert.ok(!isOpenCodeGoEndpoint('https://opencode.ai.attacker.test/inference/go/openai/v1'));
  assert.deepEqual(await options.lookup(target, 'r1'), expected);
  const credentials = await options.secrets.resolve(target);
  assert.equal(credentials.secret.toString(), 'synthetic-go-token');
  assert.match(credentials.secret_version, /^[0-9a-f]{64}$/);
  await options.fetch(new URL(openCodeGoBase + '/chat/completions'), { body: JSON.stringify({
    messages: [{ role: 'user', content: 'Synthetic payload' }],
    response_format: { type: 'json_schema', json_schema: { schema: { type: 'object' } } }
  }) });
  assert.equal(sent.redirect, 'error');
  assert.equal(sent.url, openCodeGoBase + '/chat/completions');
  assert.deepEqual(sent.body.response_format, { type: 'json_object' });
  assert.equal(sent.body.messages[0].role, 'system');
  await assert.rejects(() => options.fetch('https://wrong.example.test/chat/completions', {}));
  binding = { ...binding, credential: { source: 'other' } };
  await assert.rejects(() => options.secrets.resolve(target), { message: 'SECRET_REVOKED' });
});
