import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { secret } from '../apps/shared.ts';

const publicEndpoint = 'https://mcp.yookassa.ru/';
const trace_id = randomUUID();
const provider = 'YooKassa MCP';
const report = { provider, trace_id, mode: 'catalogue_only' };
const important = ['create_payment', 'get_payment', 'get_payments_list',
  'create_refund', 'get_refund', 'get_refunds_list', 'get_receipts'];

try {
  const credential = await secret('YOOKASSA_MCP_TOKEN');
  if (!credential) {
    console.log(JSON.stringify({ ...report, status: 'BLOCKED', reason: 'CREDENTIAL_NOT_CONFIGURED' }));
    process.exitCode = 2;
  } else {
    const url = new URL(process.env.YOOKASSA_MCP_URL ?? publicEndpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error('ENDPOINT_CONFIGURATION_INVALID');
    }
    const root = process.env.ORDERRESCUE_ADAPTERS_ROOT ??
      fileURLToPath(new URL('../../deploy/dist/src/', import.meta.url));
    const { createPaymentRead } = await import(pathToFileURL(resolve(root, 'index.js')).href);
    const scope = { tenant_ref: 'probe', connection_ref: 'probe', environment: 'test', trace_id };
    const target = { tenant_ref: scope.tenant_ref, environment: scope.environment, binding_revision: 'probe-r1',
      endpoint_ref: 'yookassa-mcp', credential_slot: 'payment_read' };
    const reader = createPaymentRead({
      bindings: [{ ...scope, endpoint: url.href, target, capability_version: 1, confirmationOrigins: new Set() }],
      origins: new Set([url.origin]),
      secrets: { async resolve() { return { secret: Buffer.from(credential), secret_version: 'local-probe' }; } }
    });
    const result = await reader.capabilities(scope);
    if (result.ok) {
      const tools = new Set(result.data.advertised);
      console.log(JSON.stringify({
        ...report, status: 'CATALOGUE_READ', endpoint_kind: url.href === publicEndpoint ? 'public' : 'configured',
        checked_at: result.checked_at, schema_hash: result.data.schema_hash, store_mode: 'UNVERIFIED',
        tools: Object.fromEntries(important.map(name => [name, tools.has(name)]))
      }));
    } else {
      console.log(JSON.stringify({ ...report, status: 'FAILED', reason: result.code }));
      process.exitCode = 1;
    }
  }
} catch (error) {
  const reason = error instanceof Error && error.message === 'ENDPOINT_CONFIGURATION_INVALID'
    ? 'ENDPOINT_CONFIGURATION_INVALID' : 'PROBE_CONFIGURATION_ERROR';
  console.log(JSON.stringify({ ...report, status: 'FAILED', reason }));
  process.exitCode = 1;
}
