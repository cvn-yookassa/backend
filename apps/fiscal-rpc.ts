import { createServer } from 'node:http';
import { readBody } from './api/contract.ts';
import { resolveFiscal } from './fiscal.ts';
import { ref } from './shared.ts';

const requestContext = 'orderrescue.fiscal.rpc.v1:request';
const responseContext = id => 'orderrescue.fiscal.rpc.v1:response:' + id;
const resource = '/internal/fiscal/resolve';

export function fiscalClient(box, endpoint = 'http://protected-data:3002' + resource, fetcher = fetch) {
  const url = new URL(endpoint);
  const local = url.protocol === 'http:' && (url.origin === 'http://protected-data:3002' || url.hostname === '127.0.0.1');
  if (url.pathname !== resource || url.search || url.hash || url.username || url.password ||
      (url.protocol !== 'https:' && !local)) {
    throw new Error('FISCAL_ENDPOINT_INVALID');
  }
  return async (ctx, intent, job) => {
    const id = ref();
    const input = {
      id, issued_at: +ctx.clock(), tenant_ref: ctx.tenant, intent_id: intent.id,
      attempt_ref: intent.attempt_ref, approval_version: job.version, lease_id: job.lease_id
    };
    try {
      const response = await fetcher(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(box.seal(requestContext, input)) });
      if (response.status === 409) return { status: 'invalid' };
      if (!response.ok) return { status: 'unavailable' };
      const length = Number(response.headers.get('content-length'));
      if (!Number.isInteger(length) || length < 1 || length > 128000) return { status: 'invalid' };
      const data = box.open(responseContext(id), await response.json());
      if (data.recipe_ref !== intent.fiscal_recipe_ref) return { status: 'invalid' };
      return { status: 'ready', data };
    } catch { return { status: 'unavailable' }; }
  };
}

export function fiscalServer(pool, keys, box, clock) {
  return createServer({ headersTimeout: 8000, requestTimeout: 10000, maxHeaderSize: 4096 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST' || req.url !== resource) { res.writeHead(404).end(); return; }
    let input;
    try {
      input = box.open(requestContext, await readBody(req, 'application/json', true, 4096));
      if (typeof input.id !== 'string' || !/^[a-f0-9-]{36}$/.test(input.id) ||
          !Number.isSafeInteger(input.issued_at) || Math.abs(+clock() - input.issued_at) > 10000) throw new Error();
    } catch { res.writeHead(403).end(); return; }
    try {
      const details = await resolveFiscal(pool, keys, input, clock);
      if (!details) { res.writeHead(409).end(); return; }
      const payload = JSON.stringify(box.seal(responseContext(input.id), details));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }).end(payload);
    } catch { res.writeHead(503).end(); }
  });
}
