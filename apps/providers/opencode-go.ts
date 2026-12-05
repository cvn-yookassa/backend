import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { ModelGateway } from '../../packages/contracts/ports.ts';
import { secret } from '../shared.ts';

export const openCodeGoBase = 'https://opencode.ai/inference/go/openai/v1';
const path = openCodeGoBase + '/chat/completions';
export const openCodeGoCredential = 'env:OPENCODE_GO_API_KEY';

export function isOpenCodeGoEndpoint(url) {
  return typeof url === 'string' && url.replace(/\/$/, '') === openCodeGoBase;
}

export function createOpenCodeGoGateway(factory, options, dependencies = {}): ModelGateway {
  const credential = dependencies.credential ?? (() => secret('OPENCODE_GO_API_KEY'));
  const call = dependencies.fetch ?? fetch;
  const session = new AsyncLocalStorage<string>();
  const gateway: ModelGateway = factory({
    ...options,
    origins: new Set(['https://opencode.ai']),
    lookup: async (scope, revision) => {
      const row = await options.lookup(scope, revision);
      return isOpenCodeGoEndpoint(row?.base_url) ? row : undefined;
    },
    secrets: {
      async resolve(target) {
        const bound = await options.lookup(target, target.binding_revision);
        const key = await credential();
        if (!isOpenCodeGoEndpoint(bound?.base_url) || bound?.credential?.source !== openCodeGoCredential ||
            !key || key.length > 8192 || !/^[\x21-\x7e]+$/.test(key)) throw Object.assign(new Error('SECRET_REVOKED'), {
          code: 'SECRET_REVOKED'
        });
        return { secret: Buffer.from(key), secret_version: createHash('sha256').update(key).digest('hex') };
      }
    },
    async fetch(input, init) {
      if (String(input) !== path) throw new Error('OPENCODE_GO_DESTINATION_INVALID');
      const sessionId = session.getStore();
      if (!sessionId) throw new Error('OPENCODE_GO_SESSION_REQUIRED');
      const headers = new Headers(init.headers);
      headers.set('User-Agent', 'OrderRescue/1.4.1');
      headers.set('x-opencode-session', sessionId);
      const body = JSON.parse(init.body);
      if (body.response_format?.type === 'json_schema' && dependencies.jsonMode === 'json_object') {
        const schema = body.response_format.json_schema.schema;
        body.messages = [{ role: 'system', content: 'Return a JSON object matching: ' + JSON.stringify(schema) }, ...body.messages];
        body.response_format = { type: 'json_object' };
      }
      return call(path, { ...init, headers, redirect: 'error', body: JSON.stringify(body) });
    }
  });
  return {
    check: (scope, revision) => session.run(randomUUID(), () => gateway.check(scope, revision)),
    generate: (ctx, messages, tools, schema) => {
      const id = createHash('sha256').update(JSON.stringify(['orderrescue-opencode.v1', ctx.tenant_ref, ctx.run_ref])).digest('hex');
      return session.run(id, () => gateway.generate(ctx, messages, tools, schema));
    }
  };
}
